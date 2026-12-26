package io.github.jackotom.hongguo.android;

import android.content.SharedPreferences;
import java.io.IOException;
import java.lang.reflect.Proxy;
import java.net.URI;
import java.nio.file.Files;
import java.util.Map;

public final class OfflineRangeResponseTest {
    public static void main(String[] args) throws Exception {
        var file = Files.createTempFile("partial", ".tmp");
        try {
            Files.write(file, new byte[]{1, 2});
            var store = (SharedPreferences) Proxy.newProxyInstance(OfflineRangeResponseTest.class.getClassLoader(),
                new Class[]{SharedPreferences.class, SharedPreferences.Editor.class}, (p,m,a) -> switch (m.getName()) {
                    case "edit", "putString" -> p;
                    case "commit" -> true;
                    default -> throw new AssertionError(m.getName());
                });
            var range = new OfflineRange(file.toFile(), store, 1);
            var uri = URI.create("https://example.invalid/test");
            var full = Map.of("content-range","bytes 0-9/10","content-length","10");
            for (var h : java.util.List.of(full, Map.of("content-length","0"),
                    Map.of("content-length","10","transfer-encoding","chunked"))) {
                try { range.accept(uri, 200, h, 0, 10); throw new AssertionError(); }
                catch (IOException expected) { if (Files.size(file)!=2) throw new AssertionError(); }
            }
            if (range.accept(uri,206,full,0,10)!=10 || Files.size(file)!=0) throw new AssertionError();
            System.out.println("OFFLINE_FULL_RANGE_OK");
        } finally { Files.deleteIfExists(file); }
    }
}
