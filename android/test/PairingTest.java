package com.mymate.ade;

import com.google.zxing.BarcodeFormat;
import com.google.zxing.common.BitMatrix;
import com.google.zxing.qrcode.QRCodeWriter;
import java.util.Arrays;
import java.util.Base64;
import java.util.List;
import java.nio.charset.StandardCharsets;

public final class PairingTest {
    private static void reject(String link) {
        try { Address.decode(link); throw new AssertionError("invalid link was accepted"); }
        catch (IllegalArgumentException expected) {}
    }

    public static void main(String[] args) throws Exception {
        AlertReceiptsTest.run();
        assert Address.recordId("ade_" + "a".repeat(64));
        assert Address.recordId("12345678-1234-1234-1234-123456789abc");
        assert !Address.recordId(null);
        assert !Address.recordId("ade_" + "a".repeat(63));
        assert !Address.recordId("ade_" + "a".repeat(64) + "/approve");
        String address = "ws://192.168.2.20:6386/ade/connect";
        assert Address.endpoint(address);
        assert !Address.supportsRemote(address);
        assert !Address.supportsRemote("wss://example.org/redirect");
        assert Address.supportsRemote("wss://example.org/ade/connect");
        assert Address.endpoint("ws://10.0.2.2:6386/ade/connect");
        assert Address.endpoint("ws://127.0.0.1:6386/ade/connect");
        assert Address.endpoint("ws://172.31.3.19:6386/ade/connect");
        assert Address.endpoint("ws://100.64.0.1:6386/ade/connect");
        assert Address.endpoint("ws://100.127.1.1:6386/ade/connect");
        assert !Address.endpoint("ws://100.128.0.1:6386/ade/connect");
        assert !Address.endpoint("ws://100.63.0.1:6386/ade/connect");
        assert Address.endpoint("wss://my-pc.example.org/ade/connect");
        String shared = "/ade/" + "a".repeat(64) + "/connect";
        assert Address.endpoint("wss://relay.example.org" + shared);
        String failed = "WebSocket connection to 'wss://relay.example.org" + shared + "' failed: ";
        assert "tls".equals(Address.relayError(failed + "net::ERR_CERT_AUTHORITY_INVALID"));
        assert "dns".equals(Address.relayError(failed + "net::ERR_NAME_NOT_RESOLVED"));
        assert "host".equals(Address.relayError(failed + "Error during WebSocket handshake: Unexpected response code: 503"));
        assert "busy".equals(Address.relayError(failed + "Unexpected response code: 429"));
        assert "timeout".equals(Address.relayError(failed + "net::ERR_CONNECTION_TIMED_OUT"));
        assert Address.relayError(failed + "private arbitrary server message") == null;
        assert Address.relayError("net::ERR_CERT_AUTHORITY_INVALID") == null;
        assert Address.relayError("WebSocket connection to 'wss://other.example.org/ade/connect' failed: net::ERR_SSL_PROTOCOL_ERROR") == null;
        String broker = "wss://test-1.cn-shanghai.emqxsl.cn:8084/mqtt";
        String room = "0123456789abcdef", user = "ade_" + room + "_", password = "_a-B".repeat(8);
        assert !Address.endpoint(broker);
        assert Address.emqx(broker, room, "join", user + "join", password, true);
        assert Address.emqx(broker.replace(".cn:", ".com:"), room, "p00", user + "p00", password, false);
        assert Address.emqx(broker, room, "p23", user + "p23", password, false);
        assert !Address.emqx(broker, room, "join", user + "join", password, false);
        assert !Address.emqx(broker, room, "p00", user + "p00", password, true);
        assert !Address.emqx(broker, room, "p24", user + "p24", password, false);
        assert !Address.emqx(broker, room, "p01", user + "p02", password, false);
        assert !Address.emqx(broker, room, "join", user + "join", password + "=", true);
        assert !Address.emqx(broker, room.toUpperCase(), "join", user.toUpperCase() + "join", password, true);
        String mqttFailure = "WebSocket connection to '" + broker + "' failed: ";
        assert "dns".equals(Address.relayError(mqttFailure + "net::ERR_NAME_NOT_RESOLVED"));
        assert "busy".equals(Address.relayError(mqttFailure + "Unexpected response code: 503"));
        for (String bad : new String[]{broker + "?", broker + "#x", broker + "/..", broker.replace("wss:", "ws:"),
             broker.replace("8084", "443"), broker.replace("test-1", "user@host"), broker.replace("test-1", "-host"),
             broker.replace("test-1", "t".repeat(64)), broker.replace(".cn:", ".cn.example.org:"),
             "wss://emqxsl.cn:8084/mqtt", "wss://127.0.0.1:8084/mqtt"}) {
            assert !Address.emqx(bad, room, "join", user + "join", password, true);
            assert Address.relayError(mqttFailure.replace(broker, bad) + "net::ERR_NAME_NOT_RESOLVED") == null;
        }
        for (String bad : new String[]{"ws://192.168.1.1:6386" + shared, "wss://user@relay.example.org" + shared,
            "wss://relay.example.org" + shared + "?x=1", "wss://relay.example.org" + shared + "#x",
            "wss://relay.example.org/ade/" + "A".repeat(64) + "/connect",
            "wss://relay.example.org/ade/" + "a".repeat(63) + "/connect"}) assert !Address.endpoint(bad);
        assert Address.endpoint("wss://my-pc.example.org:8443/ade/connect");
        for (String invalid : new String[]{"ws://172.32.0.1:6386","ws://user@192.168.1.1:123",
             "ws://8.8.8.8:80","http://127.0.0.1","ws://127.0.0.1","ws://192.168.1.256:1",
             "wss://localhost:0","wss://localhost:70000","ws://127.0.0.1:1/..","file:///"})
            assert !Address.endpoint(invalid+"/ade/connect");
        assert !Address.endpoint(address + "?token=anything");
        assert !Address.endpoint(address + "#token");
        assert Address.id("99f795b7-2c1a-4d24-80e6-76371cd1e809");
        assert !Address.id("..");
        String json = "{\"v\":1,\"id\":\"99f795b7-2c1a-4d24-80e6-76371cd1e809\",\"name\":\"测试电脑\",\"secret\":\"" +
            "A".repeat(43) + "\",\"endpoints\":[\"" + address + "\",\"wss://test.example.com/ade/connect\"]," +
            "\"emqx\":{\"url\":\"" + broker + "\",\"username\":\"" + user + "join\",\"password\":\"" +
            password + "\",\"room\":\"" + room + "\",\"slot\":\"join\"}}";
        String link = "mymate://pair#" + Base64.getUrlEncoder().withoutPadding()
            .encodeToString(json.getBytes(StandardCharsets.UTF_8));
        assert Address.decode(link).equals(json);
        reject(link + "=");
        reject("mymate://pair#");
        reject("mymate://pair#" + "x".repeat(8192));
        reject("https://malicious.example/#"+link);
        reject("javascript:location.href='" + link + "'");
        assert Address.asset("http://127.0.0.1/").equals("index.html");
        assert Address.asset("http://127.0.0.1/remote.js").equals("remote.js");
        assert Address.asset("http://127.0.0.1/apple-touch-icon.png").equals("apple-touch-icon.png");
        assert Address.asset("http://127.0.0.1/manifest.webmanifest").equals("manifest.webmanifest");
        for (String value : new String[]{"https://127.0.0.1/","https://example.org/app.js",
            "http://127.0.0.1@localhost/app.js","http://127.0.0.1:9988/app.js","http://127.0.0.1/../secret.js",
            "http://127.0.0.1/%2e%2e/x.js","file:///sdcard/pair.html","http://127.0.0.1/app.js?x=1",
            "http://127.0.0.1/index.html","http://127.0.0.1/#redirect"}) assert Address.asset(value) == null;
        int size = 700;
        BitMatrix matrix = new QRCodeWriter().encode(link,BarcodeFormat.QR_CODE,size,size);
        byte[] grey = new byte[size*size];
        for (int i=0;i<4;i++) {
            for (int x=0;x<size;x++) for(int y=0;y<size;y++) grey[y*size+x] = matrix.get(x,y) ? 0 : (byte)255;
            assert link.equals(Decoder.decode(grey,size,size));
            matrix.rotate90();
        }
        assert Decoder.decode(new byte[size*size],size,size)==null;
        assert Decoder.decode(null,size,size)==null;
        List<String> multi = Address.pickedContentUris(Arrays.asList(
            "content://com.android.providers.media.documents/document/image%3A1",
            "file:///sdcard/secret.txt",
            "content://com.android.providers.media.documents/document/image%3A2",
            "content://com.android.providers.media.documents/document/image%3A1",
            "https://example.com/a.png",
            null,
            "content://com.android.externalstorage.documents/document/primary%3Adoc.pdf"
        ), true);
        assert multi.size() == 3;
        assert multi.get(0).endsWith("image%3A1");
        assert multi.get(1).endsWith("image%3A2");
        assert multi.get(2).endsWith("doc.pdf");
        List<String> singleOnly = Address.pickedContentUris(Arrays.asList(
            "file:///etc/hosts",
            "content://media/external/file/10",
            "content://media/external/file/11"
        ), false);
        assert singleOnly.size() == 1 && "content://media/external/file/10".equals(singleOnly.get(0));
        assert Address.pickedContentUris(Arrays.asList("file:///a", "javascript:alert(1)"), true).isEmpty();
        java.util.ArrayList<String> many = new java.util.ArrayList<>();
        for (int i = 0; i < Address.MAX_PICKED_FILES + 12; i++) many.add("content://doc/" + i);
        assert Address.pickedContentUris(many, true).size() == Address.MAX_PICKED_FILES;
        System.out.println("Android pairing checks passed (four QR orientations, untrusted inputs, WebView origin, multi-file URIs).");
    }
}
