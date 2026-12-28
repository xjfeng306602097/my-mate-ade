import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createCore } from "../dist/core.js";

async function waitFor(check, reason) {
  const limit = Date.now() + 15_000;
  while (!await check()) {
    if (Date.now() >= limit) assert.fail(reason);
    await delay(15);
  }
}

function setup(t) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-batch-g-")));
  const root = join(base, "proj");
  const data = join(base, "data");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "api.ts"), "export const ok = true;\n");
  writeFileSync(join(root, "ui.ts"), "export const ui = true;\n");
  const calls = [];
  const core = createCore(
    data,
    (turn) => {
      const { promise, resolve } = Promise.withResolvers();
      const native = turn.threadId || randomUUID();
      turn.onEvent({ kind: "thread", text: native });
      const rec = {
        ...turn, native,
        finish(val) {
          resolve({ threadId: native, text: typeof val === "string" ? val : JSON.stringify(val), inputTokens: 10, outputTokens: 10 });
        },
      };
      calls.push(rec);
      return promise;
    },
    async () => [{ id: "codex", available: true }, { id: "claude", available: true }],
    async () => ({ models: [], source: "none" })
  );
  t.after(() => {
    core.stop();
    for (const c of calls) try { c.finish("cleanup"); } catch {}
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  });
  return { root, calls, core };
}

test("P1-07 Scheduled tasks, Webhooks & Heartbeat: dedup, disable, misfire policy, no public endpoint, and strict approval/cancel/budget gates", async (t) => {
  const s = setup(t);
  await s.core.scan();
  const ws = s.core.workspaces.add(s.root).id;

  // Public webhook endpoint rejected by default (403)
  await assert.rejects(s.core.dispatch("trigger.create", {
    kind: "webhook", name: "公网入口", public_endpoint: true,
  }), { status: 403 });

  // Local webhook with duplicate delivery_id only fires ONCE!
  const hook = (await s.core.dispatch("trigger.create", {
    kind: "webhook", name: "本地 CI 通知", workspace_id: ws, prompt: "检查构建状态", event_source: "local-ci",
  })).trigger;
  assert.equal(hook.public_endpoint, false);

  const fire1 = await s.core.dispatch("trigger.fire", { id: hook.id, delivery_id: "evt-100", payload_summary: "build #100" });
  assert.equal(fire1.triggered, true);
  assert.equal(fire1.run.status, "triggered");
  const callsAfterFirst = s.calls.length;

  const fireDup = await s.core.dispatch("trigger.fire", { id: hook.id, delivery_id: "evt-100", payload_summary: "build #100" });
  assert.equal(fireDup.triggered, false);
  assert.equal(fireDup.run.status, "duplicate");
  assert.equal(s.calls.length, callsAfterFirst, "duplicate delivery must never trigger twice");

  // Disable stops further firing
  await s.core.dispatch("trigger.toggle", { id: hook.id, enabled: false });
  const fireDisabled = await s.core.dispatch("trigger.fire", { id: hook.id, delivery_id: "evt-101" });
  assert.equal(fireDisabled.triggered, false);
  assert.equal(fireDisabled.run.status, "disabled");

  // Scheduled task honors misfire_policy = "skip"
  const sched = (await s.core.dispatch("trigger.create", {
    kind: "schedule", name: "每日巡检", workspace_id: ws, interval_seconds: 3600, misfire_policy: "skip", prompt: "巡检",
  })).trigger;
  const missed = await s.core.dispatch("trigger.fire", { id: sched.id, delivery_id: "tick-1", missed_slots: 2 });
  assert.equal(missed.triggered, false);
  assert.equal(missed.run.status, "misfire_skipped");

  // Heartbeat bound to a team waiting for human review -> NEVER auto-approves or auto-dispatches!
  const created = await s.core.dispatch("session.create", {
    request_id: randomUUID(), provider: "codex", workspace_id: ws, prompt: "开发并审核",
    team: {
      orchestration: "dag",
      agents: [{ provider: "codex" }, { provider: "claude" }],
      writer: { provider: "codex" },
      reviewer: { provider: "claude" },
      auto: false,
      reviewPolicy: "key",
    },
  });
  const sid = created.session.session_id;
  await waitFor(() => s.calls.length >= callsAfterFirst + 1, "planner launched");
  s.calls.at(-1).finish({
    criteria: [{ id: "c1", title: "完成" }],
    nodes: [{ id: "spec", name: "出方案", kind: "inspect", agent: "codex", depends_on: [], review_after: true, instruction: "出方案" }],
  });
  await waitFor(async () => (await s.core.dispatch("session.get", { id: sid })).session.team.phase === "planned", "planned");

  const hb = (await s.core.dispatch("trigger.create", {
    kind: "heartbeat", name: "续跑心跳", session_id: sid, interval_seconds: 60,
  })).trigger;
  const gatedPlanned = await s.core.dispatch("trigger.fire", { id: hb.id, delivery_id: "hb-1" });
  assert.equal(gatedPlanned.triggered, false);
  assert.equal(gatedPlanned.run.status, "gated");
  assert.match(gatedPlanned.run.reason, /等待人工审核或计划确认/);

  // Cancel team -> heartbeat also gated!
  const cur = (await s.core.dispatch("session.get", { id: sid })).session;
  await s.core.dispatch("session.command", { id: sid, action: "team", operation: "cancel", revision: cur.revision, request_id: randomUUID() });
  const gatedCancelled = await s.core.dispatch("trigger.fire", { id: hb.id, delivery_id: "hb-2" });
  assert.equal(gatedCancelled.triggered, false);
  assert.equal(gatedCancelled.run.status, "gated");
  assert.match(gatedCancelled.run.reason, /已取消/);
});

test("P1-08 CI Failure Analysis & Rework: attributes responsible node, redacts secrets, blocks stale SHA & retry limit, preserves unrelated branches", async (t) => {
  const s = setup(t);
  await s.core.scan();
  const ws = s.core.workspaces.add(s.root).id;
  const created = await s.core.dispatch("session.create", {
    request_id: randomUUID(), provider: "codex", workspace_id: ws, prompt: "前后端实现",
    team: {
      orchestration: "dag",
      agents: [{ provider: "codex" }, { provider: "claude" }],
      writer: { provider: "codex" },
      reviewer: { provider: "claude" },
      auto: false,
      reviewPolicy: "auto",
      independentReview: true,
    },
  });
  const sid = created.session.session_id;
  const get = async () => (await s.core.dispatch("session.get", { id: sid })).session;
  const cmd = async (operation, fields = {}) => s.core.dispatch("session.command", {
    id: sid, action: "team", operation, revision: (await get()).revision, request_id: randomUUID(), ...fields,
  });
  const callAt = async (n) => {
    await waitFor(() => s.calls.length >= n, "missing call #" + n);
    return s.calls[n - 1];
  };

  (await callAt(1)).finish({
    criteria: [{ id: "c1", title: "API 与 UI 测试通过" }],
    nodes: [
      { id: "api", name: "后端 API", kind: "write", agent: "codex", depends_on: [], write_scope: ["api.ts"], instruction: "更新 api.ts" },
      { id: "ui", name: "前端 UI", kind: "write", agent: "codex", depends_on: [], write_scope: ["ui.ts"], instruction: "更新 ui.ts" },
    ],
  });
  await waitFor(async () => (await get()).team.phase === "planned", "planned");
  await cmd("dispatch");
  (await callAt(2)).finish("已完成 api.ts");
  (await callAt(3)).finish("已完成 ui.ts");
  (await callAt(4)).finish({ summary: "ok", checks: [{ id: "c1", status: "passed", evidence: "ok" }] });
  await waitFor(async () => (await get()).team.phase === "ready", "ready");

  const state = await get();
  const apiNode = state.team.steps.find(x => x.id.endsWith("-api"));
  const uiNode = state.team.steps.find(x => x.id.endsWith("-ui"));

  // Stale commit SHA does NOT trigger rework!
  const stale = (await cmd("ci_analyze", {
    check_name: "unit-tests",
    check_sha: "aaaa1111",
    head_sha: "bbbb2222",
    raw_log: "FAIL api.ts:12 expected 200",
  })).analysis;
  assert.equal(stale.stale, true);
  assert.equal(stale.can_rework, false);
  await assert.rejects(cmd("ci_rework", {
    check_name: "unit-tests", check_sha: "aaaa1111", head_sha: "bbbb2222", raw_log: "FAIL api.ts:12",
  }), { status: 409 });

  // Matching SHA attributes ONLY apiNode, redacts tokens, and keeps push/PR separately authorized!
  const failure = {
    check_name: "unit-tests",
    check_sha: "bbbb2222",
    head_sha: "bbbb2222",
    raw_log: "PASS ui.ts:1\n" + "Compiling...\n".repeat(600) +
      "Bearer ghp_secret1234567890abcd\nFAIL api.ts:12 TypeError: missing field",
    max_retries: 1,
  };
  const {analysis, revision} = await cmd("ci_analyze", failure);
  assert.equal(revision, state.revision);
  assert.equal(analysis.can_rework, true);
  assert.equal(analysis.responsible_nodes.length, 1);
  assert.equal(analysis.responsible_nodes[0].id, apiNode.id);
  assert.ok(analysis.preserved_nodes.some(n => n.id === uiNode.id));
  assert.doesNotMatch(analysis.sanitized_log, /ghp_secret1234567890abcd/);
  assert.deepEqual(analysis.requires_separate_auth, ["git.push", "pr.create", "pr.comment"]);

  // Neither a different node list nor a preview from before a rename may run.
  const callsBefore = s.calls.length;
  const node_ids = analysis.responsible_nodes.map(node => node.id);
  await assert.rejects(cmd("ci_rework", {...failure, revision, node_ids: [uiNode.id]}), {status: 409});
  await s.core.dispatch("session.command", {
    id: sid, action: "organize", title: "新的会话标题", revision, request_id: randomUUID(),
  });
  await assert.rejects(cmd("ci_rework", {...failure, revision, node_ids}), {status: 409});
  assert.equal(s.calls.length, callsBefore);
  assert.equal((await get()).team.ciRetries ?? 0, 0);

  // Re-analyze after the change, then execute (#1 of max 1). Only apiNode re-runs.
  const current = await cmd("ci_analyze", failure);
  assert.ok(current.revision > revision);
  await cmd("ci_rework", {...failure, revision: current.revision, node_ids});
  const apiRework = await callAt(callsBefore + 1);
  assert.equal(apiRework.nodeId, apiNode.id);
  assert.match(apiRework.prompt, /不要推送、发布或评论 PR/);
  assert.match(apiRework.prompt, /FAIL api.ts:12 TypeError: missing field/);
  assert.doesNotMatch(apiRework.prompt, /ghp_secret1234567890abcd/);
  apiRework.finish("已修复 api.ts");
  (await callAt(callsBefore + 2)).finish({ summary: "ok", checks: [{ id: "c1", status: "passed", evidence: "re-verified" }] });
  await waitFor(async () => (await get()).team.phase === "ready", "ready after CI rework");

  const afterRework = await get();
  assert.equal(afterRework.team.steps.find(x => x.id === uiNode.id).attempts.length, 1, "unrelated ui branch not re-run");
  assert.equal(afterRework.team.steps.find(x => x.id === apiNode.id).attempts.length, 2);
  assert.equal(afterRework.team.ciRetries, 1);

  // Second CI rework exceeds max_retries=1 -> rejected with 409!
  await assert.rejects(cmd("ci_rework", {
    check_name: "unit-tests", check_sha: "bbbb2222", head_sha: "bbbb2222", raw_log: "FAIL api.ts:12", max_retries: 1,
  }), { status: 409 });
});
