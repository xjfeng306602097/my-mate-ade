#!/usr/bin/env node
// Exercise the compiled Setup.exe, embedded CLI and backup in a private
// directory. No live ADE process, registry, PATH or desktop shortcut is used.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readSha256Sidecar, sha256File } from "./build-release.mjs";

if (process.platform!=="win32") throw Error("Run the Windows switch test on a Windows verification host");
const repo=fileURLToPath(new URL("../",import.meta.url));
const json=file=>JSON.parse(readFileSync(file,"utf8"));
const {version}=json(join(repo,"package.json"));
const setup=join(repo,"dist","My-Mate-ADE-"+version+"-Windows-x64-Setup.exe");
const check=file=>assert.equal(sha256File(file),readSha256Sidecar(file+".sha256"),"Package checksum mismatch");
check(setup);
const prior=process.env.ADE_PREVIOUS_WINDOWS_ZIP && resolve(process.env.ADE_PREVIOUS_WINDOWS_ZIP);
if (prior) check(prior);
const sandbox=mkdtempSync(join(tmpdir(),"ade-sw-"));
const target=join(sandbox,"App");
const app=directory=>join(directory,"resources","app");
const pkg=directory=>json(join(app(directory),"package.json"));
const cli=join(target,"ade.exe");
const options={cwd:sandbox,encoding:"utf8",windowsHide:true,timeout:180000};
const install=(directory,rollback=false,expect=0)=>{
  const result=spawnSync(setup,["/SANDBOX","/D="+directory,...(rollback?["/ROLLBACK"]:[])],options);
  if (result.error) throw result.error;
  assert.equal(result.status,expect,"Setup exit "+result.status+" "+result.stderr);
};
const report={version};
try {
  const other=join(sandbox,"unrelated");
  mkdirSync(other);
  writeFileSync(join(other,"notes"),"retained");
  install(other,false,1);
  assert.equal(readFileSync(join(other,"notes"),"utf8"),"retained");
  report.reject_unowned_target=true;

  if (prior) {
    execFileSync("powershell.exe",["-NoProfile","-NonInteractive","-Command",
      "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::ExtractToDirectory($env:ADE_OLD_ZIP,$env:ADE_OLD_TARGET)"],
    {...options,env:{...process.env,ADE_OLD_ZIP:prior,ADE_OLD_TARGET:target}});
  } else install(target);
  report.previous_version=pkg(target).version;
  const override=join(app(target),"hosted-relay.local.json");
  assert.equal(existsSync(override),false);
  writeFileSync(override,JSON.stringify({test:"local-only"}));
  const before=sha256File(override);
  const versionHash=sha256File(join(app(target),"web","build-info.js"));

  // A running process in the private install directory must survive upgrade.
  const busy=join(target,"busy.exe");
  copyFileSync(process.execPath,busy);
  const child=spawn(busy,["-e","process.stdin.on('data',()=>process.exit()); process.stdout.write('ready'); setTimeout(()=>process.exit(),45000)"],
    {...options,stdio:["pipe","pipe","inherit"]});
  try {
    const [ready]=await once(child.stdout,"data",{signal:AbortSignal.timeout(15000)});
    assert.equal(String(ready),"ready");
    install(target,false,2);
    assert.equal(child.exitCode,null);
    assert.equal(sha256File(join(app(target),"web","build-info.js")),versionHash);
  } finally {
    if (child.exitCode===null) { const done=once(child,"exit"); child.stdin.end("stop"); await done; }
  }
  rmSync(busy);
  report.active_host_preserved=true;
  install(target);
  assert.equal(pkg(target).version,version);
  assert.equal(sha256File(override),before);
  const verify=()=>spawnSync(cli,["verify-install","--json"],options);
  const fresh=verify();
  assert.equal(fresh.status,0,fresh.stderr);
  report.install=JSON.parse(fresh.stdout);
  assert.equal(report.install.ok,true);
  assert.equal(report.install.source_fingerprint,json(join(repo,"dist","build-info.json")).source_fingerprint);
  const stamp=join(app(target),"web","build-info.js");
  const saved=readFileSync(stamp);
  writeFileSync(stamp,"globalThis.adeClientBuild={};");
  const damaged=verify();
  assert.equal(damaged.status,1,damaged.stderr);
  writeFileSync(stamp,saved);
  report.mixed_client_rejected=true;
  const previous=target+".previous";
  const old=join(app(previous),"web","app.js");
  const original=readFileSync(old);
  writeFileSync(old,"stale");
  install(target,true,1);
  assert.deepEqual(readFileSync(stamp),saved);
  writeFileSync(old,original);
  report.changed_backup_rejected=true;
  writeFileSync(override,JSON.stringify({test:"updated-after-upgrade"}));
  const rotatedHash=sha256File(override);
  install(target,true);
  assert.equal(pkg(target).version,report.previous_version);
  assert.equal(sha256File(stamp),versionHash);
  assert.equal(sha256File(override),rotatedHash);
  report.updated_override_retained=true;
  report.rollback=true;
  rmSync(override);
  install(target,true);
  assert.equal(pkg(target).version,version);
  assert.deepEqual(readFileSync(stamp),saved);
  assert.equal(existsSync(override),false);
  report.removed_override_not_resurrected=true;
  assert.equal(verify().status,0);
  report.restore_update=true;
  report.private_override_preserved=true;
  console.log(JSON.stringify(report,null,2));
} finally {
  rmSync(sandbox,{recursive:true,force:true,maxRetries:5,retryDelay:300});
}
