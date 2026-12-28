import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { auditArtifactChecksums, auditManifests } from "../scripts/audit-release-pack.mjs";
import {
  computeSourceFingerprint,
  getReleaseArtifacts,
  writeReleaseManifest,
  ZERO_SHA256,
} from "../scripts/build-release.mjs";
import { generateManifests, resolveArtifactSha256 } from "../scripts/generate-manifests.mjs";
import { getReleaseArtifactTargets } from "../dist/version.js";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

function makeStoredZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const body = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
    const lh = Buffer.alloc(30 + nameBuf.length);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(body.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(lh, 30);
    localParts.push(lh, body);

    const ch = Buffer.alloc(46 + nameBuf.length);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(body.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    nameBuf.copy(ch, 46);
    centralParts.push(ch);
    offset += lh.length + body.length;
  }
  const cd = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cd, eocd]);
}

function makeFixtureRepo(dir, version = "0.9.1") {
  mkdirSync(join(dir, "dist"), { recursive: true });
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "web"), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "my-mate-ade", version, private: true, repository: "https://github.com/acme/ade.git" })
  );
  writeFileSync(join(dir, "src", "index.ts"), "export const ok = true;\n");
  writeFileSync(join(dir, "web", "index.html"), `<meta http-equiv="Content-Security-Policy" content="connect-src 'self'">`);
  writeFileSync(join(dir, "web", "app.js"), "console.log('v1');\n");
}

test("OPT-03: release artifact target matrix stays identical between src/version.ts and scripts/build-release.mjs", () => {
  const fromScripts = getReleaseArtifacts("0.9.1").map(({ id, filename, required }) => ({ id, filename, required }));
  const fromVersion = getReleaseArtifactTargets("0.9.1").map(({ id, filename, required }) => ({ id, filename, required }));
  assert.deepEqual(fromVersion, fromScripts);
  assert.deepEqual(
    fromScripts.filter((x) => x.required).map((x) => x.id),
    ["windows-x64", "windows-x64-setup", "macos-arm64", "linux-x64"]
  );
});

test("OPT-03: generateManifests enforces full required target matrix, rejects all-zero and mismatched sidecars", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ade-opt03-gen-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  const ver = "0.9.1";
  makeFixtureRepo(dir, ver);
  const dist = join(dir, "dist");

  const winZip = `My-Mate-ADE-${ver}-Windows-x64.zip`;
  const winSetup = `My-Mate-ADE-${ver}-Windows-x64-Setup.exe`;
  const macZip = `My-Mate-ADE-${ver}-macOS-arm64.zip`;
  const linuxTar = `My-Mate-ADE-${ver}-Linux-x64.tar.gz`;
  const apkRel = `My-Mate-ADE-${ver}-release.apk`;

  const winBytes = Buffer.from("win-zip-bytes");
  writeFileSync(join(dist, winZip), winBytes);
  writeFileSync(join(dist, winZip + ".sha256"), `${"a".repeat(64)}  ${winZip}\n`);

  // Mismatch between sidecar and actual archive rejected even in non-strict mode
  const mismatch = resolveArtifactSha256(dist, winZip);
  assert.equal(mismatch.real, false);
  assert.equal(mismatch.source, "mismatch");
  assert.throws(() => generateManifests({ repoRoot: dir, shaDir: dist, strict: false }), /Sidecar checksum drift/);

  // Fix sidecar, add macOS, leave Setup.exe and Linux missing -> strict MUST reject
  writeFileSync(join(dist, winZip + ".sha256"), `${sha256(winBytes)}  ${winZip}\n`);
  writeFileSync(join(dist, macZip + ".sha256"), `${"2".repeat(64)}  ${macZip}\n`);
  assert.throws(
    () => generateManifests({ repoRoot: dir, shaDir: dist, strict: true }),
    /Windows-x64-Setup\.exe[\s\S]*Linux-x64\.tar\.gz|Linux-x64\.tar\.gz[\s\S]*Windows-x64-Setup\.exe/
  );

  // All-zero sidecar rejected
  writeFileSync(join(dist, winSetup + ".sha256"), `${ZERO_SHA256}  ${winSetup}\n`);
  writeFileSync(join(dist, linuxTar + ".sha256"), `${"4".repeat(64)}  ${linuxTar}\n`);
  assert.throws(() => generateManifests({ repoRoot: dir, shaDir: dist, strict: true }), /All-zero/);

  // Complete 4 required targets succeed in strict mode
  writeFileSync(join(dist, winSetup + ".sha256"), `${"3".repeat(64)}  ${winSetup}\n`);
  const ok = generateManifests({ repoRoot: dir, shaDir: dist, strict: true });
  assert.equal(ok.sumsCount, 4);
  assert.match(readFileSync(join(dir, "packaging", "homebrew", "my-mate-ade.rb"), "utf8"), new RegExp(`sha256 "${"2".repeat(64)}"`));

  // --require-android fails until release.apk sidecar exists
  assert.throws(() => generateManifests({ repoRoot: dir, shaDir: dist, strict: true, requireAndroid: true }), /release\.apk/);
  writeFileSync(join(dist, apkRel + ".sha256"), `${"5".repeat(64)}  ${apkRel}\n`);
  const okAndroid = generateManifests({ repoRoot: dir, shaDir: dist, strict: true, requireAndroid: true });
  assert.equal(okAndroid.sumsCount, 5);
});

test("OPT-03: auditManifests & auditArtifactChecksums separate local vs release mode, check Homebrew zero hash, source fingerprint, and parity", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ade-opt03-audit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  const ver = "0.9.1";
  makeFixtureRepo(dir, ver);
  const dist = join(dir, "dist");

  const winZipName = `My-Mate-ADE-${ver}-Windows-x64.zip`;
  const winSetupName = `My-Mate-ADE-${ver}-Windows-x64-Setup.exe`;
  const macZipName = `My-Mate-ADE-${ver}-macOS-arm64.zip`;
  const linuxTarName = `My-Mate-ADE-${ver}-Linux-x64.tar.gz`;
  const apkName = `My-Mate-ADE-${ver}-release.apk`;

  const winBytes = makeStoredZip([
    { name: "resources/app/web/index.html", data: readFileSync(join(dir, "web", "index.html")) },
    { name: "resources/app/web/app.js", data: readFileSync(join(dir, "web", "app.js")) },
  ]);
  const apkBytes = makeStoredZip([
    { name: "assets/web/index.html", data: `<meta http-equiv="Content-Security-Policy" content="connect-src 'self' ws: wss:">` },
    { name: "assets/web/app.js", data: readFileSync(join(dir, "web", "app.js")) },
  ]);
  writeFileSync(join(dist, winZipName), winBytes);
  writeFileSync(join(dist, winZipName + ".sha256"), `${sha256(winBytes)}  ${winZipName}\n`);
  writeFileSync(join(dist, apkName), apkBytes);
  writeFileSync(join(dist, apkName + ".sha256"), `${sha256(apkBytes)}  ${apkName}\n`);

  // Generate local manifests (macOS is still all-zeros)
  generateManifests({ repoRoot: dir, shaDir: dist, strict: false });
  const fp = computeSourceFingerprint(dir);
  writeReleaseManifest(dir, { fingerprint: { ...fp, dirty: false } });

  // Local mode passes when Windows+APK match (even though Homebrew hash is all-zeros and macOS/Linux absent)
  const localManifests = auditManifests(dir, ver, { mode: "local", requireWinHash: true, expectedWinSha: sha256(winBytes) });
  assert.equal(localManifests.ok, true, localManifests.errors.join("; "));
  const winget=join(dir,"packaging","winget","MyMate.ADE.yaml");
  const aliases=readFileSync(winget,"utf8");
  assert.match(aliases,/RelativeFilePath: ade\.exe/);
  writeFileSync(winget,aliases.replace("RelativeFilePath: ade.exe","RelativeFilePath: ade.cmd"));
  assert.ok(auditManifests(dir,ver).errors.some(e=>e.includes(".exe aliases")));
  writeFileSync(winget,aliases);
  const localChecksums = auditArtifactChecksums(dir, ver, { mode: "local" });
  assert.equal(localChecksums.ok, true, localChecksums.errors.join("; "));
  assert.equal(localChecksums.parity?.ok, true);

  // Release mode rejects all-zero Homebrew hash and missing required targets
  const relManifests = auditManifests(dir, ver, { mode: "release" });
  assert.equal(relManifests.ok, false);
  assert.ok(relManifests.errors.some((e) => e.includes("Homebrew Cask sha256 is still all-zeros")));
  const relChecksums = auditArtifactChecksums(dir, ver, { mode: "release" });
  assert.equal(relChecksums.ok, false);
  assert.ok(relChecksums.errors.some((e) => e.includes(winSetupName)));
  assert.ok(relChecksums.errors.some((e) => e.includes(macZipName)));
  assert.ok(relChecksums.errors.some((e) => e.includes(linuxTarName)));

  // Populate remaining required artifacts and re-run release mode -> passes cleanly
  for (const [name, content] of [
    [winSetupName, "setup-bytes"],
    [macZipName, "mac-zip-bytes"],
    [linuxTarName, "linux-tar-bytes"],
  ]) {
    writeFileSync(join(dist, name), content);
    writeFileSync(join(dist, name + ".sha256"), `${sha256(content)}  ${name}\n`);
  }
  generateManifests({ repoRoot: dir, shaDir: dist, strict: true, requireAndroid: true });
  writeReleaseManifest(dir, { fingerprint: { ...fp, dirty: false } });
  const fullRelManifests = auditManifests(dir, ver, {
    mode: "release",
    expectedWinSha: sha256(winBytes),
    expectedMacSha: sha256("mac-zip-bytes"),
  });
  assert.equal(fullRelManifests.ok, true, fullRelManifests.errors.join("; "));
  const fullRelChecksums = auditArtifactChecksums(dir, ver, { mode: "release", requireAndroidRelease: true });
  assert.equal(fullRelChecksums.ok, true, fullRelChecksums.errors.join("; "));

  // A matching pair of JSON files still needs to match the exact package set and the actual web digest.
  const manifestPaths = ["release-manifest.json",`release-manifest-${ver}.json`].map(f=>join(dist,f));
  const original = JSON.parse(readFileSync(manifestPaths[0],"utf8"));
  const runMutation = mutate => {
    const altered=structuredClone(original);
    mutate(altered);
    for(const file of manifestPaths) writeFileSync(file,JSON.stringify(altered));
    assert.equal(auditArtifactChecksums(dir,ver,{mode:"release"}).ok,false);
  };
  runMutation(m=>{delete m.dual_target_parity});
  runMutation(m=>{m.dual_target_parity.web_assets_sha256="a".repeat(64)});
  runMutation(m=>{m.dual_target_parity.shared_files="2"});
  runMutation(m=>{m.artifacts.push({...m.artifacts[0],filename:"extra.zip"})});
  runMutation(m=>{m.artifacts[0].public_url="https://example.invalid/substitute"});
  runMutation(m=>{delete m.artifacts[0].size});
  for(const file of manifestPaths) writeFileSync(file,JSON.stringify(original));
  const sums=join(dist,"SHA256SUMS.txt"), good=readFileSync(sums,"utf8");
  for(const suffix of [good.split("\n")[0],"b".repeat(64)+"  bad.zip"]){
    writeFileSync(sums,good+suffix+"\n");
    assert.equal(auditArtifactChecksums(dir,ver,{mode:"release"}).ok,false);
  }
  writeFileSync(sums,good);
  assert.throws(()=>generateManifests({repoRoot:dir,strict:true,verifyBuilds:true}), /Setup.exe payload/);
  assert.equal(auditArtifactChecksums(dir,ver,{mode:"release"}).ok,true);

  // Source drift: warning in local mode, blocker in release mode
  writeFileSync(join(dir, "src", "index.ts"), "export const ok = false;\n");
  const afterEditLocal = auditArtifactChecksums(dir, ver, { mode: "local" });
  assert.equal(afterEditLocal.ok, true);
  assert.ok(afterEditLocal.warnings.some((w) => w.includes("source_fingerprint drift")));
  const afterEditRel = auditArtifactChecksums(dir, ver, { mode: "release" });
  assert.equal(afterEditRel.ok, false);
  assert.ok(afterEditRel.errors.some((e) => e.includes("source_fingerprint drift")));

  // Dirty source flag rejected in release mode
  const newFp = computeSourceFingerprint(dir);
  writeReleaseManifest(dir, { fingerprint: { ...newFp, dirty: true } });
  const dirtyRel = auditArtifactChecksums(dir, ver, { mode: "release" });
  assert.equal(dirtyRel.ok, false);
  assert.ok(dirtyRel.errors.some((e) => e.includes("source_dirty=true")));

  // Tampered dual-target APK fails parity even if hashes are updated
  const driftedApk = makeStoredZip([
    { name: "assets/web/index.html", data: `<meta http-equiv="Content-Security-Policy" content="connect-src 'self' ws: wss:">` },
    { name: "assets/web/app.js", data: "console.log('stale');\n" },
  ]);
  writeFileSync(join(dist, apkName), driftedApk);
  writeFileSync(join(dist, apkName + ".sha256"), `${sha256(driftedApk)}  ${apkName}\n`);
  generateManifests({ repoRoot: dir, shaDir: dist, strict: true, requireAndroid: true });
  writeReleaseManifest(dir, { fingerprint: { ...newFp, dirty: false } });
  const parityFail = auditArtifactChecksums(dir, ver, { mode: "release" });
  assert.equal(parityFail.ok, false);
  assert.ok(parityFail.errors.some((e) => e.includes("Dual-target web asset drift")));
});

test("OPT-03: release sidecar-only audit rejects missing/invalid artifacts, malformed manifests, duplicate entries, and zero shared parity files", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ade-opt03-struct-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  const ver = "0.9.1";
  makeFixtureRepo(dir, ver);
  const dist = join(dir, "dist");
  const fp = computeSourceFingerprint(dir);

  const required = [
    [`My-Mate-ADE-${ver}-Windows-x64.zip`, "1".repeat(64)],
    [`My-Mate-ADE-${ver}-Windows-x64-Setup.exe`, "2".repeat(64)],
    [`My-Mate-ADE-${ver}-macOS-arm64.zip`, "3".repeat(64)],
    [`My-Mate-ADE-${ver}-Linux-x64.tar.gz`, "4".repeat(64)],
  ];
  for (const [name, hash] of required) {
    writeFileSync(join(dist, name + ".sha256"), `${hash}  ${name}\n`);
  }
  generateManifests({ repoRoot: dir, shaDir: dist, strict: true });
  const { manifest: validManifest } = writeReleaseManifest(dir, { fingerprint: { ...fp, dirty: false } });
  const manifestPath = join(dist, "release-manifest.json");
  const versionedPath = join(dist, `release-manifest-${ver}.json`);

  // Baseline valid sidecar-only release audit passes
  const baseline = auditArtifactChecksums(dir, ver, { mode: "release", allowSidecarOnly: true });
  assert.equal(baseline.ok, true, baseline.errors.join("; "));

  // Missing `artifacts` or non-array `artifacts` fails in release sidecar-only mode (and local mode)
  for (const badArtifacts of [undefined, null, {}, "bad"]) {
    const mutated = { ...validManifest };
    if (badArtifacts === undefined) delete mutated.artifacts;
    else mutated.artifacts = badArtifacts;
    const raw = JSON.stringify(mutated, null, 2);
    writeFileSync(manifestPath, raw);
    writeFileSync(versionedPath, raw);
    const resRel = auditArtifactChecksums(dir, ver, { mode: "release", allowSidecarOnly: true });
    assert.equal(resRel.ok, false, `expected failure for artifacts=${JSON.stringify(badArtifacts)}`);
    assert.ok(resRel.errors.some((e) => e.includes("missing valid artifacts array")), resRel.errors.join("; "));
    const resLocal = auditArtifactChecksums(dir, ver, { mode: "local" });
    assert.equal(resLocal.ok, false);
  }

  // Invalid artifact entry (missing filename) and duplicate filename fail cleanly without throwing
  for (const [badList, pattern] of [
    [[null, ...validManifest.artifacts], /invalid artifact entry/],
    [[{ sha256: "1".repeat(64) }, ...validManifest.artifacts], /invalid artifact entry/],
    [[...validManifest.artifacts, validManifest.artifacts[0]], /duplicate artifact entry/],
    [[{ ...validManifest.artifacts[0], size: 0 }, ...validManifest.artifacts.slice(1)], /invalid size/],
  ]) {
    const raw = JSON.stringify({ ...validManifest, artifacts: badList });
    writeFileSync(manifestPath, raw);
    writeFileSync(versionedPath, raw);
    const res = auditArtifactChecksums(dir, ver, { mode: "release", allowSidecarOnly: true });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => pattern.test(e)), res.errors.join("; "));
  }

  // Malformed JSON and non-object JSON fail cleanly
  for (const raw of ["{broken", "null", "[]"]) {
    writeFileSync(manifestPath, raw);
    const res = auditArtifactChecksums(dir, ver, { mode: "release", allowSidecarOnly: true });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes("Invalid release-manifest.json")), res.errors.join("; "));
  }

  // Versioned manifest missing `artifacts` diverges from manifest with empty `artifacts: []`
  writeFileSync(manifestPath, JSON.stringify({ ...validManifest, artifacts: [] }));
  const withoutArtifacts = { ...validManifest };
  delete withoutArtifacts.artifacts;
  writeFileSync(versionedPath, JSON.stringify(withoutArtifacts));
  const div = auditArtifactChecksums(dir, ver, { mode: "release", allowSidecarOnly: true });
  assert.equal(div.ok, false);
  assert.ok(div.errors.some((e) => e.includes("diverges")), div.errors.join("; "));

  // Invalid dual_target_parity (missing ok or zero shared_files) fails
  for (const badParity of [{ ok: false, shared_files: 1 }, { shared_files: 1 }, { ok: true, shared_files: 0 }]) {
    const raw = JSON.stringify({ ...validManifest, dual_target_parity: badParity });
    writeFileSync(manifestPath, raw);
    writeFileSync(versionedPath, raw);
    const res = auditArtifactChecksums(dir, ver, { mode: "release", allowSidecarOnly: true });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes("dual_target_parity")), res.errors.join("; "));
  }

  // Zero shared web assets between desktop ZIP and APK MUST fail audit with an explicit error
  const emptyZip = makeStoredZip([{ name: "README.md", data: "hi" }]);
  const winName = `My-Mate-ADE-${ver}-Windows-x64.zip`;
  const apkName = `My-Mate-ADE-${ver}-release.apk`;
  writeFileSync(join(dist, winName), emptyZip);
  writeFileSync(join(dist, winName + ".sha256"), `${sha256(emptyZip)}  ${winName}\n`);
  writeFileSync(join(dist, apkName), emptyZip);
  writeFileSync(join(dist, apkName + ".sha256"), `${sha256(emptyZip)}  ${apkName}\n`);
  generateManifests({ repoRoot: dir, shaDir: dist, strict: true, requireAndroid: true });
  writeReleaseManifest(dir, { fingerprint: { ...fp, dirty: false } });
  const zeroParity = auditArtifactChecksums(dir, ver, { mode: "local" });
  assert.equal(zeroParity.ok, false);
  assert.ok(zeroParity.errors.some((e) => e.includes("dual_target_parity") || e.includes("no shared web assets")), zeroParity.errors.join("; "));
});

test("OPT-03: build-release.mjs --check-only delegates directly to audit-release-pack without writing manifests", async () => {
  const src = readFileSync(new URL("../scripts/build-release.mjs", import.meta.url), "utf8");
  const checkIdx = src.indexOf("if (checkOnly) {");
  const auditIdx = src.indexOf("audit-release-pack.mjs", checkIdx);
  const returnIdx = src.indexOf("return;", auditIdx);
  const genIdx = src.indexOf("generate-manifests.mjs");
  assert.ok(checkIdx > 0 && auditIdx > checkIdx && returnIdx > auditIdx && genIdx > returnIdx);
});

test("Linux distribution recomputes actual packaged runtime bytes and rejects extra, private and stale entries",async t=>{
  const {execFileSync}=await import("node:child_process");
  const {clientInfo,clientScript,runtimeModules}=await import("../scripts/build-info.mjs");
  const {verifyDistribution}=await import("../scripts/verify-distribution.mjs");
  const {default:buildFiles}=await import("../src/build-files.cjs");
  const root=mkdtempSync(join(tmpdir(),"ade-linux-audit-"));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}));
  const stage=join(root,"stage"),app=join(stage,"resources","app");
  for(const dir of ["dist/phone","dist/agents","scripts","web/vendor"]) mkdirSync(join(app,dir),{recursive:true});
  const pkg=JSON.stringify({version:"0.0.9"});
  writeFileSync(join(root,"package.json"),pkg);
  const info=clientInfo(root);
  writeFileSync(join(app,"package.json"),pkg);
  writeFileSync(join(app,"scripts","ade-cli.mjs"),"//cli");
  for (const file of runtimeModules)
    writeFileSync(join(app,file),file==="web/build-info.js" ? clientScript(info) : file);
  const runtime=buildFiles.runtimeDigest(app);
  const layout=Object.fromEntries(buildFiles.runtimePaths(app).map(f=>[f,readFileSync(join(app,f)).length]));
  writeFileSync(join(app,"dist/build-info.json"),JSON.stringify({...info,built_at:new Date().toISOString(),
    runtime_fingerprint:runtime.sha256,runtime_files:runtime.file_count,runtime_sizes:layout}));
  const check=()=>{
    execFileSync("tar",["-czf",join(root,"My-Mate-ADE-0.0.9-Linux-x64.tar.gz"),"-C",stage,"."],{windowsHide:true});
    return verifyDistribution(root,root);
  };
  assert.deepEqual(check().verified,["linux-x64"]);
  writeFileSync(join(app,"web/app.js"),"web/old.js");
  assert.throws(check,/inconsistent/);
  writeFileSync(join(app,"web/app.js"),"web/app.js");
  writeFileSync(join(app,"web/extra.js"),"");
  assert.throws(check,/inventory/);
  writeFileSync(join(app,"hosted-relay.local.json"),"{}");
  assert.throws(check,/private/);
});
