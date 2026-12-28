import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SettingsDatabase } from "../dist/settings-database.js";
import { AccessTrust } from "../dist/access-trust.js";
import { ShellGrants } from "../dist/phone/shell-grants.js";
import { createCore } from "../dist/core.js";
import { defaults } from "../web/preferences.js";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),"ade-settings-"));
  const file = join(dir,"settings.sqlite");
  let db;
  t.after(()=>{
    db?.close();
    rmSync(dir,{recursive:true,force:true,maxRetries:3});
  });
  const restart = () => {
    db?.close();
    db = undefined;
    return db = new SettingsDatabase(dir);
  };
  const inspect = fn => {
    const reader = new DatabaseSync(file);
    try { return fn(reader); } finally { reader.close(); }
  };
  return {dir,file,restart,inspect};
}

test("the background host respects notification opt-in across restarts without pre-empting legacy migration",t=>{
  const {restart,inspect}=fixture(t);
  const first=restart();
  assert.equal(first.enabled("desktopAlerts"),false);
  assert.equal(first.enabled("attention"),true);
  assert.equal(first.enabled("finished"),false);
  assert.deepEqual(inspect(db=>db.prepare("SELECT * FROM device_preferences").all()),[]);
  const saved=first.preferences({theme:"dark",attention:false},{desktopAlerts:true,finished:true});
  assert.equal(saved.theme,"dark");
  const second=restart();
  assert.equal(second.enabled("attention"),false);
  assert.equal(second.enabled("desktopAlerts"),true);
  assert.equal(second.enabled("finished"),true);
  second.preferences(undefined,{desktopAlerts:false});
  assert.equal(restart().enabled("desktopAlerts"),false);
});

test("device settings import once, merge independent window patches and reset without resurrecting stale values", t=>{
  const {file,restart,inspect} = fixture(t);
  const initial={theme:"dark",motion:false,voice:false,submit:"ctrl",wide:true,credential:"UNWANTED",
    profile:{provider:"claude",model:"opus[1m]",mode:"full",prompt:"UNWANTED"}};
  const db=restart();
  const saved=db.preferences(initial);
  assert.deepEqual(saved.profile,{provider:"claude",model:"opus[1m]"});
  assert.equal(saved.theme,"dark");
  assert.equal(saved.motion,false);
  assert.ok(!("voice" in saved));
  assert.ok(!JSON.stringify(saved).includes("UNWANTED"));
  const secondWindow=db.preferences({theme:"light"});
  assert.deepEqual(saved,secondWindow);
  db.preferences(undefined,{size:"large",access:"UNWANTED"});
  db.preferences(undefined,{theme:"system",profile:null});
  const preferences=restart().preferences(initial);
  assert.deepEqual(preferences,{...saved,size:"large",theme:"system",profile:null});
  assert.deepEqual(restart().preferences(undefined,defaults),defaults);
  assert.deepEqual(restart().preferences(initial),defaults);
  assert.equal(inspect(sql=>sql.prepare("PRAGMA integrity_check").get().integrity_check),"ok");
  assert.equal(readFileSync(file).includes("UNWANTED"),false);
});

test("a partial preference save rolls back all fields and preferences cannot confer authority",t=>{
  const {dir,restart,inspect}=fixture(t);
  const db=restart();
  const baseline=db.preferences({theme:"light",size:"normal"});
  inspect(sql=>sql.exec("CREATE TRIGGER fail_write BEFORE UPDATE ON device_preferences WHEN NEW.name='size' BEGIN SELECT RAISE(ABORT,'simulated error'); END"));
  assert.throws(()=>db.preferences(undefined,{theme:"dark",size:"large"}),/simulated error/);
  assert.deepEqual(restart().preferences({}),baseline);
  const after=restart();
  after.preferences(undefined,{fullAccess:true,permissions:{scope:"agent-trust"},profile:{provider:"codex",model:"",mode:"full"}});
  assert.equal(new AccessTrust(dir,after).has("desktop","test","codex"),false);
});

test("desktop migrates previous project/Full access grants, keeps ciphertext and rejects stale files after revocation",t=>{
  const {dir,restart,inspect}=fixture(t);
  const device=randomUUID(), project=randomUUID(), second=randomUUID();
  const codec={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s).reverse(),decryptString:b=>b.reverse().toString()};
  const oldPhone=new ShellGrants(dir,codec);
  oldPhone.set(device,project,true,"read");
  oldPhone.set(device,second,true,"shell");
  const oldTrust=new AccessTrust(dir);
  oldTrust.set("desktop",project,"codex",true);
  oldTrust.set("mobile:"+device,second,"claude",true);
  const trustPath=join(dir,"access-trust.json"), phonePath=join(dir,"shell-grants.bin");
  const trustCopy=readFileSync(trustPath), phoneCopy=readFileSync(phonePath);
  const db=restart();
  const trust=new AccessTrust(dir,db), phone=new ShellGrants(dir,codec,db);
  const restored=[];
  phone.restore([device],[project,second],(...args)=>restored.push(args));
  assert.deepEqual(restored,[[device,project,"read"],[device,second,"shell"]]);
  assert.equal(trust.has("desktop",project,"codex"),true);
  assert.equal(trust.has("desktop",second,"codex"),false);
  assert.equal(existsSync(trustPath)||existsSync(phonePath),false);
  const stored=inspect(sql=>sql.prepare("SELECT payload FROM permissions WHERE scope='phone-grants'").get());
  assert.deepEqual(Buffer.from(stored.payload),phoneCopy);
  assert.equal(Buffer.from(stored.payload).includes(device),false);
  db.preferences(undefined,defaults);
  const again=restart();
  const activeTrust=new AccessTrust(dir,again), activePhone=new ShellGrants(dir,codec,again);
  assert.equal(activePhone.has(device,project,"shell"),false);
  assert.equal(activePhone.has(device,project,"read"),true);
  assert.equal(activeTrust.has("mobile:"+device,second,"claude"),true);
  activePhone.revokeWorkspace(project);
  activePhone.revokeDevice(device);
  activeTrust.revokeClient("mobile:"+device);
  activeTrust.set("desktop",project,"codex",false);
  writeFileSync(trustPath,trustCopy);
  writeFileSync(phonePath,phoneCopy);
  const empty=restart();
  assert.equal(new ShellGrants(dir,codec,empty).has(device,second),false);
  assert.equal(new AccessTrust(dir,empty).has("desktop",project,"codex"),false);
  assert.equal(new AccessTrust(dir,empty).has("mobile:"+device,second,"claude"),false);
});

test("unreadable legacy grants stay untouched and fail closed until they can be validated",t=>{
  const {dir,restart}=fixture(t);
  const device=randomUUID(), project=randomUUID();
  const codec={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s).reverse(),decryptString:b=>b.reverse().toString()};
  new ShellGrants(dir,codec).set(device,project,true,"edit");
  const path=join(dir,"shell-grants.bin");
  const original=readFileSync(path);
  codec.isEncryptionAvailable=()=>false;
  const db=restart();
  const grants=new ShellGrants(dir,codec,db);
  assert.equal(grants.has(device,project,"edit"),false);
  assert.deepEqual(readFileSync(path),original);
  codec.isEncryptionAvailable=()=>true;
  assert.equal(grants.has(device,project,"edit"),true);
  assert.equal(existsSync(path),false);
});

test("a database error during migration preserves the active legacy file for a retry",t=>{
  const {dir,restart,inspect}=fixture(t);
  const path=join(dir,"access-trust.json");
  new AccessTrust(dir).set("desktop","one","codex",true);
  const old=readFileSync(path);
  const db=restart();
  inspect(sql=>sql.exec("CREATE TRIGGER fail_import BEFORE INSERT ON permissions BEGIN SELECT RAISE(ABORT,'disk full'); END"));
  const access=new AccessTrust(dir,db);
  assert.equal(access.has("desktop","one","codex"),false);
  assert.deepEqual(readFileSync(path),old);
  inspect(sql=>sql.exec("DROP TRIGGER fail_import"));
  assert.equal(access.has("desktop","one","codex"),true);
  assert.equal(existsSync(path),false);
});

test("future schemas, invalid files and hardlinked database paths are not silently reinitialized",t=>{
  const {dir,file,restart,inspect}=fixture(t);
  inspect(sql=>sql.exec("PRAGMA user_version=99"));
  assert.throws(restart,/版本过高/);
  assert.equal(inspect(sql=>sql.prepare("PRAGMA user_version").get().user_version),99);
  writeFileSync(file,"not a database");
  assert.throws(restart);
  assert.equal(readFileSync(file,"utf8"),"not a database");
  linkSync(file,join(dir,"second"));
  assert.throws(restart,/普通文件/);
});

test("paired devices cannot access desktop preference IPC through the core dispatcher",async t=>{
  const {dir,restart}=fixture(t);
  const db=restart();
  db.preferences({theme:"dark"});
  const core=createCore(dir,()=>assert.fail("no live agents"),async()=>[],undefined,undefined,db);
  try {
    for(const method of ["preferences.init","preferences.update"])
      await assert.rejects(core.dispatch(method,{patch:{theme:"light"}},{clientId:"mobile:test"}));
    assert.equal(db.preferences(null).theme,"dark");
  } finally { core.stop(); }
});
