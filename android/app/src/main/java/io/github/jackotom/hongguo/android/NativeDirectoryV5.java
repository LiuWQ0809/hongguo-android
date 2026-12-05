package io.github.jackotom.hongguo.android;

import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;
import org.json.JSONObject;

final class NativeDirectoryV5 {
    static final String API = "https://api5-normal-sinfonlineb.fqnovel.com/novel/player/video_detail/v1/";

    private NativeDirectoryV5() {}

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
