// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
package com.mymate.ade;

import android.app.DownloadManager;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebView;
import android.widget.Toast;

import org.json.JSONObject;
import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Consumer;

/** One message channel per local document for opening links, HTML previews, and streaming downloads.
 * No method is exposed via addJavascriptInterface, which Android also injects
 * into child frames. */
final class PageBridge {
    private static final String PAGE = "http://127.0.0.1/";
    private static final long MAX_DOWNLOAD_BYTES = 256L * 1024L * 1024L;
    private static final int MAX_CHUNK_BASE64 = 1024 * 1024;
    private final MainActivity owner;
    private final WebView view;
    private final Consumer<String> preview;
    private ExecutorService io;
    private WebMessagePort port;
    private ActiveDownload activeDownload;
    private volatile CompletedDownload lastCompleted;

    private synchronized ExecutorService executor() {
        if (io == null || io.isShutdown()) io = Executors.newSingleThreadExecutor();
        return io;
    }

    private static final class ActiveDownload {
        final String token;
        final String name;
        final String mime;
        final long expectedSize;
        final Uri mediaUri;
        final File legacyFile;
        final String displayPath;
        final OutputStream out;
        long written;

        ActiveDownload(String token, String name, String mime, long expectedSize,
                       Uri mediaUri, File legacyFile, String displayPath, OutputStream out) {
            this.token = token;
            this.name = name;
            this.mime = mime;
            this.expectedSize = expectedSize;
            this.mediaUri = mediaUri;
            this.legacyFile = legacyFile;
            this.displayPath = displayPath;
            this.out = out;
        }
    }

    private static final class CompletedDownload {
        final String token;
        final String name;
        final String mime;
        final Uri mediaUri;

        CompletedDownload(String token, String name, String mime, Uri mediaUri) {
            this.token = token;
            this.name = name;
            this.mime = mime;
            this.mediaUri = mediaUri;
        }
    }

    PageBridge(MainActivity owner, WebView view, Consumer<String> preview) {
        this.owner = owner;
        this.view = view;
        this.preview = preview;
    }

    // Transfer an unguessable channel only to the top document, targeting its
    // exact origin. Requests travel as data, never as script.
    void attach() {
        if (port != null || !PAGE.equals(view.getUrl())) return;
        String nonce = UUID.randomUUID().toString();
        WebMessagePort[] pair = view.createWebMessageChannel();
        port = pair[0];
        port.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
            @Override public void onMessage(WebMessagePort sender, WebMessage message) {
                if (port != pair[0] || owner.isFinishing() || owner.isDestroyed() || !PAGE.equals(view.getUrl())) return;
                handle(message.getData());
            }
        });
        String script = "(()=>{if(window!==top||location.href!=='" + PAGE + "'||!window.AdePhone)return false;" +
            "const receive=e=>{if(!e.isTrusted||e.data!=='" + nonce + "'||e.ports.length!==1)return;" +
            "window.removeEventListener('message',receive);const channel=e.ports[0];" +
            "const pending=new Map();let seq=0;" +
            "channel.onmessage=ev=>{try{const msg=JSON.parse(ev.data);const slot=pending.get(msg.id);if(!slot)return;" +
            "pending.delete(msg.id);if(msg.ok)slot.resolve(msg);else slot.reject(new Error(msg.error||'手机端保存文件失败。'));}catch(_){}};" +
            "const active=()=>!document.hidden&&document.hasFocus()&&" +
            "(navigator.userActivation?navigator.userActivation.isActive:!!(window.event&&window.event.isTrusted));" +
            "const ask=(payload,needActive)=>{if(needActive&&!active())return Promise.reject(new Error('请点击下载按钮发起下载。'));" +
            "const id=++seq;return new Promise((resolve,reject)=>{pending.set(id,{resolve,reject});" +
            "try{channel.postMessage(JSON.stringify({...payload,id}));}catch(err){pending.delete(id);reject(err);}});};" +
            "const api={openWeb:url=>{if(typeof url!=='string'||url.length>4096||!active())return false;" +
            "channel.postMessage(JSON.stringify({action:'web',url}));return true;}," +
            "previewHtml:source=>{if(typeof source!=='string'||new TextEncoder().encode(source).length>1048576||!active())return false;" +
            "channel.postMessage(JSON.stringify({action:'preview',text:source}));return true;}," +
            "downloadStart:(name,mime,size)=>ask({action:'dl_start',name:String(name||''),mime:String(mime||''),size:Number(size||0)},true)," +
            "downloadChunk:(token,data)=>ask({action:'dl_chunk',token:String(token||''),data:String(data||'')},false)," +
            "downloadFinish:token=>ask({action:'dl_finish',token:String(token||'')},false)," +
            "downloadCancel:token=>ask({action:'dl_cancel',token:String(token||'')},false)," +
            "downloadOpen:token=>ask({action:'dl_open',token:String(token||'')},true)};" +
            "const phone=window.AdePhone;try{Object.assign(phone,api)}catch(_){window.AdePhone=Object.freeze({" +
            "opening:()=>phone.opening(),save:s=>phone.save(s),forget:id=>phone.forget(id),home:()=>phone.home(),...api})}};" +
            "window.addEventListener('message',receive);return true;})()";
        view.evaluateJavascript(script, installed -> {
            if (port != pair[0] || !"true".equals(installed) || !PAGE.equals(view.getUrl())) {
                pair[1].close();
                if (port == pair[0]) close();
                return;
            }
            view.postWebMessage(new WebMessage(nonce, new WebMessagePort[]{pair[1]}), Uri.parse(PAGE));
        });
    }

    private void reply(int id, JSONObject payload) {
        if (id <= 0) return;
        owner.runOnUiThread(() -> {
            WebMessagePort current = port;
            if (current == null || owner.isFinishing() || owner.isDestroyed()) return;
            try {
                payload.put("id", id);
                current.postMessage(new WebMessage(payload.toString()));
            } catch (Exception ignored) {}
        });
    }

    private void replyError(int id, String message) {
        try {
            reply(id, new JSONObject().put("ok", false).put("error", message));
        } catch (Exception ignored) {}
    }

    private void handle(String payload) {
        try {
            if (payload == null || payload.length() > 6 * 1048576 + 128) return;
            JSONObject request = new JSONObject(payload);
            String action = request.getString("action");
            int id = request.optInt("id", 0);
            if ("dl_chunk".equals(action)) {
                String token = request.optString("token", "");
                String data = request.optString("data", "");
                executor().execute(() -> handleDownloadChunk(id, token, data));
                return;
            }
            if ("dl_finish".equals(action)) {
                String token = request.optString("token", "");
                executor().execute(() -> handleDownloadFinish(id, token));
                return;
            }
            if ("dl_cancel".equals(action)) {
                String token = request.optString("token", "");
                executor().execute(() -> handleDownloadCancel(id, token));
                return;
            }
            if (!view.hasWindowFocus() || !view.isShown()) {
                if (id > 0) replyError(id, "请在前台窗口操作。");
                return;
            }
            if ("web".equals(action)) confirmWeb(request.getString("url"));
            else if ("preview".equals(action)) {
                Object text = request.opt("text");
                if (text instanceof String && ((String) text).getBytes(java.nio.charset.StandardCharsets.UTF_8).length <= 1048576)
                    preview.accept((String) text);
            } else if ("dl_start".equals(action)) {
                String name = request.optString("name", "");
                String mime = request.optString("mime", "");
                long size = request.optLong("size", -1L);
                executor().execute(() -> handleDownloadStart(id, name, mime, size));
            } else if ("dl_open".equals(action)) {
                String token = request.optString("token", "");
                handleDownloadOpen(id, token);
            }
        } catch (Exception ignored) {}
    }

    private static String sanitizeFilename(String raw) {
        String clean = raw == null ? "" : raw.replaceAll("[\\x00-\\x1f\\x7f<>:\"/\\\\|?*]", "_").trim();
        while (clean.startsWith(".")) clean = clean.substring(1).trim();
        if (clean.length() > 160) {
            int dot = clean.lastIndexOf('.');
            String ext = dot > 0 && clean.length() - dot <= 16 ? clean.substring(dot) : "";
            clean = clean.substring(0, 160 - ext.length()) + ext;
        }
        return clean.isEmpty() ? "download.bin" : clean;
    }

    private static String sanitizeMime(String raw) {
        if (raw == null) return "application/octet-stream";
        String trimmed = raw.trim().toLowerCase(Locale.ROOT);
        return trimmed.matches("[a-z0-9!#$&^_.+-]{1,40}/[a-z0-9!#$&^_.+-]{1,80}")
            ? trimmed : "application/octet-stream";
    }

    private void discardActiveDownload() {
        ActiveDownload current = activeDownload;
        activeDownload = null;
        if (current == null) return;
        try { current.out.close(); } catch (Exception ignored) {}
        if (current.mediaUri != null) {
            try { owner.getContentResolver().delete(current.mediaUri, null, null); } catch (Exception ignored) {}
        }
        if (current.legacyFile != null) {
            try { current.legacyFile.delete(); } catch (Exception ignored) {}
        }
    }

    private void handleDownloadStart(int id, String rawName, String rawMime, long size) {
        if (size < 0 || size > MAX_DOWNLOAD_BYTES) {
            replyError(id, "文件大小无效或超过 256 MiB 上限。");
            return;
        }
        discardActiveDownload();
        String safeName = sanitizeFilename(rawName);
        String safeMime = sanitizeMime(rawMime);
        String token = UUID.randomUUID().toString();
        try {
            Uri mediaUri = null;
            File legacyFile = null;
            String displayPath;
            OutputStream stream;
            if (Build.VERSION.SDK_INT >= 29) {
                ContentResolver resolver = owner.getContentResolver();
                ContentValues values = new ContentValues();
                values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                // Omit generic octet-stream MIME so Android OEMs do not append ".bin" to .exe/.zip names.
                if (!"application/octet-stream".equals(safeMime)) {
                    values.put(MediaStore.Downloads.MIME_TYPE, safeMime);
                }
                values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/My Mate ADE");
                values.put(MediaStore.Downloads.IS_PENDING, 1);
                mediaUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (mediaUri == null) {
                    replyError(id, "无法在系统下载目录创建文件。");
                    return;
                }
                OutputStream raw = resolver.openOutputStream(mediaUri, "w");
                if (raw == null) {
                    try { resolver.delete(mediaUri, null, null); } catch (Exception ignored) {}
                    replyError(id, "无法打开下载文件写入流。");
                    return;
                }
                stream = new BufferedOutputStream(raw, 65536);
                displayPath = "Download/My Mate ADE/" + safeName;
            } else {
                File dir = owner.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                if (dir == null) dir = owner.getFilesDir();
                File folder = new File(dir, "My Mate ADE");
                if (!folder.exists()) folder.mkdirs();
                legacyFile = new File(folder, safeName);
                if (legacyFile.exists()) {
                    legacyFile = new File(folder, System.currentTimeMillis() + "-" + safeName);
                }
                stream = new BufferedOutputStream(new FileOutputStream(legacyFile), 65536);
                displayPath = legacyFile.getAbsolutePath();
            }
            activeDownload = new ActiveDownload(token, safeName, safeMime, size, mediaUri, legacyFile, displayPath, stream);
            reply(id, new JSONObject().put("ok", true).put("token", token));
        } catch (Exception err) {
            replyError(id, "无法创建本地下载文件，请检查手机存储空间。");
        }
    }

    private void handleDownloadChunk(int id, String token, String base64) {
        ActiveDownload current = activeDownload;
        if (current == null || !current.token.equals(token)) {
            replyError(id, "下载任务已失效或已取消。");
            return;
        }
        if (base64.length() > MAX_CHUNK_BASE64) {
            discardActiveDownload();
            replyError(id, "下载分片过大，已终止下载。");
            return;
        }
        try {
            byte[] bytes = base64.isEmpty() ? new byte[0] : Base64.decode(base64, Base64.DEFAULT);
            if (current.written + bytes.length > current.expectedSize) {
                discardActiveDownload();
                replyError(id, "接收数据超出文件预期大小，已终止下载。");
                return;
            }
            if (bytes.length > 0) {
                current.out.write(bytes);
                current.written += bytes.length;
            }
            reply(id, new JSONObject().put("ok", true).put("written", current.written));
        } catch (Exception err) {
            discardActiveDownload();
            replyError(id, "写入本地文件失败，请检查手机存储空间。");
        }
    }

    private void handleDownloadFinish(int id, String token) {
        ActiveDownload current = activeDownload;
        if (current == null || !current.token.equals(token)) {
            replyError(id, "下载任务已失效或已取消。");
            return;
        }
        activeDownload = null;
        try {
            current.out.flush();
            current.out.close();
            if (current.written != current.expectedSize) {
                if (current.mediaUri != null) {
                    try { owner.getContentResolver().delete(current.mediaUri, null, null); } catch (Exception ignored) {}
                }
                if (current.legacyFile != null) {
                    try { current.legacyFile.delete(); } catch (Exception ignored) {}
                }
                replyError(id, "下载文件不完整，请重新下载。");
                return;
            }
            if (current.mediaUri != null && Build.VERSION.SDK_INT >= 29) {
                ContentValues done = new ContentValues();
                done.put(MediaStore.Downloads.IS_PENDING, 0);
                owner.getContentResolver().update(current.mediaUri, done, null, null);
            }
            lastCompleted = new CompletedDownload(current.token, current.name, current.mime, current.mediaUri);
            owner.runOnUiThread(() -> {
                if (!owner.isFinishing() && !owner.isDestroyed()) {
                    Toast.makeText(owner, "已保存到下载目录：" + current.name, Toast.LENGTH_LONG).show();
                }
            });
            reply(id, new JSONObject()
                .put("ok", true)
                .put("path", current.displayPath)
                .put("canOpen", true));
        } catch (Exception err) {
            if (current.mediaUri != null) {
                try { owner.getContentResolver().delete(current.mediaUri, null, null); } catch (Exception ignored) {}
            }
            if (current.legacyFile != null) {
                try { current.legacyFile.delete(); } catch (Exception ignored) {}
            }
            replyError(id, "完成保存失败，请重试。");
        }
    }

    private void handleDownloadCancel(int id, String token) {
        if (activeDownload != null && (token.isEmpty() || activeDownload.token.equals(token))) {
            discardActiveDownload();
        }
        try {
            reply(id, new JSONObject().put("ok", true));
        } catch (Exception ignored) {}
    }

    private void handleDownloadOpen(int id, String token) {
        CompletedDownload item = lastCompleted;
        if (item == null || !item.token.equals(token)) {
            replyError(id, "请先完成下载，或在系统「文件管理 → 下载」中查看。");
            return;
        }
        boolean isApk = item.name.toLowerCase(Locale.ROOT).endsWith(".apk");
        try {
            if (!isApk && item.mediaUri != null) {
                Intent viewIntent = new Intent(Intent.ACTION_VIEW);
                viewIntent.setDataAndType(item.mediaUri, item.mime);
                viewIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                try {
                    owner.startActivity(viewIntent);
                    reply(id, new JSONObject().put("ok", true));
                    return;
                } catch (Exception ignored) { /* Fall back to system Downloads view. */ }
            }
            Intent downloads = new Intent(DownloadManager.ACTION_VIEW_DOWNLOADS);
            owner.startActivity(downloads);
            reply(id, new JSONObject().put("ok", true));
        } catch (Exception unavailable) {
            Toast.makeText(owner, "请在系统「文件管理 → 下载 → My Mate ADE」中打开。", Toast.LENGTH_LONG).show();
            replyError(id, "请在系统「文件管理 → 下载 → My Mate ADE」中打开。");
        }
    }

    @SuppressWarnings("deprecation")
    private void confirmWeb(String value) {
        if (value.length() > 4096 || !value.matches("https?://[!-~]+") || value.contains("\\")) return;
        java.net.URI address = java.net.URI.create(value);
        if (address.getHost() == null || address.getRawUserInfo() != null) return;
        new android.app.AlertDialog.Builder(owner)
            .setTitle("打开网页 · " + address.getHost())
            .setMessage(value)
            .setNegativeButton("取消", null)
            .setPositiveButton("打开网页", (dialog, which) -> {
                try {
                    Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(value));
                    intent.addCategory(Intent.CATEGORY_BROWSABLE);
                    owner.startActivity(intent);
                } catch (Exception unavailable) {
                    Toast.makeText(owner, "请检查默认浏览器，或复制网址打开。", Toast.LENGTH_SHORT).show();
                }
            }).show();
    }

    void close() {
        ExecutorService currentIo;
        synchronized (this) {
            currentIo = io;
            io = null;
        }
        if (currentIo != null && !currentIo.isShutdown()) {
            currentIo.execute(this::discardActiveDownload);
            currentIo.shutdown();
        }
        if (port != null) {
            try { port.close(); } catch (RuntimeException ignored) {}
            port = null;
        }
    }
}
