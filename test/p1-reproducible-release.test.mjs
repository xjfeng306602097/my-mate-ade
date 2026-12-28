import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { computeSourceFingerprint, verifyDualTargetParity } from "../scripts/build-release.mjs";
import { auditManifests } from "../scripts/audit-release-pack.mjs";
import { stageCompanions } from "../scripts/stage-companions.mjs";
import { companionApk } from "../dist/phone/companion-apk.js";
import { MobileHost } from "../dist/phone/mobile.js";
import { parseSha256Sums, resolvePublicDownloadUrls, verifyArtifactChecksum } from "../dist/version.js";

function makeZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const body = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
    const lh = Buffer.alloc(30 + nameBuf.length);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 8);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(body.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(lh, 30);
    localParts.push(lh, body);

    const ch = Buffer.alloc(46 + nameBuf.length);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0, 10);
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

test("runtime refuses a same-version stale or substituted APK without breaking phone pairing", async t => {
  const root = mkdtempSync(join(tmpdir(), "ade-apk-proof-"));
  t.after(() => rmSync(root, {recursive:true,force:true,maxRetries:5}));
  for (const sub of ["web","dist"]) mkdirSync(join(root, sub));
  const identity = {version:"1.0.0",source_fingerprint:"a".repeat(64)};
  const client = "globalThis.adeClientBuild = Object.freeze(" + JSON.stringify(identity) + ");\n";
  const index = "connect-src 'self'";
  writeFileSync(join(root,"web","build-info.js"),client);
  writeFileSync(join(root,"web","index.html"),index);
  writeFileSync(join(root,"web","team.js"),"new");
  const filename = "My-Mate-ADE-1.0.0-release.apk";
  const file = join(root,"dist",filename);
  const install = (stamp, team) => {
    const bytes = makeZip([
      {name:"AndroidManifest.xml",data:"manifest"}, {name:"classes.dex",data:"dex"},
      {name:"assets/web/build-info.js",data:stamp}, {name:"assets/web/team.js",data:team},
      {name:"assets/web/index.html",data:index+" ws: wss:"},
    ]);
    writeFileSync(file, bytes);
    writeFileSync(file+".sha256",createHash("sha256").update(bytes).digest("hex")+"  "+filename+"\n");
    return bytes;
  };
  let status = "current";
  const apkFile = companionApk(root, [], () => ({...identity,status}));
  const host = new MobileHost({port:0,addresses:()=>["127.0.0.1"],apkFile,
    store:{load:()=>({devices:[]}),save:()=>{}}, dispatch: async()=>({})});
  t.after(()=>host.close());
  install(client.replace("a".repeat(64),"b".repeat(64)),"new");
  const first = await host.start("lan");
  assert.match(first.apkInfo.issue,/不一致/);
  assert.equal(first.apkDownload, undefined);
  assert.equal(first.enabled, true);
  install(client,"old");
  assert.equal(apkFile(true).filename,"");
  const expected = install(client,"new");
  const ok = apkFile(true);
  assert.deepEqual(ok.verifiedBytes,expected);
  const url = host.status().apkDownload.url;
  assert.deepEqual(Buffer.from(await (await fetch(url)).arrayBuffer()),expected);
  install(client,"old");
  assert.equal((await fetch(url)).status,404);
  writeFileSync(file+".sha256","0".repeat(64));
  assert.match(apkFile(true).issue,/SHA-256/);
  install(client,"new");
  status = "restart";
  assert.equal((await fetch(url)).status,404);
  assert.equal(host.status().enabled,true);
});

test("desktop bundles only the requested APK with a matching checksum and matching web assets", async (t) => {
  const repo = mkdtempSync(join(tmpdir(), "ade-apk-bundle-"));
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 4 }));
  const app = join(repo, "desktop");
  for (const dir of ["cloudflare-relay", "dist", "desktop/web", "desktop/dist"]) mkdirSync(join(repo, dir), { recursive: true });
  writeFileSync(join(repo, "package.json"), JSON.stringify({ version: "1.0.0" }));
  for (const name of ["worker.mjs", "wrangler.jsonc", ".dev.vars", "hosted-relay.local.json"]) {
    writeFileSync(join(repo, "cloudflare-relay", name), name);
  }
  const filename = "My-Mate-ADE-1.0.0-release.apk";
  const apk = join(repo, "dist", filename);
  const staged = join(app, "dist", filename);
  const bytes = makeZip([
    { name: "AndroidManifest.xml", data: "fixture" },
    { name: "classes.dex", data: "fixture" },
    { name: "assets/web/app.js", data: "current" },
  ]);
  writeFileSync(apk, bytes);
  writeFileSync(join(app, "web", "app.js"), "stale");
  stageCompanions(app, "", repo);
  assert.deepEqual(readdirSync(join(app, "cloudflare-relay")).sort(), ["worker.mjs", "wrangler.jsonc"]);
  assert.equal(existsSync(staged), false);
  assert.throws(() => stageCompanions(app, "release", repo), /SHA-256/);
  writeFileSync(apk + ".sha256", createHash("sha256").update(bytes).digest("hex"));
  assert.throws(() => stageCompanions(app, "release", repo), /stale APK/);
  assert.equal(existsSync(staged), false);
  writeFileSync(join(app, "web", "app.js"), "current");
  const host = new MobileHost({
    port: 0, addresses: () => ["127.0.0.1"],
    apkFile: () => ({ path: staged, filename }),
    store: { load: () => ({ devices: [] }), save: () => {} }, dispatch: async () => ({}),
  });
  t.after(() => host.close());
  const before = await host.start("lan");
  assert.equal(before.apkInfo.filename, "");
  assert.equal(before.apkDownload, undefined);
  assert.equal(stageCompanions(app, "release", repo).shared_files, 1);
  const status = host.status();
  assert.equal(status.apkInfo.filename, filename);
  const res = await fetch(status.apkDownload.url);
  assert.equal(res.status, 200);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
  rmSync(staged);
  assert.equal(host.status().apkDownload, undefined);
  assert.equal((await fetch(status.apkDownload.url)).status, 404);
});

test("packaged relay deploy --dry-run checks both inputs without changing the install or binding", (t) => {
  const app = mkdtempSync(join(tmpdir(), "ade-relay-dry-run-"));
  t.after(() => rmSync(app, { recursive: true, force: true, maxRetries: 4 }));
  const cli = join(app, "scripts", "ade-cli.mjs");
  const bin = join(app, "cloudflare-relay", "node_modules", "wrangler", "bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(app, "scripts"));
  mkdirSync(join(app, "store"));
  copyFileSync(new URL("../scripts/ade-cli.mjs", import.meta.url), cli);
  copyFileSync(new URL("../package.json", import.meta.url), join(app, "package.json"));
  stageCompanions(app);
  const saved = join(app, "store", "hosted-relay.json");
  writeFileSync(saved, "{}");
  writeFileSync(join(bin, "wrangler.js"), `
    const fs = require("node:fs");
    const assert = require("node:assert/strict");
    assert.ok(process.argv.includes("--dry-run"));
    const cfg = JSON.parse(fs.readFileSync("wrangler.jsonc", "utf8"));
    assert.ok(fs.existsSync(cfg.main));
    fs.mkdirSync(".wrangler");
  `);
  const args = [cli, "relay", "deploy", "--dry-run", "--json", "--store", join(app, "store")];
  const opts = { cwd: app, encoding: "utf8", env: { ...process.env, npm_config_offline: "true" }, stdio: "pipe" };
  assert.deepEqual(JSON.parse(execFileSync(process.execPath, args, opts)), { ok: true, dry_run: true });
  assert.equal(readFileSync(saved, "utf8"), "{}");
  assert.equal(existsSync(join(app, "cloudflare-relay", ".wrangler")), false);
  rmSync(join(app, "cloudflare-relay", "worker.mjs"));
  assert.throws(() => execFileSync(process.execPath, args, opts), /worker\.mjs/);
});

test("P1 reproducible release: source fingerprint is deterministic and dual-target parity detects web drift", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ade-p1-release-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));

  const fp1 = computeSourceFingerprint();
  const fp2 = computeSourceFingerprint();
  assert.equal(fp1.sha256, fp2.sha256);
  assert.ok(fp1.file_count > 50);

  const indexHtml = `<meta http-equiv="Content-Security-Policy" content="connect-src 'self'">`;
  const androidHtml = `<meta http-equiv="Content-Security-Policy" content="connect-src 'self' ws: wss:">`;
  const appJs = "console.log('same-source');\n";

  const desktopZip = join(dir, "desktop.zip");
  const apkMatching = join(dir, "match.apk");
  const apkDrifted = join(dir, "drift.apk");

  writeFileSync(desktopZip, makeZip([
    { name: "resources/app/web/index.html", data: indexHtml },
    { name: "resources/app/web/app.js", data: appJs },
  ]));
  writeFileSync(apkMatching, makeZip([
    { name: "assets/web/index.html", data: androidHtml },
    { name: "assets/web/app.js", data: appJs },
  ]));
  writeFileSync(apkDrifted, makeZip([
    { name: "assets/web/index.html", data: androidHtml },
    { name: "assets/web/app.js", data: "console.log('stale-mobile-build');\n" },
  ]));

  const okParity = verifyDualTargetParity(desktopZip, apkMatching);
  assert.equal(okParity.ok, true);
  assert.equal(okParity.shared_files, 2);

  const badParity = verifyDualTargetParity(desktopZip, apkDrifted);
  assert.equal(badParity.ok, false);
  assert.match(badParity.errors[0], /drift.*web\/app\.js/i);
});

test("P1 reproducible release: manifest hash drift is rejected and public download checksums verify accurately", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ade-p1-manifest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));

  const realHash = createHash("sha256").update("archive-bytes").digest("hex");
  const staleHash = "a".repeat(64);
  mkdirSync(join(dir, "packaging", "scoop"), { recursive: true });
  mkdirSync(join(dir, "packaging", "winget"), { recursive: true });
  writeFileSync(
    join(dir, "packaging", "scoop", "my-mate-ade.json"),
    JSON.stringify({ version: "0.8.15", architecture: { "64bit": { hash: staleHash } } })
  );
  writeFileSync(
    join(dir, "packaging", "winget", "MyMate.ADE.yaml"),
    `PackageVersion: "0.8.15"\nInstallerSha256: ${staleHash.toUpperCase()}\n`
  );

  const drift = auditManifests(dir, "0.8.15", { requireWinHash: true, expectedWinSha: realHash });
  assert.equal(drift.ok, false);
  assert.ok(drift.errors.some((e) => e.includes("Scoop manifest hash drift")));
  assert.ok(drift.errors.some((e) => e.includes("Winget manifest InstallerSha256 drift")));

  // Public download URLs & SHA256SUMS parser
  const urls = resolvePublicDownloadUrls("my-mate-ade/my-mate-ade", "0.8.15", "win32");
  assert.equal(urls.recommended_url, "https://github.com/my-mate-ade/my-mate-ade/releases/download/v0.8.15/My-Mate-ADE-0.8.15-Windows-x64.zip");
  assert.equal(urls.windows_x64_setup, "https://github.com/my-mate-ade/my-mate-ade/releases/download/v0.8.15/My-Mate-ADE-0.8.15-Windows-x64-Setup.exe");
  assert.equal(urls.android_apk, "https://github.com/my-mate-ade/my-mate-ade/releases/download/v0.8.15/My-Mate-ADE-0.8.15-debug.apk");
  const parsedSums = parseSha256Sums(`${realHash}  My-Mate-ADE-0.8.15-Windows-x64.zip\n`);
  assert.equal(parsedSums.get("My-Mate-ADE-0.8.15-Windows-x64.zip"), realHash);
  assert.equal(verifyArtifactChecksum(Buffer.from("archive-bytes"), realHash).ok, true);
  assert.equal(verifyArtifactChecksum(Buffer.from("tampered"), realHash).ok, false);
});
