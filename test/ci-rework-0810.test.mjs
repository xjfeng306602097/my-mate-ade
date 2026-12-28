import assert from "node:assert/strict";
import test from "node:test";
import { analyzeCiFailure, updateTeam } from "../dist/dag/team.js";
import { pullRequest } from "../dist/git-pr.js";

const sha = "c".repeat(40);
const input = raw_log => ({ check_name: "unit", check_sha: sha, head_sha: sha, raw_log });
const ids = nodes => nodes.map(n => n.id);
const writer = (id, path) => ({
  id, title: id, kind: "write", provider: "codex", round: 1, status: "completed",
  summary: "done", instruction: "Update " + path, depends_on: [], attempts: [], write_scope: [path],
  changes: { source: "workspace", entries: [{path, status: "M", added: 1, removed: 0}] },
});
const graph = (...steps) => ({
  steps, round: 1, orchestration: "dag", phase: "ready", criteria: [], versions: [],
});

test("CI gives a changed path precedence over prose and other writers' scopes", () => {
  const a = writer("A", "a.ts"), b = writer("B", "src/b.ts");
  a.instruction = "Do not change src/b.ts";
  a.summary = "Verified src/b.ts";
  a.write_scope.push("src/b.ts");
  const team = graph(a, b);
  const responsible = raw => ids(analyzeCiFailure(team, input(raw)).responsible_nodes);
  assert.deepEqual(responsible("PASS a.ts:1\nFAIL src/b.ts:7"), ["B"]);
  delete a.changes;
  assert.deepEqual(responsible("src\\b.ts(7,3): error TS1234"), ["B"]);
  assert.deepEqual(responsible("::error file=src/b.ts,line=7::missing field"), ["B"]);
  assert.deepEqual(responsible("FAIL a.ts:1"), ["A"]); // No receipt, one explicit scope.
  a.write_scope = ["a.ts"];
  b.changes.unmerged = true;
  assert.deepEqual(responsible("FAIL src/b.ts:7"), []);
});

test("CI skips passing results, unrelated paths and ambiguous basenames", () => {
  const team = graph(writer("A", "src/index.ts"), writer("B", "test/index.ts"));
  for (const raw of [
    "PASS src/index.ts:1\n✓ test/index.ts:2\nError: runner stopped",
    "FAIL index.ts:2", "Compiling src/index.ts", "FAIL other/index.ts:1",
  ]) {
    assert.equal(analyzeCiFailure(team, input(raw)).can_rework, false, raw);
  }
  assert.equal(analyzeCiFailure(graph(writer("A", "a.ts")), input("PASS a.ts:1")).can_rework, false);
  assert.equal(analyzeCiFailure(graph(writer("A", "a.ts")), input("FAIL b.ts:1")).can_rework, false);
  const log = "PASS src/index.ts:1\nFAIL test/index.ts:3\n";
  // A blind tail slice would remove exactly "PASS " from the first line.
  const raw = log.padEnd(3605, "x");
  assert.deepEqual(ids(analyzeCiFailure(team, input(raw)).responsible_nodes), ["B"]);
});

test("CI retains the original redacted failure through GitHub fetch, preview and actual rework", async () => {
  const failure = "FAIL b.ts:7 expected true";
  const raw = "compile\n".repeat(800) + "\x1b[31m" + failure + "\x1b[0m password=private-value\n" +
    "teardown\n".repeat(4000) + "PASS a.ts:1\n";
  const host = { gh: async args => {
    if (args[0] === "pr") return JSON.stringify({ number: 7, headRefOid: sha, statusCheckRollup: [{
      name: "unit", conclusion: "FAILURE", detailsUrl: "https://github.com/org/repo/actions/runs/123",
    }] });
    assert.equal(args[0], "run");
    if (args.includes("--log-failed")) return raw;
    return JSON.stringify({ databaseId: 123, headSha: sha, status: "completed", attempt: 1, conclusion: "failure" });
  }};
  const result = await pullRequest(host, {
    operation: "prCiLog", number: 7, sha, check_name: "unit", run_id: "123",
  }, "org/repo", "feature", sha);
  assert.ok(result.truncated && result.log.length <= 24000);
  assert.ok(result.log.includes(failure));
  assert.doesNotMatch(result.log, /private-value|\x1b/);
  const team = graph(writer("A", "a.ts"), writer("B", "b.ts"),
    { ...writer("C", "c.ts"), depends_on: ["B"] });
  const fields = input(result.log);
  const analysis = analyzeCiFailure(team, fields);
  assert.deepEqual(analysis.matched_files, ["b.ts"]);
  assert.deepEqual(ids(analysis.responsible_nodes), ["B"]);
  assert.deepEqual(ids(analysis.rework_scope), ["B", "C"]);
  assert.deepEqual(ids(analysis.preserved_nodes), ["A"]);
  const next = updateTeam(team, { action: "ci_rework", node_ids: ["B"], ...fields });
  assert.deepEqual(ids(next.steps.filter(s => s.status === "pending")), ["B", "C"]);
  assert.ok(analysis.sanitized_log.includes(failure));
  assert.ok(next.steps[1].messages.at(-1).text.endsWith(analysis.sanitized_log));
});

test("CI confirmation is an exact set guard, including when the log identifies multiple writers", () => {
  const team = graph(writer("A", "a.ts"), writer("B", "b.ts"), writer("C", "c.ts"));
  const execute = node_ids => updateTeam(team, {
    action: "ci_rework", ...input("FAIL a.ts:7\nFAIL b.ts:3"), node_ids,
  });
  for (const ids of [null, "A", [], ["A"], ["A", "A"], ["A", "C"], ["A", "B", "C"]]) {
    assert.throws(() => execute(ids), { status: 409 });
  }
  assert.equal(team.ciRetries, undefined);
  const next = execute(["B", "A"]);
  assert.deepEqual(ids(next.steps.filter(s => s.status === "pending")), ["A", "B"]);
  assert.equal(next.ciRetries, 1);
});
