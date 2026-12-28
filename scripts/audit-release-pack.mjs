#!/usr/bin/env node
/**
 * Release & npm pack audit script.
 * Verifies:
 * 1. `npm pack --dry-run --json` excludes binary installers (.zip, .apk, .tar.gz, .sha256)
 *    and never leaks personal relay config (`hosted-relay.local.json`).
 * 2. Tarball and unpacked sizes stay within safe public distribution thresholds.
 * 3. Required runtime entry points & web PWA assets are included.
 * 4. Packaging manifests under packaging/ match package.json version.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { verifyDistribution } from "./verify-distribution.mjs";
import { checkPackagedBuild, runtimeModules } from "./build-info.mjs";
import {
  computeSourceFingerprint,
  getReleaseArtifacts,
  readZipFileMap,
  readSha256Sidecar,
  resolveRepoSlug,
  sha256File,
  verifyDualTargetParity,
  ZERO_SHA256,
} from "./build-release.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const version = pkg.version;

const FORBIDDEN_PATTERNS = [
  /\.(zip|apk|tar\.gz|tgz|dmg|AppImage|exe|msi|sha256)$/i,
  /hosted-relay\.local\.json$/i,
  /(?:^|\/)emqx(?:\.pending)?\.bin$/i,
  /(?:^|\/)(?:accounts|permissions)\.csv$/i,
  /^internal\//i,
  /^\.playwright-mcp\//i,
  /^releases\//i,
  /^cloudflare-relay\/(?!(?:worker\.mjs|wrangler\.jsonc|README\.md)$)/i,
  /\.test\.(mjs|js|ts)$/i,
];

const REQUIRED_FILES = [
  "package.json",
  "LICENSE",
  "NOTICE",
  "TRADEMARK.md",
  "README.md",
  ...runtimeModules,
  "dist/cli-build-info.json",
  "scripts/ade-cli.mjs",
  "cloudflare-relay/worker.mjs",
  "cloudflare-relay/wrangler.jsonc",
  "web/manifest.webmanifest",
  "web/sw.js",
];

// Offline language services include TypeScript, its declarations and notices.
const MAX_TARBALL_BYTES = 3.25 * 1024 * 1024; // 3.25 MiB compressed
const MAX_LANGUAGE_BYTES = 4.25 * 1024 * 1024; // Separate cap on the lazy worker
const MAX_UNPACKED_BYTES = 12 * 1024 * 1024; // 12 MiB

export function auditPackEntry(entry) {
  const errors = [];
  const files = Array.isArray(entry?.files) ? entry.files.map((f) => String(f.path || "")) : [];
  for (const file of files) {
    for (const pattern of FORBIDDEN_PATTERNS) {
      if (pattern.test(file)) {
        errors.push(`Forbidden file included in npm pack: ${file}`);
      }
    }
  }
  const language = entry?.files?.find(f => f.path === "web/vendor/editor-language.js");
  if (language?.size > MAX_LANGUAGE_BYTES) errors.push("Offline language worker exceeds 4.25 MiB.");
  const fileSet = new Set(files);
  for (const req of REQUIRED_FILES) {
    if (!fileSet.has(req)) {
      errors.push(`Required runtime file missing from npm pack: ${req}`);
    }
  }
  if (typeof entry?.size === "number" && entry.size > MAX_TARBALL_BYTES) {
    errors.push(`Packed tarball too large: ${(entry.size / 1024 / 1024).toFixed(2)} MiB > ${MAX_TARBALL_BYTES / 1024 / 1024} MiB`);
  }
  if (typeof entry?.unpackedSize === "number" && entry.unpackedSize > MAX_UNPACKED_BYTES) {
    errors.push(`Unpacked package too large: ${(entry.unpackedSize / 1024 / 1024).toFixed(2)} MiB > ${MAX_UNPACKED_BYTES / 1024 / 1024} MiB`);
  }
  return { ok: errors.length === 0, errors, fileCount: files.length, size: entry?.size ?? 0, unpackedSize: entry?.unpackedSize ?? 0 };
}

export function auditPublicArchive(zipPath) {
  const errors = [];
  if (!existsSync(zipPath)) {
    return { ok: false, errors: [`Public archive not found: ${zipPath}`], entryCount: 0 };
  }
  const buf = readFileSync(zipPath);
  const minEocd = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minEocd; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocdOffset = i; break; }
  }
  if (eocdOffset < 0) return { ok: false, errors: ["Invalid ZIP archive (missing EOCD)."], entryCount: 0 };
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  let cursor = cdOffset;
  const names = new Set();
  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== 0x02014b50) break;
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const raw = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8").replace(/\\/g, "/");
    names.add(raw);
    if (/hosted-relay\.local\.json$/i.test(raw)) {
      errors.push(`Personal relay file leaked into public archive: ${raw}`);
    }
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  for (const required of [
    "My Mate ADE.exe",
    "ade.cmd",
    "ade.exe",
    ...runtimeModules.map(name => "resources/app/" + name),
    "resources/app/dist/build-info.json",
    "resources/app/dist/agents/ade-job.exe",
    "resources/app/web/sheets.js",
    "resources/app/web/sheets.css",
    "resources/app/web/manifest.webmanifest",
  ]) {
    if (!names.has(required)) {
      errors.push(`Required file missing from public archive: ${required}`);
    }
  }
  if (!errors.length) {
    try {
      const prefix = "resources/app/";
      const files = readZipFileMap(zipPath, prefix);
      checkPackagedBuild(root, [...files.keys()].map(k => k.slice(prefix.length)), path => files.get(prefix + path), "dist/build-info.json");
    } catch (e) { errors.push("Windows archive build verification failed: " + e.message); }
  }
  return { ok: errors.length === 0, errors, entryCount };
}

export function auditManifests(repoRoot = root, expectedVersion = version, opts = {}) {
  const errors = [];
  const mode = opts.mode === "release" || opts.strict === true ? "release" : "local";
  const isRelease = mode === "release";
  const requireWinHash = opts.requireWinHash ?? isRelease;
  const requireMacHash = opts.requireMacHash ?? isRelease;
  const requireAllManifests = opts.requireAllManifests ?? isRelease;
  const metadata = join(repoRoot,"package.json");
  const repo = resolveRepoSlug(existsSync(metadata) ? JSON.parse(readFileSync(metadata,"utf8")) : {},opts.env);
  const base = "https://github.com/"+repo+"/releases/download/";
  const expectedWin = typeof opts.expectedWinSha === "string" ? opts.expectedWinSha.toLowerCase() : "";
  const expectedMac = typeof opts.expectedMacSha === "string" ? opts.expectedMacSha.toLowerCase() : "";

  const scoopPath = join(repoRoot, "packaging", "scoop", "my-mate-ade.json");
  if (existsSync(scoopPath)) {
    const scoop = JSON.parse(readFileSync(scoopPath, "utf8"));
    if (scoop.version !== expectedVersion) {
      errors.push(`Scoop manifest version mismatch: ${scoop.version} !== ${expectedVersion}`);
    }
    if (!Array.isArray(scoop.bin) || scoop.bin.length!==1 || scoop.bin[0]!=="ade.exe")
      errors.push("Scoop manifest must expose ade.exe");
    const scoopUrl = String(scoop.architecture?.["64bit"]?.url || "");
    if (scoopUrl !== base + `v${expectedVersion}/My-Mate-ADE-${expectedVersion}-Windows-x64.zip`) {
      errors.push(`Scoop manifest URL mismatch: ${scoopUrl}`);
    }
    const h = String(scoop.architecture?.["64bit"]?.hash || "").toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(h)) {
      errors.push(`Scoop manifest hash malformed: ${h}`);
    } else if (requireWinHash && h === ZERO_SHA256) {
      errors.push("Scoop manifest hash is still all-zeros");
    } else if (expectedWin && h !== expectedWin) {
      errors.push(`Scoop manifest hash drift: ${h} !== actual archive ${expectedWin}`);
    }
  } else if (requireAllManifests) {
    errors.push("Missing Scoop manifest: packaging/scoop/my-mate-ade.json");
  }

  const wingetPath = join(repoRoot, "packaging", "winget", "MyMate.ADE.yaml");
  if (existsSync(wingetPath)) {
    const raw = readFileSync(wingetPath, "utf8");
    if (!raw.includes(`PackageVersion: "${expectedVersion}"`)) {
      errors.push(`Winget manifest version mismatch: expected ${expectedVersion}`);
    }
    const entries = [...raw.matchAll(/^\s*-\s*RelativeFilePath:\s*(.+)\r?\n\s*PortableCommandAlias:\s*(\S+)/gm)];
    if (entries.length!==2 || !entries.some(m=>m[1].trim()==="ade.exe" && m[2]==="ade") ||
        !entries.some(m=>m[1].trim()==="My Mate ADE.exe" && m[2]==="my-mate-ade"))
      errors.push("Winget manifest must use the desktop and CLI .exe aliases");
    const urlMatch = /^\s*InstallerUrl:\s*(\S+)/m.exec(raw);
    if (urlMatch?.[1] !== base + `v${expectedVersion}/My-Mate-ADE-${expectedVersion}-Windows-x64.zip`) {
      errors.push(`Winget manifest InstallerUrl mismatch: ${urlMatch?.[1]}`);
    }
    const m = /InstallerSha256:\s*([A-Fa-f0-9]{64})/.exec(raw);
    if (!m) {
      errors.push("Winget manifest missing valid InstallerSha256");
    } else if (requireWinHash && m[1].toLowerCase() === ZERO_SHA256) {
      errors.push("Winget manifest InstallerSha256 is still all-zeros");
    } else if (expectedWin && m[1].toLowerCase() !== expectedWin) {
      errors.push(`Winget manifest InstallerSha256 drift: ${m[1].toLowerCase()} !== actual archive ${expectedWin}`);
    }
  } else if (requireAllManifests) {
    errors.push("Missing Winget manifest: packaging/winget/MyMate.ADE.yaml");
  }

  const brewPath = join(repoRoot, "packaging", "homebrew", "my-mate-ade.rb");
  if (existsSync(brewPath)) {
    const raw = readFileSync(brewPath, "utf8");
    if (!raw.includes(`version "${expectedVersion}"`)) {
      errors.push(`Homebrew Cask version mismatch: expected ${expectedVersion}`);
    }
    if (!raw.includes(`url "${base}v#{version}/My-Mate-ADE-#{version}-macOS-arm64.zip"`)) errors.push("Homebrew Cask URL mismatch");
    const shaMatch = /^\s*sha256\s+"([A-Fa-f0-9]{64})"/m.exec(raw);
    if (!shaMatch) {
      errors.push("Homebrew Cask missing valid sha256");
    } else {
      const h = shaMatch[1].toLowerCase();
      if (requireMacHash && h === ZERO_SHA256) {
        errors.push("Homebrew Cask sha256 is still all-zeros");
      } else if (expectedMac && h !== expectedMac) {
        errors.push(`Homebrew Cask sha256 drift: ${h} !== actual archive ${expectedMac}`);
      }
    }
  } else if (requireAllManifests) {
    errors.push("Missing Homebrew Cask manifest: packaging/homebrew/my-mate-ade.rb");
  }

  return { ok: errors.length === 0, mode, errors };
}

export function auditArtifactChecksums(repoRoot = root, expectedVersion = version, opts = {}) {
  const mode = opts.mode === "release" || opts.strict === true ? "release" : "local";
  const isRelease = mode === "release";
  const allowSidecarOnly = Boolean(opts.allowSidecarOnly);
  const requireAndroidRelease = Boolean(opts.requireAndroidRelease);
  const requireSourceMatch = opts.requireSourceMatch ?? isRelease;
  const allowDirtySource = Boolean(opts.allowDirtySource);
  const errors = [];
  const warnings = [];
  const distDir = join(repoRoot, "dist");
  const sumsPath = join(distDir, "SHA256SUMS.txt");
  const sumsMap = new Map();
  if (existsSync(sumsPath)) {
    for (const rawLine of readFileSync(sumsPath, "utf8").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const m = /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(line);
      if (!m) {
        errors.push(`SHA256SUMS.txt contains malformed line: ${line.slice(0, 80)}`);
        continue;
      }
      const hash = m[1].toLowerCase();
      const name = m[2].trim();
      if (hash === ZERO_SHA256) {
        errors.push(`SHA256SUMS.txt contains all-zero hash for ${name}`);
      }
      if (sumsMap.has(name)) errors.push(`SHA256SUMS.txt contains duplicate entry for ${name}`);
      sumsMap.set(name, hash);
    }
  } else if (isRelease) {
    errors.push("Missing SHA256SUMS.txt in dist/ for release verification");
  }

  const readJsonObject = (filePath, label) => {
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        errors.push(`Invalid ${label}: expected a JSON object`);
        return null;
      }
      return parsed;
    } catch (err) {
      errors.push(`Invalid ${label}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };
  const manifestPath = join(distDir, "release-manifest.json");
  const versionedManifestPath = join(distDir, `release-manifest-${expectedVersion}.json`);
  const hasManifest = existsSync(manifestPath);
  const releaseManifest = hasManifest ? readJsonObject(manifestPath, "release-manifest.json") : null;
  if (!hasManifest && isRelease) {
    errors.push("Missing release-manifest.json in dist/ for release verification");
  }
  if (releaseManifest && releaseManifest.version !== expectedVersion) {
    errors.push(`release-manifest.json version mismatch: ${releaseManifest.version} !== ${expectedVersion}`);
  }
  if (isRelease && !existsSync(versionedManifestPath)) errors.push("Missing versioned release manifest");
  if (releaseManifest && existsSync(versionedManifestPath)) {
    const versioned = readJsonObject(versionedManifestPath, `release-manifest-${expectedVersion}.json`);
    if (versioned && !isDeepStrictEqual(versioned, releaseManifest)) {
      errors.push(`release-manifest-${expectedVersion}.json diverges from release-manifest.json`);
    }
  }
  if (releaseManifest && !Array.isArray(releaseManifest.artifacts)) {
    errors.push("release-manifest.json missing valid artifacts array");
  } else if (releaseManifest) {
    const seenArtifacts = new Set();
    for (const entry of releaseManifest.artifacts) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry) || typeof entry.filename !== "string" || !entry.filename.trim()) {
        errors.push("release-manifest.json contains invalid artifact entry (missing filename)");
        continue;
      }
      if (seenArtifacts.has(entry.filename)) {
        errors.push(`release-manifest.json contains duplicate artifact entry for ${entry.filename}`);
      } else {
        seenArtifacts.add(entry.filename);
      }
      const h = String(entry.sha256 || "").toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(h)) {
        errors.push(`release-manifest.json contains malformed sha256 for ${entry.filename}`);
      } else if (h === ZERO_SHA256) {
        errors.push(`release-manifest.json contains all-zero sha256 for ${entry.filename}`);
      }
      if (entry.size !== undefined && (!Number.isInteger(entry.size) || entry.size <= 0)) {
        errors.push(`release-manifest.json contains invalid size for ${entry.filename}`);
      }
    }
  }
  if (releaseManifest && releaseManifest.dual_target_parity !== undefined) {
    const dp = releaseManifest.dual_target_parity;
    if (!dp || typeof dp !== "object" || Array.isArray(dp) || dp.ok !== true ||
        !Number.isSafeInteger(dp.shared_files) || dp.shared_files <= 0 ||
        !/^[0-9a-f]{64}$/.test(dp.web_assets_sha256) || dp.web_assets_sha256 === ZERO_SHA256) {
      errors.push("release-manifest.json records failed or invalid dual_target_parity");
    }
  }

  let sourceFingerprint;
  if (releaseManifest && typeof releaseManifest.source_fingerprint === "string" && releaseManifest.source_fingerprint) {
    const currentFp = typeof opts.expectedSourceFingerprint === "string"
      ? opts.expectedSourceFingerprint
      : computeSourceFingerprint(repoRoot).sha256;
    const matches = releaseManifest.source_fingerprint === currentFp;
    sourceFingerprint = {
      ok: matches,
      recorded: releaseManifest.source_fingerprint,
      current: currentFp,
      source_dirty: Boolean(releaseManifest.source_dirty),
    };
    if (!matches) {
      const msg = `release-manifest.json source_fingerprint drift: ${releaseManifest.source_fingerprint.slice(0, 12)}… !== current ${currentFp.slice(0, 12)}…`;
      if (requireSourceMatch) errors.push(msg);
      else warnings.push(msg);
    }
    if (isRelease && !allowDirtySource && releaseManifest.source_dirty === true) {
      errors.push("release-manifest.json was built from a dirty source tree (source_dirty=true)");
    }
  } else if (releaseManifest && requireSourceMatch) {
    errors.push("release-manifest.json missing source_fingerprint");
  }

  const computed = {};
  const sidecars = {};
  const targets = getReleaseArtifacts(expectedVersion);
  const checkListedHashes = (name, expectedHash, actualSize) => {
    if (sumsMap.size || isRelease) {
      const listed = sumsMap.get(name);
      if (!listed) errors.push(`SHA256SUMS.txt missing entry for ${name}`);
      else if (listed !== expectedHash) errors.push(`SHA256SUMS.txt drift for ${name}: ${listed} !== ${expectedHash}`);
    }
    if (releaseManifest && Array.isArray(releaseManifest.artifacts)) {
      const entry = releaseManifest.artifacts.find((a) => a?.filename === name);
      if (!entry) {
        errors.push(`release-manifest.json missing artifact entry for ${name}`);
      } else {
        if (String(entry.sha256 || "").toLowerCase() !== expectedHash) {
          errors.push(`release-manifest.json hash drift for ${name}: ${entry.sha256} !== ${expectedHash}`);
        }
        if (typeof actualSize === "number" && typeof entry.size === "number" && entry.size !== actualSize) {
          errors.push(`release-manifest.json size drift for ${name}: ${entry.size} !== ${actualSize}`);
        }
      }
    }
  };

  for (const item of targets) {
    const name = item.filename;
    const full = join(distDir, name);
    const sidecarPath = full + ".sha256";
    const hasArchive = existsSync(full);
    const hasSidecar = existsSync(sidecarPath);
    const isRequired = isRelease && (item.required || (requireAndroidRelease && item.id === "android-release"));

    if (hasArchive) {
      const size = statSync(full).size;
      if (size === 0) {
        errors.push(`Release artifact is empty: ${name}`);
        continue;
      }
      const actual = sha256File(full);
      computed[name] = actual;
      if (hasSidecar) {
        const token = readSha256Sidecar(sidecarPath);
        if (!token) errors.push(`Malformed sidecar checksum for ${name}`);
        else if (token === ZERO_SHA256) errors.push(`All-zero sidecar checksum for ${name}`);
        else if (token !== actual) errors.push(`Sidecar checksum drift for ${name}: ${token} !== ${actual}`);
        else sidecars[name] = token;
      } else if (isRelease && opts.requireSidecars !== false) {
        errors.push(`Missing .sha256 sidecar for ${name}`);
      }
      checkListedHashes(name, actual, size);
      continue;
    }

    if (hasSidecar) {
      const token = readSha256Sidecar(sidecarPath);
      if (!token) {
        errors.push(`Malformed sidecar checksum for ${name}`);
      } else if (token === ZERO_SHA256) {
        errors.push(`All-zero sidecar checksum for ${name}`);
      } else {
        sidecars[name] = token;
        checkListedHashes(name, token, undefined);
      }
      if (isRequired && !allowSidecarOnly) {
        errors.push(`Missing required release archive file (only sidecar present): ${name}`);
      }
      continue;
    }

    if (isRequired) {
      errors.push(`Missing required release artifact: ${name}`);
    }
  }

  const known = new Set([...Object.keys(computed),...Object.keys(sidecars)]);
  for (const name of sumsMap.keys()) if (!known.has(name)) errors.push("Unexpected SHA256SUMS.txt entry: "+name);
  if (Array.isArray(releaseManifest?.artifacts)) {
    const repo = resolveRepoSlug(JSON.parse(readFileSync(join(repoRoot,"package.json"),"utf8")));
    const base = `https://github.com/${repo}/releases/download/v${expectedVersion}/`;
    if (releaseManifest.schema_version !== 1 || releaseManifest.repo !== repo ||
        releaseManifest.sha256sums_url !== base+"SHA256SUMS.txt" ||
        typeof releaseManifest.source_dirty !== "boolean") errors.push("Invalid release-manifest.json metadata");
    for (const entry of releaseManifest.artifacts) {
      const target = targets.find(t => t.filename === entry?.filename);
      if (!target || !known.has(entry.filename)) errors.push("Unexpected release artifact: "+entry?.filename);
      else if (entry.target !== target.target || entry.platform !== target.platform ||
          entry.kind !== target.kind || entry.signed_release !== target.signed_release ||
          entry.public_url !== base+entry.filename || (computed[entry.filename] && !Number.isSafeInteger(entry.size)))
        errors.push("Invalid release artifact metadata: "+entry.filename);
    }
  }
  if (opts.verifyBuilds) {
    try { verifyDistribution(repoRoot, distDir, {strict:isRelease && !allowSidecarOnly}); }
    catch (e) { errors.push("Distribution verification failed: "+e.message); }
  }
  const winZip = join(distDir, `My-Mate-ADE-${expectedVersion}-Windows-x64.zip`);
  const releaseApkFile = join(distDir, `My-Mate-ADE-${expectedVersion}-release.apk`);
  const debugApkFile = join(distDir, `My-Mate-ADE-${expectedVersion}-debug.apk`);
  const apkFile = existsSync(releaseApkFile) ? releaseApkFile : debugApkFile;
  let parity;
  if (existsSync(winZip) && existsSync(apkFile)) {
    try { parity = verifyDualTargetParity(winZip, apkFile); }
    catch (e) { parity = {ok:false,errors:[e.message]}; }
    const dp = releaseManifest?.dual_target_parity;
    if (releaseManifest && (!dp || dp.shared_files !== parity.shared_files || dp.web_assets_sha256 !== parity.web_assets_sha256))
      errors.push("release-manifest.json dual_target_parity does not match archives");
    if (!parity.ok) {
      errors.push(...(parity.errors.length ? parity.errors : ["Dual-target web asset parity check failed (no shared web assets found)"]));
    }
  }
  return { ok: errors.length === 0, mode, errors, warnings, computed, sidecars, source_fingerprint: sourceFingerprint, parity };
}

function main() {
  const mode = process.argv.includes("--release") ? "release" : "local";
  const allowSidecarOnly = process.argv.includes("--allow-sidecar-only");
  const requireAndroidRelease = process.argv.includes("--require-android");
  const allowDirtySource = process.argv.includes("--allow-dirty-source");
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const raw = execFileSync(npmCmd, ["pack", "--dry-run", "--json"], {
    cwd: root,
    encoding: "utf8",
    shell: process.platform === "win32",
    maxBuffer: 16 * 1024 * 1024,
  });
  const parsed = JSON.parse(raw);
  const entry = Array.isArray(parsed) ? parsed[0] : parsed;
  const packAudit = auditPackEntry(entry);
  const winName = `My-Mate-ADE-${version}-Windows-x64.zip`;
  const macName = `My-Mate-ADE-${version}-macOS-arm64.zip`;
  const winArchive = join(root, "dist", winName);
  const macArchive = join(root, "dist", macName);
  const hasWinArchive = existsSync(winArchive);
  const hasMacArchive = existsSync(macArchive);
  const checksumAudit = auditArtifactChecksums(root, version, {
    mode,
    verifyBuilds: !allowSidecarOnly,
    allowSidecarOnly,
    requireAndroidRelease,
    allowDirtySource,
  });
  const manifestAudit = auditManifests(root, version, {
    mode,
    requireWinHash: mode === "release" || hasWinArchive,
    requireMacHash: mode === "release" || hasMacArchive,
    expectedWinSha: checksumAudit.computed[winName] || checksumAudit.sidecars[winName],
    expectedMacSha: checksumAudit.computed[macName] || checksumAudit.sidecars[macName],
  });
  const archiveAudit = hasWinArchive ? auditPublicArchive(winArchive) : { ok: true, errors: [], entryCount: 0 };
  const errors = [...packAudit.errors, ...manifestAudit.errors, ...archiveAudit.errors, ...checksumAudit.errors];
  if (packAudit.ok) {
    try {
      checkPackagedBuild(root, entry.files.map(f => f.path), path => readFileSync(join(root,path)), "dist/cli-build-info.json");
    } catch (e) { errors.push("npm build verification failed: " + e.message); }
  }

  if (errors.length) {
    console.error(`Release pack audit FAILED (mode=${mode}):`);
    for (const err of errors) console.error("  - " + err);
    process.exit(1);
  }
  console.log(
    `Release pack audit PASSED (v${version}, mode=${mode}, ${packAudit.fileCount} files, ` +
    `packed ${(packAudit.size / 1024).toFixed(1)} KiB, unpacked ${(packAudit.unpackedSize / 1024).toFixed(1)} KiB, 0 leaks` +
    (checksumAudit.parity ? `, dual-target parity ${checksumAudit.parity.shared_files} web assets OK` : "") +
    `).`
  );
  for (const w of checksumAudit.warnings) console.warn("  * Warning: " + w);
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
