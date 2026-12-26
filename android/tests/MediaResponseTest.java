package io.github.jackotom.hongguo.android;

import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.*;

/** Real production body consumer with offline headers and bytes; never calls a network. */
public final class MediaResponseTest {
    static int checks;
    static void check(boolean value,String label) { checks++;if(!value)throw new AssertionError(label); }
    static byte[] body="<html>temporary CDN error</html>".getBytes(StandardCharsets.UTF_8);
    static long consume(InputStream input,OutputStream output,Map<String,String> headers,long max,long deadline) throws Exception {
        java.lang.reflect.Method method;
        try {method=NetworkGuard.class.getDeclaredMethod("streamMediaBody",InputStream.class,OutputStream.class,Map.class,long.class,long.class);}
        catch(NoSuchMethodException baseline) {method=NetworkGuard.class.getDeclaredMethod("streamBody",InputStream.class,OutputStream.class,Map.class,long.class,long.class);}
        try {return (Long)method.invoke(null,input,output,headers,max,deadline);}
        catch(java.lang.reflect.InvocationTargetException failure) {throw (Exception)failure.getCause();}
    }
    static Map<String,String> headers(String type) {
        Map<String,String> result=new HashMap<>();result.put("content-length",Integer.toString(body.length));
        if(type!=null)result.put("content-type",type);return result;
    }
    public static void main(String[] args) throws Exception {
        Map<String,String> full = new HashMap<>();
        full.put("content-length","24");
        full.put("content-range","bytes 0-23/24");
        NetworkGuard.checkFullMediaResponse(206, full, 24);
        for (String invalid : new String[]{"bytes 0-22/24", "bytes 1-24/25", "bytes 0-23/25", "bytes 0-23/*", ""}) {
            full.put("content-range",invalid);
            try { NetworkGuard.checkFullMediaResponse(206,full,24); throw new AssertionError(invalid); }
            catch (NetworkGuard.MediaResponseException expected) { checks++; }
        }
        full.put("content-range","bytes 0-23/24");
        for (int status : new int[]{200,206}) {
            try { NetworkGuard.checkFullMediaResponse(status,full,status==206?23:24); throw new AssertionError(); }
            catch (NetworkGuard.MediaResponseException expected) { checks++; }
        }
        for (Map<String,String> empty : List.of(Map.of("content-length","0"),Map.of("transfer-encoding","chunked"))) {
            byte[] wire = empty.containsKey("content-length") ? new byte[0] : "0\r\n\r\n".getBytes(StandardCharsets.US_ASCII);
            try { consume(new ByteArrayInputStream(wire),new ByteArrayOutputStream(),empty,24,System.nanoTime()+1_000_000_000L); throw new AssertionError(); }
            catch (NetworkGuard.MediaResponseException expected) { checks++; }
        }
        for(String type:new String[]{"text/html","Text/HTML; charset=UTF-8","application/json","application/problem+json; charset=utf-8","application/xhtml+xml","text/plain","application/xml","text/xml"}) {
            ByteArrayOutputStream output=new ByteArrayOutputStream();IOException failure=null;
            try {consume(new ByteArrayInputStream(body),output,headers(type),1024,System.nanoTime()+1_000_000_000L);}catch(IOException error){failure=error;}
            check(failure!=null,"HTTP200 non-media must be rejected: "+type);
            check(failure.getClass().getSimpleName().equals("MediaResponseException"),"typed retryable media response, not a fake decode failure");
            check(output.size()==0,"error page never published or copied into output");
            check(!failure.getMessage().contains("<html>"),"response body not leaked to error messages");
        }
        body=new byte[]{0,0,0,24,'f','t','y','p','i','s','o','m',0,0,0,0,'i','s','o','m','m','p','4','2'};
        for(String type:new String[]{null,"video/mp4","Video/MP4; codecs=avc1","application/octet-stream","binary/octet-stream","audio/mp4"}) {
            ByteArrayOutputStream output=new ByteArrayOutputStream();long count=consume(new ByteArrayInputStream(body),output,headers(type),1024,System.nanoTime()+1_000_000_000L);
            check(count==body.length&&Arrays.equals(body,output.toByteArray()),"binary media contract stays byte exact: "+type);
        }
        Map<String,String> truncated=headers("video/mp4");truncated.put("content-length",Integer.toString(body.length+1));
        boolean eof=false;try {consume(new ByteArrayInputStream(body),new ByteArrayOutputStream(),truncated,1024,System.nanoTime()+1_000_000_000L);}catch(EOFException expected){eof=true;}
        check(eof,"truncated media keeps explicit EOF type for bounded source refresh");
        body="{\"code\":0}".getBytes(StandardCharsets.UTF_8);ByteArrayOutputStream json=new ByteArrayOutputStream();
        check(NetworkGuard.streamBody(new ByteArrayInputStream(body),json,headers("application/json"),1024,System.nanoTime()+1_000_000_000L)==body.length&&Arrays.equals(body,json.toByteArray()),"AppTransport generic JSON consumer is NOT subjected to media-only MIME rules");
        var orig = Map.of("etag", "\"v1\"", "content-length", "12");
        var tail = Map.of("etag", "\"v1\"", "content-length", "7", "content-range", "bytes 5-11/12");
        var resume = NetworkGuard.MediaResume.interrupted(new EOFException(), orig, 5, 16);
        check(resume != null && resume.append(206, tail, 5, 16),"只拼接同一文件余下七字节");
        check(!resume.append(200, orig, 5, 16),"忽略范围时必须重写");
        var rangeRequest = new ByteArrayOutputStream();
        NetworkGuard.writeMediaRequest(rangeRequest,java.net.URI.create("https://example.invalid/a"),
            "player","",resume.offset,resume.tag);
        check(rangeRequest.toString("UTF-8").contains("\r\nRange: bytes=5-\r\nIf-Range: \"v1\"\r\n"), "仅续传缺失字节");
        for (int denied : new int[]{401,403,416,429,503}) {
            try { resume.append(denied,tail,5,16); throw new AssertionError(denied); }
            catch(IOException expected) { checks++; }
        }
        try { resume.append(206,tail,4,16); throw new AssertionError("断点改变"); }
        catch(NetworkGuard.MediaResponseException expected) { checks++; }
        check(NetworkGuard.MediaResume.interrupted(new InterruptedIOException(),orig,5,16)==null,"取消不重试");
        check(NetworkGuard.MediaResume.interrupted(new EOFException(),Map.of("etag","W/\"v1\"","content-length","12"),5,16)==null,"弱标记不拼接");
        for (var key : tail.keySet()) {
            var invalid = new HashMap<>(tail);
            invalid.put(key,"changed");
            try { resume.append(206, invalid, 5, 16); throw new AssertionError(key); }
            catch (NetworkGuard.MediaResponseException expected) { checks++; }
        }
        System.out.println("PASS MediaResponseTest checks="+checks+" productionBodyConsumer=true errorPageBytesPublished=0 networkRequests=0");
    }
}
