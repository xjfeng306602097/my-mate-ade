package com.mymate.ade;

import android.app.Notification;
import android.app.NotificationManager;
import android.content.Context;
import android.os.Build;
import android.os.SystemClock;
import android.service.notification.StatusBarNotification;

// The test package has no exported Activity, permission or network access.
// Production ReviewAlerts uses this non-launchable target only to obtain a
// PendingIntent. Neither clicking a notification nor opening a route is tested.
final class MainActivity extends android.app.Activity { }

final class NotificationProbe {
    private static final String TASK = "aaaabbbb-aaaa-bbbb-cccc-123456789abc";
    private static final String PACKAGE = "com.mymate.ade.p0probe";
    private final Context context;
    private final NotificationManager manager;
    private final Vault vault;
    private final String host;

    NotificationProbe(Context context, Vault vault, String host) {
        if (!PACKAGE.equals(context.getPackageName())) throw new AssertionError("wrong package");
        this.context = context;
        this.manager = context.getSystemService(NotificationManager.class);
        this.vault = vault;
        this.host = host;
    }

    private static void check(boolean ok, String reason) {
        if (!ok) throw new AssertionError(reason);
    }

    private ReviewAlerts alerts() {
        return new ReviewAlerts(context, new Vault(context), () -> host);
    }

    private String snapshot(int revision, int state) {
        return "[[\"" + TASK + "\"," + revision + (state < 0 ? "" : "," + state) + "]]";
    }

    private void expectSingle(boolean review) {
        long until = SystemClock.elapsedRealtime() + 10000;
        StatusBarNotification[] rows;
        while ((rows = manager.getActiveNotifications()).length == 0 && SystemClock.elapsedRealtime() < until)
            SystemClock.sleep(100);
        check(rows.length == 1 && PACKAGE.equals(rows[0].getPackageName()), "missing or extra notification");
        check(review ? rows[0].getId() == ReviewAlerts.REQUEST : rows[0].getId() >= 1024, "unexpected notification id");
        Notification n = rows[0].getNotification();
        String title = String.valueOf(n.extras.getCharSequence(Notification.EXTRA_TITLE));
        String text = String.valueOf(n.extras.getCharSequence(Notification.EXTRA_TEXT));
        check(n.visibility == Notification.VISIBILITY_PRIVATE && n.contentIntent != null, "privacy or route missing");
        check(title.contains(review ? "等待审核" : "任务完成"), "unexpected notification kind");
        check(!text.contains(TASK) && !title.contains(TASK) && !text.contains(host) && !title.contains(host),
            "raw identity visible in notification");
    }

    private void expectNone(boolean afterCancel) {
        if (afterCancel) {
            long until = SystemClock.elapsedRealtime() + 10000;
            while (manager.getActiveNotifications().length != 0 && SystemClock.elapsedRealtime() < until)
                SystemClock.sleep(100);
        } else SystemClock.sleep(600);
        check(manager.getActiveNotifications().length == 0, "duplicate or unresolved notification");
    }

    String run(boolean resume) throws Exception {
        check(Build.VERSION.SDK_INT < 33 && manager != null && manager.areNotificationsEnabled(),
            "use an isolated API 26-32 emulator with notifications enabled");
        check(host.equals(vault.recent().getString("id")), "wrong host");
        manager.cancelAll();
        expectNone(true);
        try {
            if (!resume) {
                alerts().updateEvents(snapshot(17, -1));
                expectSingle(true);
                manager.cancel(ReviewAlerts.REQUEST);
                expectNone(true);
                alerts().updateEvents(snapshot(17, -1));
                expectNone(false);
                alerts().activity(snapshot(18, 1), true);
                check(!vault.receipts(host).accept(AlertReceipts.reviewKey(TASK, 17)), "no saved receipt");
                return "PASS Android private review, fresh monitor suppressed a dismissed review, running task saved";
            }
            check(!vault.receipts(host).accept(AlertReceipts.reviewKey(TASK, 17)), "lost review receipt");
            alerts().updateEvents(snapshot(17, -1));
            expectNone(false);
            alerts().updateEvents(snapshot(19, -1));
            expectSingle(true);
            alerts().updateEvents("[]");
            expectNone(true);
            alerts().activity(snapshot(20, 2), true);
            expectSingle(false);
            manager.cancelAll();
            expectNone(true);
            alerts().activity(snapshot(20, 2), true);
            expectNone(false);
            vault.forget(host);
            return "PASS Android restart, review deduplication, new review, resolution and one task completion";
        } finally {
            manager.cancelAll();
        }
    }
}
