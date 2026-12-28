import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

globalThis.window = { mate: {}, innerWidth: 1440 };

const { createCore } = await import("../dist/core.js");
const { PlaybookStore } = await import("../dist/playbooks.js");
const { teamCard, teamOptions, teamPreviews } = await import("../web/team.js");
const { chatControls, list, titlebar } = await import("../web/views.js");
const { railCommands } = await import("../web/rail-menu.js");

function makeTempDir(prefix) {
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}

async function waitFor(fn, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await delay(20);
  }
  assert.fail("Timed out waiting for " + label);
}

test("1. Open collaboration sessions (running, planned, paused, blocked, awaiting_review) and running workflows delete directly in one step", async (t) => {
  const base = makeTempDir("ade-del-any-");
  const proj = join(base, "proj");
  mkdirSync(proj, { recursive: true });
  const pendingTurns = [];

  const core = createCore(
    join(base, "data"),
    (turn) => {
      const deferred = Promise.withResolvers();
      pendingTurns.push({ turn, ...deferred });
      turn.signal.addEventListener("abort", () => deferred.reject(new Error("aborted")), { once: true });
      return deferred.promise;
    },
    async () => [{ id: "codex", available: true, status: "signed_in" }, { id: "claude", available: true, status: "signed_in" }],
    async (prov) => ({ source: "cli", models: [{ id: prov + "-m1", name: prov + "-m1" }, { id: prov + "-m2", name: prov + "-m2" }] }),
    undefined,
    undefined,
    { triggerScheduler: false }
  );
  t.after(() => {
    core.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 4 });
  });
  await core.scan();
  const wsId = core.workspaces.add(proj).id;
  const rpc = (m, b = {}) => core.dispatch(m, b, { clientId: "desktop" });

  // A) Delete a collaboration session while actively running (implementing) even after tool progress bumped revision!
  const created = await rpc("session.create", {
    request_id: randomUUID(),
    provider: "codex",
    workspace_id: wsId,
    prompt: "并行重构模块",
    team: { orchestration: "dag", routing: "auto" },
  });
  const sid = created.session.session_id;
  assert.ok(created.session.actions.includes("delete"), "open team session must expose delete action");

  await waitFor(() => pendingTurns.length === 1, "planner turn");
  pendingTurns.shift().resolve({
    threadId: randomUUID(),
    text: JSON.stringify({
      nodes: [{ id: "w1", name: "重写服务", kind: "write", agent: "codex", instruction: "修改文件", depends_on: [] }],
    }),
    inputTokens: 4,
    outputTokens: 4,
  });

  const workerEntry = await waitFor(() => pendingTurns[0], "worker turn");
  const snapshotBeforeTool = (await rpc("session.get", { id: sid })).session;
  // Simulate live tool progress advancing revision while user clicks Delete
  workerEntry.turn.onEvent({ kind: "activity", toolCall: 1, tool: { kind: "write", status: "running" }, text: "" });
  await delay(30);

  const delReq = randomUUID();
  const delRes = await rpc("session.command", {
    id: sid,
    action: "delete",
    revision: snapshotBeforeTool.revision,
    request_id: delReq,
  });
  assert.deepEqual(delRes, { deleted: true, id: sid });
  assert.equal(workerEntry.turn.signal.aborted, true, "active team child process signal must abort immediately on delete");
  await assert.rejects(rpc("session.get", { id: sid }), { status: 404 });
  // Idempotent replay
  assert.deepEqual(
    await rpc("session.command", { id: sid, action: "delete", revision: snapshotBeforeTool.revision, request_id: delReq }),
    { deleted: true, id: sid }
  );

  // B) Delete a standalone workflow while actively generating / running!
  pendingTurns.length = 0;
  const wfCreated = await rpc("workflow.create", {
    request_id: randomUUID(),
    provider: "codex",
    workspace_id: wsId,
    goal: "生成工作流后直接删",
  });
  const wfId = wfCreated.workflow.id;
  assert.ok(wfCreated.workflow.actions.includes("delete"), "generating workflow exposes delete action");
  const wfPlanTurn = await waitFor(() => pendingTurns[0], "workflow planner");
  const wfDeleted = await rpc("workflow.command", {
    id: wfId,
    action: "delete",
    revision: wfCreated.workflow.revision,
    request_id: randomUUID(),
  });
  assert.deepEqual(wfDeleted, { deleted: true, id: wfId });
  assert.equal(wfPlanTurn.turn.signal.aborted, true, "workflow planner aborts immediately on delete");
  assert.equal(existsSync(join(base, "data", "workflows", wfId + ".json")), false);
});

test("2. Live pending node deletion while sibling runs, and failed node skip_node unblocks downstream tasks to completion", async (t) => {
  const base = makeTempDir("ade-node-ops-");
  const proj = join(base, "proj");
  mkdirSync(proj, { recursive: true });
  const pendingTurns = new Map();

  const core = createCore(
    join(base, "data"),
    (turn) => {
      const deferred = Promise.withResolvers();
      pendingTurns.set(turn.nodeId, { turn, ...deferred });
      return deferred.promise;
    },
    async () => [{ id: "codex", available: true, status: "signed_in" }],
    async () => ({ source: "cli", models: [{ id: "gpt-5", name: "gpt-5" }, { id: "gpt-5-mini", name: "gpt-5-mini" }] }),
    undefined,
    undefined,
    { triggerScheduler: false }
  );
  t.after(() => {
    core.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 4 });
  });
  await core.scan();
  const wsId = core.workspaces.add(proj).id;
  const rpc = (m, b = {}) => core.dispatch(m, b, { clientId: "desktop" });

  const { session } = await rpc("session.create", {
    request_id: randomUUID(),
    provider: "codex",
    workspace_id: wsId,
    prompt: "测试运行中删节点与失败跳过",
    team: { orchestration: "dag", routing: "auto" },
  });
  const sid = session.session_id;
  const planTurn = await waitFor(() => pendingTurns.get("r1-plan"), "r1-plan");
  // Notice: model is "" on a 2-model catalog and kind is omitted on n1 — must NOT pause in planned!
  planTurn.resolve({
    threadId: randomUUID(),
    text: JSON.stringify({
      nodes: [
        { id: "n1", name: "正在跑的调研", agent: "codex", model: "", instruction: "调研", depends_on: [] },
        { id: "n2", name: "多余的待删节点", kind: "write", agent: "codex", model: "default", instruction: "多余", depends_on: ["n1"] },
        { id: "n3", name: "可能失败的节点", kind: "inspect", agent: "codex", instruction: "检查", depends_on: ["n2"] },
        { id: "n4", name: "最终收尾节点", kind: "write", agent: "codex", instruction: "收尾", depends_on: ["n3"] },
      ],
    }),
    inputTokens: 5,
    outputTokens: 5,
  });

  const n1Turn = await waitFor(() => pendingTurns.get("r1-task-n1"), "r1-task-n1 running immediately without planned hold");
  const liveSession = (await rpc("session.get", { id: sid })).session;
  assert.equal(liveSession.team.phase, "implementing");

  // Delete unstarted r1-task-n2 WHILE r1-task-n1 is actively running!
  const afterLiveDelete = (await rpc("session.command", {
    id: sid,
    action: "team",
    operation: "delete_node",
    node_id: "r1-task-n2",
    revision: liveSession.revision,
    request_id: randomUUID(),
  })).session;

  assert.equal(n1Turn.turn.signal.aborted, false, "running sibling n1 must NOT be interrupted when deleting pending n2");
  assert.equal(afterLiveDelete.team.steps.some((s) => s.id === "r1-task-n2"), false);
  const rewiredN3 = afterLiveDelete.team.steps.find((s) => s.id === "r1-task-n3");
  assert.deepEqual(rewiredN3.depends_on, ["r1-task-n1"], "n3 inherits n2's upstream dependency n1");

  // Finish n1 -> n3 starts and fails -> team enters blocked
  n1Turn.resolve({ threadId: randomUUID(), text: "调研完成", inputTokens: 3, outputTokens: 3 });
  const n3Turn = await waitFor(() => pendingTurns.get("r1-task-n3"), "r1-task-n3 dispatched after n1");
  n3Turn.reject(new Error("外部接口暂时不可达"));

  const blocked = await waitFor(async () => {
    const s = (await rpc("session.get", { id: sid })).session;
    return s.team.phase === "blocked" ? s : null;
  }, "blocked on n3 failure");

  // Skip failed n3 -> downstream n4 MUST NOT cascade-skip; it must run and finish to accepted!
  await rpc("session.command", {
    id: sid,
    action: "team",
    operation: "skip_node",
    node_id: "r1-task-n3",
    revision: blocked.revision,
    request_id: randomUUID(),
  });

  const n4Turn = await waitFor(() => pendingTurns.get("r1-task-n4"), "downstream r1-task-n4 runs after skip_node");
  n4Turn.resolve({ threadId: randomUUID(), text: "收尾交付完成", inputTokens: 4, outputTokens: 4 });

  const done = await waitFor(async () => {
    const s = (await rpc("session.get", { id: sid })).session;
    return s.team.phase === "accepted" ? s : null;
  }, "accepted after n4 finishes");
  assert.equal(done.team.steps.find((s) => s.id === "r1-task-n3").status, "skipped");
  assert.equal(done.team.steps.find((s) => s.id === "r1-task-n4").status, "completed");
  assert.match(done.events.at(-1).text, /### 正在跑的调研/);
  assert.match(done.events.at(-1).text, /### 最终收尾节点/);
  assert.match(done.events.at(-1).text, /已完成 2\/3 项/);
  assert.match(done.events.at(-1).text, /可能失败的节点 · 手动跳过/);
  assert.equal(done.events.at(-1).team_report, true);
});

test("3. Strict blueprints, playbooks, manual writer mode and natural-language prompts never force unwanted review or verification gates", async (t) => {
  const base = makeTempDir("ade-no-forced-gates-");
  const proj = join(base, "proj");
  mkdirSync(proj, { recursive: true });
  const calls = [];

  const core = createCore(
    join(base, "data"),
    async (turn) => {
      calls.push(turn);
      if (turn.nodeId?.endsWith("-plan")) {
        // Streaming partial JSON during planning to test planning progress
        turn.onEvent({ kind: "text", text: '{"nodes":[{"id":"impl","name":"实现删除弹窗"' });
        turn.onEvent({ kind: "text", text: ',"kind":"write","agent":"codex","instruction":"实现","depends_on":[]}]}' });
        return {
          threadId: randomUUID(),
          text: JSON.stringify({
            nodes: [{ id: "impl", name: "实现删除弹窗", kind: "write", agent: "codex", instruction: "实现", depends_on: [] }],
          }),
          inputTokens: 3,
          outputTokens: 3,
        };
      }
      return { threadId: randomUUID(), text: "执行完成 " + turn.nodeId, inputTokens: 2, outputTokens: 2 };
    },
    async () => [{ id: "codex", available: true, status: "signed_in" }, { id: "claude", available: true, status: "signed_in" }],
    async () => ({ source: "cli", models: [{ id: "m1", name: "m1" }] }),
    undefined,
    undefined,
    { triggerScheduler: false }
  );
  t.after(() => {
    core.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 4 });
  });
  await core.scan();
  const wsId = core.workspaces.add(proj).id;
  const rpc = (m, b = {}) => core.dispatch(m, b, { clientId: "desktop" });

  // A) Built-in general playbooks default to reviewPolicy: "auto"
  const pbStore = new PlaybookStore(join(base, "data"));
  for (const id of ["fullstack-feature", "bug-root-cause", "frontend-redesign"]) {
    const pb = pbStore.list().find((p) => p.id === id);
    assert.equal(pb?.reviewPolicy, "auto", `${id} should default to auto reviewPolicy`);
  }

  // B) Strict blueprint with criteria & review_after nodes runs 100% full-auto to accepted when reviewPolicy="auto" & independentReview=false!
  const strictShowcase = pbStore.list().find((p) => p.id === "issue-to-pr-strict");
  const strictCreated = await rpc("session.create", {
    request_id: randomUUID(),
    provider: "codex",
    workspace_id: wsId,
    prompt: "按严格蓝图全自动跑完，不卡审核也不调独立验收",
    team: {
      orchestration: "dag",
      routing: "auto",
      auto: false,
      reviewPolicy: "auto",
      independentReview: false,
      blueprintMode: "strict",
      blueprint: {
        id: strictShowcase.id,
        name: strictShowcase.name,
        nodes: strictShowcase.nodes.map((n) => ({ ...n, title: n.name })),
        criteria: strictShowcase.acceptance_criteria,
      },
    },
  });
  const strictDone = await waitFor(async () => {
    const s = (await rpc("session.get", { id: strictCreated.session.session_id })).session;
    if (s.team.phase === "awaiting_review" || s.team.phase === "planned" || s.team.phase === "ready") {
      assert.fail(`Unexpected gate phase: ${s.team.phase}`);
    }
    return s.team.phase === "accepted" ? s : null;
  }, "strict blueprint full-auto accepted");
  assert.equal(strictDone.team.reviewPolicy, "auto");
  assert.equal(strictDone.team.independentReview, false);
  assert.equal(strictDone.team.steps.some((s) => s.kind === "review"), false);

  // C) In key mode, ordinary product copy ("让用户确认", "帮我检查", "我想看下") must NOT false-trigger review gates!
  const keyCreated = await rpc("session.create", {
    request_id: randomUUID(),
    provider: "codex",
    workspace_id: wsId,
    prompt: "帮我检查为什么弹窗让用户确认删除时没反应，我想看下原因并直接修好，我认为这样可以",
    team: { orchestration: "dag", routing: "auto", reviewPolicy: "key", independentReview: false },
  });
  const keyDone = await waitFor(async () => {
    const s = (await rpc("session.get", { id: keyCreated.session.session_id })).session;
    if (s.team.phase === "planned" || s.team.phase === "awaiting_review") {
      assert.fail(`False-positive review gate triggered: ${s.team.phase} / ${s.team.routingNote}`);
    }
    return s.team.phase === "accepted" ? s : null;
  }, "key mode no false positive");
  assert.equal(keyDone.team.phase, "accepted");

  // D) Manual default writer mode with confirmPlan: false and no reviewer runs directly to accepted!
  const ctx = {
    teamAuto: true,
    teamReview: true,
    agents: [{ id: "codex", available: true }, { id: "claude", available: true }],
    lead: { provider: "codex" },
  };
  const manualOpts = teamOptions(ctx, { manual: true, confirmPlan: false, independentReview: false }, { writer: { provider: "claude" } });
  assert.equal(manualOpts.confirmPlan, false);
  assert.equal(manualOpts.independentReview, false);
  assert.equal(manualOpts.reviewer, undefined);
  const manualCreated = await rpc("session.create", {
    request_id: randomUUID(),
    provider: "codex",
    workspace_id: wsId,
    prompt: "手动指定实施方直接执行",
    team: manualOpts,
  });
  const manualDone = await waitFor(async () => {
    const s = (await rpc("session.get", { id: manualCreated.session.session_id })).session;
    if (s.team.phase === "planned") assert.fail("Manual writer with confirmPlan:false must not pause in planned");
    return s.team.phase === "accepted" ? s : null;
  }, "manual writer auto execution");
  assert.equal(manualDone.team.phase, "accepted");
});

test("4. UI cards, bottom collaboration composer, rail menu and list expose clean controls without redundant check links", () => {
  const runningTeam = {
    orchestration: "dag",
    routing: "auto",
    reviewPolicy: "auto",
    independentReview: false,
    phase: "implementing",
    round: 1,
    goal: "重构协作体验",
    lead: { provider: "codex" },
    writer: { provider: "codex" },
    reviewer: { provider: "codex" },
    criteria: [],
    steps: [
      { id: "r1-plan", round: 1, kind: "plan", title: "分析需求", provider: "codex", status: "completed", summary: "", depends_on: [], attempts: [] },
      { id: "r1-task-a", round: 1, kind: "inspect", title: "梳理链路", provider: "codex", status: "completed", summary: "ok", depends_on: ["r1-plan"], attempts: [{ attempt: 1, status: "completed", tools: [] }] },
      { id: "r1-task-b", round: 1, kind: "write", title: "改造界面", provider: "claude", status: "running", summary: "", depends_on: ["r1-task-a"], attempts: [{ attempt: 1, status: "running", liveSteer: true, tools: [] }] },
      { id: "r1-task-c", round: 1, kind: "write", title: "补充测试", provider: "codex", status: "pending", summary: "", depends_on: ["r1-task-b"], attempts: [] },
    ],
  };

  // Stop remains available under More. Only the active worker gets a stream slot.
  const card = teamCard(runningTeam);
  assert.match(card, /停止协作/);
  assert.doesNotMatch(card, /查看验收/);
  assert.match(card, /梳理链路/);
  assert.match(card, /改造界面/);
  assert.match(card, /补充测试/);
  assert.match(card, /data-live-step="r1-task-b"/);
  assert.doesNotMatch(card, /data-live-step="r1-task-a"|data-live-step="r1-task-c"/);

  // Skipping and deleting remain available as secondary actions.
  const blockedTeam = {
    ...runningTeam,
    phase: "blocked",
    error: "节点失败",
    steps: runningTeam.steps.map((s) => (s.id === "r1-task-b" ? { ...s, status: "failed" } : s)),
  };
  const blockedCard = teamCard(blockedTeam);
  assert.match(blockedCard, /data-team-op="skip-node"/);
  assert.match(blockedCard, /data-team-op="delete-node"/);
  assert.match(blockedCard, /取消协作/);

  // Bottom composer during running DAG defaults to steering the active node instead of replanning modal
  const controlsHtml = chatControls({
    teamSteer: true,
    detail: { session_id: "ade_1", status: "running", team_phase: "implementing", team: runningTeam, actions: ["delete"], provider: "codex" },
    models: {},
    draft: "",
  });
  assert.match(controlsHtml, /id="tm-compose-target"/);
  assert.match(controlsHtml, /value="steer:r1-task-b" selected/);
  assert.match(controlsHtml, /value="amend">新需求（中断并重规划）/);

  // Delete button & rail menu delete item are enabled for active collaboration sessions and running workflows
  const teamRow = { session_id: "ade_1", title: "协作中", status: "running", team_phase: "implementing", actions: ["delete"], provider: "codex", revision: 2, turns: 1, updated_at: new Date().toISOString() };
  const wfRow = { id: "wf_1", title: "运行中工作流", status: "running", actions: ["pause", "cancel", "delete"], provider: "codex", revision: 2, completed_steps: 1, total_steps: 3, updated_at: new Date().toISOString() };
  assert.match(titlebar({ page: "session", detail: teamRow, workspaces: [], permissions: [] }), /data-do="delete-session"/);
  assert.match(list({ page: "all", rows: [teamRow, wfRow], offline: false }), /data-do="delete-session"/);
  assert.match(list({ page: "workflow", rows: [wfRow], offline: false }), /data-do="delete-workflow"/);
  const railHtml = railCommands(teamRow, true, false);
  assert.match(railHtml, /data-rail-op="delete"/);
  assert.doesNotMatch(railHtml, /data-rail-op="delete" disabled/);

  // Planning stream preview buffer accepts running plan step
  const previews = teamPreviews();
  const analyzingTeam = {
    ...runningTeam,
    phase: "analyzing",
    steps: [{ id: "r1-plan", round: 1, kind: "plan", title: "分析需求", provider: "codex", status: "running", summary: "", depends_on: [], attempts: [{ attempt: 1 }] }],
  };
  const ctx = { id: "ade_1", revision: 1, team: analyzingTeam };
  previews.receive(ctx, { id: "ade_1", revision: 1, step_id: "r1-plan", preview: "已拆解 2 个任务：梳理链路 → 改造界面" });
  assert.match(previews.get("r1-plan"), /已拆解 2 个任务/);
});

test("5. Locked global agent defaults never pause full-auto DAG in planned, and live amend crosses tool-progress revision ticks", async (t) => {
  const base = makeTempDir("ade-lock-amend-");
  const proj = join(base, "proj");
  mkdirSync(proj, { recursive: true });
  const pending = [];

  const core = createCore(
    join(base, "data"),
    (turn) => {
      const deferred = Promise.withResolvers();
      pending.push({ turn, ...deferred });
      turn.signal.addEventListener("abort", () => deferred.reject(new Error("aborted")), { once: true });
      return deferred.promise;
    },
    async () => [
      { id: "codex", available: true, status: "signed_in" },
      { id: "claude", available: true, status: "signed_in" },
      { id: "antigravity", available: true, status: "signed_in" },
    ],
    async (prov) => ({
      source: "cli",
      models: prov === "antigravity"
        ? [{ id: "gemini-3-flash", name: "Flash" }, { id: "gemini-heavy", name: "Heavy" }]
        : [{ id: prov + "-m1", name: prov + "-m1" }],
    }),
    undefined,
    undefined,
    { triggerScheduler: false }
  );
  t.after(() => {
    core.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 4 });
  });
  await core.scan();
  const wsId = core.workspaces.add(proj).id;
  const rpc = (m, b = {}) => core.dispatch(m, b, { clientId: "desktop" });

  await rpc("agent.defaults.set", {
    lock_in_dag: true,
    models: { codex: "", claude: "", antigravity: "gemini-3-flash" },
  });

  const created = await rpc("session.create", {
    request_id: randomUUID(),
    provider: "codex",
    workspace_id: wsId,
    prompt: "全自动执行但规划模型写出了非锁定的型号名",
    team: { orchestration: "dag", routing: "auto" },
  });
  const sid = created.session.session_id;
  const plan1 = await waitFor(() => pending[0], "round 1 planner");
  assert.doesNotMatch(plan1.turn.prompt, /\[\[null,/);
  pending.shift().resolve({
    threadId: randomUUID(),
    text: JSON.stringify({
      nodes: [
        { id: "a", name: "前端", kind: "write", agent: "antigravity", model: "gemini-heavy", instruction: "写前端", depends_on: [] },
        { id: "b", name: "复查", kind: "inspect", agent: "claude", model: "claude-opus-99", instruction: "复查", depends_on: ["a"] },
      ],
    }),
    inputTokens: 5,
    outputTokens: 5,
  });

  // Must auto-dispatch r1-task-a directly without pausing in planned!
  const workerA = await waitFor(() => pending.find((p) => p.turn.nodeId === "r1-task-a"), "r1-task-a running with locked model");
  assert.equal(workerA.turn.model, "gemini-3-flash");

  // Bump revision via live tool progress, then send amend with pre-tool revision — must succeed without 409!
  const snapBeforeTool = (await rpc("session.get", { id: sid })).session;
  workerA.turn.onEvent({ kind: "activity", toolCall: 1, tool: { kind: "write", status: "running" }, text: "" });
  await delay(30);

  const amended = (await rpc("session.command", {
    id: sid,
    action: "team",
    operation: "amend",
    scope: "patch",
    prompt: "改成单步交付",
    revision: snapBeforeTool.revision,
    request_id: randomUUID(),
  })).session;
  assert.equal(amended.team.round, 2);
  assert.equal(amended.team.phase, "analyzing");
});
