// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
package com.mymate.ade;

// Default-network callbacks also report stale loss/capability events for
// the outgoing network. Only the current handle can invalidate our route.
final class NetworkTransition {
    private long active = -1L;
    private int capabilities = -1;
    private boolean started;

    synchronized boolean available(long handle) {
        if (handle == active) return false;
        boolean wake = started;
        started = true;
        active = handle;
        capabilities = -1;
        return wake;
    }

    synchronized boolean lost(long handle) {
        if (handle != active) return false;
        active = -1L;
        capabilities = -1;
        return true;
    }

    synchronized boolean changed(long handle, int next) {
        if (handle != active) return false;
        boolean wake = capabilities >= 0 && capabilities != next;
        capabilities = next;
        return wake;
    }
}
