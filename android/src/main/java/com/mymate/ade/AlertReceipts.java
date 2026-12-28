// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
package com.mymate.ade;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Base64;
import java.util.LinkedHashSet;
import java.util.LinkedHashMap;

/** Shared by the visible workbench and its background replacement. Only
 * opaque fingerprints go to disk. Commit the new state after notify succeeds. */
final class AlertReceipts {
    private static final int LIMIT = 256;
    static final int UNCHANGED = -2, RESOLVED = -1;
    private final LinkedHashSet<String> seen = new LinkedHashSet<>();
    private String summary = "";
    // A positive version is in flight. A negative one is a closed attempt.
    // The offset keeps revision zero distinct from a missing record.
    private final LinkedHashMap<String, Long> running = new LinkedHashMap<>();

    static String digest(String key) {
        try {
            return Base64.getUrlEncoder().withoutPadding().encodeToString(
                MessageDigest.getInstance("SHA-256").digest(key.getBytes(StandardCharsets.UTF_8)));
        } catch (java.security.NoSuchAlgorithmException unavailable) {
            throw new IllegalStateException(unavailable);
        }
    }

    AlertReceipts(String saved) {
        if (saved == null) return;
        String[] parts = saved.split("\n");
        if (parts.length == 0) return;
        summary = parts[0];
        for (int i = 1; i < parts.length && i <= 2 * LIMIT; i++) {
            String part = parts[i];
            if (part.startsWith("run:")) {
                String[] values = part.split(":");
                if (values.length != 3 || !values[1].matches("[a-zA-Z0-9_-]{43}") || running.size() >= LIMIT) continue;
                try {
                    long version = Long.parseLong(values[2]);
                    if (version != 0 && version != Long.MIN_VALUE) running.put(values[1], version);
                } catch (NumberFormatException ignored) { /* discard only this invalid entry */ }
            } else if (!part.isEmpty() && seen.size() < LIMIT) seen.add(part);
        }
    }

    String encode() {
        StringBuilder result = new StringBuilder(summary);
        for (String key : seen) result.append("\n").append(key);
        running.forEach((key, version) -> result.append("\nrun:").append(key).append(":").append(version));
        return result.toString();
    }

    void resetActivity() { running.clear(); }

    boolean observe(String id, long revision, int state) {
        if (revision < 0 || revision > 9007199254740991L || state < 0 || state > 2) return false;
        String key = digest(id);
        Long prior = running.get(key);
        long version = revision + 1;
        if (prior == null && state != 1) return false;
        if (prior != null && (Math.abs(prior) > version || (prior < 0 && -prior == version))) return false;
        long next = state == 1 ? version : -version;
        if (prior != null && prior == next) return false;
        running.remove(key);
        running.put(key, next);
        while (running.size() > LIMIT) running.remove(running.keySet().iterator().next());
        return prior != null && prior > 0 && state == 2 && accept(id + ":" + revision + ":complete");
    }

    // Same wire shape and digest input as older builds. The host pins the
    // number to the attempt's first wait, even if session metadata changes.
    static String reviewKey(String id, long openedRevision) {
        return id + ":" + openedRevision + ":awaiting_review";
    }

    boolean accept(String eventKey) {
        if (!seen.add(digest(eventKey))) return false;
        if (seen.size() > LIMIT) seen.remove(seen.iterator().next());
        return true;
    }

    // Only a new approval point should alert. Reordered snapshots are a
    // no-op, resolving one of several reviews changes the count silently.
    int update(String[] eventKeys) {
        String[] sorted = eventKeys.clone();
        Arrays.sort(sorted);
        String signature = digest(String.join("\n", sorted));
        if (signature.equals(summary)) return UNCHANGED;
        summary = signature;
        int target = RESOLVED;
        for (int i = 0; i < eventKeys.length; ++i) {
            if (accept(eventKeys[i]) && target == RESOLVED) target = i;
        }
        return target;
    }
}
