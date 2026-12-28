// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
package com.mymate.ade;

import java.net.URI;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/** Input validation before a scanned value is handed to the authenticated client. */
final class Address {
    private static final String PREFIX = "mymate://pair#";
    static String decode(String value) {
        if (value == null || !value.startsWith(PREFIX) || value.length() > 8192)
            throw new IllegalArgumentException();
        String payload = value.substring(PREFIX.length());
        if (!payload.matches("[A-Za-z0-9_-]+")) throw new IllegalArgumentException();
        byte[] data = Base64.getUrlDecoder().decode(payload);
        if (!Base64.getUrlEncoder().withoutPadding().encodeToString(data).equals(payload))
            throw new IllegalArgumentException();
        return new String(data, java.nio.charset.StandardCharsets.UTF_8);
    }

    static boolean id(String id) {
        return id.matches("[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}");
    }

    static boolean recordId(String id) {
        return id != null && (id.matches("ade_[a-f0-9]{64}") || id(id));
    }

    static boolean endpoint(String value) {
        if (value == null || value.length() > 512) return false;
        try {
            URI uri = URI.create(value);
            String host = uri.getHost();
            if (host == null || uri.getRawUserInfo() != null || uri.getRawQuery() != null ||
                uri.getRawFragment() != null ||
                !("/ade/connect".equals(uri.getRawPath()) || ("wss".equals(uri.getScheme()) &&
                    uri.getRawPath().matches("/ade/[0-9a-f]{64}/connect"))) ||
                uri.getPort() == 0 || uri.getPort() > 65535 || uri.getRawAuthority().endsWith(":")) return false;
            if ("wss".equals(uri.getScheme())) return true;
            if (!"ws".equals(uri.getScheme()) || uri.getPort() < 1) return false;
            String[] parts = host.split("\\.", -1);
            if (parts.length != 4) return false;
            for (String part : parts) {
                if (!part.matches("0|[1-9][0-9]{0,2}") || Integer.parseInt(part) > 255) return false;
            }
            int a = Integer.parseInt(parts[0]), b = Integer.parseInt(parts[1]);
            return a == 10 || a == 127 || (a == 192 && b == 168) || (a == 172 && b >= 16 && b <= 31)
                || (a == 100 && b >= 64 && b <= 127);
        } catch (IllegalArgumentException error) { return false; }
    }

    static boolean supportsRemote(String value) {
        return endpoint(value) && value.startsWith("wss://");
    }

    private static boolean emqxUrl(String value) {
        return value != null && value.length() <= 269 &&
            value.matches("wss://(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+emqxsl\\.(?:cn|com):8084/mqtt");
    }

    static boolean emqx(String url, String room, String slot, String username, String password, boolean invitation) {
        return emqxUrl(url) && room != null && room.matches("[a-f0-9]{16}") && slot != null &&
            (invitation ? "join".equals(slot) : slot.matches("p(?:[01][0-9]|2[0-3])")) &&
            ("ade_" + room + "_" + slot).equals(username) &&
            password != null && password.matches("[A-Za-z0-9_-]{32}");
    }

    // WebSocket.onerror carries no reason in JS. Project only an allowlisted
    // reason from WebView; never forward the URL, route, or console text.
    static String relayError(String message) {
        if (message == null || message.length() > 2048 ||
                !message.startsWith("WebSocket connection to 'wss://")) return null;
        int end = message.indexOf("' failed:");
        if (end < 0) return null;
        String url = message.substring(message.indexOf('\'') + 1, end);
        boolean domestic = emqxUrl(url);
        if (!domestic && (!endpoint(url) || !url.matches("wss://[^/]+/ade/[0-9a-f]{64}/connect"))) return null;
        String reason = message.substring(end + 9);
        if (reason.contains("ERR_CERT_") || reason.contains("ERR_SSL_")) return "tls";
        if (reason.contains("ERR_NAME_NOT_RESOLVED") || reason.contains("ERR_DNS_")) return "dns";
        if (reason.contains("ERR_PROXY_") || reason.contains("ERR_TUNNEL_")) return "proxy";
        if (reason.contains("ERR_TIMED_OUT") || reason.contains("ERR_CONNECTION_TIMED_OUT")) return "timeout";
        if (reason.contains("ERR_INTERNET_DISCONNECTED")) return "network";
        if (reason.contains("ERR_CONNECTION_RESET") || reason.contains("ERR_CONNECTION_CLOSED")) return "reset";
        if (reason.contains("Unexpected response code: 503")) return domestic ? "busy" : "host";
        if (reason.contains("Unexpected response code: 429")) return "busy";
        return null;
    }

    static String asset(String value) {
        try {
            URI uri = URI.create(value);
            String path = uri.getRawPath();
            if (!"http".equals(uri.getScheme()) || !"127.0.0.1".equals(uri.getRawAuthority()) ||
                uri.getRawFragment() != null || uri.getRawQuery() != null || path == null) return null;
            if (path.isEmpty() || path.equals("/")) return "index.html";
            if (!path.matches("/(?:[a-zA-Z0-9_-]+/)*[a-zA-Z0-9_-]+(?:\\.[a-zA-Z0-9_-]+)*\\.(js|css|svg|png|webmanifest)")) return null;
            return path.substring(1);
        } catch (IllegalArgumentException error) { return null; }
    }

    static final int MAX_PICKED_FILES = 64;

    static List<String> pickedContentUris(List<String> candidates, boolean allowMultiple) {
        List<String> out = new ArrayList<>();
        if (candidates == null || candidates.isEmpty()) return out;
        Set<String> seen = new LinkedHashSet<>();
        int limit = allowMultiple ? MAX_PICKED_FILES : 1;
        for (String value : candidates) {
            if (value == null || value.length() > 4096 || !value.startsWith("content://")) continue;
            if (!seen.add(value)) continue;
            out.add(value);
            if (out.size() >= limit) break;
        }
        return out;
    }
}
