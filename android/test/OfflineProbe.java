package com.mymate.ade;

import android.app.Instrumentation;
import android.os.Bundle;
import android.database.Cursor;
import org.json.JSONObject;
import org.json.JSONArray;
import java.nio.charset.StandardCharsets;

/** Run under a disposable test APK, never the user's ADE package. */
public final class OfflineProbe extends Instrumentation {
    private String phase;
    private void check(boolean ok) { if (!ok) throw new AssertionError("failed offline invariant"); }
    @Override public void onCreate(Bundle input) {
        super.onCreate(input);
        phase = input == null ? "" : input.getString("phase", "");
        start();
    }
    @Override public void onStart() {
        Bundle output = new Bundle();
        try {
            check("com.mymate.ade.p0probe".equals(getTargetContext().getPackageName()));
            final String id = "01234567-1234-1234-1234-1234567890ab";
            Vault vault = new Vault(getTargetContext());
            String copy = "{\"v\":1,\"text\":\"sensitive-marker-0\"}";
            String event = AlertReceipts.reviewKey("work", 17);
            output.putInt("process", android.os.Process.myPid());
            if ("cleared".equals(phase)) {
                try (DevicePreferences db = new DevicePreferences(getTargetContext())) {
                    check(vault.hosts().isEmpty());
                    check(vault.receipts(id).accept(event));
                    check(db.cache(vault,id)==null);
                }
                output.putString("result","PASS removal and receipt reset after process restart");
                finish(-1,output);
                return;
            }
            if ("resume".equals(phase)) {
                try (DevicePreferences db = new DevicePreferences(getTargetContext())) {
                    check(id.equals(vault.recent().getString("id")));
                    check(copy.equals(db.cache(vault,id)));
                    check(new JSONObject(db.read("{}")).optBoolean("mobileBackground"));
                    AlertReceipts restored = vault.receipts(id);
                    check(!restored.accept(event));
                    check(restored.observe("work",19,2));
                    check(!restored.observe("work",19,2));
                    check(vault.receipts("other").accept(event));
                    db.write("{}");
                    check(db.cache(vault,id)==null);
                    vault.forget(id);
                    check(vault.hosts().isEmpty());
                    check(vault.receipts(id).accept(event));
                }
                output.putString("result","PASS process recovery, settings, encrypted cache, unique alert receipts, forgetting");
                finish(-1,output);
                return;
            }
            if ("alerts-resume".equals(phase)) {
                output.putString("result",new NotificationProbe(getTargetContext(),vault,id).run(true));
                finish(-1,output);
                return;
            }
            if ("alerts-seed".equals(phase)) vault.forget(id);
            vault.save(new JSONObject().put("id",id).put("name","test")
                .put("secret","abcdefghijklmnopqrstuvwxyz0123456789abcdefg")
                .put("endpoints",new JSONArray().put("ws://127.0.0.1:6386/ade/connect")));
            if ("alerts-seed".equals(phase)) {
                output.putString("result",new NotificationProbe(getTargetContext(),vault,id).run(false));
                finish(-1,output);
                return;
            }
            byte[] route = vault.seal("route:" + id, "task");
            try (DevicePreferences db = new DevicePreferences(getTargetContext())) {
                db.write("{\"mobileCache\":true,\"mobileBackground\":true}");
                db.saveCache(vault,id,copy);
                try (Cursor c = db.getReadableDatabase().rawQuery("SELECT ciphertext FROM offline_copy",null)) {
                    check(c.moveToFirst());
                    check(!new String(c.getBlob(0),StandardCharsets.UTF_8).contains("sensitive-marker"));
                }
            }
            if ("seed".equals(phase)) {
                AlertReceipts receipts = new AlertReceipts(null);
                check(receipts.accept(event));
                check(!receipts.observe("work",18,1));
                vault.saveReceipts(id,receipts);
                output.putString("result","PASS seed for process recovery");
                finish(-1,output);
                return;
            }
            vault = new Vault(getTargetContext());
            try (DevicePreferences db = new DevicePreferences(getTargetContext())) {
                check(id.equals(vault.recent().getString("id")));
                check(copy.equals(db.cache(vault,id)));
                check(new JSONObject(db.read("{}")).getBoolean("mobileBackground"));
                check("task".equals(vault.open("route:" + id,route)));
                try { db.cache(vault,"other"); throw new AssertionError("wrong host"); } catch (Exception expected) {}
                try { vault.open("messages:" + id, route); throw new AssertionError("wrong scope"); } catch (Exception expected) {}
                route[14]^=1;
                try { vault.open("route:" + id, route); throw new AssertionError("tamper"); } catch (Exception expected) {}
                db.write("{\"mobileCache\":false}");
                db.write("{\"mobileCache\":true}");
                check(db.cache(vault,id)==null);
            }
            output.putString("result","PASS ciphertext, settings, reopen, host scope, route integrity, deletion");
            finish(-1,output);
        } catch (Throwable error) {
            output.putString("error",android.util.Log.getStackTraceString(error));
            finish(0,output);
        }
    }
}
