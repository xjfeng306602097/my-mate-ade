import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createTeam, executeTeam } from "../dist/dag/team.js";
import { extractPlaybookFromTeam, PlaybookStore, validatePlaybook } from "../dist/playbooks.js";
import { playbookFile, strictBlueprint } from "../web/team-state.js";
import { id, options, result, task } from "./fixtures/controlled-team.mjs";

const make = (nodes, criteria) => createTeam("严格执行", { provider: "codex" }, {
  ...options(nodes), blueprint: { nodes, criteria }, independentReview: true,
});
const book = (nodes, acceptance_criteria) => ({ id: "round-trip", name: "复用测试", nodes, acceptance_criteria });
const text = size => "文".repeat(size - 5) + "-END-";

test("planner criterion bindings survive a passed review, export and strict import", async () => {
  const role = { provider: "codex" };
  const nodes = [task("source"), task("out", ["source"])];
  const criteria = [{ id: "c2", title: "输入", node_id: "source" }, { id: "x", title: "输出", node_id: id("out") }];
  const team = createTeam("自动规划", role, {
    orchestration: "dag", agents: [role], writer: role, reviewer: role,
    independentReview: true, auto: false, confirmPlan: false,
  });
  let done;
  await executeTeam(team, {
    ownerId: "test", directory: "temp", context: "", signal: new AbortController().signal, preview() {},
    save: value => { done = value; },
    run: async turn => result(turn.nodeId === "r1-plan" ? { nodes, criteria } : turn.nodeId === "r1-review" ?
      { checks: criteria.map(c => ({ id: c.id, status: "passed", evidence: "已核对" })) } : "ok"),
  });
  assert.equal(done.phase, "ready", done.error);
  const blueprint = strictBlueprint(extractPlaybookFromTeam({ team: done }, { id: "round-trip" }));
  assert.deepEqual(blueprint.criteria, criteria.map((c, i) => ({ ...c, node_id: nodes[i].id })));
});

test("playbook validation still rejects secret-shaped raw criterion text before sanitization", () => {
  const title = "sk-" + "a".repeat(24);
  assert.throws(() => validatePlaybook(book([task("source")], [{ title }])), { status: 400 });
});

test("the maximum-size instruction, criterion and valid IDs survive export, disk, import and actual dispatch", async t => {
  const folder = mkdtempSync(join(tmpdir(), "ade-blueprint-"));
  t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
  const nodes = [task("x", [], { name: text(100), instruction: text(4000) }), task("second", ["x"], {
    when: { node_id: "x", outcome: "completed" }, instruction: text(2001),
  })];
  const criteria = ["c2", "x", "k".repeat(64), "_"].map((value, n) => ({
    id: value, title: text(300), node_id: n % 2 ? "second" : "x",
  }));
  const team = make(nodes, criteria);
  team.phase = "accepted";
  for (const step of team.steps) step.status = "completed";
  const file = playbookFile(extractPlaybookFromTeam({ team }, { id: "round-trip" }));
  new PlaybookStore(folder).save(JSON.parse(JSON.stringify(file)));
  const loaded = new PlaybookStore(folder).list().find(pb => pb.id === file.id);
  const blueprint = strictBlueprint(loaded);
  assert.deepEqual(blueprint.nodes.map(n => n.instruction), nodes.map(n => n.instruction));
  assert.equal(blueprint.nodes[0].title, nodes[0].name);
  assert.deepEqual(blueprint.criteria, criteria.map(c => ({
    ...c, node_id: c.node_id === "x" ? blueprint.nodes[0].id : c.node_id,
  })));
  const calls = [];
  let done;
  await executeTeam(make(blueprint.nodes, blueprint.criteria), {
    ownerId: "test", directory: "temp", context: "", preview() {}, signal: new AbortController().signal,
    save: team => { done = team; },
    run: async turn => {
      calls.push(turn);
      return result(turn.nodeId === "r1-review" ? {
        checks: criteria.map(c => ({ id: c.id, status: "passed", evidence: "已核对" })),
      } : "ok");
    },
  });
  assert.equal(done.phase, "ready", done.error);
  assert.equal(calls[0].nodeId, id(blueprint.nodes[0].id));
  assert.ok(calls[0].prompt.includes(nodes[0].instruction));
  assert.ok(calls[1].prompt.includes(nodes[1].instruction));
  assert.deepEqual(JSON.parse(calls[2].prompt.split("\n").at(-1)).criteria, criteria.map(({ id, title }) => ({ id, title })));
});

test("missing, reserved and duplicate criterion IDs cannot steal a valid ID later in the list", () => {
  const criteria = [undefined, "c1", "c2", "c2", "host-test", "x", "c4"].map((id, i) => ({ id, title: String(i) }));
  const nodes = [task("check")];
  const validated = validatePlaybook(book(nodes, criteria));
  const ids = validated.acceptance_criteria.map(c => c.id);
  assert.equal(new Set(ids).size, criteria.length);
  assert.equal(ids.includes("host-test"), false);
  assert.deepEqual([ids[1], ids[2], ids[5], ids[6]], ["c1", "c2", "x", "c4"]);
  assert.deepEqual(make(nodes, criteria).criteria.map(c => c.id), ids);
});

test("over-limit playbooks fail explicitly at import and strict execution instead of losing requirements", () => {
  for (const [nodes, criteria] of [
    [[task("work", [], { instruction: text(4001) })], []],
    [[task("work")], [{ id: "c", title: text(301) }]],
    [[task("work")], Array.from({ length: 25 }, (_, i) => ({ title: String(i) }))],
  ]) {
    assert.throws(() => validatePlaybook(book(nodes, criteria)), { status: 400 });
    assert.throws(() => make(nodes, criteria), { status: 400 });
  }
});

test("a valid 24-node Chinese playbook remains discoverable after saving", t => {
  const folder = mkdtempSync(join(tmpdir(), "ade-blueprint-large-"));
  t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
  const nodes = Array.from({ length: 24 }, (_, i) => task("node" + i, [], { instruction: text(4000) }));
  const stored = new PlaybookStore(folder).save(book(nodes, []));
  const loaded = new PlaybookStore(folder).list().find(pb => pb.id === stored.id);
  assert.deepEqual(loaded?.nodes.map(n => n.instruction), nodes.map(n => n.instruction));
});
