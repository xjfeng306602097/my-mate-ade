#!/usr/bin/env node
/**
 * Source-pinned dual-target release builder & parity verifier.
 *
 * Pins a single source tree fingerprint before building BOTH Desktop (Windows public ZIP)
 * and Android APK, asserts zero source drift across both builds, verifies byte-for-byte
 * web/ asset parity between Desktop ZIP and Android APK (accounting for Android WebView CSP),
 * writes dist/release-manifest.json, refreshes packaging/ manifests + SHA256SUMS.txt,
 * and runs audit-release-pack.mjs.
 *
 * Usage:
 *   node scripts/build-release.mjs [--offline] [--skip-android] [--check-only]
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
import buildFiles from "../src/build-files.cjs";
import { verifyMacProof } from "./verify-macos-release.mjs";
import { releaseSignatures } from "./verify-release-signatures.mjs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

const root = fileURLToPath(new URL("../", import.meta.url));
export const ZERO_SHA256 = "0".repeat(64);

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

export function sha256File(filePath, chunkBytes = 1024 * 1024) {
  const hasher = createHash("sha256");
  const buf = Buffer.allocUnsafe(chunkBytes);
  const fd = openSync(filePath, "r");
  try {
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hasher.update(n === buf.length ? buf : buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return hasher.digest("hex");
}

// Keep aligned with src/version.ts getReleaseArtifactTargets() and .github/workflows/release.yml.
export function getReleaseArtifacts(version) {
  const v = String(version || "").trim().replace(/^v/i, "");
  return [
    { id: "windows-x64", target: "desktop", platform: "windows-x64", required: true, filename: `My-Mate-ADE-${v}-Windows-x64.zip` },
    { id: "windows-x64-setup", target: "desktop", platform: "windows-x64", kind: "installer", required: true, filename: `My-Mate-ADE-${v}-Windows-x64-Setup.exe` },
    { id: "macos-arm64", target: "desktop", platform: "macos-arm64", required: true, filename: `My-Mate-ADE-${v}-macOS-arm64.zip` },
    { id: "linux-x64", target: "desktop", platform: "linux-x64", required: true, filename: `My-Mate-ADE-${v}-Linux-x64.tar.gz` },
    { id: "android-release", target: "mobile", platform: "android", required: false, signed_release: true, filename: `My-Mate-ADE-${v}-release.apk` },
    { id: "android-debug", target: "mobile", platform: "android", required: false, signed_release: false, filename: `My-Mate-ADE-${v}-debug.apk` },
    { id: "node-sdk", target: "sdk", platform: "node", required: false, filename: `my-mate-ade-sdk-${v}.tgz` },
  ];
}

export function computeSourceFingerprint(repoRoot = root) {
  const digest = buildFiles.sourceDigest(repoRoot);
  let commit = "unknown";
  let dirty = false;
  try {
    const git = args => execFileSync("git", ["-C", repoRoot, ...args], { encoding: "utf8", stdio:["ignore","pipe","ignore"] }).trim();
    commit = git(["rev-parse", "HEAD"]);
    dirty = git(["status", "--porcelain"]).length > 0;
  } catch { /* non-git source export */ }
  return {
    ...digest,
    commit,
    dirty,
  };
}

export function readZipFileMap(zipPath, prefixFilter = "") {
  const buf = readFileSync(zipPath);
  const minEocd = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minEocd; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error(`Invalid ZIP archive (missing EOCD): ${zipPath}`);
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  let cursor = cdOffset;
  const map = new Map();
  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== 0x02014b50) break;
    const method = buf.readUInt16LE(cursor + 10);
    const compSize = buf.readUInt32LE(cursor + 20);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localOff = buf.readUInt32LE(cursor + 42);
    const rawName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8").replace(/\\/g, "/");
    cursor += 46 + nameLen + extraLen + commentLen;
    if (rawName.endsWith("/")) continue;
    if (prefixFilter && !rawName.startsWith(prefixFilter)) continue;
    const localNameLen = buf.readUInt16LE(localOff + 26);
    const localExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + localNameLen + localExtraLen;
    const slice = buf.subarray(start, start + compSize);
    const bytes = method === 0 ? slice : method === 8 ? inflateRawSync(slice) : null;
    if (!bytes || map.has(rawName)) throw Error(`Unsupported or duplicate ZIP entry: ${rawName}`);
    map.set(rawName, bytes);
  }
  return map;
}

export function verifyDualTargetParity(desktopZipPath, androidApkPath) {
  if (!existsSync(desktopZipPath)) {
    return { ok: false, shared_files: 0, web_assets_sha256: "", errors: [`Missing desktop archive: ${desktopZipPath}`] };
  }
  if (!existsSync(androidApkPath)) {
    return { ok: false, shared_files: 0, web_assets_sha256: "", errors: [`Missing Android APK: ${androidApkPath}`] };
  }
  const desktopWeb = readZipFileMap(desktopZipPath, "resources/app/web/");
  const androidWeb = readZipFileMap(androidApkPath, "assets/web/");
  return compareWebAssets(desktopWeb, androidWeb);
}

export function compareWebAssets(desktopWeb, androidWeb) {
  const errors = [];
  const digest = createHash("sha256");
  let shared = 0;
  const desktopKeys = [...desktopWeb.keys()].filter(k => k.startsWith("resources/app/web/"))
    .map(k => k.slice("resources/app/web/".length)).sort();
  for (const key of androidWeb.keys()) {
    if (!key.startsWith("assets/web/")) continue;
    const rel = key.slice("assets/web/".length);
    if (/\.(js|css|svg|png|html|txt|webmanifest)$/i.test(rel) && !desktopWeb.has("resources/app/web/" + rel))
      errors.push("Desktop archive missing web asset present in Android APK: web/" + rel);
  }
  for (const rel of desktopKeys) {
    if (!/\.(js|css|svg|png|html|txt|webmanifest)$/i.test(rel)) continue;
    const dBytes = desktopWeb.get("resources/app/web/" + rel);
    const aBytes = androidWeb.get("assets/web/" + rel);
    if (!aBytes) {
      errors.push(`Android APK missing web asset present in desktop archive: web/${rel}`);
      continue;
    }
    let normalizedAndroid = aBytes;
    if (rel === "index.html") {
      // Android WebView intentionally expands connect-src 'self' -> connect-src 'self' ws: wss:
      normalizedAndroid = Buffer.from(aBytes.toString("utf8").replace("connect-src 'self' ws: wss:", "connect-src 'self'"), "utf8");
    }
    if (!dBytes.equals(normalizedAndroid)) {
      errors.push(`Dual-target web asset drift detected between Desktop ZIP and Android APK: web/${rel}`);
      continue;
    }
    shared++;
    digest.update(rel + "\0" + sha256(dBytes) + "\n");
  }
  return {
    ok: errors.length === 0 && shared > 0,
    shared_files: shared,
    web_assets_sha256: digest.digest("hex"),
    errors,
  };
}

export function resolveRepoSlug(pkg, env = process.env) {
  const fromEnv = env.MY_MATE_ADE_GITHUB_REPO?.trim();
  if (fromEnv && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fromEnv)) return fromEnv;
  const raw = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url || "";
  const m = /github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(raw);
  return m ? m[1] : "my-mate-ade/my-mate-ade";
}

export function readSha256Sidecar(sidecarPath) {
  if (!existsSync(sidecarPath)) return "";
  const match = /^([a-f0-9]{64})(?:[ \t]+\*?([^\r\n]+))?$/i.exec(readFileSync(sidecarPath, "utf8").trim());
  if (!match || (match[2] && match[2] !== basename(sidecarPath, ".sha256"))) return "";
  return match[1].toLowerCase();
}

export function writeReleaseManifest(repoRoot = root, opts = {}) {
  const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  const version = pkg.version;
  const repo = resolveRepoSlug(pkg);
  const baseRelease = `https://github.com/${repo}/releases/download/v${version}`;
  const distDir = join(repoRoot, "dist");
  mkdirSync(distDir, { recursive: true });

  const candidates = getReleaseArtifacts(version).map(({ id: _id, required: _req, ...rest }) => rest);

  const artifacts = [];
  for (const item of candidates) {
    const full = join(distDir, item.filename);
    if (existsSync(full)) {
      artifacts.push({
        ...item,
        size: statSync(full).size,
        sha256: sha256File(full),
        public_url: `${baseRelease}/${item.filename}`,
      });
      continue;
    }
    const sidecarHash = readSha256Sidecar(full + ".sha256");
    if (sidecarHash && sidecarHash !== ZERO_SHA256) {
      artifacts.push({
        ...item,
        sha256: sidecarHash,
        public_url: `${baseRelease}/${item.filename}`,
      });
    }
  }

  const fp = opts.fingerprint ?? computeSourceFingerprint(repoRoot);
  const winZip = join(distDir, `My-Mate-ADE-${version}-Windows-x64.zip`);
  const releaseApkPath = join(distDir, `My-Mate-ADE-${version}-release.apk`);
  const debugApkPath = join(distDir, `My-Mate-ADE-${version}-debug.apk`);
  const apkPath = existsSync(releaseApkPath) ? releaseApkPath : debugApkPath;
  const parity = existsSync(winZip) && existsSync(apkPath)
    ? verifyDualTargetParity(winZip, apkPath)
    : undefined;

  const evidence = releaseSignatures(repoRoot);
  const mac = verifyMacProof(repoRoot,version,fp.sha256,process.env.ADE_MAC_PROOF_SHA256);
  const signing = {
    windows_authenticode: evidence.windows.valid,
    android_release_keystore: evidence.android.valid,
    macos_developer_id: mac.valid,
    macos_notarized: mac.valid,
  };
  if (opts.requirePublishers && (!evidence.ok || !parity?.ok || !mac.valid))
    throw Error(["Public distribution blocked",...evidence.issues,...(parity?.errors || []),...(!mac.valid?[mac.reason]:[])].join(" | "));

  const manifest = {
    schema_version: 1,
    version,
    repo,
    source_commit: fp.commit,
    source_dirty: fp.dirty,
    source_fingerprint: fp.sha256,
    source_files: fp.file_count,
    built_at: new Date().toISOString(),
    signing,
    signature_checks: evidence,
    macos_verification: mac,
    ...(parity ? { dual_target_parity: { ok: parity.ok, shared_files: parity.shared_files, web_assets_sha256: parity.web_assets_sha256 } } : {}),
    sha256sums_url: `${baseRelease}/SHA256SUMS.txt`,
    artifacts,
  };

  const json = JSON.stringify(manifest, null, 2) + "\n";
  writeFileSync(join(distDir, "release-manifest.json"), json, "utf8");
  writeFileSync(join(distDir, `release-manifest-${version}.json`), json, "utf8");
  return { manifest, parity };
}

function main() {
  const offline = process.argv.includes("--offline");
  const skipAndroid = process.argv.includes("--skip-android");
  const checkOnly = process.argv.includes("--check-only");
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const version = pkg.version;

  const beforeFp = computeSourceFingerprint(root);
  if (!checkOnly) {
    const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
    execFileSync(npmCmd, ["run", "build"], { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
    const releaseAndroid = process.argv.includes("--release-android") || Boolean(process.env.ANDROID_RELEASE_KEYSTORE);
    if (!skipAndroid) {
      const androidArgs = [
        join(root, "scripts", "build-android.mjs"),
        ...(offline ? ["--offline"] : []),
        ...(releaseAndroid ? ["--release"] : []),
      ];
      execFileSync(process.execPath, androidArgs, { cwd: root, stdio: "inherit" });
    }
    // Only use the APK built above. Never discover older or personal artifacts by glob.
    const desktopOptions = {
      cwd: root, stdio: "inherit",
      env: { ...process.env, MY_MATE_ADE_BUNDLE_APK: skipAndroid ? "" : releaseAndroid ? "release" : "debug" },
    };
    if (process.platform === "win32") {
      execFileSync(
        "powershell",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(root, "scripts", "package-windows.ps1"), "-Public"],
        desktopOptions
      );
    } else {
      execFileSync(process.execPath, [join(root, "scripts", "package-unix.mjs"), "--public"], desktopOptions);
    }
  }

  const afterFp = computeSourceFingerprint(root);
  if (beforeFp.sha256 !== afterFp.sha256) {
    console.error(`Source drift detected during dual-target build: ${beforeFp.sha256} !== ${afterFp.sha256}`);
    process.exit(1);
  }

  if (checkOnly) {
    const auditArgs = [join(root, "scripts", "audit-release-pack.mjs")];
    if (process.argv.includes("--release")) auditArgs.push("--release");
    if (process.argv.includes("--allow-sidecar-only")) auditArgs.push("--allow-sidecar-only");
    if (process.argv.includes("--require-android")) auditArgs.push("--require-android");
    execFileSync(process.execPath, auditArgs, { cwd: root, stdio: "inherit" });
    console.log(
      `Read-only release check PASSED (v${version}, commit ${afterFp.commit.slice(0, 8)}, ` +
      `source=${afterFp.sha256.slice(0, 12)}…, no files modified).`
    );
    return;
  }

  execFileSync(process.execPath, [join(root, "scripts", "generate-manifests.mjs")], { cwd: root, stdio: "inherit" });
  const { manifest, parity } = writeReleaseManifest(root, { fingerprint: afterFp });
  if (parity && !parity.ok) {
    console.error("Dual-target web/ asset parity FAILED:");
    for (const err of parity.errors) console.error("  - " + err);
    process.exit(1);
  }
  execFileSync(process.execPath, [join(root, "scripts", "audit-release-pack.mjs")], { cwd: root, stdio: "inherit" });

  console.log(
    `Reproducible dual-target release READY (v${version}, commit ${afterFp.commit.slice(0, 8)}, ` +
    `source=${afterFp.sha256.slice(0, 12)}…, artifacts=${manifest.artifacts.length}` +
    (parity ? `, dual-web-parity=${parity.shared_files} files/${parity.web_assets_sha256.slice(0, 12)}…` : "") +
    `).`
  );
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(selfPath);
  } catch {
    return resolve(process.argv[1]) === resolve(selfPath);
  }
}

if (isMainModule()) {
  main();
}
