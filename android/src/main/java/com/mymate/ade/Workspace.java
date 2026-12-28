// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
package com.mymate.ade;

import android.annotation.SuppressLint;
import android.app.AlertDialog;
import android.app.Dialog;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.LinearLayout;
import android.graphics.Bitmap;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.view.HapticFeedbackConstants;
import android.webkit.ConsoleMessage;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONArray;
import org.json.JSONObject;
import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.util.HashMap;
import java.util.Map;

/** Web UI is part of this APK. A QR code is data and can never be navigated to. */
final class Workspace {
    private final MainActivity owner;
    private final Vault vault;
    private final DevicePreferences preferences;
    private final String opening;
    private volatile String activeId;
    private boolean monitor;
    private volatile boolean suspended;
    private volatile boolean closed;
    final WebView view;
    final PageBridge bridge;
    final ReviewAlerts alerts;
    private Dialog previewDialog;
    private ConnectivityManager connectivity;
    private ConnectivityManager.NetworkCallback networkCallback;


    @SuppressLint({"SetJavaScriptEnabled", "JavascriptInterface"})
    Workspace(MainActivity owner, Vault vault, String opening, String savedId) {
        this.owner = owner;
        alerts = new ReviewAlerts(owner, vault, () -> activeId);
        this.vault = vault;
        preferences = new DevicePreferences(owner.getApplicationContext());
        this.opening = opening;
        this.activeId = savedId;
        view = new WebView(owner);
        bridge = new PageBridge(owner, view, this::confirmPreview);
        WebSettings settings = view.getSettings();
        settings.setJavaScriptEnabled(true);
        // Only the APK-hosted workbench stores non-secret device preferences.
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setGeolocationEnabled(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        // The loopback page is a secure context for WebCrypto but local ws:
        // may be treated as mixed content. Navigation and resource requests
        // are restricted below to the APK and CSP permits only WebSockets.
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
        settings.setUserAgentString(settings.getUserAgentString() + " MyMateRemoteADE/1");
        view.setSaveEnabled(false);
        view.setWebViewClient(new WebViewClient() {
            @Override public void onPageStarted(WebView web, String url, Bitmap icon) {
                bridge.close();
            }
            @Override public void onPageFinished(WebView web, String url) {
                if (!closed && "index.html".equals(Address.asset(url))) bridge.attach();
            }
            @Override public boolean shouldOverrideUrlLoading(WebView web, WebResourceRequest request) {
                return true;
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView web, WebResourceRequest request) {
                if (!closed && "GET".equals(request.getMethod())) {
                    String file = Address.asset(request.getUrl().toString());
                    if (file != null && request.isForMainFrame() == "index.html".equals(file)) {
                        try {
                            boolean binary = file.endsWith(".png");
                            String mime = file.endsWith(".js") ? "text/javascript"
                                : file.endsWith(".css") ? "text/css"
                                : file.endsWith(".svg") ? "image/svg+xml"
                                : binary ? "image/png"
                                : file.endsWith(".webmanifest") ? "application/manifest+json"
                                : "text/html";
                            InputStream stream = owner.getAssets().open("web/" + file);
                            Map<String,String> headers = new HashMap<>();
                            headers.put("X-Content-Type-Options", "nosniff");
                            headers.put("Cache-Control", "no-store");
                            return new WebResourceResponse(mime, binary ? null : "UTF-8", 200, "OK", headers, stream);
                        } catch (Exception missing) { /* deny instead of falling through to the network */ }
                    }
                }
                return new WebResourceResponse("text/plain", "UTF-8", 403, "Blocked",
                    new HashMap<>(), new ByteArrayInputStream(new byte[0]));
            }
            @Override public boolean onRenderProcessGone(WebView web, RenderProcessGoneDetail info) {
                if (!closed) owner.recoverRenderer(Workspace.this, activeId);
                return true;
            }
        });
        view.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onConsoleMessage(ConsoleMessage message) {
                String value = message.message();
                String error = Address.relayError(value);
                if (error != null) view.post(() -> {
                    if (!closed) view.evaluateJavascript(
                        "window.dispatchEvent(new CustomEvent('ade-relay-error',{detail:" +
                        JSONObject.quote(error) + "}))", null);
                });
                return value != null && value.startsWith("WebSocket connection to ");
            }
            @Override public boolean onShowFileChooser(WebView web, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (closed) return false;
                boolean allowMultiple = params != null && params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE;
                owner.pickFile(callback, allowMultiple);
                return true;
            }
        });
        view.addJavascriptInterface(new Bridge(), "AdePhone");
        ConnectionService.attach(this);
        registerNetworkWatch();
    }

    private void registerNetworkWatch() {
        try {
            connectivity = owner.getSystemService(ConnectivityManager.class);
            if (connectivity == null) return;
            NetworkTransition path = new NetworkTransition();
            ConnectivityManager.NetworkCallback cb = new ConnectivityManager.NetworkCallback() {
                @Override public void onAvailable(Network network) {
                    if (path.available(network.getNetworkHandle())) notifyNetworkChanged();
                }
                @Override public void onLost(Network network) {
                    if (path.lost(network.getNetworkHandle())) notifyNetworkChanged();
                }
                @Override public void onCapabilitiesChanged(Network network, NetworkCapabilities caps) {
                    int mask = (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ? 1 : 0) |
                        (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) ? 2 : 0) |
                        (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) ? 4 : 0) |
                        (caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) ? 8 : 0) |
                        (caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) ? 16 : 0);
                    if (path.changed(network.getNetworkHandle(), mask)) notifyNetworkChanged();
                }
            };
            connectivity.registerDefaultNetworkCallback(cb);
            networkCallback = cb;
        } catch (Exception ignored) {
            networkCallback = null;
        }
    }

    private final Runnable networkWake = () -> {
        if (!closed && !suspended && !ConnectionService.watchesNetwork()) signal("ade-network-change");
    };
    private void notifyNetworkChanged() {
        if (closed) return;
        view.removeCallbacks(networkWake);
        view.postDelayed(networkWake, 300);
    }

    void start() { view.loadUrl("http://127.0.0.1/"); }

    void signal(String name) {
        if (!closed) view.evaluateJavascript("window.dispatchEvent(new Event(" + JSONObject.quote(name) + "))", null);
    }

    void resumeMonitoring() {
        if (!closed && suspended && owner.visible()) {
            try {
                JSONObject recent = vault.recent();
                if (recent == null || !recent.getString("id").equals(activeId)) {
                    owner.lostPage();
                    return;
                }
            } catch (Exception unavailable) { owner.lostPage(); return; }
            ConnectionService.attach(this);
            suspended = false;
            signal("ade-monitor-resume");
        }
        if (!closed && monitor && activeId != null && owner.visible()) ConnectionService.start(owner);
    }

    boolean suspended() { return suspended; }

    boolean suspendIfHidden() {
        if (closed || !monitor || suspended || owner.visible() || activeId == null) return false;
        suspended = true;
        signal("ade-monitor-suspend");
        return true;
    }

    void stopMonitoring() {
        monitor = false;
        signal("ade-background-stop");
    }

    void retire() {
        monitor = false;
        activeId = null;
        ConnectionService.stop(owner);
        alerts.clear();
        try { preferences.clearCache(); } catch (Exception ignored) {}
    }

    void close() {
        closed = true;
        view.removeCallbacks(networkWake);
        if (connectivity != null && networkCallback != null) {
            try { connectivity.unregisterNetworkCallback(networkCallback); } catch (Exception ignored) {}
            networkCallback = null;
        }
        ConnectionService.detach(this);
        if (previewDialog != null) previewDialog.dismiss();
        bridge.close();
        view.removeJavascriptInterface("AdePhone");
        synchronized (preferences) { preferences.close(); }
        view.destroy();
    }

    private void confirmPreview(String source) {
        if (closed || owner.isFinishing() || owner.isDestroyed() || previewDialog != null) return;
        AlertDialog confirm = new AlertDialog.Builder(owner)
            .setTitle("交互预览")
            .setMessage("将运行页面内的脚本，无法访问网络或项目文件。")
            .setNegativeButton("取消", null)
            .setPositiveButton("继续", (dialog, which) -> openPreview(source))
            .create();
        previewDialog = confirm;
        confirm.setOnDismissListener(dialog -> { if (previewDialog == confirm) previewDialog = null; });
        confirm.show();
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void openPreview(String source) {
        if (closed || owner.isFinishing() || owner.isDestroyed()) return;
        final String page = "https://preview.invalid/document";
        final byte[] document = source.getBytes(java.nio.charset.StandardCharsets.UTF_8);
        final String csp = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
        Dialog dialog = new Dialog(owner, android.R.style.Theme_Material_Light_NoActionBar_Fullscreen);
        WebView isolated = new WebView(owner);
        WebSettings settings = isolated.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setBlockNetworkLoads(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setGeolocationEnabled(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportMultipleWindows(false);
        settings.setDomStorageEnabled(false);
        settings.setBuiltInZoomControls(true);
        settings.setDisplayZoomControls(false);
        isolated.setSaveEnabled(false);
        isolated.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView web, WebResourceRequest request) { return true; }
            @Override public WebResourceResponse shouldInterceptRequest(WebView web, WebResourceRequest request) {
                if (request.isForMainFrame() && "GET".equals(request.getMethod()) && page.equals(request.getUrl().toString())) {
                    Map<String,String> headers = new HashMap<>();
                    headers.put("Content-Security-Policy", csp);
                    headers.put("Cache-Control", "no-store");
                    headers.put("X-Content-Type-Options", "nosniff");
                    return new WebResourceResponse("text/html", "UTF-8", 200, "OK", headers, new ByteArrayInputStream(document));
                }
                return new WebResourceResponse("text/plain", "UTF-8", 403, "Blocked", new HashMap<>(), new ByteArrayInputStream(new byte[0]));
            }
        });
        isolated.setWebChromeClient(new WebChromeClient() {
            @Override public void onPermissionRequest(android.webkit.PermissionRequest request) { request.deny(); }
            @Override public void onGeolocationPermissionsShowPrompt(String origin, android.webkit.GeolocationPermissions.Callback callback) { callback.invoke(origin, false, false); }
            @Override public boolean onShowFileChooser(WebView web, ValueCallback<Uri[]> callback, FileChooserParams params) { callback.onReceiveValue(null); return true; }
        });
        isolated.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {});
        LinearLayout layout = new LinearLayout(owner);
        layout.setOrientation(LinearLayout.VERTICAL);
        Button close = new Button(owner);
        close.setText("关闭预览");
        close.setOnClickListener(v -> dialog.dismiss());
        layout.addView(close, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        layout.addView(isolated, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
        dialog.setContentView(layout);
        previewDialog = dialog;
        dialog.setOnDismissListener(ignored -> {
            if (previewDialog == dialog) previewDialog = null;
            isolated.stopLoading();
            layout.removeView(isolated);
            isolated.destroy();
        });
        dialog.show();
        isolated.loadUrl(page);
    }

    public final class Bridge {
        @JavascriptInterface public String readPreferences(String legacy) {
            synchronized (preferences) {
                try { return closed ? null : preferences.read(legacy); }
                catch (Exception error) { return null; }
            }
        }
        @JavascriptInterface public boolean writePreferences(String value) {
            synchronized (preferences) {
                if (closed) return false;
                try { preferences.write(value); return true; }
                catch (Exception error) { return false; }
            }
        }
        @JavascriptInterface public void enableReviewAlerts(boolean enabled) {
            owner.runOnUiThread(() -> { if (!closed) alerts.enable(enabled); });
        }
        @JavascriptInterface public void pendingReviews(int count) {
            pendingReviewAt(count, "");
        }
        @JavascriptInterface public void pendingReviewAt(int count, String id) {
            owner.runOnUiThread(() -> { if (!closed && !suspended && activeId != null) alerts.update(count, id); });
        }
        @JavascriptInterface public void pendingReviewEvents(String encoded) {
            owner.runOnUiThread(() -> { if (!closed && !suspended && activeId != null) alerts.updateEvents(encoded); });
        }
        @JavascriptInterface public void taskStates(String encoded, boolean notify) {
            owner.runOnUiThread(() -> { if (!closed && !suspended && activeId != null) alerts.activity(encoded, notify); });
        }
        @JavascriptInterface public void taskAlert(String id, String kind) {
            if (!Address.recordId(id) || kind == null) return;
            owner.runOnUiThread(() -> { if (!closed && !suspended && activeId != null) alerts.task(id, kind); });
        }
        @JavascriptInterface public void taskAlert(String id, String kind, String eventId) {
            if (!Address.recordId(id) || kind == null) return;
            owner.runOnUiThread(() -> { if (!closed && !suspended && activeId != null) alerts.task(id, kind, eventId); });
        }
        @JavascriptInterface public void haptic() {
            if (closed) return;
            owner.runOnUiThread(() -> {
                if (!closed) view.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP);
            });
        }
        @JavascriptInterface public String takeRoute() {
            return closed || activeId == null ? null : owner.takeRoute();
        }
        @JavascriptInterface public void background(boolean enabled, boolean request) {
            owner.runOnUiThread(() -> {
                if (closed || activeId == null) return;
                monitor = enabled;
                if (!enabled) ConnectionService.stop(owner);
                else {
                    if (request && owner.visible()) alerts.enable(true);
                    resumeMonitoring();
                }
            });
        }
        @JavascriptInterface public boolean monitoring() {
            return !closed && ConnectionService.running();
        }
        @JavascriptInterface public String systemRestrictions() {
            return closed ? "{\"restricted\":true}" : ConnectionService.describeRestrictions(owner);
        }
        @JavascriptInterface public boolean openNotificationSettings() {
            if (closed) return false;
            owner.runOnUiThread(() -> {
                if (closed) return;
                try {
                    android.content.Intent intent = new android.content.Intent(android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                        .putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, owner.getPackageName());
                    owner.startActivity(intent);
                } catch (Exception ignored) {}
            });
            return true;
        }
        @JavascriptInterface public boolean openBatterySettings() {
            if (closed) return false;
            owner.runOnUiThread(() -> {
                if (closed) return;
                try {
                    android.content.Intent intent = new android.content.Intent(android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
                    owner.startActivity(intent);
                } catch (Exception ignored) {}
            });
            return true;
        }
        @JavascriptInterface public void heartbeat(long age) {
            owner.runOnUiThread(() -> { if (!closed && !suspended) ConnectionService.connected(true, age); });
        }
        @JavascriptInterface public boolean openBackgroundSettings() {
            if (closed) return false;
            owner.runOnUiThread(() -> {
                if (closed) return;
                try {
                    owner.startActivity(new android.content.Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        android.net.Uri.fromParts("package", owner.getPackageName(), null)));
                } catch (RuntimeException ignored) { openBatterySettings(); }
            });
            return true;
        }
        @JavascriptInterface public void linkState(boolean online) {
            owner.runOnUiThread(() -> { if (!closed && !suspended) ConnectionService.connected(online); });
        }
        @JavascriptInterface public String readOffline() {
            try {
                synchronized (preferences) {
                    return closed || activeId == null ? null : preferences.cache(vault, activeId);
                }
            } catch (Exception unavailable) { return null; }
        }
        @JavascriptInterface public boolean saveOffline(String value) {
            try {
                synchronized (preferences) {
                    if (closed || activeId == null) return false;
                    preferences.saveCache(vault, activeId, value);
                    return true;
                }
            } catch (Exception unavailable) { return false; }
        }
        @JavascriptInterface public void clearOffline() {
            synchronized (preferences) {
                if (!closed) preferences.clearCache();
            }
        }
        @JavascriptInterface public String opening() { return closed ? "{}" : opening; }
        // The remote host and the installed Android package can update independently.
        @JavascriptInterface public String appVersion() {
            if (closed) return "";
            try {
                String name = owner.getPackageManager().getPackageInfo(owner.getPackageName(), 0).versionName;
                return name == null ? "" : name;
            } catch (android.content.pm.PackageManager.NameNotFoundException ignored) {
                return "";
            }
        }
        @JavascriptInterface public boolean save(String serialized) {
            if (closed || suspended || serialized == null || serialized.length() > 16384) return false;
            try {
                JSONObject host = Vault.validate(new JSONObject(serialized));
                String id = host.getString("id");
                if (activeId != null && !activeId.equals(id)) return false;
                synchronized (vault) {
                    if (closed) return false;
                    vault.save(host);
                    activeId = id;
                }
                return true;
            } catch (Exception failed) { return false; }
        }
        @JavascriptInterface public boolean forget(String id) {
            if (closed || id == null || !id.equals(activeId)) return false;
            try {
                synchronized (vault) {
                    if (closed) return false;
                    vault.forget(id);
                }
                owner.runOnUiThread(() -> { if (!closed) retire(); });
                return true;
            } catch (Exception failed) { return false; }
        }
        @JavascriptInterface public String pairedHosts() {
            if (closed) return "[]";
            try {
                JSONArray out = new JSONArray();
                synchronized (vault) {
                    if (closed) return "[]";
                    for (JSONObject host : vault.hosts()) {
                        String id = host.optString("id");
                        String name = host.optString("name");
                        boolean remote = host.has("emqx");
                        if (!remote) {
                            JSONArray eps = host.optJSONArray("endpoints");
                            if (eps != null) {
                                for (int i = 0; i < eps.length(); i++) {
                                    if (Address.supportsRemote(eps.optString(i))) { remote = true; break; }
                                }
                            }
                        }
                        out.put(new JSONObject()
                            .put("id", id)
                            .put("name", name)
                            .put("supports_remote", remote)
                            .put("active", id.equals(activeId)));
                    }
                }
                return out.toString();
            } catch (Exception ignored) {
                return "[]";
            }
        }
        @JavascriptInterface public boolean switchHost(String hostId) {
            if (closed || hostId == null || !Address.id(hostId) || hostId.equals(activeId)) return false;
            owner.runOnUiThread(() -> { if (!closed) owner.switchToHost(hostId); });
            return true;
        }
        @JavascriptInterface public void home() {
            owner.runOnUiThread(() -> { if (!closed) owner.leave(); });
        }
    }
}
