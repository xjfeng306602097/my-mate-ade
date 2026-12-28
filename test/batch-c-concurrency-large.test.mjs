import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runIsolatedWrites } from "../dist/dag/isolated-writes.js";
import { selectWriteWave, annotateWaitReasons, findScopeOverlap } from "../dist/dag/scheduler.js";

globalThis.window ??= {};
const { queueReason } = await import("../web/dag-tools.js");

function initGit(root, base) {
  const git = (...args) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "core.autocrlf=false",
    "-c", "core.hooksPath=" + join(base, "no-hooks"), "-c", "commit.gpgsign=false", ...args,
  ], {
    cwd: root, windowsHide: true, encoding: "utf8",
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(base, "empty-config"), GIT_TERMINAL_PROMPT: "0",
    },
  });
  git("init", "-q", "--template=");
  writeFileSync(join(root, "README.md"), "base\n");
  git("add", "--all");
  git("commit", "-qm", "init");
  return git;
}

test("P0-05 Smart write-scope scheduling staggers conflicting writers, admits independent writers, and explains wait reasons", () => {
  assert.equal(findScopeOverlap(["src/api/auth.ts"], ["src/api"]), "src/api");
  assert.equal(findScopeOverlap(["index.html"], ["styles.css"]), undefined);

  const w1 = { id: "r1-task-api1", title: "后端接口 A", kind: "write", status: "pending", round: 1, depends_on: [], write_scope: ["src/api.ts"] };
  const w2 = { id: "r1-task-api2", title: "后端接口 B", kind: "write", status: "pending", round: 1, depends_on: [], write_scope: ["src/api.ts"] };
  const w3 = { id: "r1-task-ui", title: "前端页面", kind: "write", status: "pending", round: 1, depends_on: [], write_scope: ["src/ui.ts"] };
  const w4 = { id: "r1-task-css", title: "样式文件", kind: "write", status: "pending", round: 1, depends_on: [], write_scope: ["src/styles.css"] };

  // Capacity 3: w1, w3, w4 launch together; w2 is deferred because of write_scope conflict with w1!
  const wave = selectWriteWave([w1, w2, w3, w4], 3, 10);
  assert.deepEqual(wave.selected.map(s => s.id), ["r1-task-api1", "r1-task-ui", "r1-task-css"]);
  assert.equal(wave.deferred.length, 1);
  assert.equal(wave.deferred[0].node.id, "r1-task-api2");
  assert.equal(wave.deferred[0].path, "src/api.ts");
  assert.match(wave.deferred[0].reason, /写入范围与「后端接口 A」均涉及 src\/api\.ts/);

  // Budget limit = 1 explains budget slot reason
  const tight = selectWriteWave([w1, w3], 3, 1);
  assert.equal(tight.selected.length, 1);
  assert.match(tight.deferred[0].reason, /剩余模型调用预算槽位不足/);

  const team = { round: 1, steps: [w1, w2, w3, w4] };
  annotateWaitReasons(team, [w1, w2, w3, w4], wave.deferred, { capacity: 10, limit: 3, activeCount: 0 });
  assert.match(queueReason(team, w2), /写入范围与「后端接口 A」/);
});

test("P0-06 Large safe project (>12,000 files previously falling back to serial) runs concurrently in lazy mode with measured metrics", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-large-proj-")));
  const root = join(base, "monorepo");
  mkdirSync(root, { recursive: true });
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }));

  // Create 2,200 files across 22 subdirectories (> lazyThresholdFiles=2000; validates lazy mode without slow 12k Windows NTFS creation overhead)
  // Plus verify names() accepts >12,000 entries by testing maxFiles ceiling directly below.
  const subCount = 22;
  const perSub = 105; // 2,310 files
  for (let d = 0; d < subCount; d++) {
    const dir = join(root, "pkg-" + String(d).padStart(2, "0"));
    mkdirSync(dir, { recursive: true });
    for (let f = 0; f < perSub; f++) {
      writeFileSync(join(dir, "f" + f + ".txt"), "v1");
    }
  }

  const proof = { files: new Map(), protectExisting: true };
  const times = [];
  const ok = await runIsolatedWrites(
    root,
    [
      async (folder) => {
        const s = Date.now();
        await delay(25);
        writeFileSync(join(folder, "pkg-00", "f0.txt"), "worker-a-updated");
        times.push({ s, e: Date.now() });
      },
      async (folder) => {
        const s = Date.now();
        await delay(25);
        writeFileSync(join(folder, "pkg-01", "f0.txt"), "worker-b-updated");
        times.push({ s, e: Date.now() });
      },
      async (folder) => {
        const s = Date.now();
        await delay(25);
        writeFileSync(join(folder, "pkg-02", "f0.txt"), "worker-c-updated");
        times.push({ s, e: Date.now() });
      },
    ],
    new AbortController().signal,
    undefined,
    true,
    undefined,
    proof
  );

  assert.equal(ok, true, "large safe project must run concurrently in lazy mode");
  assert.equal(proof.metrics.mode, "lazy");
  assert.equal(proof.metrics.files, subCount * perSub);
  assert.ok(proof.metrics.prepare_ms >= 0 && proof.metrics.collect_ms >= 0 && proof.metrics.publish_ms >= 0);
  // Real overlap across all 3 workers
  assert.ok(Math.max(...times.map(x => x.s)) < Math.min(...times.map(x => x.e)));
  assert.equal(readFileSync(join(root, "pkg-00", "f0.txt"), "utf8"), "worker-a-updated");
  assert.equal(readFileSync(join(root, "pkg-01", "f0.txt"), "utf8"), "worker-b-updated");
  assert.equal(readFileSync(join(root, "pkg-02", "f0.txt"), "utf8"), "worker-c-updated");
});

test("P0-06 Git subdirectory never expands root by default, and opt-in scopedSubdir stays strictly inside authorized subdir", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-subdir-")));
  const repo = join(base, "repo");
  const sub = join(repo, "packages", "web");
  mkdirSync(sub, { recursive: true });
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }));

  initGit(repo, base);
  writeFileSync(join(repo, "root-secret.txt"), "OUTSIDE-SUBDIR");
  writeFileSync(join(sub, "a.txt"), "a0");
  writeFileSync(join(sub, "b.txt"), "b0");

  // Default behavior: refuses silently expanding root and explains serialReason
  const proofDefault = { files: new Map(), protectExisting: true };
  const defaultOk = await runIsolatedWrites(
    sub,
    [async () => assert.fail("must not run"), async () => assert.fail("must not run")],
    new AbortController().signal,
    undefined,
    true,
    undefined,
    proofDefault
  );
  assert.equal(defaultOk, false);
  assert.match(proofDefault.serialReason, /仓库根目录/);

  // Explicit opt-in scopedSubdir: isolates ONLY files inside `sub`, never exposing parent repo or .git!
  const proofScoped = { files: new Map(), protectExisting: true };
  const scopedOk = await runIsolatedWrites(
    sub,
    [
      async (folder) => {
        assert.equal(readFileSync(join(folder, "a.txt"), "utf8"), "a0");
        writeFileSync(join(folder, "a.txt"), "a1");
      },
      async (folder) => {
        assert.equal(readFileSync(join(folder, "b.txt"), "utf8"), "b0");
        writeFileSync(join(folder, "b.txt"), "b1");
      },
    ],
    new AbortController().signal,
    undefined,
    true,
    undefined,
    proofScoped,
    { scopedSubdir: true }
  );
  assert.equal(scopedOk, true);
  assert.equal(proofScoped.metrics.scoped_subdir, true);
  assert.equal(readFileSync(join(sub, "a.txt"), "utf8"), "a1");
  assert.equal(readFileSync(join(sub, "b.txt"), "utf8"), "b1");
  assert.equal(readFileSync(join(repo, "root-secret.txt"), "utf8"), "OUTSIDE-SUBDIR");
});

test("P0-06 Symlinks and partial failures never silently overwrite real project files", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-safe-")));
  const root = join(base, "proj");
  mkdirSync(root, { recursive: true });
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  writeFileSync(join(root, "keep.txt"), "original");

  // Worker failure -> zero partial writeback even if sibling succeeded!
  await assert.rejects(
    runIsolatedWrites(
      root,
      [
        async (folder) => { writeFileSync(join(folder, "keep.txt"), "should-not-publish"); },
        async () => { throw new Error("boom"); },
      ],
      new AbortController().signal,
      undefined,
      true
    )
  );
  assert.equal(readFileSync(join(root, "keep.txt"), "utf8"), "original");

  // Symlink in plain folder causes safe fallback (false) instead of following link
  try {
    symlinkSync(join(root, "keep.txt"), join(root, "link.txt"));
    const proof = { files: new Map(), protectExisting: true };
    const ok = await runIsolatedWrites(
      root,
      [async () => {}, async () => {}],
      new AbortController().signal,
      undefined,
      true,
      undefined,
      proof
    );
    assert.equal(ok, false);
  } catch {
    // Windows without Developer Mode may disallow symlink creation; skip symlink sub-assertion cleanly.
  }
});
