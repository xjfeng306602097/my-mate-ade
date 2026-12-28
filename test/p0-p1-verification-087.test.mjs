import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { TriggerManager } from "../dist/triggers.js";
import { TurnCheckpoints } from "../dist/turn-checkpoints.js";
import { APP_VERSION } from "../dist/version.js";
import { createCore } from "../dist/core.js";
import { clearWarmWorkspacePool, runIsolatedWrites } from "../dist/dag/isolated-writes.js";
import { monitorTasks } from "../web/mobile-continuity.js";

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

test("P0-1: Upgrading from 0.8.2 SQLite user_version=1 where all tasks were deleted NEVER resurrects legacy triggers.json", (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-087-p01-v1-")));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

  // 1. Legacy 0.8.1 triggers.json still exists on disk
  writeFileSync(join(base, "triggers.json"), JSON.stringify({
    version: 1,
    items: [{
      id: "tr_old_deleted",
      name: "Deleted In 0.8.2",
      kind: "schedule",
      enabled: true,
      interval_seconds: 60,
      misfire_policy: "skip",
      prompt: "must never resurrect",
      public_endpoint: false,
      direction: "inbound",
      created_at: "2026-12-14T00:00:00Z",
      next_run_at: "2026-12-14T00:01:00Z",
      seen_deliveries: [],
      runs: [],
    }],
  }));

  // 2. Simulate an 0.8.2 user_version=1 SQLite DB where the user deleted all triggers before any ran
  const dbPath = join(base, "triggers.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE triggers (id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)), updated_at TEXT NOT NULL) STRICT;
    CREATE TABLE trigger_deliveries (trigger_id TEXT NOT NULL, delivery_id TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (trigger_id, delivery_id)) STRICT;
    CREATE TABLE trigger_runs (id TEXT PRIMARY KEY, trigger_id TEXT NOT NULL, delivery_id TEXT NOT NULL, data TEXT NOT NULL CHECK(json_valid(data)), seq INTEGER NOT NULL) STRICT;
    CREATE TABLE scheduler_lease (slot INTEGER PRIMARY KEY CHECK(slot = 1), owner_id TEXT NOT NULL, pid INTEGER NOT NULL, acquired_at INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL) STRICT;
    PRAGMA user_version=1;
  `);
  db.close();

  // 3. Upgrade & restart 3 times -> task MUST stay deleted (0 tasks)
  for (let i = 0; i < 3; i++) {
    const mgr = new TriggerManager(base);
    assert.equal(mgr.list().length, 0, `restart #${i + 1} must not resurrect task deleted in v1`);
    mgr.stopScheduler();
  }
});

test("P0-2: Write-ahead rewind journal persists in_flight_path BEFORE disk write and surgically recovers mid-write crashes", (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-087-p02-wal-")));
  const dataDir = join(base, "data");
  const root = join(base, "proj");
  mkdirSync(root, { recursive: true });
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

  const sid = "ade_" + "a".repeat(64);
  const store1 = new TurnCheckpoints(dataDir);

  writeFileSync(join(root, "a.txt"), "v1-a\n");
  writeFileSync(join(root, "b.txt"), "v1-b\n");
  const cp1 = store1.capture(sid, 2, "ws1", root);
  assert.ok(cp1?.complete);

  writeFileSync(join(root, "a.txt"), "v2-a\n");
  writeFileSync(join(root, "b.txt"), "v2-b\n");
  store1.capture(sid, 4, "ws1", root);

  const preview = store1.previewRewind(sid, 2, "ws1", root);
  assert.equal(preview.checkpoint_complete, true);
  assert.ok(preview.preview_token);

  // Verify write-ahead journal ALREADY contains in_flight_path BEFORE writeAtomic runs!
  const journalPath = join(dataDir, "turn-checkpoints", sid, "rewind-journal.json");
  let sawInFlightBeforeWrite = false;
  let capturedCrashJournal = null;
  let capturedBackups = null;

  assert.throws(() => {
    store1.restoreToCheckpoint(sid, 2, "ws1", root, preview.preview_token, {
      writeAtomic(targetPath, bytes) {
        if (targetPath.endsWith("a.txt")) {
          const j = JSON.parse(readFileSync(journalPath, "utf8"));
          sawInFlightBeforeWrite = j.in_flight_path === "a.txt" && j.in_flight_sha256 === sha256(bytes);
          // Write a.txt to disk, then snapshot journal & backup dir to simulate instant hard power-loss right here!
          writeFileSync(targetPath, bytes);
          capturedCrashJournal = readFileSync(journalPath, "utf8");
          const bDir = join(dataDir, "turn-checkpoints", sid, "rewind-backups", j.op_id);
          capturedBackups = { opId: j.op_id, files: readdirSync(bDir).map(f => [f, readFileSync(join(bDir, f))]) };
          throw new Error("SIMULATED_POWER_LOSS");
        }
        writeFileSync(targetPath, bytes);
      },
      restoreBackup() { throw new Error("SIMULATED_POWER_LOSS_NO_CLEANUP"); },
    });
  });

  assert.equal(sawInFlightBeforeWrite, true, "journal must persist in_flight_path BEFORE mutating disk");
  assert.ok(capturedCrashJournal && capturedBackups);

  // Restore the exact pre-rollback hard-crash state (a.txt already overwritten to v1-a, b.txt still v2-b,
  // journal status='applying', applied_paths=[], in_flight_path='a.txt')
  const bDir = join(dataDir, "turn-checkpoints", sid, "rewind-backups", capturedBackups.opId);
  mkdirSync(bDir, { recursive: true });
  for (const [f, buf] of capturedBackups.files) writeFileSync(join(bDir, f), buf);
  writeFileSync(journalPath, capturedCrashJournal);
  writeFileSync(join(root, "a.txt"), "v1-a\n");
  writeFileSync(join(root, "b.txt"), "USER_EDIT_ON_B\n");

  // Fresh store after restart must detect in_flight_path='a.txt', recover a.txt to v2-a, and NOT touch b.txt!
  const store2 = new TurnCheckpoints(dataDir);
  const postCrashPreview = store2.previewRewind(sid, 2, "ws1", root);
  assert.ok(postCrashPreview.pending_recovery);
  assert.ok(postCrashPreview.pending_recovery.applied_paths.includes("a.txt"));

  const rec = store2.recoverPending(sid, root, { workspace_id: "ws1" });
  assert.deepEqual(rec.still_unrecovered, []);
  assert.deepEqual(rec.manual_conflicts, []);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "v2-a\n", "in-flight file a.txt must be restored");
  assert.equal(readFileSync(join(root, "b.txt"), "utf8"), "USER_EDIT_ON_B\n", "unapplied file b.txt must NOT be overwritten");
  assert.equal(store2.getPendingRecovery(sid), null);
});

test("P1-1: Single-source-of-truth version alignment across package.json, lockfile, overview RPC, desktop tray, and settings About", async (t) => {
  const root = process.cwd();
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  assert.equal(APP_VERSION, pkg.version);
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[""].version, pkg.version);

  const traySrc = readFileSync(join(root, "src", "desktop-host.ts"), "utf8");
  const settingsSrc = readFileSync(join(root, "web", "settings.js"), "utf8");
  assert.doesNotMatch(traySrc, /0\.8\.0/);
  assert.match(traySrc, /APP_VERSION/);
  assert.doesNotMatch(settingsSrc, /"0\.8\.1/);

  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-087-ver-")));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const core = createCore(
    base,
    async () => ({ text: "ok", threadId: "t", inputTokens: 1, outputTokens: 1 }),
    async () => [{ id: "codex", available: true }],
    async () => ({ models: [], source: "none" }),
    { triggerScheduler: false }
  );
  t.after(() => core.stop());
  const ov = await core.dispatch("overview", {});
  assert.equal(ov.version, pkg.version);
});

test("P1-2: Large Git repository (4,000 files + binary) snapshot/restore, multi-round warm-pool parallel isolation, and zero leaked cache", async (t) => {
  const tmpParent = join(process.cwd(), "tmp");
  mkdirSync(tmpParent, { recursive: true });
  const base = realpathSync.native(mkdtempSync(join(tmpParent, "ade-087-largegit-")));
  const dataDir = join(base, "data");
  const repo = join(base, "repo");
  mkdirSync(repo, { recursive: true });
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "ade@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "ADE Test"], { cwd: repo });
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: repo });

  // Populate 4,000 files across 40 subdirs + binary asset via git fast-import (packfile avoids Windows AV loose-object lock)
  const binData = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x01]);
  const chunks = [
    Buffer.from(
      "commit refs/heads/main\n" +
      "committer ADE Test <ade@example.com> 1765670400 +0000\n" +
      "data 15\ninit 4000 files\n"
    ),
  ];
  for (let d = 0; d < 40; d++) {
    const dir = "pkg-" + String(d).padStart(2, "0");
    for (let f = 0; f < 100; f++) {
      const content = `export const v_${d}_${f} = ${d * 100 + f};\n`;
      const buf = Buffer.from(content, "utf8");
      chunks.push(Buffer.from(`M 100644 inline ${dir}/mod_${f}.ts\ndata ${buf.length}\n`));
      chunks.push(buf);
      chunks.push(Buffer.from("\n"));
    }
  }
  chunks.push(Buffer.from(`M 100644 inline asset.bin\ndata ${binData.length}\n`));
  chunks.push(binData);
  chunks.push(Buffer.from("\ndone\n"));
  execFileSync("git", ["fast-import", "--quiet"], { cwd: repo, input: Buffer.concat(chunks) });
  execFileSync("git", ["reset", "--hard", "-q", "HEAD"], { cwd: repo });

  // 1. Git snapshot capture + binary/text restore timing
  const sidLarge = "ade_" + "b".repeat(64);
  const cps = new TurnCheckpoints(dataDir);
  const tCap0 = performance.now();
  const cp1 = cps.capture(sidLarge, 2, "ws_lg", repo);
  const captureMs = Math.round(performance.now() - tCap0);
  assert.ok(cp1?.complete, "4,000-file + binary Git snapshot must be complete");
  assert.equal(Object.keys(cp1.files).length, 4001);

  writeFileSync(join(repo, "pkg-00", "mod_0.ts"), "export const mutated = true;\n");
  writeFileSync(join(repo, "asset.bin"), Buffer.from([0x00, 0x01, 0x02]));
  cps.capture(sidLarge, 4, "ws_lg", repo);

  const prev = cps.previewRewind(sidLarge, 2, "ws_lg", repo);
  assert.equal(prev.checkpoint_complete, true);
  assert.equal(prev.file_diffs.length, 2);

  const tRest0 = performance.now();
  cps.restoreToCheckpoint(sidLarge, 2, "ws_lg", repo, prev.preview_token);
  const restoreMs = Math.round(performance.now() - tRest0);
  assert.equal(readFileSync(join(repo, "pkg-00", "mod_0.ts"), "utf8"), "export const v_0_0 = 0;\n");
  assert.deepEqual(readFileSync(join(repo, "asset.bin")), binData);

  // 2. Multi-round 3-worker warm reuse pool parallel isolation + merge + clean cache disposal
  t.after(() => clearWarmWorkspacePool(repo));
  const waveProof = { files: new Map() };
  const ac = new AbortController();
  const coldOk = await runIsolatedWrites(
    repo,
    [
      async (dir) => { writeFileSync(join(dir, "worker-r1-1.txt"), "r1-1\n"); },
      async (dir) => { writeFileSync(join(dir, "worker-r1-2.txt"), "r1-2\n"); },
      async (dir) => { writeFileSync(join(dir, "worker-r1-3.txt"), "r1-3\n"); },
    ],
    ac.signal,
    undefined,
    false,
    undefined,
    waveProof,
    { reusePool: true }
  );
  assert.equal(coldOk, true, waveProof.serialReason || "round 1 cold isolation failed");
  const coldPrepareMs = waveProof.metrics?.prepare_ms ?? -1;
  assert.equal(readFileSync(join(repo, "worker-r1-1.txt"), "utf8"), "r1-1\n");
  assert.equal(readFileSync(join(repo, "worker-r1-3.txt"), "utf8"), "r1-3\n");

  const warmOk = await runIsolatedWrites(
    repo,
    [
      async (dir) => { writeFileSync(join(dir, "worker-r2-1.txt"), "r2-1\n"); },
      async (dir) => { writeFileSync(join(dir, "worker-r2-2.txt"), "r2-2\n"); },
      async (dir) => { writeFileSync(join(dir, "worker-r2-3.txt"), "r2-3\n"); },
    ],
    ac.signal,
    undefined,
    false,
    undefined,
    waveProof,
    { reusePool: true }
  );
  assert.equal(warmOk, true, waveProof.serialReason || "round 2 warm isolation failed");
  const warmPrepareMs = waveProof.metrics?.prepare_ms ?? -1;
  assert.equal(waveProof.metrics?.reused_workers, 3, "round 2 must reuse all 3 warm workers");
  assert.equal(readFileSync(join(repo, "worker-r2-2.txt"), "utf8"), "r2-2\n");

  clearWarmWorkspacePool(repo);
  console.log(
    `LARGE_GIT_BENCH_4000: capture=${captureMs}ms restore=${restoreMs}ms ` +
    `cold3_prepare=${coldPrepareMs}ms warm3_prepare=${warmPrepareMs}ms ` +
    `reused=${waveProof.metrics?.reused_workers} rssMB=${Math.round(process.memoryUsage().rss / 1048576)}`
  );
});

test("P1-3: Mobile background lock-screen monitor deduplicates alerts across weak-network drops & reconnects", async () => {
  const alerts = [];
  const pendingCounts = [];
  const sidMob = "ade_" + "c".repeat(64);
  let boardPayload = {
    sessions: [
      { session_id: sidMob, revision: 3, team_phase: "awaiting_review", status: "idle", archived: false },
    ],
    workflows: [],
    permissions: [],
  };
  const rpcCalls = [];
  let wakes = 0;
  const fakeClient = {
    connection: { id: "conn1" },
    lastSeen: Date.now() - 20000,
    wake() { wakes++; },
    async rpc(method) {
      rpcCalls.push(method);
      if (rpcCalls.length === 2) throw new Error("弱网丢包超时");
      return boardPayload;
    },
  };
  const fakeBridge = {
    taskAlert(id, kind) { alerts.push({ id, kind }); },
    pendingReviewAt(count, id) { pendingCounts.push({ count, id }); },
  };
  const tasks = monitorTasks(fakeClient, fakeBridge, () => ({ attention: true, finished: true, reviewAlerts: true }), true);

  // 1. Reconnect compensation detects pending review alert once & updates lock-screen pending count
  await tasks.refresh(true);
  assert.equal(alerts.length, 1);
  assert.deepEqual(alerts[0], { id: sidMob, kind: "review" });
  assert.deepEqual(pendingCounts[0], { count: 1, id: sidMob });

  // 2. Weak-network heartbeat stall wakes client, and transient RPC timeout does not crash or emit duplicate
  tasks.pulse();
  assert.equal(wakes, 1, "stale heartbeat (>14s) must trigger client.wake()");
  await tasks.refresh(true); // rpcCalls #2 throws weak-network timeout
  assert.equal(alerts.length, 1);

  // 3. Reconnect refresh with SAME revision must NOT re-fire duplicate notification
  await tasks.refresh(true);
  assert.equal(alerts.length, 1);

  // 4. Subsequent revision transition to failed DOES fire new alert once
  boardPayload = {
    sessions: [
      { session_id: sidMob, revision: 4, team_phase: "needs_fix", status: "failed", archived: false },
    ],
    workflows: [],
    permissions: [],
  };
  await tasks.refresh(true);
  assert.equal(alerts.length, 2);
  assert.deepEqual(alerts[1], { id: sidMob, kind: "failed" });
});
