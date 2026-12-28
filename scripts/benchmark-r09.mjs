import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runIsolatedWrites } from "../dist/dag/isolated-writes.js";

const FILE_COUNT = Number(process.env.R09_FILES || 12100);
const RUNS = Number(process.env.R09_RUNS || 3);
const DIRS = 121; // 121 folders x 100 files = 12,100 files (> old 12,000 limit)

function buildSyntheticTree(root, count) {
  const perDir = Math.ceil(count / DIRS);
  let created = 0;
  for (let d = 0; d < DIRS && created < count; d++) {
    const dir = join(root, `pkg_${String(d).padStart(3, "0")}`);
    mkdirSync(dir, { recursive: true });
    for (let f = 0; f < perDir && created < count; f++) {
      // Deterministic fixed-seed content
      const content = `// seed:${d}:${f}\nexport const v_${d}_${f} = ${(d * 131 + f * 17) % 997};\n`;
      writeFileSync(join(dir, `mod_${String(f).padStart(3, "0")}.ts`), content);
      created++;
    }
  }
  return created;
}

function initGit(root, base, hasSubdir = false) {
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(base, "absent"), GIT_TERMINAL_PROMPT: "0",
  };
  const run = (args, input) => execFileSync(
    "git",
    ["-c", "user.name=Bench", "-c", "user.email=bench@example.invalid", "-c", "core.autocrlf=false",
      "-c", "core.hooksPath=" + join(base, "no-hooks"), "-c", "commit.gpgsign=false", ...args],
    { cwd: root, windowsHide: true, encoding: "utf8", env, ...(input !== undefined ? { input, maxBuffer: 64 * 1024 * 1024 } : {}) }
  );
  run(["init", "-q", "--template="]);
  // Stream all 12,100 files into one single packfile via git fast-import (0 loose object rename races!)
  const lines = [
    "commit refs/heads/master",
    "committer Bench <bench@example.invalid> 1700000000 +0000",
    "data 10\nseed-12100",
  ];
  const prefix = hasSubdir ? "packages/subapp/" : "";
  if (hasSubdir) {
    const rm = "# monorepo\n";
    lines.push(`M 100644 inline README.md\ndata ${Buffer.byteLength(rm)}\n${rm}`);
  }
  const perDir = Math.ceil(FILE_COUNT / DIRS);
  let created = 0;
  for (let d = 0; d < DIRS && created < FILE_COUNT; d++) {
    const dirName = `pkg_${String(d).padStart(3, "0")}`;
    for (let f = 0; f < perDir && created < FILE_COUNT; f++) {
      const content = `// seed:${d}:${f}\nexport const v_${d}_${f} = ${(d * 131 + f * 17) % 997};\n`;
      const rel = `${prefix}${dirName}/mod_${String(f).padStart(3, "0")}.ts`;
      lines.push(`M 100644 inline ${rel}\ndata ${Buffer.byteLength(content)}\n${content}`);
      created++;
    }
  }
  lines.push("done\n");
  run(["fast-import", "--quiet"], lines.join("\n"));
  run(["reset", "--mixed", "HEAD", "--quiet"]);
}

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  return { median, max: sorted[sorted.length - 1] };
}

async function benchCase(label, root, workers, scopedSubdir) {
  const preps = [], runs = [], collects = [], publishes = [], mems = [];
  let bytes = 0, files = 0;
  for (let r = 0; r < RUNS; r++) {
    const proof = { files: new Map() };
    const beforeMem = process.memoryUsage().rss;
    let peakMem = beforeMem;
    const jobs = Array.from({ length: workers }, (_, w) => async (folder) => {
      const target = join(folder, `pkg_00${w}`, `mod_000.ts`);
      // Verify isolation: writing worker w does NOT touch main project during run!
      writeFileSync(target, `// updated-run-${r}-worker-${w}\nexport const v = ${r * 10 + w};\n`);
      const rss = process.memoryUsage().rss;
      if (rss > peakMem) peakMem = rss;
    });
    const ok = await runIsolatedWrites(
      root, jobs, new AbortController().signal, undefined, true,
      () => {}, proof, { scopedSubdir }
    );
    assert.equal(ok, true, `${label} run ${r} must succeed isolated`);
    assert.ok(proof.metrics, `${label} must report metrics`);
    // Verify published outputs match and no corruption occurred
    for (let w = 0; w < workers; w++) {
      const content = readFileSync(join(root, `pkg_00${w}`, `mod_000.ts`), "utf8");
      assert.match(content, new RegExp(`updated-run-${r}-worker-${w}`));
      // Restore seed content so next run starts from clean baseline
      writeFileSync(join(root, `pkg_00${w}`, `mod_000.ts`), `// seed:${w}:0\nexport const v_${w}_0 = ${(w * 131) % 997};\n`);
    }
    preps.push(proof.metrics.prepare_ms);
    runs.push(proof.metrics.run_ms);
    collects.push(proof.metrics.collect_ms);
    publishes.push(proof.metrics.publish_ms);
    mems.push(Math.round(Math.max(peakMem, process.memoryUsage().rss) / (1024 * 1024)));
    bytes = proof.metrics.bytes;
    files = proof.metrics.files;
  }
  return {
    case: label,
    files,
    disk_est_mb: Number(((bytes * workers) / (1024 * 1024)).toFixed(2)),
    prepare_ms: stats(preps),
    run_ms: stats(runs),
    collect_ms: stats(collects),
    publish_ms: stats(publishes),
    peak_rss_mb: stats(mems),
  };
}

const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-r09-bench-")));
try {
  const plainDir = join(base, "plain");
  const gitRoot = join(base, "git-root");
  const gitParent = join(base, "git-parent");
  const gitSub = join(gitParent, "packages", "subapp");
  mkdirSync(plainDir, { recursive: true });
  mkdirSync(gitRoot, { recursive: true });
  mkdirSync(gitSub, { recursive: true });

  const n1 = buildSyntheticTree(plainDir, FILE_COUNT);
  const n2 = buildSyntheticTree(gitRoot, FILE_COUNT);
  const n3 = buildSyntheticTree(gitSub, FILE_COUNT);
  initGit(gitRoot, base, false);
  writeFileSync(join(gitParent, "README.md"), "# monorepo\n");
  initGit(gitParent, base, true);
  assert.equal(n1, FILE_COUNT);
  assert.equal(n2, FILE_COUNT);
  assert.equal(n3, FILE_COUNT);

  const report = [];
  for (const [label, dir, w, sub] of [
    ["plain-1w", plainDir, 1, false],
    ["plain-3w", plainDir, 3, false],
    ["git-root-1w", gitRoot, 1, false],
    ["git-root-3w", gitRoot, 3, false],
    ["git-subdir-1w", gitSub, 1, true],
    ["git-subdir-3w", gitSub, 3, true],
  ]) {
    const res = await benchCase(label, dir, w, sub);
    console.log("CASE", JSON.stringify(res));
    report.push(res);
  }
  console.log("SUMMARY", JSON.stringify({ file_count: FILE_COUNT, runs: RUNS, results: report }));
} finally {
  rmSync(base, { recursive: true, force: true, maxRetries: 5 });
}
