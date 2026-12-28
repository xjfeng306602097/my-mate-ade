import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { DesktopUpdates, installedUpdates, publicInstall, windowsUpdateCommand } from "../dist/desktop-updates.js";
import { APP_VERSION, checkLatestRelease, downloadAndVerifyRelease } from "../dist/version.js";
import { SettingsDatabase } from "../dist/settings-database.js";

function fixture(t) {
  const store = mkdtempSync(join(tmpdir(),"ade-updates-"));
  const version = "99.2.3", filename = "My-Mate-ADE-"+version+"-Windows-x64-Setup.exe";
  const bytes = Buffer.from("fixture only, never execute");
  const hash = createHash("sha256").update(bytes).digest("hex");
  const log = [];
  const fetch = async url => {
    if (url.endsWith("/latest")) return Response.json({tag_name:"v"+version,
      assets:[{name:filename},{name:"SHA256SUMS.txt"}]});
    if (url.endsWith("/SHA256SUMS.txt")) return new Response(hash+"  "+filename);
    assert.ok(url.endsWith("/"+filename));
    return new Response(bytes);
  };
  const hooks = {
    check:async ()=>{ log.push("check"); return checkLatestRelease(fetch,"test/ade"); },
    download:opts=>{ log.push("download"); return downloadAndVerifyRelease({...opts,fetchFn:fetch}); },
    verify:async file=>{ log.push("verify"); assert.deepEqual(readFileSync(file.path),bytes); },
    installOnExit:file=>{ log.push("apply:"+file.filename); },
    save:flag=>log.push("save:"+flag),
  };
  const updater = new DesktopUpdates(store,"",hooks);
  t.after(()=>{ updater.close(); rmSync(store,{recursive:true,force:true,maxRetries:3}); });
  return {store,log,updater,hooks,version,filename};
}
test("automatic stable update uses the real release and checksum pipeline and only arms on exit once", async t=>{
  const {updater,log,filename,version} = fixture(t);
  updater.start(false);
  await updater.checkNow();
  assert.deepEqual(log,[]);
  updater.configure(true);
  assert.equal((await updater.checkNow()).pending,version);
  assert.deepEqual(log,["save:true","check","download","verify"]);
  updater.close();
  updater.close();
  assert.deepEqual(log.slice(4),["apply:"+filename]);
});
test("disabling cancels a staged update and an in-flight verification even if verification later succeeds",async t=>{
  const {updater,log,hooks} = fixture(t);
  updater.start(true);
  assert.ok((await updater.checkNow()).pending);
  updater.configure(false);
  assert.equal(updater.status().pending,undefined);
  updater.configure(true);
  const ready = Promise.withResolvers(), pause = Promise.withResolvers();
  hooks.verify = async ()=>{ ready.resolve(); await pause.promise; };
  const pending = updater.checkNow();
  await ready.promise;
  updater.configure(false);
  pause.resolve();
  assert.equal((await pending).pending,undefined);
  updater.close();
  assert.equal(log.filter(item=>item.startsWith("apply:")).length,0);
});
test("beta, missing digests, stale version, wrong file and failed trust never arm an update",async t=>{
  const {updater,log,hooks} = fixture(t);
  const release = await hooks.check();
  updater.start(true);
  for (const patch of [{prerelease:true},{downloads:{}},{channel:"beta"},{latest:"0.0.1"},{latest:"bad/path"}]) {
    hooks.check=async()=>({...release,...patch});
    assert.equal((await updater.checkNow()).pending,undefined);
  }
  assert.equal(log.includes("download"),false);
  hooks.check=async()=>release;
  const download=hooks.download;
  hooks.download=async opts=>({...await download(opts),path:process.execPath});
  assert.equal((await updater.checkNow()).pending,undefined);
  assert.equal(log.includes("verify"),false);
  hooks.download=download;
  hooks.verify=async()=>{throw Error("Untrusted publisher");};
  assert.equal((await updater.checkNow()).pending,undefined);
  assert.match(updater.status().message,/保留当前版本/);
  updater.close();
  assert.ok(!log.some(item=>item.startsWith("apply:")));
});
test("only a dedicated desktop preference can opt in and development builds remain inert", t=>{
  const {store} = fixture(t);
  const db = new SettingsDatabase(store);
  db.preferences({automaticUpdates:true},{automaticUpdates:true});
  assert.equal(db.automaticUpdates(),false);
  db.automaticUpdates(true);
  db.close();
  const next = new SettingsDatabase(store);
  try {
    assert.equal(next.automaticUpdates(),true);
    const dev = installedUpdates(store,false,()=>assert.fail("unsupported"));
    dev.start(true);
    assert.equal(dev.configure(true).enabled,false);
    assert.equal(dev.status().supported,false);
    dev.close();
  } finally { next.close(); }
});
test("a private, portable or relay-specific install cannot opt into the public update channel",t=>{
  const {store}=fixture(t);
  const app=join(store,"resources","app");
  mkdirSync(app,{recursive:true});
  const metadata=privateFlag=>writeFileSync(join(app,"package.json"),JSON.stringify({
    name:"my-mate-ade",version:APP_VERSION,private:privateFlag,
  }));
  metadata(false);
  assert.equal(publicInstall(store),false);
  writeFileSync(join(store,"Uninstall My Mate ADE.exe"),"fixture");
  metadata(true);
  assert.equal(publicInstall(store),false);
  metadata(false);
  assert.equal(publicInstall(store),true);
  writeFileSync(join(app,"hosted-relay.local.json"),"{}");
  assert.equal(publicInstall(store),false);
});
test("an ambiguous checksum or linked update cache is rejected before downloading an installer",async t=>{
  const {store,version,filename}=fixture(t);
  let requests=0;
  const fetchFn=async()=>{
    requests++;
    return new Response("a".repeat(64)+"  "+filename+"\n"+"b".repeat(64)+"  "+filename);
  };
  const download=()=>downloadAndVerifyRelease({storeDir:store,version,filename,fetchFn});
  await assert.rejects(download(),{status:422});
  const external=join(store,"separate-dir");
  mkdirSync(external);
  const link=join(store,"updates");
  symlinkSync(external,link,process.platform==="win32"?"junction":"dir");
  await assert.rejects(download(),{status:409});
  assert.deepEqual(readdirSync(external),[]);
  assert.equal(requests,1);
});
test("update helper waits for exit, revalidates signature, timestamp, checksum and Setup identity, never terminates a process",()=>{
  assert.ok(windowsUpdateCommand.indexOf("WaitForExit") < windowsUpdateCommand.indexOf("Get-AuthenticodeSignature"));
  assert.ok(windowsUpdateCommand.includes("$installed.private -isnot [bool] -or $installed.private"));
  assert.ok(windowsUpdateCommand.includes("Uninstall My Mate ADE.exe"));
  for (const item of ["TimeStamperCertificate","ADE_UPDATE_CURRENT","[version]$installed.version -ge [version]$env:ADE_UPDATE_VERSION","Get-FileHash","GetAssemblyName","File]::Open","/NOLAUNCH","-WindowStyle Hidden"]) {
    assert.ok(windowsUpdateCommand.includes(item),item);
  }
  assert.doesNotMatch(windowsUpdateCommand,/Stop-Process|Invoke-Expression|taskkill/i);
});
test("Windows helper refuses an unsigned installation before attempting Setup", {skip:process.platform!=="win32"}, t=>{
  const {store} = fixture(t);
  writeFileSync(join(store,"My Mate ADE.exe"),"untrusted fixture");
  assert.throws(()=>execFileSync("powershell.exe",["-NoLogo","-NoProfile","-NonInteractive","-Command",windowsUpdateCommand],{
    windowsHide:true, timeout:30000,stdio:"pipe",env:{...process.env,ADE_UPDATE_APPLY:"no",ADE_UPDATE_TARGET:store,ADE_UPDATE_SETUP:""},
  }), err=>/signature|Get-AuthenticodeSignature/.test(String(err.stderr)));
});
