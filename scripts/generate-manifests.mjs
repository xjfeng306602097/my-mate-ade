#!/usr/bin/env node
/**
 * Generates Scoop, Winget, and Homebrew Cask distribution manifests under packaging/
 * synchronized with package.json version and real SHA-256 checksums from dist/ (or --sha-dir).
 *
 * Flags:
 *   --repo-root <dir> Target repository root (default: current repository)
 *   --sha-dir <dir>   Directory containing built archives / .sha256 sidecars (default: <repo-root>/dist)
 *   --strict          Fail if any required target hash is missing, malformed, all-zeros, or drifts from its archive
 *   --require-android In strict mode, also require the signed Android release APK hash
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyDistribution } from "./verify-distribution.mjs";
import { getReleaseArtifacts, readSha256Sidecar, resolveRepoSlug, sha256File, ZERO_SHA256 } from "./build-release.mjs";

const defaultRoot = fileURLToPath(new URL("../", import.meta.url));

export function resolveArtifactSha256(shaDir, filename) {
  const shaFile = join(shaDir, filename + ".sha256");
  const archiveFile = join(shaDir, filename);
  const hasSidecar = existsSync(shaFile);
  const hasArchive = existsSync(archiveFile);
  const sidecarHash = hasSidecar ? readSha256Sidecar(shaFile) : "";

  if (hasArchive) {
    const actual = sha256File(archiveFile);
    if (hasSidecar) {
      if (!sidecarHash) {
        return { hash: ZERO_SHA256, real: false, source: "invalid_sidecar", error: `Malformed SHA-256 sidecar for ${filename}` };
      }
      if (sidecarHash === ZERO_SHA256) {
        return { hash: ZERO_SHA256, real: false, source: "zero_sidecar", error: `All-zero SHA-256 sidecar for ${filename}` };
      }
      if (sidecarHash !== actual) {
        return {
          hash: ZERO_SHA256,
          real: false,
          source: "mismatch",
          error: `Sidecar checksum drift for ${filename}: ${sidecarHash} !== actual archive ${actual}`,
        };
      }
      return { hash: actual, real: true, source: "verified" };
    }
    return { hash: actual, real: true, source: "archive" };
  }

  if (hasSidecar) {
    if (!sidecarHash) {
      return { hash: ZERO_SHA256, real: false, source: "invalid_sidecar", error: `Malformed SHA-256 sidecar for ${filename}` };
    }
    if (sidecarHash === ZERO_SHA256) {
      return { hash: ZERO_SHA256, real: false, source: "zero_sidecar", error: `All-zero SHA-256 sidecar for ${filename}` };
    }
    return { hash: sidecarHash, real: true, source: "sidecar" };
  }

  return { hash: ZERO_SHA256, real: false, source: "missing" };
}

export function generateManifests(opts = {}) {
  const repoRoot = resolve(opts.repoRoot || defaultRoot);
  const shaDir = resolve(opts.shaDir || join(repoRoot, "dist"));
  const strict = Boolean(opts.strict);
  if (opts.verifyBuilds) verifyDistribution(repoRoot, shaDir, { strict });
  const requireAndroid = Boolean(opts.requireAndroid);
  const env = opts.env || process.env;
  const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  const version = pkg.version;
  const repo = resolveRepoSlug(pkg, env);
  const baseRelease = `https://github.com/${repo}/releases/download/v${version}`;
  const artifacts = getReleaseArtifacts(version);
  const resolved = new Map();
  const errors = [];

  for (const item of artifacts) {
    const info = resolveArtifactSha256(shaDir, item.filename);
    resolved.set(item.id, { ...item, ...info });
    if (info.error) {
      errors.push(info.error);
    } else if (strict && (item.required || (requireAndroid && item.id === "android-release")) && !info.real) {
      errors.push(`Missing real SHA-256 for required target ${item.filename} in ${shaDir}`);
    }
  }

  if (errors.length) {
    throw new Error(`Manifest generation failed:\n  - ${errors.join("\n  - ")}`);
  }

  const win = resolved.get("windows-x64");
  const mac = resolved.get("macos-arm64");
  const apkRelease = resolved.get("android-release");
  const apkDebug = resolved.get("android-debug");

  // 1. Scoop manifest
  const scoopDir = join(repoRoot, "packaging", "scoop");
  mkdirSync(scoopDir, { recursive: true });
  const scoopManifest = {
    version,
    description: pkg.description || "Multi-Agent Development Environment & DAG Orchestrator",
    homepage: `https://github.com/${repo}`,
    license: pkg.license || "Apache-2.0",
    architecture: {
      "64bit": {
        url: `${baseRelease}/${win.filename}`,
        hash: win.hash,
      },
    },
    bin: ["ade.exe"],
    shortcuts: [["My Mate ADE.exe", "My Mate ADE"]],
    checkver: "github",
    autoupdate: {
      architecture: {
        "64bit": {
          url: `https://github.com/${repo}/releases/download/v$version/My-Mate-ADE-$version-Windows-x64.zip`,
        },
      },
    },
  };
  writeFileSync(join(scoopDir, "my-mate-ade.json"), JSON.stringify(scoopManifest, null, 2) + "\n");

  // 2. Winget portable zip manifest
  const wingetDir = join(repoRoot, "packaging", "winget");
  mkdirSync(wingetDir, { recursive: true });
  const wingetYaml = [
    "# yaml-language-server: $schema=https://aka.ms/winget-manifest.singleton.1.6.0.schema.json",
    "PackageIdentifier: MyMate.ADE",
    `PackageVersion: "${version}"`,
    "PackageLocale: zh-CN",
    "Publisher: shaw1993",
    "PackageName: My Mate ADE",
    `PackageUrl: https://github.com/${repo}`,
    `License: ${pkg.license || "Apache-2.0"}`,
    `ShortDescription: ${pkg.description || "Local multi-agent sessions and DAG workflows"}`,
    "Installers:",
    "  - Architecture: x64",
    "    InstallerType: zip",
    "    NestedInstallerType: portable",
    "    NestedInstallerFiles:",
    "      - RelativeFilePath: My Mate ADE.exe",
    "        PortableCommandAlias: my-mate-ade",
    "      - RelativeFilePath: ade.exe",
    "        PortableCommandAlias: ade",
    `    InstallerUrl: ${baseRelease}/${win.filename}`,
    `    InstallerSha256: ${win.hash.toUpperCase()}`,
    "ManifestType: singleton",
    "ManifestVersion: 1.6.0",
    "",
  ].join("\n");
  writeFileSync(join(wingetDir, "MyMate.ADE.yaml"), wingetYaml);

  // 3. Homebrew Cask
  const brewDir = join(repoRoot, "packaging", "homebrew");
  mkdirSync(brewDir, { recursive: true });
  const brewCask = [
    'cask "my-mate-ade" do',
    `  version "${version}"`,
    mac.real
      ? `  sha256 "${mac.hash}"`
      : `  sha256 "${mac.hash}" # Populated automatically by CI release job from macOS arm64 artifact`,
    "",
    `  url "https://github.com/${repo}/releases/download/v#{version}/My-Mate-ADE-#{version}-macOS-arm64.zip"`,
    '  name "My Mate ADE"',
    '  desc "Multi-Agent Development Environment and DAG Orchestrator"',
    `  homepage "https://github.com/${repo}"`,
    "",
    '  app "My Mate ADE.app"',
    '  binary "#{appdir}/My Mate ADE.app/Contents/Resources/ade", target: "ade"',
    "end",
    "",
  ].join("\n");
  writeFileSync(join(brewDir, "my-mate-ade.rb"), brewCask);

  // 4. Consolidated SHA256SUMS.txt for available desktop, mobile and SDK artifacts.
  const sums = artifacts
    .map((item) => resolved.get(item.id))
    .filter((entry) => entry && entry.real)
    .map((entry) => `${entry.hash}  ${entry.filename}`);
  if (sums.length) {
    mkdirSync(shaDir, { recursive: true });
    writeFileSync(join(shaDir, "SHA256SUMS.txt"), sums.join("\n") + "\n", "ascii");
  }

  return {
    version,
    repo,
    shaDir,
    sumsCount: sums.length,
    resolved: Object.fromEntries(artifacts.map((item) => [item.id, resolved.get(item.id)])),
    summary:
      `Generated manifests for v${version} under packaging/ ` +
      `(Windows SHA256: ${win.real ? win.hash.slice(0, 12) + "…" : "pending"}; ` +
      `Android Release SHA256: ${apkRelease.real ? apkRelease.hash.slice(0, 12) + "…" : "pending"}; ` +
      `Android Debug SHA256: ${apkDebug.real ? apkDebug.hash.slice(0, 12) + "…" : "pending"}; ` +
      `macOS SHA256: ${mac.real ? mac.hash.slice(0, 12) + "…" : "pending"}).`,
  };
}

function main() {
  const argValue = (flag) => {
    const idx = process.argv.indexOf(flag);
    return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : undefined;
  };
  try {
    const res = generateManifests({
      verifyBuilds: true,
      repoRoot: argValue("--repo-root"),
      shaDir: argValue("--sha-dir"),
      strict: process.argv.includes("--strict"),
      requireAndroid: process.argv.includes("--require-android"),
    });
    console.log(res.summary);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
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
