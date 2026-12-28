// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
package com.mymate.ade;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Insets;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.text.InputFilter;
import android.text.InputType;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.webkit.ValueCallback;
import android.webkit.WebView;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

@SuppressWarnings("deprecation")
public final class MainActivity extends Activity {
    private static final int SCAN = 1, FILE = 2;
    private static final int INK = 0xff20222e, MUTED = 0xff656b7b, ACCENT = 0xff5c50d4, WASH = 0xffefedff;
    private FrameLayout root;
    private Vault vault;
    private Workspace workspace;
    private volatile String route;
    private boolean visible;
    private String resumeHost;
    private long lastRecovery;
    private int recoveries;
    private ValueCallback<Uri[]> fileCallback;
    private boolean fileAllowMultiple;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        WebView.setWebContentsDebuggingEnabled(false);
        vault = new Vault(this);
        root = new FrameLayout(this);
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            root.setOnApplyWindowInsetsListener((view, insets) -> {
                Insets i = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.ime() | WindowInsets.Type.displayCutout());
                view.setPadding(i.left, i.top, i.right, i.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        setContentView(root);
        try {
            JSONObject host = vault.recent();
            if (host != null) { readRoute(getIntent()); connect(host); return; }
        } catch (Exception invalid) { /* Home offers recovery for an unreadable key. */ }
        home();
    }

    private void readRoute(Intent intent) {
        try {
            byte[] bytes = intent.getByteArrayExtra(ReviewAlerts.ROUTE);
            if (bytes == null || bytes.length > 128) return;
            intent.removeExtra(ReviewAlerts.ROUTE);
            String id = vault.open("route:" + vault.recent().getString("id"), bytes);
            if (Address.recordId(id)) route = id;
        } catch (Exception ignored) { /* foreign, stale or revoked notification */ }
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        readRoute(intent);
        if (workspace != null && route != null) workspace.signal("ade-open-task");
    }

    synchronized String takeRoute() {
        String id = route;
        route = null;
        return id;
    }

    @Override protected void onStart() {
        super.onStart();
        visible = true;
        if (resumeHost != null) restoreRenderer();
        if (workspace != null) {
            workspace.resumeMonitoring();
            workspace.signal("ade-foreground");
        }
    }
    boolean visible() { return visible && !isFinishing() && !isDestroyed(); }

    private int dp(int value) { return Math.round(value * getResources().getDisplayMetrics().density); }
    private void note(String text) { Toast.makeText(this, text, Toast.LENGTH_LONG).show(); }
    private GradientDrawable fill(int color, int radius) {
        GradientDrawable background = new GradientDrawable();
        background.setColor(color);
        background.setCornerRadius(dp(radius));
        return background;
    }
    private TextView text(String value, int size, int color, boolean bold) {
        TextView label = new TextView(this);
        label.setText(value);
        label.setTextSize(size);
        label.setTextColor(color);
        label.setLineSpacing(0,1.12f);
        if (bold) label.setTypeface(Typeface.DEFAULT_BOLD);
        return label;
    }
    private LinearLayout stack(boolean row) {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(row ? LinearLayout.HORIZONTAL : LinearLayout.VERTICAL);
        if (row) box.setGravity(Gravity.CENTER_VERTICAL);
        return box;
    }
    private ImageView icon(int image) {
        ImageView view = new ImageView(this);
        view.setImageResource(image);
        return view;
    }
    private void add(LinearLayout box, View child, int margin) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1,-2);
        params.topMargin = dp(margin);
        box.addView(child,params);
    }
    private Button button(String value, boolean primary, Runnable click) {
        Button button = new Button(this);
        button.setText(value);
        button.setAllCaps(false);
        button.setTextColor(primary ? 0xffffffff : ACCENT);
        button.setBackground(fill(primary ? ACCENT : WASH,13));
        button.setPadding(dp(12),dp(10),dp(12),dp(10));
        button.setMinWidth(0);
        button.setMinimumHeight(dp(50));
        button.setTextSize(15);
        button.setStateListAnimator(null);
        button.setOnClickListener(v -> click.run());
        return button;
    }

    private void home() {
        ScrollView scroll = new ScrollView(this);
        root.removeAllViews();
        root.addView(scroll);
        LinearLayout box = stack(false);
        int width = getResources().getDisplayMetrics().widthPixels > dp(580) ? dp(560) : -1;
        scroll.addView(box,new FrameLayout.LayoutParams(width,-2,Gravity.CENTER_HORIZONTAL));
        box.setPadding(dp(22),dp(30),dp(22),dp(24));
        LinearLayout brand = stack(true);
        brand.addView(icon(R.drawable.ade),dp(34),dp(34));
        TextView title = text("My Mate  ADE",19,INK,true);
        title.setPadding(dp(11),0,0,0);
        brand.addView(title);
        add(box,brand,0);
        add(box,text("连接电脑",28,INK,true),30);
        add(box,text("在桌面端打开「手机连接」，等「已连接中继」后扫码。支持手机流量与 Wi-Fi。",15,MUTED,false),8);
        Button scan = button("  扫码配对", true, this::scan);
        scan.setCompoundDrawablesRelativeWithIntrinsicBounds(R.drawable.scanner,0,0,0);
        scan.setCompoundDrawablePadding(dp(6));
        scan.setPadding(dp(20),dp(12),dp(40),dp(12));
        add(box,scan,22);
        add(box,button("粘贴配对链接",false,this::paste),10);
        add(box,text("已配对的电脑",17,INK,true),34);
        try {
            List<JSONObject> hosts = vault.hosts();
            if (hosts.isEmpty()) {
                LinearLayout empty = stack(true);
                empty.setPadding(dp(15),dp(19),dp(15),dp(19));
                empty.setBackground(fill(0xffffffff,16));
                empty.addView(icon(R.drawable.computer),dp(24),dp(24));
                TextView detail = text("配对成功后，可从这里再次连接电脑。",14,MUTED,false);
                detail.setPadding(dp(12),0,0,0);
                empty.addView(detail);
                add(box,empty,14);
            }
            for (JSONObject host : hosts) add(box,computer(host),12);
            add(box,text("连接凭据通过 Android 密钥库加密。请保持电脑唤醒并开启手机连接。",12,MUTED,false),18);
        } catch (Exception invalid) {
            add(box,text("无法解锁已保存的连接。你可以清除本机配对记录后重新扫码。",14,MUTED,false),12);
            add(box,button("清除本机配对记录",false,()->new AlertDialog.Builder(this)
                .setTitle("清除所有已保存的连接？").setMessage("仅删除手机上的连接凭据。请在桌面端同时撤销旧设备。")
                .setNegativeButton("取消",null).setPositiveButton("清除",(dialog,which)->{
                    try { vault.clear(); home(); } catch (Exception error) { note("清除失败，请稍后重试。"); }
                }).show()),10);
        }
    }

    private static boolean supportsRemote(JSONObject host) {
        if (host.has("emqx")) return true;
        JSONArray routes = host.optJSONArray("endpoints");
        if (routes != null) for (int i = 0; i < routes.length(); i++)
            if (Address.supportsRemote(routes.optString(i))) return true;
        return false;
    }

    private View computer(JSONObject host) {
        String name = host.optString("name"), id = host.optString("id");
        LinearLayout card = stack(true);
        card.setPadding(dp(14),dp(14),dp(8),dp(14));
        card.setBackground(fill(0xffffffff,16));
        LinearLayout open = stack(true);
        open.addView(icon(R.drawable.computer),dp(25),dp(25));
        LinearLayout labels = stack(false);
        labels.setPadding(dp(12),0,dp(8),0);
        TextView title = text(name,16,INK,true);
        title.setSingleLine(true);
        title.setEllipsize(TextUtils.TruncateAt.END);
        labels.addView(title);
        add(labels,text((supportsRemote(host) ? "支持跨网" : "仅限局域网或 USB") + "  ·  点击连接",12,MUTED,false),3);
        open.addView(labels,new LinearLayout.LayoutParams(0,-2,1));
        open.setOnClickListener(v -> connect(host));
        open.setFocusable(true);
        open.setMinimumHeight(dp(50));
        card.addView(open,new LinearLayout.LayoutParams(0,-2,1));
        Button forget = button("移除", false, () -> new AlertDialog.Builder(this)
            .setTitle("移除「" + name + "」？")
            .setMessage("手机将忘记这台电脑。若要撤销访问权限，请在电脑端移除此设备。")
            .setNegativeButton("取消",null).setPositiveButton("移除",(dialog,which)->{
                try { vault.forget(id); home(); } catch (Exception failed) { note("无法移除本机连接。"); }
            }).show());
        forget.setBackgroundColor(0x00000000);
        forget.setContentDescription("移除 " + name);
        card.addView(forget);
        return card;
    }

    private void connect(JSONObject host) {
        try { open(new JSONObject().put("host",host).toString(),host.getString("id")); }
        catch (Exception invalid) { note("无法打开连接，请检查 Android 系统 WebView 或重新配对。"); }
    }
    private void open(String payload, String id) {
        if (workspace != null) return;
        workspace = new Workspace(this,vault,payload,id);
        root.removeAllViews();
        root.addView(workspace.view);
        workspace.start();
    }
    private void invite(String raw) {
        try {
            String link = raw.trim();
            JSONObject target = Vault.invitation(link);
            String payload = new JSONObject().put("invite", link).toString();
            String route = supportsRemote(target) ? "此码支持跨网，可使用手机流量或 Wi-Fi。"
                : "此码仅限局域网或 USB。使用手机流量时，请在桌面切换到「扫码远程」并重新扫码。";
            new AlertDialog.Builder(this).setTitle("连接「" + target.getString("name") + "」？")
                .setMessage(route + "\n\n请确认二维码或链接来自你的电脑。连接后，这台手机可以查看会话、发起任务并审批操作。")
                .setNegativeButton("取消",null)
                .setPositiveButton("连接",(dialog,which) -> open(payload,null)).show();
        } catch (Exception error) { note("配对链接格式不正确，请从 My Mate ADE 桌面端重新获取。"); }
    }

    private void paste() {
        EditText input = new EditText(this);
        input.setHint("mymate://pair#…");
        input.setSingleLine(true);
        input.setSaveEnabled(false);
        input.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        input.setFilters(new InputFilter[]{new InputFilter.LengthFilter(8193)});
        LinearLayout panel = stack(false);
        panel.setPadding(dp(23),dp(8),dp(23),0);
        panel.addView(input);
        AlertDialog dialog = new AlertDialog.Builder(this).setTitle("粘贴配对链接").setView(panel)
            .setNegativeButton("取消",null).setNeutralButton("粘贴",null).setPositiveButton("继续",null).create();
        dialog.setOnShowListener(ignored -> {
            input.requestFocus();
            dialog.getButton(AlertDialog.BUTTON_NEUTRAL).setOnClickListener(v -> {
                ClipboardManager clipboard = getSystemService(ClipboardManager.class);
                ClipData clip = clipboard == null ? null : clipboard.getPrimaryClip();
                CharSequence text = clip == null || clip.getItemCount() == 0 ? null : clip.getItemAt(0).getText();
                if (text == null || text.length() > 8192) { input.setError("请先复制电脑端的配对链接"); return; }
                input.setText(text.toString().trim());
                input.setSelection(input.length());
            });
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v->{
                String value = input.getText().toString().trim();
                try { Vault.invitation(value); }
                catch (Exception invalid) { input.setError("请粘贴完整的 My Mate ADE 配对链接"); return; }
                input.getText().clear();
                dialog.dismiss();
                invite(value);
            });
        });
        dialog.show();
    }
    private void scan() {
        if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED)
            startActivityForResult(new Intent(this, ScanActivity.class), SCAN);
        else requestPermissions(new String[]{Manifest.permission.CAMERA},SCAN);
    }
    @Override public void onRequestPermissionsResult(int request, String[] permissions, int[] grants) {
        super.onRequestPermissionsResult(request,permissions,grants);
        if (request == ReviewAlerts.REQUEST && workspace != null) {
            if (grants.length > 0 && grants[0] == PackageManager.PERMISSION_GRANTED) {
                workspace.alerts.refresh();
                workspace.resumeMonitoring();
            } else note("未允许系统通知。后台连接无法开启，仍可在会话列表查看任务。");
        }
        if (request == SCAN) {
            if (grants.length > 0 && grants[0] == PackageManager.PERMISSION_GRANTED) scan();
            else note("未获得相机权限。可粘贴配对链接，或在系统设置中允许使用相机。");
        }
    }
    void pickFile(ValueCallback<Uri[]> callback, boolean allowMultiple) {
        if (fileCallback != null) fileCallback.onReceiveValue(null);
        fileCallback = callback;
        fileAllowMultiple = allowMultiple;
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            .setType("*/*");
        if (allowMultiple) intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        try { startActivityForResult(intent, FILE); }
        catch (ActivityNotFoundException failed) {
            fileCallback = null;
            fileAllowMultiple = false;
            callback.onReceiveValue(null);
            note("设备上没有可用的文件选择器。");
        }
    }
    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request,result,data);
        if (request == SCAN) {
            if (result == RESULT_OK && data != null) invite(data.getStringExtra("invite"));
            else if (result == RESULT_FIRST_USER) note("相机不可用，请尝试粘贴配对链接。");
        } else if (request == FILE && fileCallback != null) {
            ValueCallback<Uri[]> callback = fileCallback;
            boolean allowMultiple = fileAllowMultiple;
            fileCallback = null;
            fileAllowMultiple = false;
            Uri[] picked = null;
            if (result == RESULT_OK && data != null) {
                List<String> candidates = new ArrayList<>();
                Map<String, Uri> byText = new HashMap<>();
                ClipData clip = data.getClipData();
                if (clip != null) {
                    int count = clip.getItemCount();
                    for (int i = 0; i < count; i++) {
                        ClipData.Item item = clip.getItemAt(i);
                        Uri uri = item != null ? item.getUri() : null;
                        if (uri != null && "content".equals(uri.getScheme())) {
                            String text = uri.toString();
                            candidates.add(text);
                            byText.putIfAbsent(text, uri);
                        }
                    }
                }
                Uri single = data.getData();
                if (single != null && "content".equals(single.getScheme())) {
                    String text = single.toString();
                    candidates.add(text);
                    byText.putIfAbsent(text, single);
                }
                List<String> accepted = Address.pickedContentUris(candidates, allowMultiple);
                if (!accepted.isEmpty()) {
                    picked = new Uri[accepted.size()];
                    for (int i = 0; i < accepted.size(); i++) picked[i] = byText.get(accepted.get(i));
                }
            }
            callback.onReceiveValue(picked);
        }
    }

    private void disconnect() {
        if (fileCallback != null) { fileCallback.onReceiveValue(null); fileCallback = null; }
        fileAllowMultiple = false;
        if (workspace != null) {
            root.removeView(workspace.view);
            workspace.close();
            workspace = null;
        }
    }
    void switchToHost(String hostId) {
        if (!Address.id(hostId)) return;
        try {
            JSONObject target = null;
            for (JSONObject host : vault.hosts()) {
                if (hostId.equals(host.optString("id"))) { target = host; break; }
            }
            if (target == null) { note("未找到目标主机，请返回列表重新配对。"); return; }
            route = null;
            vault.save(target);
            disconnect();
            connect(target);
        } catch (Exception failed) {
            note("切换电脑失败，请重试。");
        }
    }
    void leave() {
        resumeHost = null;
        route = null;
        if (workspace != null) workspace.retire();
        disconnect();
        try { vault.home(); } catch (Exception ignored) { note("无法更新自动连接设置。"); }
        home();
    }
    void recoverRenderer(Workspace failed, String host) {
        if (workspace != failed) return;
        disconnect();
        long now = android.os.SystemClock.elapsedRealtime();
        if (now - lastRecovery > 60000) recoveries = 0;
        lastRecovery = now;
        if (host == null || ++recoveries > 2) {
            resumeHost = null;
            home();
            note("工作台暂时无法恢复，请点选电脑重新连接。");
            return;
        }
        resumeHost = host;
        // A hidden Activity must not immediately recreate a discarded renderer.
        if (visible()) root.postDelayed(this::restoreRenderer, 600);
    }
    private void restoreRenderer() {
        if (!visible() || workspace != null || resumeHost == null) return;
        String expected = resumeHost;
        resumeHost = null;
        try {
            JSONObject host = vault.recent();
            if (host != null && expected.equals(host.getString("id"))) {
                connect(host);
                if (workspace != null) return;
            }
        } catch (Exception ignored) {}
        route = null;
        home();
    }
    void lostPage() { disconnect(); route = null; home(); note("工作台已关闭，点选电脑即可重新连接。"); }
    @Override public void onBackPressed() {
        if (workspace == null) { super.onBackPressed(); return; }
        Workspace current = workspace;
        current.view.evaluateJavascript("!!(window.adeBack && window.adeBack())", result -> {
            if (workspace == current && !isFinishing() && !isDestroyed() && !"true".equals(result)) confirmLeave();
        });
    }
    private void confirmLeave() {
        new AlertDialog.Builder(this).setTitle("返回电脑列表？").setMessage("正在执行的任务会留在电脑上继续运行。未发送的草稿将丢失。")
            .setNegativeButton("取消",null).setPositiveButton("断开连接",(dialog,which)->leave()).show();
    }
    @Override protected void onStop() {
        if (workspace != null) workspace.signal("ade-background");
        visible = false;
        super.onStop();
    }
    @Override protected void onDestroy() {
        disconnect();
        super.onDestroy();
    }
}
