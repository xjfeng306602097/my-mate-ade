import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createTeam, executeTeam, updateTeam } from "../dist/dag/team.js";

const lead = { provider: "codex" };
const inspect = (id, depends_on = []) => ({ ...lead, id, name: id, kind: "inspect", instruction: id, depends_on });
const automatic = (options = {}) => createTeam("核对项目", lead, { orchestration: "dag", routing: "auto", ...options });
const strict = (nodes, options = {}) => automatic({ blueprintMode: "strict", blueprint: { nodes }, ...options });
const fork = [inspect("a"), inspect("b"), inspect("c")];
const usage = tokens => tokens === undefined ? {} : { inputTokens: tokens - 1, outputTokens: 1 };

async function run(team, plan, cost = () => 10, project) {
  const calls = [], snapshots = [];
  let running = 0, peak = 0;
  await executeTeam(team, {
    ownerId: "adaptive", directory: "test", context: "", signal: new AbortController().signal,
    ...(project && { workspaceId: "project", resolveProject: () => project }),
    catalog: async () => [lead], preview() {}, save: snapshot => snapshots.push(snapshot),
    async run(turn) {
      const id = turn.nodeId.replace(/^r1-(task-)?/, "");
      calls.push({ id, prompt: turn.prompt });
      peak = Math.max(peak, ++running);
      // Keep every call open until the scheduler has admitted its siblings.
      await Promise.resolve();
      running--;
      return { text: id === "plan" ? JSON.stringify({ nodes: plan }) : id, ...usage(cost(id)) };
    },
  });
  return { team: snapshots.at(-1), calls, snapshots, peak, order: calls.map(c => c.id) };
}

test("token pressure limits simultaneous work and resumes without replaying completed tasks", async () => {
  const result = await run(automatic({ budget: { tokens: 20 } }), fork);
  assert.equal(result.peak, 1);
  assert.deepEqual(result.order, ["plan", "a"]);
  assert.equal(result.team.budgetStop, "tokens");
  assert.equal(result.team.spent.tokens, 20);
  const running = result.snapshots.find(t => t.steps.some(s => s.title === "a" && s.status === "running"));
  assert.match(running.steps.find(s => s.title === "b").waitReason, /剩余 10 token.*并发降至 1/);
  assert.ok(result.team.steps.every(s => !s.waitReason));
  const raised = updateTeam(result.team, { action: "budget", budget: { tokens: 100 } });
  const resumed = await run(updateTeam(raised, { action: "resume" }));
  assert.deepEqual(resumed.order, ["b", "c"]);
  assert.equal(resumed.peak, 2);
  assert.equal(resumed.team.phase, "accepted");
});

test("strict plans take one usage sample before widening, without exceeding the configured ceiling", async () => {
  const nodes = [...fork, inspect("d")];
  const result = await run(strict(nodes, { budget: { tokens: 100 }, parallelism: 2 }));
  assert.equal(result.team.phase, "accepted");
  assert.equal(result.peak, 2);
  assert.deepEqual(result.order, ["a", "b", "c", "d"]);
  assert.match(result.snapshots[0].steps.find(s => s.title === "b").waitReason, /暂无.*用量估计/);
  const unknown = await run(strict(nodes, { budget: { tokens: 100 } }), null, () => undefined);
  assert.equal(unknown.peak, 1);
  assert.equal(unknown.team.spent.unknown, 4);
  assert.equal(unknown.team.spent.tokens, 0);
  assert.equal(unknown.team.phase, "accepted");
  const unlimited = await run(strict(nodes), null, () => undefined);
  assert.equal(unlimited.peak, 3);
});

test("the adaptive cap also applies before dispatching an isolated write wave", async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-adaptive-writes-")));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const nodes = fork.map(n => ({ ...n, kind: "write", write_scope: [n.id + ".txt"] }));
  const result = await run(automatic({ parallelWrites: true, budget: { tokens: 30 } }), nodes, undefined, root);
  assert.equal(result.team.budgetStop, "tokens", result.team.error);
  assert.deepEqual(result.order.slice(1).sort(), ["a", "b"]);
  const started = result.snapshots.find(s => s.steps.some(n => n.kind === "write" && n.status === "running"));
  assert.match(started.steps.find(s => s.title === "c").waitReason, /剩余 20 token.*并发降至 2/);
  const writers = result.team.steps.filter(n => n.kind === "write" && n.status === "completed");
  assert.equal(writers.length, 2);
  assert.ok(writers.every(n => n.isolated));
});

test("automatic readers prefer the longest mandatory chain without rewriting the graph or strict order", async () => {
  const nodes = [...fork, inspect("next", ["c"]), inspect("last", ["next"])];
  const result = await run(automatic({ parallelism: 2 }), nodes);
  assert.deepEqual(result.order.slice(0, 3), ["plan", "c", "a"]);
  assert.equal(result.peak, 2);
  assert.deepEqual(result.team.steps.slice(1).map(s => s.title), nodes.map(s => s.id));
  assert.equal(result.team.phase, "accepted");
  const fixed = await run(strict(nodes, { parallelism: 2 }));
  assert.deepEqual(fixed.order.slice(0, 2), ["a", "b"]);
  const manual = await run(createTeam("核对项目", lead, {
    orchestration: "dag", agents: [lead], writer: lead, auto: false, confirmPlan: false, parallelism: 2,
  }), nodes);
  assert.deepEqual(manual.order.slice(0, 3), ["plan", "a", "b"]);
});

test("a long dependency chain cannot jump a human gate and call hints count the planning call", async () => {
  const nodes = [inspect("a"), { ...inspect("gate"), review_after: true }, inspect("c"), inspect("d", ["c"])];
  const result = await run(automatic({ reviewPolicy: "key", parallelism: 1, budget: { calls: 8 } }), nodes);
  assert.match(result.calls[0].prompt, /剩余 7 次模型调用/);
  assert.deepEqual(result.order, ["plan", "a", "gate"]);
  assert.equal(result.team.phase, "awaiting_review");
  const waiting = result.snapshots.find(t => t.steps.some(s => s.title === "gate" && s.status === "running"));
  assert.match(waiting.steps.find(s => s.title === "c").waitReason, /「gate」通过人工审核/);
  const continued = await run(updateTeam(result.team, { action: "approve_step", node_id: result.team.reviewId }));
  assert.deepEqual(continued.order, ["c", "d"]);
  assert.equal(continued.team.phase, "accepted");
});
