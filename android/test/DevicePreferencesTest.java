package com.mymate.ade;

import android.content.ContextWrapper;
import java.io.File;
import org.json.JSONObject;

/** CLI test on an Android emulator. No application storage or device identity is required. */
public final class DevicePreferencesTest {
    public static void main(String[] args) throws Exception {
        File root = new File(args[0]);
        ContextWrapper context = new ContextWrapper(null) {
            @Override public File getDatabasePath(String name) { return new File(root, name); }
        };
        String old = new JSONObject().put("theme", "dark").put("motion", false).put("voice", false)
                .put("secret", "discard-me").put("profile", new JSONObject().put("provider", "claude")
                        .put("model", "opus[1m]").put("mode", "full")).toString();
        DevicePreferences db = new DevicePreferences(context);
        try {
            JSONObject first = new JSONObject(db.read(old));
            if (!first.getString("theme").equals("dark") || first.getBoolean("motion") || first.has("voice") ||
                    first.has("secret") || first.getJSONObject("profile").has("mode") ||
                    !first.getJSONObject("profile").getString("model").equals("opus[1m]"))
                throw new AssertionError("Migration did not preserve valid preferences");
            db.write(new JSONObject().put("size", "large").put("reviewAlerts", true).toString());
            try {
                db.write("{invalid");
                throw new AssertionError("Invalid input was accepted");
            } catch (org.json.JSONException expected) { }
        } finally { db.close(); }
        db = new DevicePreferences(context);
        try {
            JSONObject saved = new JSONObject(db.read(old));
            if (!saved.getString("size").equals("large") || !saved.getBoolean("reviewAlerts") ||
                    saved.has("profile") || saved.has("theme")) throw new AssertionError("Stale import");
            db.write("{}");
        } finally { db.close(); }
        db = new DevicePreferences(context);
        try {
            if (new JSONObject(db.read(old)).length() != 0) throw new AssertionError("Reset rolled back");
        } finally { db.close(); }
        System.out.println("Android SQLite import, validation, reopen and reset passed");
    }
}
