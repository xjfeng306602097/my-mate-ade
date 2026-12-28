import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createTeam, deleteTeamNode, executeTeam, updateTeam } from "../dist/dag/team.js";
import { publicTeam } from "../dist/agents/index.js";
import { buildReplayPreview } from "../dist/dag/collaboration.js";
import { reopen, roundOutcome } from "../dist/dag/team-graph.js";
import { extractPlaybookFromTeam, validatePlaybook, playbookPromptOutline } from "../dist/playbooks.js";
import { bindTeamDraft, chooseTeamRecipient, playbookFile, strictBlueprint, teamComposer, teamProgress, canReuseTeam } from "../web/team-state.js";

globalThis.window = { mate: {} };
const { queueReason } = await import("../web/dag-tools.js");
const { teamCard, teamFlow, teamHandoffs, teamSetup, teamOptions, executionPreview, taskEditImpact, removalError, teamNodes } = await import("../web/team.js");
const { teamBadgeText } = await import("../web/workbench.js");
const { chatControls, message } = await import("../web/views.js");
const { restartImpact, restartPreview, taskContext, nodeThread } = await import("../web/team.js");

const id = key => "r1-task-" + key;
const task = (key, deps = [], options = {}) => ({
  id: key, name: key, provider: "codex", instruction: "检查 " + key,
  kind: "inspect", depends_on: deps, ...options,
});
const strict = (nodes, overrides = {}) => createTeam("验证协作", { provider: "codex" }, {
  orchestration: "dag", routing: "auto", blueprintMode: "strict",
  blueprint: { nodes }, independentReview: false, ...overrides,
});
const branch = (gate = "gate") => [task(gate), ...["completed", "failed"].map(outcome =>
  task(outcome, [gate], { when: { node_id: gate, outcome } }))];
const mutate = (team, action, key) => updateTeam(team, { action, node_id: id(key) });
async function run(team, fail = "") {
  const calls = [];
  let saved;
  await executeTeam(team, {
    ownerId: "test", directory: "temp", context: "", preview() {},
    signal: new AbortController().signal, save: s => { saved = s; },
    run: async turn => {
      calls.push(turn.nodeId);
      if (turn.nodeId === id(fail)) throw Error("执行失败");
      return { text: "交付 " + turn.nodeId, threadId: randomUUID(), inputTokens: 1, outputTokens: 2 };
    },
  });
  return { calls, team: saved };
}

test("removing a gate or reducing a required join is rejected before touching the live graph", () => {
  for (const nodes of [
    branch(),
    [task("gate"), task("only", ["gate"], { join_policy: "any" })],
    [task("gate"), task("other"), task("join", ["gate", "other"], { join_policy: "quorum", join_quorum: 2 })],
  ]) {
    const team = strict(nodes);
    const original = structuredClone(team);
    assert.throws(() => deleteTeamNode(team, id("gate"), true), /触发条件|汇合/);
    assert.deepEqual(team, original);
    const paused = updateTeam(team, { action: "pause" });
    assert.throws(() => mutate(paused, "delete_node", "gate"), /触发条件|汇合/);
  }
});

test("a rejected live edit cannot dispatch both sides of a decision in the running scheduler", async () => {
  const [gate, yes, no] = branch();
  const team = strict([task("start"), { ...gate, depends_on: ["start"] }, yes, no]);
  const calls = [];
  let mutateLive, refusal, final;
  await executeTeam(team, {
    ownerId: "live-edit", directory: "temp", context: "", preview() {},
    signal: new AbortController().signal, save: s => { final = s; },
    onBindLiveTeam: fn => { mutateLive = fn; },
    run: async turn => {
      calls.push(turn.nodeId);
      if (turn.nodeId === id("start")) {
        try { mutateLive(live => deleteTeamNode(live, id("gate"), true)); }
        catch (error) { refusal = error; }
      }
      return { text: "完成", threadId: randomUUID(), inputTokens: 1, outputTokens: 2 };
    },
  });
  assert.equal(refusal?.status, 409);
  assert.match(refusal.message, /触发条件/);
  assert.deepEqual(calls, [id("start"), id("gate"), id("completed")]);
  assert.equal(final.steps.find(s => s.id === id("failed")).status, "skipped");
  assert.equal(final.phase, "accepted");
});

test("editing while paused preserves pause, interrupted attempts and the explicit resume boundary", async () => {
  const team = strict([task("first"), task("extra", ["first"]), task("last", ["extra"])]);
  const first = team.steps[1];
  first.status = "running";
  first.attempts.push({ attempt: 1, status: "running", started_at: new Date().toISOString(), tools: [] });
  const paused = updateTeam(team, { action: "pause" });
  const edited = mutate(paused, "delete_node", "extra");
  assert.equal(edited.phase, "paused");
  assert.deepEqual(edited.steps[1], paused.steps[1]);
  assert.deepEqual(edited.steps.at(-1).depends_on, [id("first")]);
  const skipped = mutate(edited, "skip_node", "last");
  assert.equal(skipped.phase, "paused");
  assert.deepEqual((await run(updateTeam(skipped, { action: "resume" }))).calls, [id("first")]);
  const empty = mutate(skipped, "skip_node", "first");
  assert.equal(empty.phase, "paused");
  const finished = await run(updateTeam(empty, { action: "resume" }));
  assert.deepEqual(finished.calls, []);
  assert.equal(finished.team.phase, "accepted");
});

test("follow-up on an earlier task does not silently reinstate a manually skipped downstream task", async () => {
  const team = strict([task("first"), task("optional", ["first"]), task("last", ["optional"])]);
  Object.assign(team.steps[1], { status: "completed", summary: "done" });
  const skipped = mutate(updateTeam(team, { action: "pause" }), "skip_node", "optional");
  const followup = updateTeam(skipped, { action: "followup", node_id: id("first"), prompt: "核对边界" });
  assert.equal(followup.steps[2].status, "skipped");
  const rerun = await run(followup);
  assert.deepEqual(rerun.calls, [id("first"), id("last")]);
  assert.equal(rerun.team.phase, "accepted");
});

test("a whole-plan replacement cannot remove a gate and implicitly activate both targets", () => {
  const team = strict(branch(), { confirmPlan: true });
  for (const action of ["save_plan", "dispatch"]) {
    assert.throws(() => updateTeam(team, { action, nodes: [task("completed"), task("failed")] }), /触发条件/);
  }
  const updated = updateTeam(team, { action: "save_plan", nodes: [task("gate"), task("completed"), task("failed")] });
  assert.doesNotThrow(() => mutate(updated, "delete_node", "gate"), "explicitly unlinking the consumers permits deletion");
});

test("export, JSON import and strict replay retain the exact conditional branch after ID remapping", async () => {
  const original = (await run(strict(branch("x")))).team;
  const exported = extractPlaybookFromTeam({ team: original });
  const file = playbookFile({ ...exported, id: "project:" + exported.id, acceptance_criteria: [
    { id: "check", title: "确认结果", node_id: "completed" },
  ] });
  const pb = validatePlaybook(JSON.parse(JSON.stringify(file)));
  assert.equal(pb.id, exported.id);
  assert.equal(pb.default_mode, "strict");
  assert.equal(pb.acceptance_criteria[0].node_id, "completed");
  const gate = pb.nodes[0].id;
  assert.notEqual(gate, "x");
  assert.deepEqual(pb.nodes.slice(1).map(n => n.when), ["completed", "failed"].map(outcome => ({ node_id: gate, outcome })));
  assert.match(playbookPromptOutline(pb), /失败/);
  for (const fail of ["", gate]) {
    const result = await run(strict(strictBlueprint(pb).nodes), fail);
    assert.deepEqual(result.calls, [id(gate), id(fail ? "failed" : "completed")]);
    assert.equal(result.team.phase, "accepted");
  }
});

test("invalid blueprint conditions cannot silently turn into unconditional tasks", () => {
  const valid = { id: "check-conditions", name: "条件", nodes: branch() };
  for (const when of [null, { node_id: "missing", outcome: "completed" }, { node_id: "gate", outcome: "done" }]) {
    const bp = structuredClone(valid);
    bp.nodes[1].when = when;
    assert.throws(() => validatePlaybook(bp), /分支|条件/);
  }
  const badJoin = structuredClone(valid);
  badJoin.nodes[1].join_policy = "any";
  assert.throws(() => validatePlaybook(badJoin), /分支|条件/);
  const cyclic = structuredClone(valid);
  cyclic.nodes[0].depends_on = ["completed"];
  assert.throws(() => validatePlaybook(cyclic), /循环依赖/);
  const broken = strict([task("only")]);
  broken.phase = "accepted";
  broken.steps[1].depends_on = [id("missing")];
  assert.throws(() => extractPlaybookFromTeam({ team: broken }), /缺少上游/);
});

test("wide blueprints keep all 24 tasks and all incoming edges, including a late gate", () => {
  const sources = Array.from({ length: 23 }, (_, i) => "source" + i);
  const nodes = [...sources.map(key => task(key)), task("join", sources, {
    when: { node_id: sources.at(-1), outcome: "failed" }, skills: ["qa"], mcp_servers: ["test-tools"],
  })];
  const team = strict(nodes);
  team.phase = "accepted";
  const blueprint = strictBlueprint(extractPlaybookFromTeam({ team }));
  assert.equal(blueprint.nodes.length, nodes.length);
  assert.deepEqual(blueprint.nodes.at(-1).depends_on, sources);
  assert.deepEqual(blueprint.nodes.at(-1).when, nodes.at(-1).when);
  const restored = strict(blueprint.nodes).steps.at(-1);
  assert.deepEqual(restored.when, team.steps.at(-1).when);
  assert.deepEqual(restored.skills, ["qa"]);
  assert.deepEqual(restored.mcp_servers, ["test-tools"]);
});

function inFlight() {
  const team = strict([task("backend"), task("frontend"), task("integrate", ["backend", "frontend"])]);
  const [, a, b, c] = team.steps;
  for (const node of [a, b]) {
    node.status = "running";
    node.attempts = [{ status: "running", attempt: 1, liveSteer: node === a, started_at: "2026-12-21T00:00:00Z", tools: [] }];
  }
  const s = { id: "session-one", detail: { team, provider: "codex", actions: [], status: "running" },
    teamSteer: true, teamDraftTargets: new Map(), draft: "" };
  const type = value => { bindTeamDraft(s, value); s.draft = value; };
  return { s, team, a, b, c, type };
}

test("drafts stay addressed to the chosen task across updates, disappearance, retries and session changes", () => {
  const { s, team, a, b, type } = inFlight();
  assert.equal(teamComposer(s).target, undefined);
  type("只改前端");
  assert.ok(teamComposer(s).disabled);
  assert.ok(chooseTeamRecipient(s, "steer:" + b.id));
  assert.equal(teamComposer(s).delivery, "queue");
  b.attempts[0].liveSteer = true;
  assert.equal(teamComposer(s).delivery, "queue", "a selected continuation is never promoted to live delivery");
  team.steps.reverse();
  assert.equal(teamComposer(s).target.node_id, b.id);
  b.status = "completed";
  for (const next of ["implementing", "reviewing", "awaiting_review", "paused", "accepted"]) {
    team.phase = next;
    if (next === "awaiting_review") team.reviewId = a.id;
    const route = teamComposer(s);
    assert.ok(route.stale && route.disabled, next);
    assert.equal(route.target, undefined, next);
    assert.equal(s.draft, "只改前端");
  }
  assert.ok(teamComposer(s).closed);
  team.phase = "implementing";
  b.status = "running";
  b.attempts.push({ ...b.attempts[0], attempt: 2 });
  assert.ok(teamComposer(s).disabled);
  assert.ok(chooseTeamRecipient(s, "steer:" + a.id));
  assert.equal(teamComposer(s).delivery, "live");
  assert.equal(teamComposer(s).target.node_id, a.id);
  s.id = "session-two";
  assert.ok(teamComposer(s).disabled, "restored text without a known destination requires a choice");
  s.id = "session-one";
  assert.equal(teamComposer(s).target.node_id, a.id);
  type("");
  assert.equal(s.teamDraftTargets.size, 0);
});

test("a single task draft cannot turn into a replan or review decision, and long feedback is rejected intact", () => {
  const { s, team, a, b, type } = inFlight();
  b.status = "completed";
  type("x".repeat(4000));
  assert.equal(teamComposer(s).target.node_id, a.id);
  assert.ok(!teamComposer(s).disabled);
  type("x".repeat(4001));
  assert.ok(teamComposer(s).overLimit && teamComposer(s).disabled);
  assert.equal(s.draft.length, 4001);
  a.awaitingMerge = true;
  assert.ok(teamComposer(s).stale);
  assert.ok(chooseTeamRecipient(s, "amend"));
  assert.equal(teamComposer(s).limit, 24000);
  assert.ok(!teamComposer(s).disabled);
  team.phase = "awaiting_review";
  team.reviewId = a.id;
  assert.ok(teamComposer(s).stale);
  assert.ok(chooseTeamRecipient(s, "return_step:" + a.id));
  assert.equal(teamComposer(s).target.action, "return_step");
  assert.ok(teamComposer(s).overLimit);
  type("请补充验收证据");
  assert.ok(!teamComposer(s).disabled);
  team.reviewId = b.id;
  assert.ok(teamComposer(s).disabled);
  assert.equal(s.draft, "请补充验收证据");
});

test("duplicate parallel titles use matching task numbers on the rows and in the recipient picker", () => {
  const { s, team, a, b } = inFlight();
  a.title = b.title = "检查改动";
  const card = teamCard(team, "", true, false, false, true);
  const route = teamComposer(s);
  assert.deepEqual(route.choices.slice(0, 2).map(c => c.label), ["01 · 检查改动", "02 · 检查改动"]);
  for (const c of route.choices.slice(0, 2)) assert.ok(card.includes("给「" + c.label + "」补充指令"));
  assert.ok(chooseTeamRecipient(s, "steer:" + b.id));
  assert.equal(teamComposer(s).target.node_id, b.id);
});

test("task list, workbench and delivery use one denominator and distinguish skipped branches", () => {
  const { team, a, b, c, s } = inFlight();
  const running = teamCard(team, "", true, false, false, true);
  assert.equal(running.match(/data-do="team-instruct"/g).length, 2);
  assert.match(running, /等待「backend」、「frontend」/);
  assert.equal(running.match(/data-team-op="flow"/g).length, 1);
  assert.doesNotMatch(running, /tm-flow-board|tm-graph|查看分工/);
  assert.doesNotMatch(teamHandoffs(team), /tm-graph|tm-plan-list|tm-flow-board/);
  assert.equal(teamFlow(team).match(/class="tm-flow-board"/g).length, 1);
  assert.match(teamHandoffs(team), /<details[^>]*data-team-handoffs\s*>/);
  for (const n of [a, c]) Object.assign(n, { status: "completed", summary: "安全交付 <img>" });
  c.changes = { count: 2 };
  Object.assign(b, { status: "skipped", userSkipped: true });
  team.phase = "accepted";
  team.steps.push({ ...c, id: "previous", round: 0 }, { ...c, id: "review", kind: "review" });
  assert.equal(teamProgress(team).fraction, "2/3");
  assert.equal(teamBadgeText(s), "2/3");
  const card = teamCard(team);
  assert.match(card, /已完成 2\/3 项/);
  assert.match(card, /手动跳过 1 项/);
  assert.match(card, /frontend · 手动跳过/);
  assert.match(card, /node-changes/);
  assert.doesNotMatch(card, /4 \/ 4 步|<img>|确认验收/);
  delete b.userSkipped;
  assert.match(teamCard(team), /分支未触发 1 项/);
  assert.doesNotMatch(teamCard(team), /手动跳过/);
  assert.doesNotMatch(teamCard(team), /未完成项/);
  assert.match(message(s.detail, { kind: "assistant", team_report: true, sequence: 1,
    text: "协作 · 已完成 2/3 项\n\n### 详情", created_at: new Date().toISOString() }), /<details class="tm-full-report"/);
});

test("untriggered branches and manually skipped dependencies have different waiting rules", () => {
  const {team, a, b, c} = inFlight();
  team.parallelism = 1;
  Object.assign(b, { status: "skipped", userSkipped: true });
  Object.assign(c, { kind: "write", depends_on: [b.id] });
  for (const join_policy of ["all", "any", "quorum"]) {
    Object.assign(c, { join_policy, join_quorum: 1 });
    assert.match(queueReason(team, c), /并发上限为 1/);
    delete b.userSkipped;
    assert.equal(queueReason(team, c), "");
    b.userSkipped = true;
  }
  assert.equal(a.status, "running");
});

test("the composer renders a disabled explicit destination after the selected task finishes", () => {
  const { s, b, type } = inFlight();
  chooseTeamRecipient(s, "steer:" + b.id);
  type("保留 <草稿>");
  b.status = "completed";
  const html = chatControls(s);
  assert.match(html, /重新选择发送目标/);
  assert.match(html, /草稿已保留/);
  assert.match(html, /保留 &lt;草稿&gt;/);
  assert.doesNotMatch(html, /value="steer:r1-task-backend" selected/);
  s.detail.team.phase = "accepted";
  s.detail.status = "idle";
  s.models = {};
  s.workspaces = [];
  assert.match(chatControls(s), /data-do="use-team-draft"/);
});

test("advanced settings are collapsed and the launch preview reflects the submitted execution policy", () => {
  const ctx = { teamAuto: true, teamReview: true, lead: { provider: "codex" }, agents: [],
    workspace: "local", canTest: true, limits: true, parallel: true, advanced: true };
  const [basic, advanced] = teamSetup(ctx).split('<details class="tm-advanced">');
  assert.match(basic, /自动分工/);
  assert.match(basic, /执行前确认计划/);
  assert.doesNotMatch(basic, /项目测试|独立验收|审核策略|并发上限|运行预算/);
  for (const name of ["reviewPolicy", "parallelism", "test", "manual", "independentReview", "cap-calls"])
    assert.ok(advanced.includes('name="' + name + '"'));
  assert.equal(executionPreview(teamOptions(ctx, {})), "可并行实施 → 交付");
  assert.equal(executionPreview(teamOptions(ctx, { isolate: false })), "逐项实施 → 交付");
  assert.equal(executionPreview(teamOptions(ctx, { parallelism: 1 })), "逐项实施 → 交付");
  const reviewed = executionPreview(teamOptions(ctx, { reviewPolicy: "all", confirmPlan: true, test: true, independentReview: true }));
  assert.match(reviewed, /确认计划 → 逐项执行并审核 → 项目测试（电脑确认） → 独立验收 → 交付/);
  assert.doesNotMatch(reviewed, /并行/);
});

test("editing a plan retains tools and branch conditions, with truthful pause and deletion consequences", () => {
  const team = strict(branch());
  const gate = team.steps[1];
  Object.assign(gate, { skills: ["lint"], mcp_servers: ["tools"] });
  const nodes = teamNodes(team);
  assert.deepEqual(nodes[0].skills, gate.skills);
  assert.deepEqual(nodes[0].mcp_servers, gate.mcp_servers);
  assert.deepEqual(nodes[1].when, team.steps[2].when);
  team.phase = "paused";
  const impact = taskEditImpact(team, gate, false);
  assert.match(impact, /保持暂停/);
  assert.match(impact, /不会触发/);
  team.phase = "blocked";
  gate.status = "failed";
  const card = teamCard(team);
  assert.match(card, /更多操作/);
  assert.match(card, /触发条件/);
  assert.doesNotMatch(card, /data-team-op="delete-node"/);
});

test("task impact and the scheduler cover delegated grandchildren and do not delete a started task", () => {
  const team = strict([task("grandchild"), task("child", ["grandchild"]), task("parent", ["child"]), task("after", ["parent"])]);
  const [, grandchild, child, parent] = team.steps;
  grandchild.parent_node_id = child.id;
  child.parent_node_id = parent.id;
  const impact = taskEditImpact(team, parent, true);
  for (const title of ["grandchild", "child", "after"]) assert.ok(impact.includes("「" + title + "」"));
  const paused = updateTeam(team, { action: "pause" });
  const skipped = mutate(paused, "skip_node", "parent");
  assert.equal(skipped.steps.filter(s => s.userSkipped).length, 3);
  const deleted = mutate(paused, "delete_node", "parent");
  assert.deepEqual(teamNodes(deleted).map(n => n.name), ["after"]);
  grandchild.status = "running";
  assert.match(removalError(teamNodes(team), parent.id, team.steps), /子任务/);
  const original = structuredClone(team);
  assert.throws(() => deleteTeamNode(team, parent.id, true), /子任务/);
  assert.deepEqual(team, original);
});

test("the host, delivery card and workbench agree when a failure activates a successful fallback", async () => {
  const { team: stored } = await run(strict(branch()), "gate");
  const t = publicTeam(stored);
  assert.equal(t.phase, "accepted");
  assert.equal(stored.steps[1].resolvedBy, undefined);
  assert.equal(t.steps[1].resolvedBy, id("failed"));
  assert.equal(t.steps[1].status, "failed");
  assert.equal(roundOutcome(stored).outstanding.length, 0);
  assert.equal(teamProgress(t).failed, 0);
  assert.equal(teamBadgeText({ detail:{team:t} }), "1/1");
  assert.match(teamCard(t), /已完成 1\/1 项/);
  assert.match(teamCard(t), /已恢复 1 项/);
  assert.match(teamCard(t), /已由「failed」处理/);
  assert.match(teamCard(t), /分支未触发 1 项/);
  assert.doesNotMatch(teamCard(t), /未完成项|失败 1 项/);
  assert.match(nodeThread(t, t.steps[1]), /执行失败/);
  assert.ok(canReuseTeam(t));
  assert.match(teamCard(t), /data-do="reuse-team"/);
  const pending = structuredClone(stored);
  pending.phase = "implementing";
  pending.steps[3].status = "running";
  assert.equal(publicTeam(pending).steps[1].resolvedBy, undefined);
  assert.equal(teamProgress(publicTeam(pending)).failed, 1);
  assert.equal(canReuseTeam(publicTeam(pending)), false);
});

test("a successful optional join cannot hide a failure blocking another mandatory consumer", () => {
  const team = strict([task("a"),task("b"),task("join",["a","b"],{join_policy:"any"}),task("needs-a",["a"])]);
  const [a, b, join, required] = ["a","b","join","needs-a"].map(key => team.steps.find(s => s.id === id(key)));
  team.phase = "blocked";
  a.status = "failed";
  b.status = join.status = "completed";
  assert.equal(publicTeam(team).steps[1].resolvedBy, undefined);
  assert.equal(teamProgress(publicTeam(team)).failed, 1);
  assert.match(taskContext(team, required, team.steps), /上游受阻/);
  required.status = "skipped";
  required.userSkipped = true;
  team.phase = "accepted";
  const resolved = publicTeam(team);
  assert.equal(resolved.steps[1].resolvedBy, join.id);
  assert.equal(teamProgress(resolved).fraction, "2/3");
  assert.match(teamCard(resolved), /手动跳过 1 项/);
  assert.equal(canReuseTeam(resolved), false);
});

test("paused follow-up and replay previews match actual dispatch, preserving receipts and manual skips", async () => {
  const team = strict([task("design"), task("ui",["design"]), task("docs"), task("keep"), task("omit",["design"]),
    task("fallback",["design"], { when: { node_id:"design", outcome:"failed" } })]);
  const [design, ui, docs, keep, omit, fallback] = ["design","ui","docs","keep","omit","fallback"].map(key =>
    team.steps.find(s => s.id === id(key)));
  team.phase = "paused";
  design.status = ui.status = keep.status = "completed";
  keep.summary = "original";
  docs.status = "interrupted";
  docs.assignedCheck = { id: "docs-check", title: "文档审核", status: "failed", evidence: "缺少示例" };
  omit.status = fallback.status = "skipped";
  omit.userSkipped = true;
  const groups = restartImpact(team, design);
  assert.deepEqual(groups, {rerun:[design,ui],resume:[docs],conditional:[fallback],queued:[],kept:[keep],blocked:[],skipped:[omit]});
  const html = restartPreview(team, design);
  for (const word of ["重新执行", "恢复执行", "重新判断条件", "保留成果", "保持跳过", "继续整个协作"]) assert.ok(html.includes(word));
  const impact = buildReplayPreview(team, design.id);
  assert.deepEqual(impact.invalidated_downstream.map(n=>n.id).sort(), [ui.id,docs.id,fallback.id].sort());
  const scoped = structuredClone(team);
  reopen(scoped, scoped.steps.find(s => s.id === design.id));
  assert.equal(scoped.steps.find(s => s.id === docs.id).status, "interrupted");
  for (const action of ["followup", "replay_node"]) {
    const next = updateTeam(team, { action, node_id:design.id, prompt:"核对输入" });
    assert.deepEqual(next.steps.find(s => s.id === docs.id).assignedCheck, docs.assignedCheck);
    const result = await run(next);
    assert.equal(result.team.phase,"accepted");
    assert.deepEqual(result.calls.sort(), [design.id, ui.id, docs.id].sort());
    assert.equal(result.team.steps.find(s => s.id === keep.id).summary,"original");
    assert.equal(result.team.steps.find(s => s.id === omit.id).userSkipped,true);
    for (const guard of [{ proofConfirmation:{ files:[] } }, { replans:[{ round:1,status:"pending" }] }])
      assert.throws(()=>updateTeam({ ...team, ...guard }, { action, node_id:design.id, prompt:"核对" }), /请先/);
  }
  assert.throws(()=>updateTeam({...team,phase:"planned"}, {action:"replay_node",node_id:design.id}), /不支持/);
  assert.throws(()=>updateTeam(team,{action:"replay_node",node_id:omit.id}), /不支持/);
});

test("a conditional child and its descendants are only candidates for rerun", () => {
  const t = strict([...branch(), task("ship",["completed"])]);
  const work = t.steps.slice(1);
  for (const s of work) s.status = s.title === "failed" ? "skipped" : "completed";
  const impact = restartImpact(t, work[0]);
  assert.deepEqual(impact.rerun.map(n => n.title), ["gate"]);
  assert.deepEqual(impact.conditional.map(n => n.title).sort(), ["completed","failed","ship"]);
  t.phase = "paused";
  work[2].recovery = { state:"uncertain", confirmed:false };
  for (const action of ["followup","replay_node","ci_rework","decide_replan"]) {
    assert.throws(() => updateTeam(t,{ action, approve:true, node_id:work[0].id, prompt:"重跑" }), /待确认的文件/);
  }
});

test("a conditional row explains its actual wait and a live deletion clears obsolete scheduler reasons", () => {
  const t = strict([task("gate"), task("extra"), task("after", ["gate","extra"], {when:{node_id:"gate",outcome:"completed"}})]);
  const [, gate, extra, after] = t.steps;
  gate.status = "completed";
  const work = t.steps.slice(1);
  assert.equal(taskContext(t,after,work), "等待「extra」");
  after.waitReason = "等待上游完成：extra";
  assert.match(taskContext(t,after,work), /extra/);
  deleteTeamNode(t, extra.id, true);
  assert.equal(after.waitReason, undefined);
  after.waitReason = "等待剩余预算";
  assert.equal(taskContext(t,after,t.steps.slice(1)), after.waitReason);
  assert.match(nodeThread(t,after), /成功.*时执行/);
  assert.equal(nodeThread(t,after).match(/等待剩余预算/g).length, 1);
  assert.doesNotMatch(teamCard(t), /extra/);
});

test("delivery rolls up all results, evidence, file links and known cost without rendering raw text as HTML", () => {
  const t = strict(["a","b","c","d"].map(n=>task(n)));
  t.phase = "ready";
  t.independentReview = true;
  t.test = true;
  t.spent = {calls:6,tokens:120,unknown:1,ms:200};
  for (const s of t.steps.slice(1)) Object.assign(s,{status:"completed",summary:"# 交付 " + s.title + " <img>"});
  t.steps[1].changes = { count:2 };
  t.steps.push({id:"test", kind:"test",status:"completed",passed:true,round:1});
  t.criteria = [{id:"a",title:"核验",status:"passed"},{id:"host-test",title:"测试",status:"passed"}];
  const html = teamCard(t);
  for (const s of ["交付 a", "交付 b", "交付 c", "交付 d", "变更 2 个文件", "验收 1/1 通过", "测试通过", "累计调用 6 次", "1 次用量不全"])
    assert.ok(html.includes(s), s);
  assert.doesNotMatch(html, /<img>|data-do="reuse-team"/);
});
