import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createCore } from "../dist/core.js";
import { analyzeCiFailure, updateTeam } from "../dist/dag/team.js";

const input = raw_log => ({check_name: "typecheck", check_sha: "abc", head_sha: "abc", raw_log});
const team = (a, b) => ({
  orchestration: "dag", round: 1, phase: "ready", criteria: [], versions: [],
  steps: [a, b].map((path, i) => ({
    id: i ? "B" : "A", title: path, kind: "write", provider: "codex", round: 1, status: "completed",
    instruction: "edit", summary: "done", depends_on: [], attempts: [], write_scope: [path],
    changes: {source: "workspace", entries: [{path, status: "M", added: 1, removed: 0}]},
  })),
});

test("CI assigns the complete location and delivers the original diagnostic, including Unicode and spaces", () => {
  for (const [file, error] of [
    ["src/checkout page.ts", "src/checkout page.ts(1,7): error TS2322: Type mismatch"],
    ["src/支付.ts", "src/支付.ts(1,7): error TS2322: wrong type in page.ts"],
    ["error page.ts", "error page.ts(1,7): error TS2322: type mismatch"],
    ["at page.ts", "at page.ts(1,7): error TS2322: type mismatch"],
    ["[project]/支付.ts", "[project]/支付.ts:1:7 - error TS2322: type mismatch"],
    ["src/支付 page.ts", "job\tcheck\t2026-12-15T10:20:30.000Z src\\支付 page.ts:7:3: error bad type"],
    ["目录/订单 页.tsx", "FAIL \"目录/订单 页.tsx\":7 expected true"],
    ["src/订单,详情.ts", "::error file=src/订单%2C详情.ts,line=3,col=5::type mismatch"],
  ]) {
    const graph = team("page.ts", file);
    const log = input("step\n".repeat(700) + error + "\n" + "teardown\n".repeat(1000));
    const preview = analyzeCiFailure(graph, log);
    assert.deepEqual(preview.matched_files, [file], error);
    assert.deepEqual(preview.responsible_nodes.map(n => n.id), ["B"]);
    assert.equal(preview.responsible_nodes[0].source, "change");
    const next = updateTeam(graph, {action: "ci_rework", ...log, node_ids: ["B"]});
    assert.deepEqual(next.steps.map(n => n.status), ["completed", "pending"]);
    assert.ok(next.steps[1].messages.at(-1).text.includes(error));
  }
});

test("warnings and successful checks never assign work, even with a location and error in the message", () => {
  const graph = team("src/a.ts", "src/b.ts");
  const noise = [
    "src/a.ts:3:1 warning unused variable", "src/a.ts(2,4): warning TS1234: error recovery",
    "::warning file=src/a.ts,line=2::Error handling", "PASS src/a.ts:1", "src/a.ts:1:2: note: previous declaration",
    "WARN src/a.ts:4", "src/a.ts:3:1 警告 未使用", "✓ src/a.ts:3",
  ].join("\n");
  assert.equal(analyzeCiFailure(graph, input(noise)).can_rework, false);
  const failure = "src/b.ts:7:1 error type mismatch";
  const fields = input(noise + "\n" + failure + "\n    at caller (src/a.ts:3:1)");
  assert.deepEqual(analyzeCiFailure(graph, fields).matched_files, ["src/b.ts"]);
  const next = updateTeam(graph, {action: "ci_rework", ...fields});
  assert.deepEqual(next.steps.map(s => s.status), ["completed", "pending"]);
  assert.ok(next.steps[1].messages.at(-1).text.includes(failure));
});

test("ambiguous paths require actual candidates, even when other diagnostics match", () => {
  const graph = team("src/page.ts", "test/page.ts");
  const fields = input("FAIL page.ts:7\nFAIL test/page.ts:12");
  const preview = analyzeCiFailure(graph, fields);
  assert.equal(preview.can_rework, false);
  assert.deepEqual(preview.ambiguous_files, [{file: "page.ts", paths: ["src/page.ts", "test/page.ts"]}]);
  assert.equal(preview.sanitized_log, fields.raw_log);
  const choice = {file: "page.ts", path: "test/page.ts"};
  for (const path_choices of [undefined, null, [null], [choice, choice], [{...choice, file: "src/page.ts"}],
    [{...choice, path: "other/page.ts"}]]) {
    assert.throws(() => updateTeam(graph, {action: "ci_rework", ...fields, path_choices}), {status: 409});
  }
  const chosen = {...fields, path_choices: [choice]};
  assert.deepEqual(analyzeCiFailure(graph, chosen).responsible_nodes.map(n => n.id), ["B"]);
  assert.equal(analyzeCiFailure(team("other.ts", "test/page.ts"), chosen).can_rework, false);
  assert.throws(() => updateTeam(graph, {action: "ci_rework", ...chosen, node_ids: ["A"]}), {status: 409});
});

test("CI RPC keeps the original failure and the confirmed full path in the selected worker's prompt", async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-ci-choice-")));
  const project = join(root, "project"), calls = [];
  const paths = ["src/page.ts", "test/page.ts"];
  for (const path of paths) {
    mkdirSync(join(project, path, ".."), {recursive: true});
    writeFileSync(join(project, path), "original\n");
  }
  const core = createCore(join(root, "data"), async turn => {
    const threadId = turn.threadId || randomUUID();
    turn.onEvent({kind: "thread", text: threadId});
    let text;
    if (turn.nodeId.endsWith("-plan")) {
      text = JSON.stringify({
        criteria: [{id: "c1", title: "测试通过"}],
        nodes: paths.map((path, i) => ({
          id: i ? "two" : "one", name: path, kind: "write", depends_on: [], agent: i ? "claude" : "codex",
          write_scope: [path], instruction: "更新 " + path,
        })),
      });
    } else if (turn.responseFormat === "json") {
      text = JSON.stringify({summary: "ok", checks: [{id: "c1", status: "passed", evidence: "verified"}]});
    } else {
      calls.push(turn);
      const path = paths[turn.nodeId.endsWith("-two") ? 1 : 0];
      writeFileSync(join(turn.workspacePath, path), "run " + calls.length + "\n");
      text = "done";
    }
    return {threadId, text, inputTokens: 1, outputTokens: 1};
  }, async () => [{id: "codex", available: true}, {id: "claude", available: true}], async () => ({models: [], source: "none"}));
  t.after(() => {
    core.stop();
    rmSync(root, {recursive: true, force: true, maxRetries: 3});
  });
  await core.scan();
  const {session} = await core.dispatch("session.create", {
    request_id: randomUUID(), provider: "codex", workspace_id: core.workspaces.add(project).id, prompt: "修改两页",
    team: {orchestration: "dag", auto: false, reviewPolicy: "auto", independentReview: true, agents: [{provider: "codex"}, {provider: "claude"}],
      writer: {provider: "codex"}, reviewer: {provider: "claude"}},
  });
  const id = session.session_id;
  async function waitFor(phase) {
    const until = Date.now() + 15000;
    while (Date.now() < until) {
      const {session: current} = await core.dispatch("session.get", {id});
      if (current.team.phase === phase) return current.revision;
      assert.notEqual(current.team.phase, "failed", current.team.error);
      await delay(20);
    }
    assert.fail("Timed out waiting for " + phase);
  }
  const command = (operation, fields) => core.dispatch("session.command", {
    id, action: "team", operation, request_id: randomUUID(), ...fields,
  });
  await command("dispatch", {revision: await waitFor("planned")});
  await waitFor("ready");
  const log = input("FAIL page.ts:7 expected true");
  const first = await command("ci_analyze", log);
  assert.equal(first.analysis.can_rework, false);
  assert.deepEqual(first.analysis.ambiguous_files, [{file: "page.ts", paths}]);
  const fields = {...log, path_choices: [{file: "page.ts", path: paths[1]}]};
  const {analysis, revision} = await command("ci_analyze", fields);
  assert.equal(analysis.can_rework, true);
  assert.equal(analysis.sanitized_log, log.raw_log);
  const node_ids = analysis.responsible_nodes.map(n => n.id);
  assert.deepEqual(node_ids, ["r1-task-two"]);
  const request_id = randomUUID();
  await command("ci_rework", {...fields, revision, node_ids, request_id});
  await waitFor("ready");
  assert.equal(calls.length, 3);
  assert.equal(calls.at(-1).nodeId, "r1-task-two");
  assert.ok(calls.at(-1).prompt.includes(log.raw_log));
  assert.ok(calls.at(-1).prompt.includes(paths[1]));
  await assert.rejects(command("ci_rework", {...fields, revision, node_ids, request_id,
    path_choices: [{file: "page.ts", path: paths[0]}]}), {status: 409});
});
