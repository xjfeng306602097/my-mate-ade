#!/usr/bin/env node
/**
 * Read-only P0 release readiness & signing pre-flight checker.
 * Does NOT modify package.json, git tags, or repository files.
 *
 * Usage:
 *   node scripts/release-preflight.mjs [--json]
 */
import { execFileSync } from "node:child_process";
import { hasPrivateRelayHistory } from "./relay-audit.mjs";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyMacProof } from "./verify-macos-release.mjs";
import { releaseSignatures } from "./verify-release-signatures.mjs";
import { auditArtifactChecksums, auditManifests, auditPackEntry } from "./audit-release-pack.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

// Check the actual checkout as well as the metadata asserted by the manifest.
// The three generated files are separately checked against downloaded archives.
export function publicSourceIssues(repoRoot,manifest) {
  const git = (...args)=>execFileSync("git",args,{cwd:repoRoot,encoding:"utf8",windowsHide:true,
    stdio:["ignore","pipe","ignore"],timeout:30000});
  try {
    const issues=[];
    if (git("rev-parse","--is-shallow-repository").trim()!=="false")
      issues.push("Public release history requires a full checkout.");
    if (git("rev-parse","HEAD").trim()!==manifest.source_commit || manifest.source_dirty!==false)
      issues.push("Public release must match a clean, committed source revision.");
    const generated=new Set(["packaging/scoop/my-mate-ade.json","packaging/winget/MyMate.ADE.yaml","packaging/homebrew/my-mate-ade.rb"]);
    const status=git("status","--porcelain=v1","-z","--untracked-files=all").split("\0").filter(Boolean);
    if (status.some(line=>!line.startsWith(" M ") || !generated.has(line.slice(3))))
      issues.push("Unexpected files changed since release checkout.");
    return issues;
  } catch {return ["Cannot verify Git checkout and release revision."];}
}

export function collectReleasePreflight(repoRoot = root, env = process.env, opts = {}) {
  const mode = opts.mode === "release" ? "release" : "local";
  const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  const version = String(pkg.version || "");
  const isPrivate = pkg.private === true;
  const repoField = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url || "";
  const effectiveRepo = env.MY_MATE_ADE_GITHUB_REPO?.trim() || repoField || "my-mate-ade/my-mate-ade";

  const signing = {
    windows_authenticode: {
      configured: Boolean((env.WINDOWS_CERT_PFX_PATH || env.WINDOWS_CERT_PFX_B64) && env.WINDOWS_CERT_PASSWORD),
      env_vars: ["WINDOWS_CERT_PFX_B64 (or WINDOWS_CERT_PFX_PATH)", "WINDOWS_CERT_PASSWORD"],
    },
    macos_developer_id: {
      configured: Boolean(env.APPLE_SIGN_IDENTITY),
      notarization_configured: Boolean(
        env.APPLE_SIGN_IDENTITY &&
        (env.APPLE_NOTARY_PROFILE || (env.APPLE_ID && env.APPLE_TEAM_ID && env.APPLE_APP_PASSWORD))
      ),
      env_vars: ["APPLE_CERT_P12_B64", "APPLE_CERT_PASSWORD", "APPLE_SIGN_IDENTITY", "APPLE_ID", "APPLE_TEAM_ID", "APPLE_APP_PASSWORD"],
    },
    android_release_keystore: {
      configured: Boolean(
        (env.ANDROID_RELEASE_KEYSTORE || env.ANDROID_RELEASE_KEYSTORE_PATH || env.ANDROID_RELEASE_KEYSTORE_B64) &&
        env.ANDROID_RELEASE_KEYSTORE_PASS &&
        env.ANDROID_RELEASE_KEY_ALIAS && env.ANDROID_RELEASE_KEY_PASS
      ),
      env_vars: ["ANDROID_RELEASE_KEYSTORE_B64 (or ANDROID_RELEASE_KEYSTORE)", "ANDROID_RELEASE_KEYSTORE_PASS", "ANDROID_RELEASE_KEY_ALIAS", "ANDROID_RELEASE_KEY_PASS"],
    },
  };

  let packAudit = { ok: false, errors: ["npm pack not executed"], fileCount: 0, size: 0, unpackedSize: 0 };
  try {
    const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
    const raw = execFileSync(npmCmd, ["pack", "--dry-run", "--json"], {
      cwd: repoRoot,
      encoding: "utf8",
      shell: process.platform === "win32",
      maxBuffer: 16 * 1024 * 1024,
    });
    const parsed = JSON.parse(raw);
    packAudit = auditPackEntry(Array.isArray(parsed) ? parsed[0] : parsed);
  } catch (err) {
    packAudit = { ok: false, errors: [err instanceof Error ? err.message : String(err)], fileCount: 0, size: 0, unpackedSize: 0 };
  }

  const checksumAudit = auditArtifactChecksums(repoRoot, version, {
    mode,
    verifyBuilds: true,
    allowSidecarOnly: Boolean(opts.allowSidecarOnly),
    requireAndroidRelease: Boolean(opts.requireAndroidRelease),
    allowDirtySource: Boolean(opts.allowDirtySource),
  });
  const winName = `My-Mate-ADE-${version}-Windows-x64.zip`;
  const macName = `My-Mate-ADE-${version}-macOS-arm64.zip`;
  const hasWin = existsSync(join(repoRoot, "dist", winName));
  const hasMac = existsSync(join(repoRoot, "dist", macName));
  const manifestAudit = auditManifests(repoRoot, version, {
    mode,
    requireWinHash: mode === "release" || hasWin,
    requireMacHash: mode === "release" || hasMac,
    expectedWinSha: checksumAudit.computed[winName] || checksumAudit.sidecars[winName],
    expectedMacSha: checksumAudit.computed[macName] || checksumAudit.sidecars[macName],
  });

  let historyHasPersonalRelay = false, historyUnavailable = false;
  try { historyHasPersonalRelay = hasPrivateRelayHistory(repoRoot); }
  catch { historyUnavailable = true; }

  const blockers = [];
  const signatures = opts.publicRelease ? releaseSignatures(repoRoot, env) : undefined;
  if (opts.publicRelease) {
    if (mode!=="release" || opts.allowDirtySource || opts.allowSidecarOnly || !opts.requireAndroidRelease)
      blockers.push("Public releases require a complete clean build and the actual Android release APK.");
    if (isPrivate || !repoField) blockers.push("请从已核准的公开导出目录执行正式发布检查。");
    if (!checksumAudit.computed[`my-mate-ade-sdk-${version}.tgz`])
      blockers.push("正式发布缺少对应的 SDK 包，请先运行 npm run sdk:pack。");
    if (!signatures.ok) blockers.push(...signatures.issues);
    const manifestPath=join(repoRoot,"dist","release-manifest.json");
    try {
      const m=JSON.parse(readFileSync(manifestPath,"utf8"));
      blockers.push(...publicSourceIssues(repoRoot,m));
      const mac=verifyMacProof(repoRoot,version,m.source_fingerprint,env.ADE_MAC_PROOF_SHA256);
      if (!mac.valid || !m.signing?.macos_developer_id || !m.signing?.macos_notarized ||
          m.macos_verification?.proof_sha256!==mac.proof_sha256 || m.macos_verification?.sha256!==mac.sha256)
        blockers.push("缺少与本次 macOS 安装包对应的开发者签名和公证记录。");
      if (!m.signature_checks?.ok || !m.signing?.windows_authenticode || !m.signing?.android_release_keystore ||
          !m.dual_target_parity?.ok || !signatures.ok ||
          m.signature_checks.windows.sha256!==signatures.windows.sha256 ||
          m.signature_checks.android.sha256!==signatures.android.sha256)
        blockers.push("发布清单与安装包签名或跨端资源校验不一致。");
    } catch { blockers.push("缺少可核实的发布清单。"); }
  }
  if (!packAudit.ok) blockers.push(...packAudit.errors);
  if (!manifestAudit.ok) blockers.push(...manifestAudit.errors);
  if (!checksumAudit.ok) blockers.push(...checksumAudit.errors);
  if (mode === "release" && historyUnavailable) blockers.push("未能核对 Git 历史，请在完整检出目录中重新预检。");
  if (mode === "release" && historyHasPersonalRelay) {
    blockers.push("Git 历史仍包含个人中继域名残留，公开发布前请基于孤儿分支（git checkout --orphan public-main）提交干净首版历史。");
  }

  const advisories = [...(checksumAudit.warnings || [])];
  if (historyUnavailable && mode !== "release") advisories.push("未能核对 Git 历史，请在发布前单独检查。");
  if (historyHasPersonalRelay && mode !== "release") {
    advisories.push("Git 历史包含早期个人中继域名记录；正式开源推送前请使用 git checkout --orphan public-main 创建干净首提交（不影响本地分支与正在使用的隧道）。");
  }
  if (isPrivate) advisories.push("package.json 仍为 private: true（确认公开首发前再切换为 false 并补全 repository 字段）。");
  if (!repoField) advisories.push("package.json 尚未设置 repository 字段（当前默认回退至 my-mate-ade/my-mate-ade）。");
  if (!signing.windows_authenticode.configured) advisories.push("当前环境未配置 Windows Authenticode 签名凭据（正式公开发布前请在 GitHub Secrets 配置）。");
  if (!signing.macos_developer_id.configured) advisories.push("当前环境未配置 macOS Developer ID / Notarization 凭据（正式公开发布前请在 GitHub Secrets 配置）。");
  if (!signing.android_release_keystore.configured) advisories.push("当前环境未配置 Android Release Keystore（正式发布 APK 前请在 GitHub Secrets 配置）。");

  return {
    version,
    mode,
    private: isPrivate,
    repo: effectiveRepo,
    ok: blockers.length === 0,
    pack: packAudit,
    manifests: manifestAudit,
    checksums: {
      ok: checksumAudit.ok,
      computed_artifacts: Object.keys(checksumAudit.computed),
      sidecar_artifacts: Object.keys(checksumAudit.sidecars || {}),
      source_fingerprint: checksumAudit.source_fingerprint ?? null,
      errors: checksumAudit.errors,
      warnings: checksumAudit.warnings || [],
      parity: checksumAudit.parity ? { ok: checksumAudit.parity.ok, shared_files: checksumAudit.parity.shared_files } : null,
    },
    signing,
    ...(signatures && {signatures}),
    blockers,
    advisories,
  };
}

function main() {
  const jsonMode = process.argv.includes("--json");
  const publicRelease=process.argv.includes("--public");
  const mode = publicRelease || process.argv.includes("--release") ? "release" : "local";
  const report = collectReleasePreflight(root, process.env, {
    mode,
    allowSidecarOnly: process.argv.includes("--allow-sidecar-only"),
    publicRelease,
    requireAndroidRelease: publicRelease || process.argv.includes("--require-android"),
    allowDirtySource: process.argv.includes("--allow-dirty-source"),
  });
  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`My Mate ADE Release Pre-flight (v${report.version}, mode=${report.mode}, repo=${report.repo}, private=${report.private})`);
    console.log(`  npm pack:   ${report.pack.ok ? `OK (${report.pack.fileCount} files, ${(report.pack.size / 1024).toFixed(1)} KiB)` : "FAILED"}`);
    console.log(`  manifests:  ${report.manifests.ok ? "OK" : "FAILED"}`);
    console.log(`  checksums:  ${report.checksums.ok ? `OK (${report.checksums.computed_artifacts.length} local artifacts)` : "FAILED"}`);
    console.log(`  signing:    win=${report.signing.windows_authenticode.configured ? "✓" : "pending"} | mac=${report.signing.macos_developer_id.configured ? "✓" : "pending"} | android=${report.signing.android_release_keystore.configured ? "✓" : "pending"}`);
    if (report.blockers.length) {
      console.error("Blockers:");
      for (const b of report.blockers) console.error("  - " + b);
    }
    if (report.advisories.length) {
      console.log("Advisories before public release:");
      for (const a of report.advisories) console.log("  * " + a);
    }
  }
  if (!report.ok) process.exit(1);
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
