// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
package com.mymate.ade;

import android.annotation.SuppressLint;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;
import org.json.JSONObject;
import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.lang.ref.WeakReference;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * Prefer the workbench's encrypted connection. A hidden WebView can stop
 * processing messages long before its Activity is destroyed. In that case
 * delegate to the read-only monitor until the workbench returns.
 */
public final class ConnectionService extends Service {
    private static final String CHANNEL = "phone-continuity";
    private static final int SERVICE_ID = 32;
    private static final String STOP = "com.mymate.ade.STOP_MONITOR";
    private static final List<String> MODULES = Arrays.asList("mobile-monitor.js", "mobile-continuity.js", "limits.js",
        "remote.js", "protocol.js", "emqx.js", "emqx-frames.js", "vendor/mqtt.js");
    private static final String PAGE = "<!doctype html><meta charset=utf-8>" +
        "<script type=module src='/mobile-monitor.js'></script>";
    private static final String POLICY = "default-src 'none'; script-src 'self'; connect-src ws: wss:; " +
        "base-uri 'none'; frame-src 'none'; form-action 'none'";
    private static volatile ConnectionService current;
    private static WeakReference<Workspace> attached = new WeakReference<>(null);
    private final Handler handler = new Handler(Looper.getMainLooper());
    private volatile WebView monitor;
    private ConnectivityManager connectivity;
    private ConnectivityManager.NetworkCallback networkCallback;

    private final BackgroundHealth health = new BackgroundHealth();
    private volatile boolean online;
    private long lastReply;
    private static final long PULSE_MS = 15000, STALE_MS = 40000;
    private final Runnable notifyNetworkChange = () -> {
        if (current != ConnectionService.this) return;
        Workspace page = attached.get();
        if (page != null && !page.suspended()) page.signal("ade-network-change");
        else if (monitor != null) monitor.evaluateJavascript("window.dispatchEvent(new Event('ade-network-change'))", null);
        else ensureMonitor();
    };

    static void attach(Workspace workspace) {
        attached = new WeakReference<>(workspace);
        if (current != null) {
            current.release();
            current.lastReply = SystemClock.elapsedRealtime();
            current.health.resetReply();
            connected(false);
        }
    }
    static void detach(Workspace workspace) {
        if (attached.get() != workspace) return;
        attached.clear();
        if (current != null) current.handler.postDelayed(current::ensureMonitor, 700);
    }
    static boolean running() { return current != null; }
    static boolean watchesNetwork() {
        ConnectionService service = current;
        return service != null && service.networkCallback != null;
    }

    static String describeRestrictions(Context context) {
        try {
            NotificationManager nm = context.getSystemService(NotificationManager.class);
            android.os.PowerManager pm = context.getSystemService(android.os.PowerManager.class);
            boolean notifications = nm != null && nm.areNotificationsEnabled();
            boolean batteryExempt = pm != null && pm.isIgnoringBatteryOptimizations(context.getPackageName());
            android.app.ActivityManager am = context.getSystemService(android.app.ActivityManager.class);
            boolean limited = android.os.Build.VERSION.SDK_INT >= 28 && am != null && am.isBackgroundRestricted();
            NotificationChannel tasks = nm == null ? null : nm.getNotificationChannel(ReviewAlerts.CHANNEL);
            NotificationChannel service = nm == null ? null : nm.getNotificationChannel(CHANNEL);
            boolean taskChannel = tasks == null || tasks.getImportance() != NotificationManager.IMPORTANCE_NONE;
            boolean serviceChannel = service == null || service.getImportance() != NotificationManager.IMPORTANCE_NONE;
            ConnectionService instance = current;
            long now = SystemClock.elapsedRealtime();
            long age = instance == null ? -1 : instance.health.age(now);
            long gap = instance == null ? 0 : instance.health.recentGap(now);
            return new JSONObject()
                .put("notifications_enabled", notifications)
                .put("task_channel_enabled", taskChannel)
                .put("service_channel_enabled", serviceChannel)
                .put("background_restricted", limited)
                .put("power_save", pm != null && pm.isPowerSaveMode())
                .put("rom_family", BackgroundHealth.family(android.os.Build.MANUFACTURER, android.os.Build.BRAND))
                .put("heartbeat_age_ms", age)
                .put("recent_gap_ms", gap)
                .put("service_running", instance != null)
                .put("connected", instance != null && instance.online && age >= 0 && age < STALE_MS)
                .put("battery_exempt", batteryExempt)
                .put("restricted", !notifications || !taskChannel || !serviceChannel || !batteryExempt || limited || gap > 0)
                .toString();
        } catch (Exception ignored) {
            return "{\"restricted\":true}";
        }
    }

    static void start(Context context) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (current != null || manager == null || !manager.areNotificationsEnabled()) return;
        try { context.startForegroundService(new Intent(context, ConnectionService.class)); }
        catch (RuntimeException denied) {
            Toast.makeText(context, "未能开启后台连接，请检查系统通知和后台运行权限。", Toast.LENGTH_LONG).show();
        }
    }
    static void stop(Context context) {
        context.stopService(new Intent(context, ConnectionService.class));
    }
    @Override public IBinder onBind(Intent intent) { return null; }

    private Notification status() {
        PendingIntent open = PendingIntent.getActivity(this, SERVICE_ID,
            new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE);
        PendingIntent stop = PendingIntent.getService(this, SERVICE_ID,
            new Intent(this, ConnectionService.class).setAction(STOP), PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Builder(this, CHANNEL).setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle("My Mate ADE · 后台连接")
            .setContentText(online ? "正在接收电脑上的任务消息" : "正在重新连接电脑")
            .setContentIntent(open).setVisibility(Notification.VISIBILITY_PRIVATE)
            .setOnlyAlertOnce(true).setOngoing(true)
            .addAction(new Notification.Action.Builder(null, "关闭后台连接", stop).build()).build();
    }
    static void connected(boolean active) { connected(active, 0); }
    static void connected(boolean active, long age) {
        ConnectionService service = current;
        if (service == null) return;
        if (active) {
            long now = SystemClock.elapsedRealtime();
            if (age < 0 || age > 30_000 || age > now) return;
            service.health.reply(now, age);
            service.lastReply = now - service.health.age(now);
        }
        if (service.online == active) return;
        service.online = active;
        try { service.getSystemService(NotificationManager.class).notify(SERVICE_ID, service.status()); }
        catch (SecurityException denied) { service.stopSelf(); }
    }
    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && STOP.equals(intent.getAction())) {
            try (DevicePreferences db = new DevicePreferences(this)) {
                db.write(new JSONObject(db.read("{}")).put("mobileBackground", false).toString());
            } catch (Exception ignored) {}
            Workspace page = attached.get();
            if (page != null) page.stopMonitoring();
            stopSelf();
            return START_NOT_STICKY;
        }
        // Android can recreate a sticky foreground service with a null
        // intent. Only an explicit opt-in and a current grant can reopen it.
        NotificationManager manager = getSystemService(NotificationManager.class);
        try (DevicePreferences db = new DevicePreferences(this)) {
            if (manager == null || !manager.areNotificationsEnabled() ||
                !new JSONObject(db.read("{}")).optBoolean("mobileBackground") ||
                new Vault(this).recent() == null) {
                stopSelf();
                return START_NOT_STICKY;
            }
        } catch (Exception unavailable) { stopSelf(); return START_NOT_STICKY; }
        manager.createNotificationChannel(new NotificationChannel(CHANNEL, "后台连接", NotificationManager.IMPORTANCE_LOW));
        try {
            lastReply = SystemClock.elapsedRealtime();
            online = false;
            startForeground(SERVICE_ID, status());
        } catch (RuntimeException denied) { stopSelf(); return START_NOT_STICKY; }
        current = this;
        registerNetworkWatch();
        handler.removeCallbacks(pulse);
        pulse.run();
        return START_STICKY;
    }
    private void registerNetworkWatch() {
        if (networkCallback != null) return;
        try {
            connectivity = getSystemService(ConnectivityManager.class);
            if (connectivity == null) return;
            NetworkTransition path = new NetworkTransition();
            ConnectivityManager.NetworkCallback cb = new ConnectivityManager.NetworkCallback() {
                @Override public void onAvailable(Network network) {
                    if (path.available(network.getNetworkHandle())) scheduleNetworkWake();
                }
                @Override public void onLost(Network network) {
                    if (path.lost(network.getNetworkHandle())) scheduleNetworkWake();
                }
                @Override public void onCapabilitiesChanged(Network network, NetworkCapabilities caps) {
                    int mask = (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ? 1 : 0) |
                        (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) ? 2 : 0) |
                        (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) ? 4 : 0) |
                        (caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) ? 8 : 0) |
                        (caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) ? 16 : 0);
                    if (path.changed(network.getNetworkHandle(), mask)) scheduleNetworkWake();
                }
            };
            connectivity.registerDefaultNetworkCallback(cb);
            networkCallback = cb;
        } catch (Exception ignored) {
            networkCallback = null;
        }
    }
    private void scheduleNetworkWake() {
        handler.removeCallbacks(notifyNetworkChange);
        handler.postDelayed(notifyNetworkChange, 350);
    }
    private void unregisterNetworkWatch() {
        if (connectivity != null && networkCallback != null) {
            try { connectivity.unregisterNetworkCallback(networkCallback); } catch (Exception ignored) {}
        }
        networkCallback = null;
    }
    private final Runnable pulse = new Runnable() {
        @Override public void run() {
            if (current != ConnectionService.this) return;
            if (!getSystemService(NotificationManager.class).areNotificationsEnabled()) { stopSelf(); return; }
            Workspace page = attached.get();
            long now = SystemClock.elapsedRealtime();
            boolean delayed = health.pulse(now);
            if (now - lastReply >= STALE_MS) {
                if (delayed) scheduleNetworkWake();
                connected(false);
                if (page != null && !page.suspended()) {
                    if (page.suspendIfHidden()) lastReply = now;
                } else if (monitor != null) {
                    // Android may suspend this renderer as well. Rebuild it
                    // without needing a JS timer or an Activity restart.
                    release();
                }
            }
            if (page != null && !page.suspended()) page.signal("ade-monitor");
            else if (monitor != null) monitor.evaluateJavascript("window.dispatchEvent(new Event('ade-monitor'))", null);
            else ensureMonitor();
            handler.postDelayed(this, PULSE_MS);
        }
    };

    private void release() {
        WebView old = monitor;
        monitor = null;
        if (old != null) {
            old.removeJavascriptInterface("AdeMonitor");
            old.destroy();
        }
    }
    @Override public void onDestroy() {
        if (current == this) current = null;
        unregisterNetworkWatch();
        handler.removeCallbacksAndMessages(null);
        release();
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }

    @SuppressLint({"SetJavaScriptEnabled", "JavascriptInterface"})
    private void ensureMonitor() {
        Workspace page = attached.get();
        if (current != this || (page != null && !page.suspended()) || monitor != null) return;
        try (DevicePreferences db = new DevicePreferences(this)) {
            Vault vault = new Vault(this);
            JSONObject host = vault.recent();
            JSONObject prefs = new JSONObject(db.read("{}"));
            if (host == null || !prefs.optBoolean("mobileBackground")) { stopSelf(); return; }
            WebView web = new WebView(getApplicationContext());
            monitor = web;
            lastReply = SystemClock.elapsedRealtime();
            WebSettings settings = web.getSettings();
            settings.setJavaScriptEnabled(true);
            settings.setAllowFileAccess(false);
            settings.setAllowContentAccess(false);
            settings.setGeolocationEnabled(false);
            settings.setDomStorageEnabled(false);
            settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
            settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
            web.setWebViewClient(new WebViewClient() {
                @Override public boolean shouldOverrideUrlLoading(WebView parent, WebResourceRequest request) { return true; }
                @Override public WebResourceResponse shouldInterceptRequest(WebView parent, WebResourceRequest request) {
                    String name = Address.asset(request.getUrl().toString());
                    boolean main = request.isForMainFrame();
                    if (monitor == web && "GET".equals(request.getMethod()) &&
                        (main ? "index.html".equals(name) : MODULES.contains(name))) {
                        try {
                            Map<String,String> headers = new HashMap<>();
                            headers.put("Cache-Control", "no-store");
                            headers.put("Content-Security-Policy", POLICY);
                            InputStream input = main ? new ByteArrayInputStream(PAGE.getBytes(StandardCharsets.UTF_8)) :
                                getAssets().open("web/" + name);
                            return new WebResourceResponse(main ? "text/html" : "text/javascript", "UTF-8", 200, "OK", headers, input);
                        } catch (Exception missing) { /* fail closed */ }
                    }
                    return new WebResourceResponse("text/plain", "UTF-8", 403, "Blocked", new HashMap<>(), new ByteArrayInputStream(new byte[0]));
                }
                @Override public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
                    if (monitor == web) {
                        release();
                        connected(false);
                        handler.postDelayed(ConnectionService.this::ensureMonitor, 2500);
                    }
                    return true;
                }
            });
            String opening = new JSONObject().put("host",host).put("attention",prefs.optBoolean("attention",true))
                .put("finished",prefs.optBoolean("finished")).put("reviewAlerts",prefs.optBoolean("reviewAlerts")).toString();
            String id = host.getString("id");
            ReviewAlerts alerts = new ReviewAlerts(this, vault, () -> id);
            web.addJavascriptInterface(new Object() {
                @JavascriptInterface public String opening() { return monitor == web ? opening : "{}"; }
                @JavascriptInterface public boolean save(String encoded) {
                    if (monitor != web || encoded == null || encoded.length() > 16384) return false;
                    try {
                        JSONObject target = Vault.validate(new JSONObject(encoded));
                        if (!id.equals(target.getString("id"))) return false;
                        if (monitor != web) return false;
                        vault.save(target);
                        return true;
                    } catch (Exception error) { return false; }
                }
                @JavascriptInterface public void forget(String revoked) {
                    if (!id.equals(revoked)) return;
                    handler.post(() -> {
                        if (monitor != web) return;
                        try (DevicePreferences preferences = new DevicePreferences(ConnectionService.this)) {
                            preferences.clearCache();
                            vault.forget(revoked);
                        } catch (Exception ignored) {}
                        alerts.clear();
                        stopSelf();
                    });
                }
                @JavascriptInterface public void heartbeat(long age) {
                    handler.post(() -> { if (monitor == web) connected(true, age); });
                }
                @JavascriptInterface public void linkState(boolean active) {
                    handler.post(() -> { if (monitor == web) connected(active); });
                }
                @JavascriptInterface public void denied() {
                    if (monitor == web) {
                        try (DevicePreferences preferences = new DevicePreferences(ConnectionService.this)) {
                            preferences.clearCache();
                        }
                        alerts.clear();
                    }
                }
                @JavascriptInterface public void taskStates(String encoded, boolean notify) {
                    handler.post(() -> { if (monitor == web) alerts.activity(encoded, notify); });
                }
                @JavascriptInterface public void taskAlert(String target, String kind) {
                    taskAlert(target, kind, null);
                }
                @JavascriptInterface public void taskAlert(String target, String kind, String eventId) {
                    if (!Address.recordId(target) || kind == null) return;
                    handler.post(() -> { if (monitor == web) alerts.task(target, kind, eventId); });
                }
                @JavascriptInterface public String systemRestrictions() {
                    return describeRestrictions(ConnectionService.this);
                }
                @JavascriptInterface public void pendingReviewAt(int count, String target) {
                    handler.post(() -> { if (monitor == web) alerts.update(count,target); });
                }
                @JavascriptInterface public void pendingReviewEvents(String encoded) {
                    handler.post(() -> { if (monitor == web) alerts.updateEvents(encoded); });
                }
            }, "AdeMonitor");
            connected(false);
            web.loadUrl("http://127.0.0.1/");
        } catch (Exception unavailable) { stopSelf(); }
    }
}
