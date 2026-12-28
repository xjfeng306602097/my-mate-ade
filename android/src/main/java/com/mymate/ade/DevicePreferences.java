// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
package com.mymate.ade;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import org.json.JSONException;
import org.json.JSONObject;

/** Local presentation settings only. Credentials stay in Vault. */
final class DevicePreferences extends SQLiteOpenHelper {
    private static final String TABLE = "device_preferences";
    private static final String[] FLAGS = {"compact", "rail", "wide", "suggest", "shortcuts",
        "motion", "finished", "attention", "reviewAlerts", "mobileBackground", "mobileCache"};

    DevicePreferences(Context context) {
        super(context, "settings.sqlite", null, 1);
    }

    @Override public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE device_preferences (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL)");
    }

    @Override public void onUpgrade(SQLiteDatabase db, int from, int to) {
        throw new IllegalStateException("Unsupported settings schema");
    }

    private static String sanitize(String value) throws JSONException {
        if (value == null || value.length() > 4096) throw new JSONException("Invalid settings");
        JSONObject input = new JSONObject(value);
        JSONObject output = new JSONObject();
        for (String flag : FLAGS) {
            if (input.opt(flag) instanceof Boolean) output.put(flag, input.getBoolean(flag));
        }
        if (input.optString("theme").matches("light|dark|system")) output.put("theme", input.getString("theme"));
        if (input.optString("size").matches("small|normal|large")) output.put("size", input.getString("size"));
        if (input.optString("submit").matches("enter|ctrl")) output.put("submit", input.getString("submit"));
        if (input.optString("links").matches("ask|copy")) output.put("links", input.getString("links"));
        JSONObject profile = input.optJSONObject("profile");
        if (profile != null && profile.opt("model") instanceof String &&
                profile.optString("provider").matches("codex|claude|gemini|antigravity")) {
            String model = profile.getString("model");
            if (model.length() <= 128 && !model.contains("..") && !model.contains("//") &&
                    model.matches("(?:[a-zA-Z0-9][a-zA-Z0-9._:/+-]*(?:\\[1m\\])?)?")) {
                output.put("profile", new JSONObject().put("provider", profile.getString("provider")).put("model", model));
            }
        }
        return output.toString();
    }

    private void store(SQLiteDatabase db, String value) {
        ContentValues row = new ContentValues();
        row.put("id", 1);
        row.put("value", value);
        if (db.insertWithOnConflict(TABLE, null, row, SQLiteDatabase.CONFLICT_REPLACE) != 1)
            throw new IllegalStateException("Settings write failed");
    }

    synchronized String read(String legacy) throws JSONException {
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransaction();
        try {
            String saved;
            try (Cursor c = db.rawQuery("SELECT value FROM device_preferences WHERE id=1", null)) {
                saved = c.moveToFirst() ? sanitize(c.getString(0)) : null;
            }
            if (saved == null) {
                saved = sanitize(legacy);
                store(db, saved);
            }
            db.setTransactionSuccessful();
            return saved;
        } finally {
            db.endTransaction();
        }
    }

    synchronized void write(String value) throws JSONException {
        JSONObject next = new JSONObject(sanitize(value));
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransaction();
        try {
            store(db, next.toString());
            if (!next.optBoolean("mobileCache")) clearCache();
            db.setTransactionSuccessful();
        } finally { db.endTransaction(); }
    }

    private SQLiteDatabase cacheDb() {
        SQLiteDatabase db = getWritableDatabase();
        db.execSQL("CREATE TABLE IF NOT EXISTS offline_copy (id INTEGER PRIMARY KEY CHECK(id=1), ciphertext BLOB NOT NULL)");
        return db;
    }

    synchronized void clearCache() {
        cacheDb().delete("offline_copy", null, null);
    }

    synchronized String cache(Vault vault, String host) throws Exception {
        if (!new JSONObject(read("{}")).optBoolean("mobileCache")) return null;
        try (Cursor c = cacheDb().rawQuery("SELECT ciphertext FROM offline_copy WHERE id=1", null)) {
            return c.moveToFirst() ? vault.open("messages:" + host, c.getBlob(0)) : null;
        }
    }

    synchronized void saveCache(Vault vault, String host, String value) throws Exception {
        if (value == null || value.length() > 256 * 1024 ||
            !new JSONObject(read("{}")).optBoolean("mobileCache")) throw new IllegalStateException();
        ContentValues row = new ContentValues();
        row.put("id", 1);
        row.put("ciphertext", vault.seal("messages:" + host, value));
        if (cacheDb().insertWithOnConflict("offline_copy", null, row, SQLiteDatabase.CONFLICT_REPLACE) != 1)
            throw new IllegalStateException();
    }
}
