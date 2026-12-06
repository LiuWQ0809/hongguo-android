package io.github.jackotom.hongguo.android;

import java.io.EOFException;
import java.io.IOException;
import java.net.SocketException;
import java.net.SocketTimeoutException;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import org.json.JSONObject;

final class NativeDirectoryV5 {
    static final String API = "https://api5-normal-sinfonlineb.fqnovel.com/novel/player/video_detail/v1/";

    private NativeDirectoryV5() {}

    static JSONObject read(String seriesId, OfficialApiClient anonymous, long deadline) throws Exception {
        String[] identity = RegisteredPlaybackModel.existingIdentity();
        long now = System.nanoTime();
        long requestDeadline = Math.min(deadline - TimeUnit.SECONDS.toNanos(3), now + TimeUnit.SECONDS.toNanos(5));
        if (requestDeadline <= now + TimeUnit.SECONDS.toNanos(1)) return null;
        if (!usableIdentity(identity)) identity = anonymous.anonymousDirectoryIdentity();
        if (!usableIdentity(identity)) return null;
        try (RegisteredPlaybackModel.ModelHttpTransport wire = new RegisteredPlaybackModel.ModelHttpTransport()) {
            OfficialApiClient.Response response = wire.execute(request(seriesId, identity, System.currentTimeMillis(), requestDeadline));
            if (response.status != 200) throw new OfficialApiClient.HTTPError(response.status, 0);
            byte[] body = OfficialApiClient.decoded(response);
            if (body.length == 0 && !response.header("Retry-After").isEmpty())
                throw new IOException("红果分集服务繁忙，请稍后重试");
            return OfficialApiClient.parse(body);
        } catch (EOFException | SocketException | SocketTimeoutException | UnknownHostException unavailable) {
            if (Thread.currentThread().isInterrupted()) throw unavailable;
            return null;
        }
    }

    private static boolean usableIdentity(String[] identity) {
        return identity != null && identity.length >= 3 && OfficialApiClient.validID(identity[0])
                && OfficialApiClient.validID(identity[1]) && identity[2] != null && !identity[2].isEmpty();
    }

    static OfficialApiClient.Request request(String seriesId, String[] identity, long now, long deadline) throws Exception {
        Map<String, String> query = new LinkedHashMap<>();
        String[][] fields = {
            {"aid", "8662"}, {"app_name", "novelread"}, {"version_code", "74532"}, {"version_name", "7.4.5.32"},
            {"update_version_code", "74532"}, {"manifest_version_code", "74532"}, {"os", "android"}, {"ssmix", "a"},
            {"channel", "update_64"}, {"device_platform", "android"}, {"device_type", "25053RT47C"}, {"device_brand", "Redmi"},
            {"os_version", "16"}, {"os_api", "36"}, {"ac", "wifi"}, {"language", "zh"}, {"host_abi", "arm64-v8a"},
            {"iid", identity[1]}, {"cdid", identity[2]}, {"device_id", identity[0]}
        };
        for (String[] field : fields) query.put(field[0], field[1]);
        JSONObject params = new JSONObject().put("caller_scene", "single_col").put("detail_page_version", 0)
            .put("from_video_id", "").put("need_all_video_definition", false).put("need_mp4_align", false)
            .put("source", 4).put("video_id_type", 1);
        JSONObject payload = new JSONObject().put("series_id", seriesId).put("biz_param", params);
        byte[] body = PassportDevice.gzip(payload.toString().getBytes(StandardCharsets.UTF_8), false);
        PlaybackSignerV5.Request signed = PlaybackSignerV5.signDirectory(API, query, body, now);
        Map<String, String> headers = new LinkedHashMap<>(signed.headers);
        headers.put("User-Agent", PlaybackSignerV5.cronetUserAgent(74532));
        headers.put("Accept", "application/json");
        headers.put("Content-Encoding", "gzip");
        return new OfficialApiClient.Request(signed.url, "POST", headers, signed.body, deadline);
    }
}
