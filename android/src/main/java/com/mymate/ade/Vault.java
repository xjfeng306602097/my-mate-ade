// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
package com.mymate.ade;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.security.KeyStore;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.List;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** Authenticated ciphertexts. No host names, links or addresses in preferences. */
final class Vault {
    private static final String KEY = "my-mate.ade.v1";
    private static final String RECORD = "paired";
    private final SharedPreferences preferences;
    private JSONObject data;
    private SecretKey key;

    Vault(Context context) {
        preferences = context.getSharedPreferences("devices", Context.MODE_PRIVATE);
    }

    static JSONObject validate(JSONObject host) throws JSONException {
        return validate(host, false);
    }

    private static String string(JSONObject object, String field) {
        Object value = object.opt(field);
        return value instanceof String ? (String) value : null;
    }

    private static JSONObject validate(JSONObject host, boolean invitation) throws JSONException {
        String id = host.getString("id");
        String name = host.getString("name");
        String secret = host.getString("secret");
        JSONArray endpoints = host.getJSONArray("endpoints");
        if (!Address.id(id) || name.trim().isEmpty() || name.length() > 80 ||
            name.matches("(?s).*?[\\x00-\\x1f\\x7f\\u202a-\\u202e\\u2066-\\u2069].*") ||
            !secret.matches("[A-Za-z0-9_-]{43}") || endpoints.length() == 0 || endpoints.length() > 12)
            throw new JSONException("Invalid host");
        for (int i = 0; i < endpoints.length(); ++i)
            if (!Address.endpoint(endpoints.getString(i))) throw new JSONException("Invalid route");
        JSONObject clean = new JSONObject().put("v", 1).put("id", id).put("name", name)
                .put("secret", secret).put("endpoints", endpoints);
        JSONObject config = host.optJSONObject("emqx");
        if (config != null) {
            String url = string(config, "url"), room = string(config, "room"), slot = string(config, "slot");
            String username = string(config, "username"), password = string(config, "password");
            // The invitation account may be used to pair, never to reconnect.
            if (Address.emqx(url, room, slot, username, password, invitation))
                clean.put("emqx", new JSONObject().put("url", url).put("room", room).put("slot", slot)
                    .put("username", username).put("password", password));
        }
        return clean;
    }

    static JSONObject invitation(String value) throws JSONException {
        JSONObject decoded = new JSONObject(Address.decode(value));
        if (decoded.getInt("v") != 1) throw new JSONException("Unsupported version");
        return validate(decoded, true);
    }

    private SecretKey key(boolean create) throws Exception {
        if (key != null) return key;
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (store.containsAlias(KEY)) return key = (SecretKey) store.getKey(KEY, null);
        if (!create) throw new IllegalStateException("No paired key");
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(KEY, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setKeySize(256).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        return key = generator.generateKey();
    }

    // Bind each message cache and notification to its original paired host.
    // The pairing record uses no AAD to keep the existing vault format readable.
    synchronized byte[] seal(String purpose, String value) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key(purpose == null));
        if (purpose != null) cipher.updateAAD(purpose.getBytes(StandardCharsets.UTF_8));
        byte[] nonce = cipher.getIV();
        if (nonce.length != 12) throw new IllegalStateException();
        byte[] sealed = cipher.doFinal(value.getBytes(StandardCharsets.UTF_8));
        byte[] record = Arrays.copyOf(nonce, nonce.length + sealed.length);
        System.arraycopy(sealed, 0, record, nonce.length, sealed.length);
        return record;
    }

    synchronized String open(String purpose, byte[] bytes) throws Exception {
        if (bytes == null || bytes.length < 28) throw new IllegalStateException();
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key(false), new GCMParameterSpec(128, bytes, 0, 12));
        if (purpose != null) cipher.updateAAD(purpose.getBytes(StandardCharsets.UTF_8));
        return new String(cipher.doFinal(bytes, 12, bytes.length - 12), StandardCharsets.UTF_8);
    }

    private JSONObject read() throws Exception {
        if (data != null) return data;
        String encoded = preferences.getString(RECORD, null);
        if (encoded == null) return data = new JSONObject().put("hosts", new JSONArray());
        byte[] bytes = Base64.getDecoder().decode(encoded);
        JSONObject next = new JSONObject(open(null, bytes));
        JSONArray hosts = next.getJSONArray("hosts");
        for (int i = 0; i < hosts.length(); i++) hosts.put(i, validate(hosts.getJSONObject(i)));
        return data = next;
    }

    private void write(JSONObject next) throws Exception {
        write(next, null);
    }

    private void write(JSONObject next, String forgotten) throws Exception {
        SharedPreferences.Editor update = preferences.edit();
        if (next.getJSONArray("hosts").length() == 0) {
            update.remove(RECORD);
        } else {
            byte[] record = seal(null, next.toString());
            update.putString(RECORD, Base64.getEncoder().encodeToString(record));
        }
        if (forgotten != null) update.remove("alerts." + AlertReceipts.digest(forgotten));
        if (!update.commit()) throw new IllegalStateException();
        data = next;
    }

    synchronized List<JSONObject> hosts() throws Exception {
        JSONArray entries = read().getJSONArray("hosts");
        List<JSONObject> list = new ArrayList<>();
        for (int i = 0; i < entries.length(); i++) list.add(entries.getJSONObject(i));
        return list;
    }

    synchronized JSONObject recent() throws Exception {
        String id = read().optString("recent");
        for (JSONObject host : hosts()) if (id.equals(host.getString("id"))) return host;
        return null;
    }

    synchronized void save(JSONObject host) throws Exception {
        String id = host.getString("id");
        if (id.equals(read().optString("recent")) && host.toString().equals(read().getJSONArray("hosts").get(0).toString()))
            return;
        JSONArray next = new JSONArray().put(host);
        for (JSONObject item : hosts()) if (!id.equals(item.getString("id"))) next.put(item);
        write(new JSONObject().put("hosts", next).put("recent", id));
    }

    synchronized void home() throws Exception {
        if (read().has("recent")) write(new JSONObject().put("hosts", read().getJSONArray("hosts")));
    }

    // Read from shared storage on each delivery, not from an Activity's cached
    // host list. The service has a separate Vault instance in the same process.
    synchronized AlertReceipts receipts(String host) {
        String saved = preferences.getString("alerts." + AlertReceipts.digest(host), null);
        if (saved != null) {
            try {
                return new AlertReceipts(open("alerts:" + host, Base64.getDecoder().decode(saved)));
            } catch (Exception corrupt) { /* A bad receipt must not silence new alerts. */ }
        }
        return new AlertReceipts(null);
    }

    synchronized void saveReceipts(String host, AlertReceipts receipts) throws Exception {
        byte[] value = seal("alerts:" + host, receipts.encode());
        // The monitor may be stopped immediately after notifying. A queued
        // apply() can be lost, so only acknowledge a committed receipt.
        if (!preferences.edit().putString("alerts." + AlertReceipts.digest(host),
            Base64.getEncoder().encodeToString(value)).commit()) throw new IllegalStateException();
    }

    synchronized void forget(String id) throws Exception {
        JSONArray next = new JSONArray();
        for (JSONObject item : hosts()) if (!id.equals(item.getString("id"))) next.put(item);
        write(new JSONObject().put("hosts", next), id);
    }

    synchronized void clear() throws Exception {
        if (!preferences.edit().clear().commit()) throw new IllegalStateException();
        data = null;
        key = null;
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (store.containsAlias(KEY)) store.deleteEntry(KEY);
    }
}
