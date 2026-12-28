import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createCore } from "../dist/core.js";

globalThis.window ??= {};
const { teamCard, nodeThread } = await import("../web/team.js");

async function waitFor(check, reason) {
  const limit = Date.now() + 15_000;
  while (!await check()) {
    if (Date.now() >= limit) assert.fail(reason);
    await delay(15);
  }
}

function setup(t) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-batch-e-")));
  const root = join(base, "proj");
  const data = join(base, "data");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "README.md"), "base\n");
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
    async () => [
      { id: "codex", available: true },
      { id: "antigravity", available: true },
      { id: "claude", available: true },
    ],
    async () => ({ models: [], source: "none" })
  );
  t.after(() => {
    core.stop();
    for (const c of calls) try { c.finish("cleanup"); } catch {}
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  });
  return {
    root, calls, core,
    async init() {
      await core.scan();
      const ws = core.workspaces.add(root).id;
      const created = await core.dispatch("session.create", {
        request_id: randomUUID(),
        provider: "codex",
        workspace_id: ws,
        prompt: "前后端并行开发用户模块",
        team: {
          orchestration: "dag",
          agents: [{ provider: "codex" }, { provider: "antigravity" }, { provider: "claude" }],
          writer: { provider: "antigravity" },
          reviewer: { provider: "claude" },
          auto: false,
          reviewPolicy: "auto",
          independentReview: true,
          budget: { calls: 15 },
        },
      });
      const id = created.session.session_id;
      const get = async () => (await core.dispatch("session.get", { id })).session;
      const cmd = async (operation, fields = {}) => await core.dispatch("session.command", {
        id, action: "team", operation, revision: (await get()).revision, request_id: randomUUID(), ...fields,
      });
      const callAt = async (n) => {
        await waitFor(() => calls.length >= n, "missing call #" + n);
        return calls[n - 1];
      };
      return { id, get, cmd, callAt };
    },
  };
}

test("P1-01 Agent Mailbox: request/reply with receipts, duplicate dedup, and stale round/attempt rejection", async (t) => {
  const s = setup(t);
  const { get, cmd, callAt } = await s.init();
  (await callAt(1)).finish({
    criteria: [{ id: "c1", title: "前后端联动完成" }],
    nodes: [
      { id: "fe", name: "前端页面", kind: "inspect", agent: "antigravity", depends_on: [], instruction: "分析前端接口" },
      { id: "be", name: "后端接口", kind: "write", agent: "codex", depends_on: ["fe"], instruction: "实现后端接口" },
    ],
  });
  await waitFor(async () => (await get()).team.phase === "planned", "planned");
  const planned = await get();
  const fe = planned.team.steps.find(x => x.id.endsWith("-fe"));
  const be = planned.team.steps.find(x => x.id.endsWith("-be"));

  // Send request from fe -> be with explicit message_id
  const msgId = "msg-api-schema-1";
  const res1 = (await cmd("agent_message", {
    message_id: msgId, from_node: fe.id, to_node: be.id, kind: "request", body: "需要 /api/users 返回分页字段 total",
  })).session;
  assert.equal(res1.team.mailbox.length, 1);

  // Duplicate resend with same message_id does NOT create a second message!
  const res2 = (await cmd("agent_message", {
    message_id: msgId, from_node: fe.id, to_node: be.id, kind: "request", body: "需要 /api/users 返回分页字段 total",
  })).session;
  assert.equal(res2.team.mailbox.length, 1);

  // Stale round or wrong target_attempt rejected with 409!
  await assert.rejects(cmd("agent_message", {
    from_node: fe.id, to_node: be.id, round: 99, body: "stale round",
  }), { status: 409 });
  await assert.rejects(cmd("agent_message", {
    from_node: fe.id, to_node: be.id, target_attempt: 5, body: "wrong attempt",
  }), { status: 409 });

  // Dispatch -> fe finishes -> be receives the mailbox message in its prompt and records receipt!
  await cmd("dispatch");
  (await callAt(2)).finish("前端已分析");
  const beCall = await callAt(3);
  assert.match(beCall.prompt, /agent_messages/);
  assert.match(beCall.prompt, /分页字段 total/);
  beCall.finish("后端已实现");
  await waitFor(async () => (await get()).team.steps.find(x => x.id === be.id)?.status === "completed", "be completed");

  const afterBe = await get();
  assert.equal(afterBe.team.mailbox[0].receipt.delivered_attempt, 1);
  assert.match(nodeThread(afterBe.team, afterBe.team.steps.find(x => x.id === be.id)), /Agent 通信记录/);
});

test("P1-02 Dynamic Replanning: frontend proposes missing backend API node, rejection dispatches nothing, approval adjusts only affected branch", async (t) => {
  const s = setup(t);
  const { get, cmd, callAt } = await s.init();
  (await callAt(1)).finish({
    criteria: [{ id: "c1", title: "前端与文档完成" }],
    nodes: [
      { id: "docs", name: "编写文档", kind: "inspect", agent: "codex", depends_on: [], instruction: "独立文档分支" },
      { id: "fe", name: "前端开发", kind: "write", agent: "antigravity", depends_on: [], instruction: "前端页面开发" },
    ],
  });
  await waitFor(async () => (await get()).team.phase === "planned", "planned");
  await cmd("dispatch");
  // Complete docs & fe
  (await callAt(2)).finish("文档完成");
  (await callAt(3)).finish("发现后端接口 /api/users 缺失");
  const reviewCall = await callAt(4);
  reviewCall.finish({ summary: "ok", checks: [{ id: "c1", status: "passed", evidence: "ok" }] });
  await waitFor(async () => (await get()).team.phase === "ready", "ready");
  const ready = await get();
  const docsStep = ready.team.steps.find(x => x.id.endsWith("-docs"));
  const feStep = ready.team.steps.find(x => x.id.endsWith("-fe"));

  // Propose adding missing backend API node and rewiring fe to depend on it
  const proposed = (await cmd("propose_replan", {
    proposal_id: "rep-1",
    proposed_by: feStep.id,
    reason: "前端集成发现后端接口 /api/users 不存在，需新增后端节点",
    add_nodes: [
      { id: "api", name: "开发后端 API", kind: "write", provider: "codex", depends_on: [], instruction: "实现 /api/users" },
    ],
    rewire: [{ node_id: feStep.id, add_depends_on: ["api"] }],
  })).session;
  const prop = proposed.team.replans[0];
  assert.equal(prop.status, "pending");
  assert.equal(prop.impact.added_nodes.length, 1);
  assert.ok(prop.impact.affected_nodes.includes(feStep.id));
  assert.equal(prop.impact.budget_ok, true);
  assert.match(teamCard(proposed.team), /动态重规划提议/);

  // Rejecting a second proposal dispatches zero calls
  const proposed2 = (await cmd("propose_replan", {
    proposal_id: "rep-reject",
    proposed_by: feStep.id,
    reason: "临时方案",
    add_nodes: [{ id: "tmp", name: "临时节点", kind: "inspect", provider: "codex", depends_on: [], instruction: "测试" }],
  })).session;
  const callsBeforeReject = s.calls.length;
  const rejected = (await cmd("decide_replan", { proposal_id: "rep-reject", approve: false })).session;
  assert.equal(rejected.team.replans.find(p => p.id === "rep-reject").status, "rejected");
  assert.equal(s.calls.length, callsBeforeReject, "rejected replan must not dispatch anything");

  // Approving rep-1 launches ONLY new api node -> rewired fe node; completed docs branch stays untouched!
  await cmd("decide_replan", { proposal_id: "rep-1", approve: true });
  const apiCall = await callAt(callsBeforeReject + 1);
  assert.equal(apiCall.nodeId.endsWith("-api"), true);
  apiCall.finish("后端接口完成");
  const feCall2 = await callAt(callsBeforeReject + 2);
  assert.equal(feCall2.nodeId, feStep.id);
  feCall2.finish("前端集成完成");
  (await callAt(callsBeforeReject + 3)).finish({ summary: "ok", checks: [{ id: "c1", status: "passed", evidence: "all good" }] });
  await waitFor(async () => (await get()).team.phase === "ready", "ready after replan");
  const finalState = await get();
  assert.equal(finalState.team.steps.find(x => x.id === docsStep.id).attempts.length, 1, "unrelated docs branch untouched");
  assert.equal(finalState.team.steps.find(x => x.id === feStep.id).attempts.length, 2);
});

test("P1-03 Multi-layer Delegation: enforces depth limit, privilege ceiling, cycle rejection, and cascade cancellation", async (t) => {
  const s = setup(t);
  const { get, cmd, callAt } = await s.init();
  (await callAt(1)).finish({
    criteria: [{ id: "c1", title: "完成分析与实现" }],
    nodes: [
      { id: "audit", name: "只读审计", kind: "inspect", agent: "codex", depends_on: [], instruction: "只读排查" },
      { id: "impl", name: "核心实现", kind: "write", agent: "codex", depends_on: ["audit"], instruction: "实现功能" },
    ],
  });
  await waitFor(async () => (await get()).team.phase === "planned", "planned");
  const planned = await get();
  const audit = planned.team.steps.find(x => x.id.endsWith("-audit"));
  const impl = planned.team.steps.find(x => x.id.endsWith("-impl"));

  // Privilege escalation blocked: read-only inspect parent CANNOT delegate a write child!
  await assert.rejects(cmd("delegate_subtask", {
    parent_node_id: audit.id, subtask_id: "illegal-write", name: "越权写入", kind: "write", provider: "codex", instruction: "写文件",
  }), { status: 403 });

  // Bypassing review gate blocked
  await assert.rejects(cmd("delegate_subtask", {
    parent_node_id: impl.id, subtask_id: "bypass", name: "绕过审核", kind: "write", provider: "codex", instruction: "写", bypass_review: true,
  }), { status: 403 });

  // Self-cycle blocked
  await assert.rejects(cmd("delegate_subtask", {
    parent_node_id: impl.id, subtask_id: impl.id, name: "自循环", kind: "write", provider: "codex", instruction: "循环",
  }), { status: 400 });

  // Valid 3-layer delegation chain: impl (depth 0) -> sub1 (1) -> sub2 (2) -> sub3 (3); depth 4 rejected!
  const d1 = (await cmd("delegate_subtask", { parent_node_id: impl.id, subtask_id: "sub1", name: "子任务1", kind: "write", provider: "codex", instruction: "L1" })).session;
  const sub1 = d1.team.steps.find(x => x.id.endsWith("-sub1"));
  assert.equal(sub1.depth, 1);
  assert.equal(sub1.parent_node_id, impl.id);

  const d2 = (await cmd("delegate_subtask", { parent_node_id: sub1.id, subtask_id: "sub2", name: "子任务2", kind: "write", provider: "codex", instruction: "L2" })).session;
  const sub2 = d2.team.steps.find(x => x.id.endsWith("-sub2"));
  assert.equal(sub2.depth, 2);

  const d3 = (await cmd("delegate_subtask", { parent_node_id: sub2.id, subtask_id: "sub3", name: "子任务3", kind: "write", provider: "codex", instruction: "L3" })).session;
  const sub3 = d3.team.steps.find(x => x.id.endsWith("-sub3"));
  assert.equal(sub3.depth, 3);

  await assert.rejects(cmd("delegate_subtask", {
    parent_node_id: sub3.id, subtask_id: "sub4", name: "超限层", kind: "write", provider: "codex", instruction: "L4",
  }), { status: 400 });

  // Cascade cancel on parent impl cancels sub1, sub2, sub3 with zero orphans!
  const cancelled = (await cmd("cancel_subtasks", { node_id: impl.id })).session;
  for (const sid of [sub1.id, sub2.id, sub3.id]) {
    assert.equal(cancelled.team.steps.find(x => x.id === sid).status, "interrupted");
  }
});

test("P1-09 History Playback (read-only) & Node Replay: playback makes 0 model calls, replay previews impact and preserves unrelated branches", async (t) => {
  const s = setup(t);
  const { get, cmd, callAt } = await s.init();
  (await callAt(1)).finish({
    criteria: [{ id: "c1", title: "双分支交付" }],
    nodes: [
      { id: "left", name: "左分支", kind: "inspect", agent: "codex", depends_on: [], instruction: "左分支任务" },
      { id: "right", name: "右分支", kind: "inspect", agent: "antigravity", depends_on: [], instruction: "右分支任务" },
      { id: "join", name: "汇合任务", kind: "write", agent: "codex", depends_on: ["left", "right"], instruction: "汇合交付" },
    ],
  });
  await waitFor(async () => (await get()).team.phase === "planned", "planned");
  await cmd("dispatch");
  (await callAt(2)).finish("left v1");
  (await callAt(3)).finish("right v1");
  (await callAt(4)).finish("join v1");
  (await callAt(5)).finish({ summary: "pass", checks: [{ id: "c1", status: "passed", evidence: "ok" }] });
  await waitFor(async () => (await get()).team.phase === "ready", "ready");

  const callsBeforePlayback = s.calls.length;
  const pb = (await cmd("playback", { version: 1 })).playback;
  assert.equal(pb.readonly, true);
  assert.equal(pb.version, 1);
  assert.equal(pb.timeline.length >= 4, true);
  assert.equal(s.calls.length, callsBeforePlayback, "read-only playback must never call models");

  const state = await get();
  const left = state.team.steps.find(x => x.id.endsWith("-left"));
  const right = state.team.steps.find(x => x.id.endsWith("-right"));
  const joinNode = state.team.steps.find(x => x.id.endsWith("-join"));

  const preview = (await cmd("replay_preview", { node_id: left.id })).preview;
  assert.equal(preview.node_id, left.id);
  assert.ok(preview.invalidated_downstream.some(n => n.id === joinNode.id));
  assert.ok(preview.preserved_branches.some(n => n.id === right.id));
  assert.equal(s.calls.length, callsBeforePlayback, "replay_preview must never call models");

  // Replay left -> runs left (attempt #2) + join (attempt #2) + review; right stays untouched at attempt #1!
  await cmd("replay_node", { node_id: left.id, prompt: "按新指标重跑左分支" });
  const leftReplay = await callAt(callsBeforePlayback + 1);
  assert.equal(leftReplay.nodeId, left.id);
  leftReplay.finish("left v2");
  const joinReplay = await callAt(callsBeforePlayback + 2);
  assert.equal(joinReplay.nodeId, joinNode.id);
  joinReplay.finish("join v2");
  (await callAt(callsBeforePlayback + 3)).finish({ summary: "pass v2", checks: [{ id: "c1", status: "passed", evidence: "ok v2" }] });
  await waitFor(async () => (await get()).team.phase === "ready", "ready after replay");

  const afterReplay = await get();
  assert.equal(afterReplay.team.steps.find(x => x.id === left.id).attempts.length, 2, "left preserves attempt history");
  assert.equal(afterReplay.team.steps.find(x => x.id === right.id).attempts.length, 1, "unrelated right branch preserved");
});
