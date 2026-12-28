import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createTeam, executeTeam, updateTeam } from "../dist/dag/team.js";

const id = key => "r1-task-" + key;
const task = key => ({ id: key, name: key, provider: "codex", kind: "inspect", instruction: "检查 " + key, depends_on: [] });
const step = (team, key) => team.steps.find(s => s.id === id(key));
const approve = { action: "decide_replan", proposal_id: "add-api", approve: true };
const sha = "a".repeat(40);
const rework = { action: "ci_rework", check_name: "unit", check_sha: sha, head_sha: sha,
  raw_log: "FAIL src/app.ts:18", node_ids: [id("app")] };

function paused() {
  const team = createTeam("完成应用与文档", { provider: "codex" }, {
    orchestration: "dag", routing: "auto", blueprintMode: "strict", independentReview: false,
    blueprint: { nodes: [
      { ...task("app"), kind: "write", write_scope: ["src/app.ts"] }, task("docs"), task("keep"),
    ] },
  });
  step(team, "app").status = step(team, "keep").status = "completed";
  step(team, "docs").status = "running";
  step(team, "docs").attempts.push({ status: "running", tools: [], started_at: new Date().toISOString() });
  return updateTeam(team, { action: "pause" });
}

function propose(team, key = "api", rewire = "app") {
  return updateTeam(team, { action: "propose_replan", proposed_by: id("app"), proposal_id: "add-" + key,
    reason: "缺少 " + key, add_nodes: [task(key)],
    rewire: rewire ? [{ node_id: id(rewire), add_depends_on: [key] }] : [],
  });
}

async function execute(team, expected) {
  const calls = [];
  let saved;
  await executeTeam(team, {
    ownerId: "test", directory: "temp", context: "", preview() {},
    signal: new AbortController().signal, save: state => { saved = state; },
    run: async turn => {
      calls.push(turn.nodeId);
      return { text: "完成 " + turn.nodeId, threadId: randomUUID(), inputTokens: 1, outputTokens: 2 };
    },
  });
  assert.equal(saved.phase, "accepted", saved.error);
  assert.deepEqual(calls.sort(), expected.map(id).sort());
  assert.deepEqual(step(saved, "docs").attempts.map(a => a.status), ["interrupted", "completed"]);
  assert.equal(step(saved, "keep").attempts.length, 0);
}

test("replan approval resumes interrupted siblings with and without rewiring", async () => {
  for (const rewire of [null, "app"]) {
    const proposal = propose(paused(), "api", rewire);
    const rejected = updateTeam(proposal, { ...approve, approve: false });
    assert.equal(rejected.phase, "paused");
    assert.equal(step(rejected, "docs").status, "interrupted");
    await execute(updateTeam(proposal, approve), rewire ? ["api", "app", "docs"] : ["api", "docs"]);
  }
});

test("CI rework resumes an interrupted sibling without giving it the failure log", async () => {
  const next = updateTeam(paused(), rework);
  assert.match(step(next, "app").messages.at(-1).text, /FAIL src\/app.ts:18/);
  assert.equal(step(next, "docs").messages, undefined);
  await execute(next, ["app", "docs"]);
});

test("retry repairs a persisted blocked DAG with only interrupted work", async () => {
  const team = { ...paused(), phase: "blocked" };
  await execute(updateTeam(team, { action: "retry" }), ["docs"]);
  step(team, "docs").status = "pending";
  assert.throws(() => updateTeam(team, { action: "retry" }), /汇合条件/);
});

test("continuation cannot bypass outstanding recovery, file verification or proposal decisions", () => {
  const blocked = { ...paused(), phase: "blocked" };
  const uncertain = structuredClone(blocked);
  step(uncertain, "docs").recovery = { state: "uncertain", confirmed: false };
  for (const team of [uncertain, { ...blocked, proofConfirmation: { files: [] } }]) {
    assert.throws(() => updateTeam(team, { action: "retry" }), /请先/);
    assert.throws(() => updateTeam(team, rework), /请先/);
    assert.throws(() => updateTeam(propose(team), approve), /请先/);
  }
  for (const action of [rework, { action: "retry" }])
    assert.throws(() => updateTeam(propose(blocked), action), /重规划/);
});

test("one approval cannot start work while another replan is pending", async () => {
  const proposals = propose(propose(paused()), "data", null);
  const first = updateTeam(proposals, approve);
  assert.equal(first.phase, "paused");
  assert.equal(step(first, "docs").status, "interrupted");
  await execute(updateTeam(first, { ...approve, proposal_id: "add-data" }), ["api", "app", "data", "docs"]);
});

test("replan approval cannot also approve a pending plan or an outstanding review", () => {
  const team = createTeam("核对应用", { provider: "codex" }, {
    orchestration: "dag", routing: "auto", blueprintMode: "strict", confirmPlan: true,
    reviewPolicy: "key", blueprint: { nodes: [{ ...task("gate"), review_after: true }, task("app")] },
  });
  assert.equal(updateTeam(propose(team), approve).phase, "planned");
  team.phase = "awaiting_review";
  team.reviewId = id("gate");
  const gate = step(team, "gate");
  gate.status = "completed";
  gate.attempts.push({ status: "completed", tools: [] });
  const next = updateTeam(propose(team), approve);
  assert.equal(next.phase, "awaiting_review");
  assert.equal(next.reviewId, team.reviewId);
  assert.deepEqual(step(next, "gate"), gate);
  assert.throws(() => updateTeam(propose(team, "api", "gate"), approve), /正在审核/);
});

test("approval leaves manual skips and interruptions from other rounds intact", async () => {
  const team = paused();
  Object.assign(step(team, "app"), { status: "skipped", userSkipped: true });
  const older = { ...step(team, "docs"), id: "r0-task-docs", round: 0 };
  team.steps.unshift(older);
  const next = updateTeam(propose(team), approve);
  assert.deepEqual(next.steps[0], older);
  assert.equal(step(next, "app").status, "skipped");
  await execute(next, ["api", "docs"]);
});
