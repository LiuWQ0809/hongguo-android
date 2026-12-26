package io.github.jackotom.hongguo.android;

import java.io.*;
import java.net.*;
import java.util.concurrent.TimeUnit;
import org.json.JSONObject;

final class NativeDirectoryFallback {
    interface Directory { JSONObject read(long deadline) throws Exception; }

    // Only anonymous, validated episode catalogues. Never cache playback addresses or account data.
    static final class Recent {
        private final java.util.LinkedHashMap<String, Entry> entries = new java.util.LinkedHashMap<>();
        private final long lifetime;
        Recent(long lifetime) { this.lifetime = lifetime; }

        private static final class Entry {
            final long saved;
            final String value;
            Entry(JSONObject directory) { saved = System.nanoTime(); value = directory.toString(); }
            Entry(Entry old) { saved = old == null ? 0 : old.saved; value = old == null ? null : old.value; }
        }

        JSONObject load(String id, long deadline, Directory network) throws Exception {
            checkCancelled();
            Entry slot;
            synchronized (entries) {
                Entry previous = entries.remove(id);
                slot = new Entry(previous);
                entries.put(id, slot);
                if (entries.size() > 8) entries.remove(entries.keySet().iterator().next());
            }
            try {
                JSONObject live = network.read(deadline);
                checkCancelled();
                if (!id.equals(live.getString("seriesId"))) throw new IOException("分集目录与剧集不匹配");
                int count = live.getJSONArray("episodes").length();
                synchronized (entries) {
                    if (entries.get(id) == slot) {
                        if (count > 0 && count == live.optInt("episodeCount")) entries.put(id, new Entry(live));
                        else entries.remove(id);
                    }
                }
                return live;
            } catch (Exception failure) {
                checkCancelled();
                synchronized (entries) {
                    if (entries.get(id) != slot) throw failure;
                    if (!temporary(failure) || failure instanceof NativeSeriesDetail.MissingDirectory ||
                            slot.value == null || System.nanoTime() - slot.saved >= lifetime) {
                        entries.remove(id);
                        throw failure;
                    }
                }
                if (System.nanoTime() >= deadline) throw failure;
                return new JSONObject(slot.value).put("cachedDirectory", true);
            }
        }
    }

    static JSONObject read(long deadline, Directory preload, Directory detail) throws Exception {
        long now = System.nanoTime();
        long available = deadline - now;
        long alternateBudget = TimeUnit.SECONDS.toNanos(available >= TimeUnit.SECONDS.toNanos(12) ? 6 : 3);
        long preloadDeadline = available > TimeUnit.SECONDS.toNanos(5) ? deadline - alternateBudget : deadline;
        JSONObject partial = null;
        Exception missing = null;
        checkCancelled();
        if (now >= deadline) throw new SocketTimeoutException("红果原生分集目录读取超时");
        try {
            JSONObject initial = preload.read(preloadDeadline);
            checkCancelled();
            if (System.nanoTime() >= preloadDeadline) throw new SocketTimeoutException("红果预载分集目录读取超时");
            partial = initial;
            if (partial.optInt("episodeCount") <= partial.getJSONArray("episodes").length()) return partial;
        } catch (Exception failure) {
            checkCancelled();
            if (!temporary(failure)) throw failure;
            missing = failure;
        }
        checkCancelled();
        if (deadline - System.nanoTime() < TimeUnit.SECONDS.toNanos(1)) {
            if (partial != null) return partial;
            throw missing;
        }
        try {
            JSONObject candidate = detail.read(deadline);
            checkCancelled();
            if (deadline - System.nanoTime() <= 0) throw new SocketTimeoutException("红果原生分集目录读取超时");
            return partial == null || NativeSeriesDetail.addsEpisodes(partial, candidate) ? candidate : partial;
        } catch (Exception failure) {
            checkCancelled();
            if (partial != null && temporary(failure)) return partial;
            if (missing != null && missing != failure) failure.addSuppressed(missing);
            throw failure;
        }
    }

    static boolean temporary(Exception failure) {
        return failure instanceof NativeSeriesDetail.MissingDirectory || failure instanceof SocketTimeoutException ||
            failure instanceof SocketException || failure instanceof UnknownHostException || failure instanceof EOFException;
    }

    private static void checkCancelled() throws InterruptedIOException {
        if (Thread.currentThread().isInterrupted()) throw new InterruptedIOException("红果原生分集目录读取已取消");
    }
}
