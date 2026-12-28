#!/usr/bin/env node
/**
 * Non-destructive Public Release Staging Exporter.
 *
 * Exports a clean, orphan-history public Git repository into `--out <dir>`:
 * - Sets `"private": false` ONLY in the exported staging copy (never mutates local workspace or running tunnel).
 * - Excludes `hosted-relay.local.json`, `internal/`, `releases/`, `tmp/`, `userData/`, and binary installers.
 * - Initializes a fresh single-commit `main` branch (zero historical personal relay domain residue).
 * - Verifies `scan-secrets.mjs --strict-history` and `auditPackEntry` (`npm pack --dry-run --json`) on the staged repo.
 *
 * Usage:
 *   node scripts/export-public-release.mjs --out <target-dir> [--repo owner/name] [--json]
 */
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { auditPackEntry } from "./audit-release-pack.mjs";
import { generateManifests } from "./generate-manifests.mjs";
import buildFiles from "../src/build-files.cjs";
import { checkPackagedBuild, writeClientBuild } from "./build-info.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

const EXCLUDED_PATHS = new Set([
  ".git",
  "node_modules",
  "internal",
  ".playwright-mcp",
  "releases",
  "tmp",
  "userData",
  ".cache",
  "hosted-relay.local.json",
]);

const FORBIDDEN_BINARY_RE = /\.(?:zip|apk|tar\.gz|tgz|dmg|AppImage|exe|msi|sha256)$/i;

const PROPRIETARY_DAG_PATTERNS = [
  /^src\/dag\//i,
  /^dist\/dag\//i,
  /^src\/ci-rework\.ts$/i,
  /^dist\/ci-rework\.js$/i,
  /^src\/orchestrator-engine\.ts$/i,
  /^dist\/orchestrator-engine\.js$/i,
  /^scripts\/benchmark-r09\.mjs$/i,
];

const COMMUNITY_KEEP_TESTS = new Set([
  "test/orchestrator-spi.test.mjs",
  "test/multi-tenant-relay.test.mjs",
]);

const PROPRIETARY_DAG_TEST_CONTENT_RE =
  /dist\/dag\/|dist\/ci-rework\.js|dist\/orchestrator-engine\.js|workflow\.create|workflow\.command|workflow\.get|action:\s*["']team["']|teamCommand|tournament\.visual/;

function isProprietaryDagFile(normalizedPath, sourceRoot) {
  if (PROPRIETARY_DAG_PATTERNS.some((re) => re.test(normalizedPath))) return true;
  if (/^test\/[^/]+\.test\.mjs$/i.test(normalizedPath) && !COMMUNITY_KEEP_TESTS.has(normalizedPath)) {
    try {
      const content = readFileSync(join(sourceRoot, normalizedPath), "utf8");
      if (PROPRIETARY_DAG_TEST_CONTENT_RE.test(content)) return true;
    } catch {
      /* unreadable test file skipped elsewhere */
    }
  }
  return false;
}

function inside(parent, path) {
  const rel = relative(parent, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

// Resolve any existing junctions or links in a proposed destination before
// accepting --force. Never replace the source, its parent or a nested path.
function destination(path) {
  let base = path;
  while (!existsSync(base)) {
    const next = dirname(base);
    if (base === next) throw Error("无法核对导出目录。");
    base = next;
  }
  return resolve(realpathSync.native(base), relative(base, path));
}

function verifiedCli(root, paths = buildFiles.runtimePaths(root, true)) {
  return checkPackagedBuild(root, paths, file => readFileSync(join(root, file)), "dist/cli-build-info.json");
}

export function exportPublicRepository(options) {
  const sourceRoot = realpathSync.native(resolve(options?.sourceRoot || root));
  if (!options?.outDir || !String(options.outDir).trim()) throw new Error("请通过 --out <目录> 指定公开版导出目录。");
  const edition = options?.edition === undefined ? "full" : String(options.edition).trim().toLowerCase();
  if (edition !== "full" && edition !== "community") {
    throw new Error("无效的导出版本 --edition（仅支持 community 或 full）。");
  }
  if (options.repoSlug && !/^[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/i.test(options.repoSlug))
    throw new Error("请提供合法的 GitHub 组织名和仓库名。");
  const outDir = resolve(String(options.outDir));
  const target = destination(outDir);
  if (inside(sourceRoot, target) || inside(target, sourceRoot) || inside(target, process.cwd()) ||
      dirname(target) === target || lstatSync(outDir, {throwIfNoEntry:false})?.isSymbolicLink()) {
    throw new Error("导出目录必须位于当前工作区目录之外，以免影响本地开发环境。");
  }
  // Validate the actual inputs and compiled bytes before touching a destination.
  const sourceStamp = options.auditPack === false ? undefined : verifiedCli(sourceRoot);
  if (existsSync(outDir) && readdirSync(outDir).length > 0 && !options?.force) {
    throw new Error(`目标导出目录非空：${outDir}（请指定空目录或传入 --force）。`);
  }
  if (existsSync(outDir) && options?.force) {
    rmSync(outDir, { recursive: true, force: true });
  }
  mkdirSync(outDir, { recursive: true });

  const trackedRaw = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: sourceRoot,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const trackedFiles = trackedRaw.split("\0").filter(Boolean);

  // Also include prebuilt dist runtime JS/CJS and bundled web/vendor assets required for `npx my-mate-ade`
  const runtimeExtras = sourceStamp ? ["web/build-info.js", "dist/cli-build-info.json"] : [];
  const collectRuntimeDir = (relBase, filterFn) => {
    const absBase = join(sourceRoot, relBase);
    if (!existsSync(absBase)) return;
    const walk = (sub) => {
      const cur = sub ? join(absBase, sub) : absBase;
      for (const entry of readdirSync(cur, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        const rel = sub ? `${sub}/${entry.name}` : entry.name;
        const fullRel = `${relBase}/${rel}`;
        if (entry.isDirectory()) walk(rel);
        else if (entry.isFile() && filterFn(fullRel)) runtimeExtras.push(fullRel);
      }
    };
    walk("");
  };
  if (sourceStamp) {
    collectRuntimeDir("dist", (p) => /\.(?:js|cjs)$/.test(p) && !FORBIDDEN_BINARY_RE.test(p));
    collectRuntimeDir("web/vendor", (p) => /\.(?:js|css|txt|ts)$/.test(p));
  }

  const allFiles = [...new Set([...trackedFiles, ...runtimeExtras])];
  let copiedCount = 0;
  let excludedProprietaryCount = 0;

  for (const rel of allFiles) {
    const normalized = rel.replace(/\\/g, "/");
    const top = normalized.split("/")[0];
    if (EXCLUDED_PATHS.has(top) || EXCLUDED_PATHS.has(normalized)) continue;
    if (/hosted-relay\.local\.json$/i.test(normalized)) continue;
    if (/(?:^|\/)emqx(?:\.pending)?\.bin$/i.test(normalized)) continue;
    if (/(?:^|\/)(?:accounts|permissions)\.csv$/i.test(normalized)) continue;
    if (FORBIDDEN_BINARY_RE.test(normalized)) continue;
    if (edition === "community" && isProprietaryDagFile(normalized, sourceRoot)) {
      excludedProprietaryCount++;
      continue;
    }
    const srcFile = join(sourceRoot, normalized);
    const st = lstatSync(srcFile, { throwIfNoEntry: false });
    if (!st?.isFile() || st.isSymbolicLink()) continue;
    const dstFile = join(outDir, normalized);
    mkdirSync(dirname(dstFile), { recursive: true });
    cpSync(srcFile, dstFile);
    copiedCount++;
  }

  if (edition === "full" && sourceStamp && verifiedCli(outDir).runtime_fingerprint !== sourceStamp.runtime_fingerprint)
    throw Error("导出过程中构建内容已变化，请重新构建。");
  if (edition === "community") {
    for (const forbidden of [
      join(outDir, "src", "dag"),
      join(outDir, "dist", "dag"),
      join(outDir, "src", "ci-rework.ts"),
      join(outDir, "dist", "ci-rework.js"),
      join(outDir, "src", "orchestrator-engine.ts"),
      join(outDir, "dist", "orchestrator-engine.js"),
    ]) {
      if (existsSync(forbidden)) {
        throw Error(`Community 公开导出仍包含闭源编排文件：${relative(outDir, forbidden)}`);
      }
    }
  }
  const pkgPath = join(outDir, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  pkg.private = false;
  if (edition === "community") {
    pkg.description = "Local AI agent IDE workbench and E2EE mobile companion (Community Open-Core)";
    pkg.adeEdition = "community";
  }
  if (options.repoSlug) {
    pkg.repository = {
      type: "git",
      url: `https://github.com/${options.repoSlug}.git`,
    };
  }
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");
  if (options.repoSlug) {
    const noticePath = join(outDir, "NOTICE");
    if (existsSync(noticePath)) {
      const noticeRaw = readFileSync(noticePath, "utf8");
      const updatedNotice = noticeRaw.replace(
        /\(https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\)/g,
        `(https://github.com/${options.repoSlug})`
      );
      if (updatedNotice !== noticeRaw) writeFileSync(noticePath, updatedNotice, "utf8");
    }
  }

  // Only the public package metadata differs from the verified build. Both
  // the client stamp and the CLI digest include that metadata.
  if (sourceStamp) {
    const client = writeClientBuild(outDir);
    const runtime = buildFiles.runtimeDigest(outDir, true);
    const stamp = { ...client, built_at: sourceStamp.built_at,
      runtime_fingerprint: runtime.sha256, runtime_files: runtime.file_count };
    writeFileSync(join(outDir, "dist", "cli-build-info.json"), JSON.stringify(stamp, null, 2) + "\n");
    verifiedCli(outDir);
  }

  // A new repository has no published artifacts yet. Never carry over
  // download addresses or digests from the original checkout.
  generateManifests({ repoRoot: outDir, env: {} });
  let gitInitialized = false;
  if (options?.initGit !== false) {
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(outDir, ".git", "no-global-config"),
      GIT_AUTHOR_NAME: "My Mate ADE Release",
      GIT_AUTHOR_EMAIL: "noreply@my-mate-ade.local",
      GIT_COMMITTER_NAME: "My Mate ADE Release",
      GIT_COMMITTER_EMAIL: "noreply@my-mate-ade.local",
    };
    execFileSync("git", ["init", "--quiet", "--initial-branch=main"], { cwd: outDir, env: gitEnv });
    execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: outDir, env: gitEnv });
    const cleanStaleGitTemps = () => {
      rmSync(join(outDir, ".git", "index.lock"), { force: true });
      const objRoot = join(outDir, ".git", "objects");
      if (!existsSync(objRoot)) return;
      for (const fan of readdirSync(objRoot)) {
        if (!/^[0-9a-f]{2}$/i.test(fan)) continue;
        const dir = join(objRoot, fan);
        for (const f of readdirSync(dir)) {
          if (!f.startsWith("tmp_obj_")) continue;
          const p = join(dir, f);
          try { chmodSync(p, 0o666); } catch { /* ignore */ }
          rmSync(p, { force: true });
        }
      }
    };
    let lastAddErr;
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        cleanStaleGitTemps();
        execFileSync("git", ["-c", "core.safecrlf=false", "add", "-A"], { cwd: outDir, env: gitEnv, stdio: ["ignore", "pipe", "pipe"] });
        lastAddErr = null;
        break;
      } catch (err) {
        lastAddErr = err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250 * (attempt + 1));
      }
    }
    if (lastAddErr) throw lastAddErr;
    execFileSync("git", ["commit", "--quiet", "--no-gpg-sign", "-m", `chore: release My Mate ADE v${pkg.version}`], {
      cwd: outDir,
      env: gitEnv,
    });
    gitInitialized = true;
  }

  let secretScanOk = false;
  let secretScanOutput = "";
  if (gitInitialized && existsSync(join(outDir, "scripts", "scan-secrets.mjs"))) {
    secretScanOutput = execFileSync(process.execPath, [join(outDir, "scripts", "scan-secrets.mjs"), "--strict-history"], {
      cwd: outDir,
      encoding: "utf8",
    }).trim();
    secretScanOk = true;
  }

  let packAudit = null;
  if (options?.auditPack !== false) {
    const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
    const raw = execFileSync(npmCmd, ["pack", "--dry-run", "--json"], {
      cwd: outDir,
      encoding: "utf8",
      shell: process.platform === "win32",
      maxBuffer: 16 * 1024 * 1024,
    });
    const parsed = JSON.parse(raw);
    const entry = Array.isArray(parsed) ? parsed[0] : parsed;
    packAudit = auditPackEntry(entry);
    if (edition === "community") {
      const leaked = (entry.files || [])
        .map((f) => String(f.path || ""))
        .filter((p) => PROPRIETARY_DAG_PATTERNS.some((re) => re.test(p)));
      if (leaked.length) {
        packAudit.ok = false;
        packAudit.errors.push(`Proprietary DAG file included in community npm pack: ${leaked.join(", ")}`);
      }
    }
    if (packAudit.ok) verifiedCli(outDir, entry.files.map(f => f.path));
    if (!packAudit.ok) {
      throw new Error(`导出目录 npm pack 审计未通过：${packAudit.errors.join("; ")}`);
    }
  }

  return {
    ok: true,
    edition,
    version: pkg.version,
    out_dir: outDir,
    copied_files: copiedCount,
    excluded_proprietary_files: excludedProprietaryCount,
    private: pkg.private,
    repository: pkg.repository?.url || "",
    git_initialized: gitInitialized,
    secret_scan_ok: secretScanOk,
    secret_scan_summary: secretScanOutput,
    pack: packAudit,
  };
}

function main() {
  const argv = process.argv.slice(2);
  const readFlag = (name) => {
    const idx = argv.indexOf(name);
    return idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith("-") ? argv[idx + 1] : "";
  };
  const outDir = readFlag("--out");
  const repoSlug = readFlag("--repo");
  const edition = readFlag("--edition") || "full";
  const force = argv.includes("--force");
  const json = argv.includes("--json");
  if (!outDir || argv.includes("--help") || argv.includes("-h")) {
    console.log("用法: node scripts/export-public-release.mjs --out <导出目录> [--edition community|full] [--repo owner/name] [--force] [--json]");
    process.exit(outDir ? 0 : 1);
  }
  const result = exportPublicRepository({ outDir, repoSlug, edition, force });
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`公开版干净仓库 (${result.edition}) 已导出至: ${result.out_dir}`);
    console.log(`  版本: v${result.version} | private=${result.private} | 文件数=${result.copied_files}${result.excluded_proprietary_files ? ` | 已剥离闭源 DAG 文件=${result.excluded_proprietary_files}` : ""}`);
    console.log(`  密钥与历史扫描: ${result.secret_scan_ok ? "通过（0 个人中继残留 / 0 密钥）" : "跳过"}`);
    if (result.pack) {
      console.log(`  npm pack 审计: 通过（${result.pack.fileCount} 项，${(result.pack.size / 1024).toFixed(1)} KiB）`);
    }
    console.log("下一步: cd \"" + result.out_dir + "\" && git remote add origin <公开仓库地址> && git push -u origin main && npm publish");
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main();
}
