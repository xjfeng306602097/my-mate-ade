import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { createCore } from "../dist/core.js";
import { IsolationFailure, runIsolatedWrites } from "../dist/dag/isolated-writes.js";

async function waitFor(fn, label) {
  const limit = Date.now() + 15_000;
  while (Date.now() < limit) {
    const val = await fn();
    if (val) return val;
    await wait(25);
  }
  assert.fail("timeout waiting for " + label);
}

function initGitRepo(base, name = "repo") {
  const root = join(base, name);
  mkdirSync(root, { recursive: true });
  const run = (cwd, ...args) => execFileSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "core.autocrlf=false",
      "-c", "core.hooksPath=" + join(base, "no-hooks"), "-c", "commit.gpgsign=false", ...args],
    {
      cwd, windowsHide: true, encoding: "utf8",
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(base, "absent"), GIT_TERMINAL_PROMPT: "0" },
    }
  ).trim();
  writeFileSync(join(root, "base.txt"), "v0\n");
  run(root, "init", "-q", "--template=");
  run(root, "add", "--all");
  run(root, "commit", "-qm", "initial");
  return { root, run };
}

test("R06 Git worktree isolation reliability: 10x sequential + 10x concurrent stress with zero failures + structured IsolationFailure telemetry", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-r06-stress-")));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

  const runOnce = async (tag) => {
    const sub = join(base, tag);
    mkdirSync(sub, { recursive: true });
    const { root, run } = initGitRepo(sub);
    const receipts = [];
    const ok = await runIsolatedWrites(
      root,
      ["a", "b"].map((key, idx) => async (folder) => {
        writeFileSync(join(folder, key + ".txt"), "val-" + tag + "-" + key + "\n");
        if (idx === 1) {
          // Exercise concurrent Git loose object creation in worker!
          writeFileSync(join(folder, "img.bin"), Buffer.from([0, 1, 2, 255]));
          run(folder, "add", "--all");
        }
      }),
      new AbortController().signal,
      undefined,
      true,
      (i, data) => { receipts[i] = data; }
    ).catch(error => {
      if (error instanceof IsolationFailure) {
        // Log only structured, non-sensitive metadata if an intermittent run fails.
        const {stage, operation, nodeIndex, code} = error;
        t.diagnostic(JSON.stringify({tag, stage, operation, nodeIndex, code}));
      }
      throw error;
    });
    assert.equal(ok, true);
    assert.equal(receipts.length, 2);
    assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "val-" + tag + "-a\n");
    assert.equal(readFileSync(join(root, "b.txt"), "utf8"), "val-" + tag + "-b\n");
  };

  // 10 sequential runs
  for (let i = 0; i < 10; i++) await runOnce("seq-" + i);
  // 10 concurrent runs
  await Promise.all(Array.from({ length: 10 }, (_, i) => runOnce("par-" + i)));

  // Verify structured desensitized IsolationFailure preserves stage/operation/nodeIndex without leaking host paths
  const failSub = join(base, "fail-diag");
  mkdirSync(failSub, { recursive: true });
  const { root: failRoot } = initGitRepo(failSub);
  await assert.rejects(
    runIsolatedWrites(
      failRoot,
      [
        async () => { const e = new Error("Worker failed at C:\\Users\\secret\\file.ts Bearer tok123"); e.code = "EIO"; throw e; },
        async (folder) => { writeFileSync(join(folder, "ok.txt"), "ok\n"); },
      ],
      new AbortController().signal,
      undefined,
      true
    ),
    (err) => {
      assert.ok(err instanceof IsolationFailure);
      assert.equal(err.stage, "run");
      assert.equal(err.operation, "execute_worker");
      assert.equal(err.code, "EIO");
      assert.equal(err.nodeIndex, 0);
      assert.doesNotMatch(err.safeDetail, /secret|tok123/i);
      return true;
    }
  );
});

test("R07 real historical node execution snapshot survives merge, later main-project edits & host restart without sibling pollution", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-r07-snap-")));
  const data = join(base, "data");
  const { root } = initGitRepo(base, "proj");

  const makeMock = () => async (turn) => {
    const tid = turn.threadId || randomUUID();
    turn.onEvent({ kind: "thread", text: tid });
    if (turn.responseFormat === "json") {
      if (turn.nodeId && !turn.nodeId.endsWith("-plan")) {
        return { threadId: tid, text: JSON.stringify({ summary: "ok", checks: [{ id: "c1", status: "passed", evidence: "ok" }] }), inputTokens: 1, outputTokens: 1 };
      }
      return {
        threadId: tid,
        text: JSON.stringify({
          criteria: [{ id: "c1", title: "三节点并发完成" }],
          nodes: [
            { id: "n01", name: "只读调研", kind: "inspect", agent: "codex", depends_on: [], instruction: "调研" },
            { id: "n02", name: "节点 02", kind: "write", agent: "codex", depends_on: ["n01"], write_scope: ["n02.txt"], instruction: "写 n02.txt" },
            { id: "n03", name: "节点 03", kind: "write", agent: "codex", depends_on: ["n01"], write_scope: ["n03.txt"], instruction: "写 n03.txt" },
            { id: "n04", name: "节点 04", kind: "write", agent: "codex", depends_on: ["n01"], write_scope: ["n04.txt"], instruction: "写 n04.txt" },
          ],
        }),
        inputTokens: 1, outputTokens: 1,
      };
    }
    if (turn.workspacePath && turn.nodeId?.endsWith("-n02")) writeFileSync(join(turn.workspacePath, "n02.txt"), "ONLY-FROM-02\n");
    if (turn.workspacePath && turn.nodeId?.endsWith("-n03")) writeFileSync(join(turn.workspacePath, "n03.txt"), "ONLY-FROM-03\n");
    if (turn.workspacePath && turn.nodeId?.endsWith("-n04")) writeFileSync(join(turn.workspacePath, "n04.txt"), "ONLY-FROM-04\n");
    return { threadId: tid, text: "done " + turn.nodeId, inputTokens: 1, outputTokens: 1 };
  };

  let core = createCore(
    data, makeMock(),
    async () => [{ id: "codex", available: true, status: "signed_in" }, { id: "claude", available: true, status: "signed_in" }],
    async () => ({ models: [], source: "none" }),
    undefined, undefined, { triggerScheduler: false }
  );
  t.after(() => {
    core?.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  await core.scan();
  const ws = core.workspaces.add(root).id;
  const created = await core.dispatch("session.create", {
    request_id: randomUUID(), provider: "codex", workspace_id: ws, prompt: "三节点并行写入",
    team: {
      orchestration: "dag", parallelWrites: true, isolate: true, parallelism: 3,
      agents: [{ provider: "codex" }, { provider: "claude" }], writer: { provider: "codex" }, reviewer: { provider: "claude" },
      auto: false, reviewPolicy: "auto", independentReview: true,
    },
  }, { clientId: "desktop" });
  const sid = created.session.session_id;
  const planned = await waitFor(async () => {
    const s = (await core.dispatch("session.get", { id: sid })).session;
    return s.team?.phase === "planned" ? s : null;
  }, "planned");
  await core.dispatch("session.command", { id: sid, action: "team", operation: "dispatch", revision: planned.revision, request_id: randomUUID() });
  await waitFor(async () => {
    const s = (await core.dispatch("session.get", { id: sid })).session;
    return s.team?.phase === "ready" ? s : null;
  }, "ready");

  // All 3 files merged to main project
  assert.equal(readFileSync(join(root, "n02.txt"), "utf8"), "ONLY-FROM-02\n");
  assert.equal(readFileSync(join(root, "n03.txt"), "utf8"), "ONLY-FROM-03\n");
  assert.equal(readFileSync(join(root, "n04.txt"), "utf8"), "ONLY-FROM-04\n");

  // Modify main project AFTER merge!
  writeFileSync(join(root, "base.txt"), "MODIFIED-AFTER-MERGE\n");
  writeFileSync(join(root, "later-manual.txt"), "LATER-MANUAL\n");

  // Restart host cleanly from the same dataDir!
  core.stop();
  core = createCore(
    data, makeMock(),
    async () => [{ id: "codex", available: true, status: "signed_in" }, { id: "claude", available: true, status: "signed_in" }],
    async () => ({ models: [], source: "none" }),
    undefined, undefined, { triggerScheduler: false }
  );
  await core.scan();

  // Open Node 02's execution snapshot after restart -> MUST have v0 base + ONLY n02.txt, ZERO sibling/later files!
  const snap02 = (await core.dispatch("workspace.node.retain", { session_id: sid, node_id: "r1-task-n02" })).workspace;
  assert.equal(snap02.source_kind, "execution_snapshot");
  assert.match(snap02.source_label, /历史快照/);
  assert.equal(readFileSync(join(snap02.path, "base.txt"), "utf8"), "v0\n");
  assert.equal(readFileSync(join(snap02.path, "n02.txt"), "utf8"), "ONLY-FROM-02\n");
  assert.equal(existsSync(join(snap02.path, "n03.txt")), false, "sibling n03 write must NOT leak into n02 snapshot");
  assert.equal(existsSync(join(snap02.path, "n04.txt")), false, "sibling n04 write must NOT leak into n02 snapshot");
  assert.equal(existsSync(join(snap02.path, "later-manual.txt")), false, "later main-project write must NOT leak into n02 snapshot");

  // Open inspect node (no historical isolated snapshot) -> MUST honestly label as "当前项目副本"!
  const copy01 = (await core.dispatch("workspace.node.retain", { session_id: sid, node_id: "r1-task-n01" })).workspace;
  assert.equal(copy01.source_kind, "current_project_copy");
  assert.match(copy01.source_label, /当前项目副本/);

  // Editing inside snap02 blocks silent non-forced release (409)!
  writeFileSync(join(snap02.path, "debug.txt"), "unsaved-debug\n");
  await assert.rejects(core.dispatch("workspace.node.release", { id: snap02.id }), { status: 409 });
});

test("R08 joint conversation + turn-bound file checkpoint rewind: exact turn matching, external edit conflict abort, incomplete history honesty & cross-model handoff", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-r08-rewind-")));
  const data = join(base, "data");
  const root = join(base, "proj");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "app.ts"), "export const version = 0;\n");

  const promptsByProvider = [];
  let turnNum = 0;
  const core = createCore(
    data,
    async (turn) => {
      turnNum++;
      promptsByProvider.push({ provider: turn.provider, prompt: turn.prompt });
      const tid = turn.threadId || randomUUID();
      turn.onEvent({ kind: "thread", text: tid });
      if (turnNum === 1) {
        writeFileSync(join(root, "app.ts"), "export const version = 1;\n");
        return { threadId: tid, text: "已实现 v1。\n决定：采用 REST JSON 协议。\n待确认：分页上限是 50 还是 100？", inputTokens: 5, outputTokens: 5 };
      }
      if (turnNum === 2) {
        writeFileSync(join(root, "app.ts"), "export const version = 2;\n");
        writeFileSync(join(root, "v2-only.ts"), "export const v2 = true;\n");
        return { threadId: tid, text: "已升级到 v2 并新增 v2-only.ts。", inputTokens: 5, outputTokens: 5 };
      }
      if (turnNum === 3) {
        writeFileSync(join(root, "app.ts"), "export const version = 3;\n");
        return { threadId: tid, text: "已升级到 v3。", inputTokens: 5, outputTokens: 5 };
      }
      return { threadId: tid, text: "跨模型续跑完成。", inputTokens: 5, outputTokens: 5 };
    },
    async () => [{ id: "codex", available: true, status: "signed_in" }, { id: "claude", available: true, status: "signed_in" }],
    async () => ({ models: [], source: "none" }),
    undefined, undefined, { triggerScheduler: false }
  );
  t.after(() => {
    core.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  await core.scan();
  const ws = core.workspaces.add(root).id;
  const rpc = (m, b = {}) => core.dispatch(m, b, { clientId: "desktop" });

  // Turn 1
  const c1 = await rpc("session.create", { request_id: randomUUID(), provider: "codex", workspace_id: ws, prompt: "实现 v1" });
  const sid = c1.session.session_id;
  const afterT1 = await waitFor(async () => {
    const s = (await rpc("session.get", { id: sid })).session;
    return s.status === "idle" && s.turns === 1 ? s : null;
  }, "turn 1");
  const seq1 = afterT1.events.length;

  // Turn 2
  await rpc("session.command", { id: sid, action: "send", prompt: "升级 v2", revision: afterT1.revision, request_id: randomUUID() });
  const afterT2 = await waitFor(async () => {
    const s = (await rpc("session.get", { id: sid })).session;
    return s.status === "idle" && s.turns === 2 ? s : null;
  }, "turn 2");
  const seq2 = afterT2.events.length;

  // Turn 3
  await rpc("session.command", { id: sid, action: "send", prompt: "升级 v3", revision: afterT2.revision, request_id: randomUUID() });
  const afterT3 = await waitFor(async () => {
    const s = (await rpc("session.get", { id: sid })).session;
    return s.status === "idle" && s.turns === 3 ? s : null;
  }, "turn 3");

  // 1. Preview at Turn 1 vs Turn 2 selects DISTINCT matching turn checkpoints!
  const prev1 = await rpc("session.command", { id: sid, action: "rewind_preview", to_sequence: seq1 });
  const prev2 = await rpc("session.command", { id: sid, action: "rewind_preview", to_sequence: seq2 });
  assert.equal(prev1.checkpoint_complete, true);
  assert.equal(prev2.checkpoint_complete, true);
  assert.notEqual(prev1.matched_turn_checkpoint.id, prev2.matched_turn_checkpoint.id);
  assert.equal(prev1.matched_turn_checkpoint.sequence, seq1);
  assert.equal(prev2.matched_turn_checkpoint.sequence, seq2);
  assert.ok(prev1.file_diffs.some(d => d.path === "app.ts" && d.status === "modified"));
  assert.ok(prev1.file_diffs.some(d => d.path === "v2-only.ts" && d.status === "added_since"));
  assert.deepEqual(prev1.available_modes, ["fork_only", "session_only", "session_and_files"]);

  // 2. External file edit AFTER preview -> ABORTS overwrite with 409!
  writeFileSync(join(root, "app.ts"), "export const version = 999; // manual edit\n");
  await assert.rejects(
    rpc("session.command", {
      id: sid, action: "rewind", to_sequence: seq1, rewind_mode: "session_and_files",
      preview_token: prev1.preview_token, revision: afterT3.revision, request_id: randomUUID(),
    }),
    { status: 409 }
  );
  assert.equal(readFileSync(join(root, "app.ts"), "utf8"), "export const version = 999; // manual edit\n", "aborted rewind must not overwrite external edit");

  // 3. Re-preview detects manual edit & returns fresh token -> joint rewind succeeds cleanly!
  const prev1Fresh = await rpc("session.command", { id: sid, action: "rewind_preview", to_sequence: seq1 });
  assert.ok(prev1Fresh.manual_edits.includes("app.ts"));
  const rewound = await rpc("session.command", {
    id: sid, action: "rewind", to_sequence: seq1, rewind_mode: "session_and_files",
    preview_token: prev1Fresh.preview_token, revision: afterT3.revision, request_id: randomUUID(),
  });
  assert.equal(readFileSync(join(root, "app.ts"), "utf8"), "export const version = 1;\n");
  assert.equal(existsSync(join(root, "v2-only.ts")), false);
  assert.deepEqual(rewound.files_restored.restored, ["app.ts"]);
  assert.deepEqual(rewound.files_restored.removed, ["v2-only.ts"]);

  // 4. Incomplete history (binary file skipped) NEVER claims files can be synchronously restored!
  writeFileSync(join(root, "opaque.bin"), Buffer.from([0, 1, 2, 0, 255]));
  const prevIncomplete = await rpc("session.command", { id: sid, action: "rewind_preview", to_sequence: seq1 });
  assert.equal(prevIncomplete.checkpoint_complete, false);
  assert.equal(prevIncomplete.recovery_scope, "partial_incomplete");
  assert.ok(!prevIncomplete.available_modes.includes("session_and_files"));

  // 5. Cross-model handoff (switch to Claude) carries preserved key decisions & open questions!
  await rpc("session.command", {
    id: sid, action: "send", provider: "claude", prompt: "请按之前结论继续开发",
    revision: rewound.session.revision, request_id: randomUUID(),
  });
  await waitFor(async () => {
    const s = (await rpc("session.get", { id: sid })).session;
    return s.status === "idle" && s.provider === "claude" ? s : null;
  }, "claude handoff");
  const claudePrompt = promptsByProvider.find(p => p.provider === "claude")?.prompt || "";
  assert.match(claudePrompt, /REST JSON/);
  assert.match(claudePrompt, /分页上限/);
});
