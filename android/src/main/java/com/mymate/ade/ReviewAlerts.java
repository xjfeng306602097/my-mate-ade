// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
package com.mymate.ade;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import java.util.function.Supplier;
import org.json.JSONArray;

// No message bodies, project names or approval actions on the lock screen.
// The activity is exported so it only follows encrypted, host-bound routes.
final class ReviewAlerts {
    static final int REQUEST = 31;
    static final String ROUTE = "com.mymate.ade.ROUTE";
    static final String CHANNEL = "collaboration-review";
    private static final int TASK = 34;
    private final Context owner;
    private final Vault vault;
    private final NotificationManager manager;
    private final Supplier<String> activeHost;
    private int count;
    private String target = "", snapshot;

    ReviewAlerts(Context owner, Vault vault, Supplier<String> activeHost) {
        this.owner = owner;
        this.vault = vault;
        this.activeHost = activeHost;
        manager = owner.getSystemService(NotificationManager.class);
    }

    private String host() throws Exception {
        String host = activeHost.get();
        if (host == null || !host.equals(vault.recent().getString("id"))) throw new IllegalStateException();
        return host;
    }

    void enable(boolean enabled) {
        if (!enabled) { clear(); return; }
        if (Build.VERSION.SDK_INT >= 33 &&
            owner.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            if (owner instanceof MainActivity)
                ((MainActivity)owner).requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQUEST);
        } else refresh();
    }

    void update(int value, String id) {
        snapshot = null;
        count = Math.max(0, value);
        target = id;
        refresh();
    }

    void clear() {
        update(0, "");
        if (manager != null) {
            manager.cancel(TASK);
            for (android.service.notification.StatusBarNotification n : manager.getActiveNotifications())
                if (n.getId() >= 1024 && CHANNEL.equals(n.getNotification().getChannelId())) manager.cancel(n.getId());
        }
        try {
            String host = host();
            AlertReceipts receipts = vault.receipts(host);
            receipts.resetActivity();
            vault.saveReceipts(host, receipts);
        } catch (Exception ignored) { /* device may already be unpaired */ }
    }

    void refresh() {
        if (manager == null) return;
        if (snapshot != null) { updateEvents(snapshot); return; }
        if (count == 0) { manager.cancel(REQUEST); return; }
        show(REQUEST, target, "等待审核", "有 " + count + " 个协作任务待审核，点按查看。", false);
    }

    // Activity and service callbacks both run on the main looper. A second
    // renderer always sees the first one's persisted receipt before posting.
    void updateEvents(String encoded) {
        if (encoded == null || encoded.length() > 262144 || manager == null) return;
        snapshot = encoded;
        try {
            String host = host();
            JSONArray pending = new JSONArray(encoded);
            int size = pending.length();
            String[] events = new String[size];
            for (int i = 0; i < size; i++) {
                JSONArray item = pending.getJSONArray(i);
                String id = item.getString(0);
                long openedRevision = item.getLong(1);
                if (!Address.recordId(id) || openedRevision < 0) return;
                events[i] = AlertReceipts.reviewKey(id, openedRevision);
            }
            AlertReceipts receipts = vault.receipts(host);
            int next = receipts.update(events);
            if (next == AlertReceipts.UNCHANGED) return;
            if (size == 0) manager.cancel(REQUEST);
            else {
                boolean silent = next == AlertReceipts.RESOLVED;
                boolean visible = false;
                if (silent) {
                    for (android.service.notification.StatusBarNotification n : manager.getActiveNotifications())
                        if (n.getId() == REQUEST) visible = true;
                }
                String id = pending.getJSONArray(silent ? 0 : next).getString(0);
                if ((!silent || visible) && !show(REQUEST, id, "等待审核",
                    "有 " + size + " 个协作任务待审核，点按查看。", silent)) return;
            }
            vault.saveReceipts(host, receipts);
        } catch (Exception ignored) { /* Ignore malformed or retired-host snapshots. */ }
    }

    void task(String id, String kind) {
        task(id, kind, null);
    }

    // Keep pending intents independent. Completion of a second task must not
    // replace the first notification's route with an unrelated session.
    private static int taskCode(String host, String id) {
        return 1024 + (AlertReceipts.digest(host + ":" + id).hashCode() & 0x3fffffff);
    }

    void activity(String encoded, boolean notify) {
        if (encoded == null || encoded.length() > 65536 || manager == null) return;
        try {
            String host = host();
            JSONArray rows = new JSONArray(encoded);
            if (rows.length() > 512) return;
            AlertReceipts receipts = vault.receipts(host);
            String before = receipts.encode();
            for (int i = 0; i < rows.length(); i++) {
                JSONArray row = rows.getJSONArray(i);
                String id = row.getString(0);
                if (!Address.recordId(id)) return;
                int state = row.getInt(2);
                if (receipts.observe(id, row.getLong(1), state) && notify &&
                    !show(taskCode(host, id), id, "任务完成", "点按回到对应会话或工作流。", false)) return;
            }
            if (!before.equals(receipts.encode())) vault.saveReceipts(host, receipts);
        } catch (Exception ignored) { /* no unverified or cross-host routes */ }
    }

    void task(String id, String kind, String eventId) {
        String title;
        switch (kind) {
            case "complete": title = "任务完成"; break;
            case "approval": title = "等待授权"; break;
            case "review": title = "待确认交付"; break;
            case "failed": title = "任务需要处理"; break;
            case "resume": title = "任务已暂停，请核对后继续"; break;
            default: return;
        }
        try {
            String host = host();
            AlertReceipts receipts = vault.receipts(host);
            if (eventId != null && (eventId.length() > 128 || !eventId.startsWith(id + ":")
                    || !eventId.endsWith(":" + kind) || !receipts.accept(eventId))) return;
            if (show(taskCode(host, id), id, title, "点按回到对应会话或工作流。", false) && eventId != null)
                vault.saveReceipts(host, receipts);
        } catch (Exception ignored) { /* Pairing may be withdrawn while queued. */ }
    }

    private boolean show(int code, String id, String title, String detail, boolean silent) {
        if (manager == null || !manager.areNotificationsEnabled()) return false;
        try {
            NotificationChannel channel = new NotificationChannel(CHANNEL, "任务与协作审核", NotificationManager.IMPORTANCE_DEFAULT);
            manager.createNotificationChannel(channel);
            if (manager.getNotificationChannel(CHANNEL).getImportance() == NotificationManager.IMPORTANCE_NONE) return false;
            Intent open = new Intent(owner, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            if (Address.recordId(id)) {
                open.putExtra(ROUTE, vault.seal("route:" + host(), id));
            }
            PendingIntent click = PendingIntent.getActivity(owner, code, open,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            manager.notify(code, new Notification.Builder(owner, CHANNEL)
                .setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentTitle("My Mate ADE · " + title)
                .setContentText(detail)
                .setOnlyAlertOnce(silent)
                .setContentIntent(click).setAutoCancel(true)
                .setVisibility(Notification.VISIBILITY_PRIVATE).build());
            return true;
        } catch (Exception ignored) {
            // Permission or pairing may be withdrawn while the session is open.
            return false;
        }
    }
}
