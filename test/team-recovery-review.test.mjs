import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { publicTeam } from "../dist/agents/index.js";
import { createTeam, executeTeam, updateTeam } from "../dist/dag/team.js";
import { roundOutcome } from "../dist/dag/team-graph.js";

const task = (id, depends_on = [], options = {}) => ({
  id, name: id, instruction: "检查 " + id, provider: "codex", kind: "inspect", depends_on, ...options,
});
const fallback = task("fallback", ["a"], { when: { node_id: "a", outcome: "failed" } });
const plan = nodes => createTeam("测试失败恢复", { provider: "codex" }, {
  orchestration: "dag", routing: "auto", blueprintMode: "strict", blueprint: { nodes }, independentReview: false,
});
const step = (team, name) => team.steps.find(s => s.id === "r1-task-" + name);
const resolvedBy = team => step(publicTeam(team), "a").resolvedBy;

async function run(team, failures = []) {
  let latest;
  const calls = [];
  await executeTeam(team, {
    ownerId: "test", directory: "temp", context: "", preview() {},
    signal: new AbortController().signal, save: snapshot => { latest = snapshot; },
    run: async turn => {
      const id = turn.nodeId.slice("r1-task-".length);
      calls.push(id);
      if (failures.includes(id)) throw Error("模拟失败");
      return { text: "完成 " + id, threadId: randomUUID(), inputTokens: 1, outputTokens: 2 };
    },
  });
  return { team: latest, calls };
}

test("retry includes a failed mandatory input while a second dependency is still waiting", async () => {
  const team = plan([task("a"), task("x"), fallback, task("d", ["x"]), task("c", ["a", "d"])]);
  const first = await run(team, ["a", "x"]);
  assert.equal(first.team.phase, "blocked");
  assert.equal(step(first.team, "fallback").status, "completed");
  assert.equal(step(first.team, "d").status, "pending");
  assert.equal(resolvedBy(first.team), undefined);
  assert.ok(roundOutcome(first.team).outstanding.includes(step(first.team, "a")));
  const retry = updateTeam(first.team, { action: "retry" });
  for (const id of ["a", "x"]) assert.equal(step(retry, id).status, "pending");
  const second = await run(retry);
  assert.equal(second.team.phase, "accepted");
  assert.deepEqual(second.calls.sort(), ["a", "c", "d", "x"]);
});

test("recovery respects required inputs, attainable joins and manual versus conditional skips", () => {
  const team = plan([task("a"), task("b"), task("d"), fallback, task("c", ["a", "b", "d"])]);
  step(team, "a").status = "failed";
  step(team, "fallback").status = "completed";
  const b = step(team, "b"), d = step(team, "d"), c = step(team, "c");
  const target = step(team, "fallback").id;
  for (const status of ["pending", "running", "interrupted"]) {
    d.status = status;
    assert.equal(resolvedBy(team), undefined);
  }
  c.join_policy = "quorum";
  c.join_quorum = 3;
  assert.equal(resolvedBy(team), undefined);
  c.join_quorum = 2;
  assert.equal(resolvedBy(team), target);
  b.status = "skipped";
  assert.equal(resolvedBy(team), undefined);
  b.userSkipped = true;
  assert.equal(resolvedBy(team), target);
  c.join_policy = "any";
  delete c.join_quorum;
  delete b.userSkipped;
  assert.equal(resolvedBy(team), target);
  d.status = "failed";
  assert.equal(resolvedBy(team), undefined);
  c.status = "skipped";
  assert.equal(resolvedBy(team), target);
});

test("outcome gates only require a different failed parent when the gate matches", () => {
  const team = plan([task("a"), task("gate"), task("d"), fallback, task("c", ["a", "gate", "d"])]);
  const a = step(team, "a"), gate = step(team, "gate"), c = step(team, "c");
  a.status = "failed";
  step(team, "fallback").status = "completed";
  const target = step(team, "fallback").id;
  for (const outcome of ["failed", "completed"]) {
    c.when = { node_id: a.id, outcome };
    assert.equal(resolvedBy(team), target);
    c.when = { node_id: gate.id, outcome };
    gate.status = outcome;
    assert.equal(resolvedBy(team), undefined);
    gate.status = "skipped";
    assert.equal(resolvedBy(team), target);
  }
});

test("a still-undecided condition can run its writer and deactivate the consumer", async () => {
  const team = plan([task("a"), task("gate", [], { kind: "write" }), fallback,
    task("c", ["a", "gate"], { when: { node_id: "gate", outcome: "failed" } })]);
  const result = await run(team, ["a"]);
  assert.equal(result.team.phase, "accepted");
  assert.equal(step(result.team, "c").status, "skipped");
  assert.equal(resolvedBy(result.team), step(result.team, "fallback").id);
  assert.deepEqual(result.calls, ["a", "fallback", "gate"]);
});
