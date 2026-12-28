// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
package com.mymate.ade;

import java.util.Locale;

/** Monotonic times only. A scheduling gap can mean sleep or throttling.
 * It is not proof of a particular vendor's battery policy. */
final class BackgroundHealth {
    private long lastPulse = -1, lastReply = -1, gapAt = -1, gapMs;
    private static final long GAP_MS = 45_000, REPORT_MS = 30 * 60_000;

    synchronized boolean pulse(long now) {
        boolean late = lastPulse >= 0 && now - lastPulse >= GAP_MS;
        if (late) {
            gapMs = now - lastPulse;
            gapAt = now;
        }
        lastPulse = now;
        return late;
    }

    synchronized void reply(long now, long age) {
        if (age < 0 || age > 30_000 || age > now) return;
        lastReply = Math.max(lastReply, now - age);
    }

    synchronized void resetReply() { lastReply = -1; }
    synchronized long age(long now) { return lastReply < 0 ? -1 : Math.max(0, now - lastReply); }
    synchronized long recentGap(long now) {
        return gapAt >= 0 && now - gapAt <= REPORT_MS ? gapMs : 0;
    }

    static String family(String manufacturer, String brand) {
        String value = (manufacturer + " " + brand).toLowerCase(Locale.ROOT);
        if (value.matches(".*(oneplus|oppo|realme).*")) return "coloros";
        if (value.matches(".*(xiaomi|redmi|poco).*")) return "hyperos";
        if (value.matches(".*(vivo|iqoo).*")) return "originos";
        if (value.matches(".*(honor|huawei).*")) return "emui";
        return "android";
    }
}
