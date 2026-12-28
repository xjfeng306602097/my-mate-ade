import assert from "node:assert/strict";
import test from "node:test";
import { createTeam, executeTeam, updateTeam } from "../dist/dag/team.js";
import { publicTeam } from "../dist/agents/index.js";
import { annotateWaitReasons } from "../dist/dag/scheduler.js";
import { analyzeCiFailure } from "../dist/ci-rework.js";
import { extractPlaybookFromTeam, resolveTeamExportRounds } from "../dist/playbooks.js";
import { strictBlueprint } from "../web/team-state.js";

globalThis.window = { mate: {} };
const { nodeThread, teamCard, taskContext } = await import("../web/team.js");
const { queueReason, replanProposalsView, templateOutline, playbookOutline } = await import("../web/dag-tools.js");

const task = (id, depends_on = [], options = {}) => ({
  id, name: id, instruction: "检查 " + id, provider: "codex", kind: "inspect", depends_on, ...options,
});
const plan = nodes => createTeam("订单筛选", { provider: "codex" }, {
  orchestration: "dag", routing: "auto", reviewPolicy: "key", blueprintMode: "strict",
  blueprint: { nodes }, independentReview: false,
});
const options = { capacity: 1, limit: 3, activeCount: 2 };

test("an independent review barrier cannot mask a real upstream wait or an already met quorum", () => {
  const t = plan([task("x"), task("y"), task("gate", ["x"], { review_after: true }),
    task("other", ["y"]), task("either", ["x", "y"], { join_policy: "any" })]);
  const [, x, y, gate, other, either] = t.steps;
  x.status = y.status = "running";
  annotateWaitReasons(t, [], [], options);
  assert.match(gate.waitReason, /上游.*x/);
  assert.match(other.waitReason, /上游.*y/);
  assert.equal(taskContext(t, other, t.steps), other.waitReason);
  x.status = "completed";
  annotateWaitReasons(t, [gate], [], { ...options, checkpoint: gate });
  assert.match(other.waitReason, /上游.*y/);
  assert.match(either.waitReason, /gate.*审核/);
  y.status = "completed";
  annotateWaitReasons(t, [gate], [], { ...options, checkpoint: gate });
  assert.match(other.waitReason, /gate.*审核/);
  y.status = "failed";
  annotateWaitReasons(t, [gate], [], { ...options, checkpoint: gate });
  assert.equal(other.waitReason, undefined);
  assert.match(taskContext(t, other, t.steps), /上游受阻.*y/);
});

test("the legacy queue hint uses the same default of three slots as the scheduler", () => {
  const t = plan([task("one"), task("two"), task("three"), task("write", [], { kind: "write" })]);
  const writer = t.steps.at(-1);
  for (const step of t.steps.slice(1, 4)) step.status = "running";
  assert.equal(t.parallelism, undefined);
  assert.match(queueReason(t, writer), /并发名额/);
  assert.equal(queueReason(t, writer), queueReason({ ...t, parallelism: 3 }, writer));
});

test("recovered failures can be replayed in editable phases without offering retry or skip", () => {
  const t = plan([task("main"), task("fallback", ["main"], { when: { node_id: "main", outcome: "failed" } })]);
  t.steps[1].status = "failed";
  t.steps[2].status = "completed";
  for (const phase of ["blocked", "paused", "needs_fix", "ready", "accepted", "cancelled", "awaiting_review"]) {
    const view = publicTeam({ ...t, phase });
    const html = nodeThread(view, view.steps[1]);
    assert.equal(html.includes('data-team-op="replay-preview"'), ["blocked", "paused", "needs_fix", "ready"].includes(phase), phase);
    assert.doesNotMatch(html, /data-team-op="(?:skip-node|redirect)"/);
  }
});

test("a blocked round with only interrupted work offers retry and explains which siblings will resume", () => {
  const t = plan([task("main", [], { kind: "write", write_scope: ["src/main.ts"] }), task("sibling"), task("omit", ["main"])]);
  const [, main, sibling, omit] = t.steps;
  main.status = "completed";
  sibling.status = "interrupted";
  Object.assign(omit, { status: "skipped", userSkipped: true });
  t.phase = "blocked";
  assert.match(teamCard(t), /data-team-op="retry"[^>]*>.*继续中断任务/);
  t.phase = "paused";
  const proposal = updateTeam(t, { action: "propose_replan", proposed_by: main.id, reason: "补充检查",
    add_nodes: [task("extra", ["main"])] });
  assert.match(replanProposalsView(proposal), /恢复.*sibling/);
  const sha = "abc1234".repeat(5) + "abc12";
  const analysis = analyzeCiFailure(t, { check_name: "test", check_sha: sha, head_sha: sha, raw_log: "src/main.ts(1,2): error TS1234: failed" });
  assert.deepEqual(analysis.resume_nodes, [{ id: sibling.id, title: sibling.title }]);
  assert.deepEqual(analysis.rework_scope.map(n => n.id), [main.id]);
});

test("workflow export, project templates and snapshot compaction skip patch-only rounds, not full replans", async () => {
  const t = plan([task("design"), task("implement", ["design"], { kind: "write" })]);
  t.phase = "ready";
  for (const step of t.steps) step.status = "completed";
  const patched = updateTeam(t, { action: "amend", scope: "patch", prompt: "换颜色" });
  patched.steps.at(-1).status = "completed";
  patched.steps.push({ ...t.steps[2], id: "r2-task-color", round: 2, title: "换颜色", depends_on: ["r2-plan"] });
  patched.phase = "accepted";
  const pb = extractPlaybookFromTeam({ team: patched });
  assert.deepEqual(pb.nodes.map(n => n.id), ["design", "implement"]);
  const view = publicTeam(patched);
  assert.equal(view.workflowRound, 1);
  assert.equal(view.latestRepairRound, null);
  assert.match(templateOutline({ workspace_id: "ws", team: view }, "ws"), /依赖 1/);
  assert.equal(resolveTeamExportRounds({ ...patched, replanRound: 2 }).workflowRound, 2);
  const repair = { ...patched, round: 3, steps: [...patched.steps, { ...t.steps[2], id: "r3-write", round: 3, repairIds: ["c1"] }] };
  assert.deepEqual(resolveTeamExportRounds(repair), { workflowRound: 1, latestRepairRound: 3, currentRound: 3 });
  assert.equal(extractPlaybookFromTeam({ team: repair }, { scope: "latest_repair" }).nodes.length, 1);
  const large = structuredClone(patched);
  large.phase = "implementing";
  large.steps[1].summary = "x".repeat(800 * 1024);
  let snapshot;
  await executeTeam(large, {
    ownerId: "test", directory: "temp", context: "", preview() {}, signal: new AbortController().signal,
    save: next => { snapshot = next; }, run: async () => assert.fail("no open tasks"),
  });
  assert.equal(snapshot.phase, "accepted");
  assert.ok(snapshot.steps[1].summary.length < 1024);
  assert.equal(snapshot.steps[1].instruction, "检查 design");
});

test("reuse only supplies reference topology to the new planner, explicit strict mode retains the original contract", () => {
  const t = plan([task("design", [], { review_after: true }), task("orders", ["design"], {
    name: "订单筛选", instruction: "修改 src/orders.ts 的旧任务", kind: "write", write_scope: ["src/orders.ts"],
    when: { node_id: "design", outcome: "completed" },
  })]);
  t.phase = "accepted";
  t.criteria = [{ id: "check", title: "旧标准", status: "passed" }];
  const pb = extractPlaybookFromTeam({ title: "订单筛选", team: t });
  const prompt = playbookOutline({ ...pb, _reuse: true });
  assert.match(prompt, /人工审核/);
  assert.match(prompt, /依赖 1.*成功/);
  assert.doesNotMatch(prompt, /订单筛选|旧任务|旧标准|orders/);
  assert.match(strictBlueprint(pb).nodes[1].instruction, /旧任务/);
  assert.equal(strictBlueprint(pb).criteria[0].title, "旧标准");
  assert.equal(extractPlaybookFromTeam({ team: { ...t, blueprintMode: undefined } }).default_mode, "replan");
});
