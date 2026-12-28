import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setImmediate as settle } from "node:timers/promises";
import { Workflows } from "../dist/dag/index.js";

async function setup(t, parallel = false) {
  const root = mkdtempSync(join(tmpdir(), "ade-dag-history-"));
  const nodes = (parallel ? ["code", "review", "merge"] : ["code"]).map((id) => ({
    id, name: id, instruction: "Run", model: "sample", agent: id === "review" ? "claude" : "antigravity",
    depends_on: id === "merge" ? ["code", "review"] : [],
  }));
  const calls = [];
  const run = async (turn) => {
    if (!turn.nodeId) return { text: JSON.stringify({ nodes }) };
    const { promise, resolve, reject } = Promise.withResolvers();
    calls.push({
      ...turn, reject,
      tool: (toolCall, tool) => turn.onEvent({ kind: "activity", text: "PRIVATE", toolCall, tool }),
      finish: (text) => resolve({ threadId: "PRIVATE-ID", text, inputTokens: 20, outputTokens: 3 }),
    });
    return promise;
  };
  const service = new Workflows(root, run);
  t.after(() => {
    service.stop();
    rmSync(root, { recursive: true, force: true });
  });
  const { id } = service.create({
    goal: "test", provider: "codex", request_id: randomUUID(), workspace_id: randomUUID(),
  }).workflow;
  await settle();
  const get = () => service.get(id).workflow;
  const act = (action) => service.command(id, { action, request_id: randomUUID(), revision: get().revision }).workflow;
  const file = join(root, "workflows", id + ".json");
  const saved = () => readFileSync(file, "utf8");
  const reload = () => new Workflows(root, run).get(id).workflow;
  act("confirm");
  return { service, get, act, calls, saved, file, reload };
}

test("parallel attempts retain permission times and safe tool summaries without changing scheduling revisions", async (t) => {
  const { service, calls, get, act, saved, reload } = await setup(t, true);
  const [a, b] = calls;
  const { revision } = get();
  a.onEvent({ kind: "thread", text: "PRIVATE-ID" });
  a.onEvent({ kind: "activity", text: "PRIVATE" });
  a.onEvent({ kind: "text", text: "PRIVATE draft" });
  a.tool(2, { kind: "execute", status: "pending", program: "git", rawInput: "PRIVATE" });
  a.tool(1, { kind: "read", status: "running", program: "PRIVATE", rawOutput: "PRIVATE" });
  b.tool(2, { kind: "write", status: "denied", permission: "denied" });
  assert.equal(get().revision, revision);
  assert.equal(get().nodes[0].attempts[0].tools[0].tool.status, "pending");
  assert.equal(get().nodes[1].attempts[0].provider, "claude");
  assert.equal(get().nodes[2].attempts, undefined);
  assert.doesNotMatch(JSON.stringify(service.list()), /attempts|tool_times/);
  act("pause");
  b.finish("reviewed");
  await settle();
  a.tool(2, { kind: "execute", status: "running", permission: "approved" });
  a.tool(2, { kind: "execute", status: "completed", exitCode: 0, outputBytes: 8 });
  assert.match(saved(), /"permission":"approved"/);
  a.finish("coded");
  await settle();
  assert.equal(get().status, "paused");
  const attempt = get().nodes[0].attempts[0];
  assert.equal(attempt.status, "completed");
  assert.equal(attempt.provider, "antigravity");
  assert.equal(attempt.model, "sample");
  assert.deepEqual(attempt.usage, { input: 20, output: 3 });
  assert.ok(attempt.bound_at && attempt.first_response_at && attempt.finished_at && attempt.duration_ms >= 0);
  assert.deepEqual(attempt.tools.map((e) => e.sequence), [1, 2]);
  assert.deepEqual(attempt.tools[0].tool, {
    kind: "execute", status: "completed", program: "git", permission: "approved", exitCode: 0, outputBytes: 8,
  });
  assert.ok(attempt.tools[0].tool_times.requested_at && attempt.tools[0].tool_times.decided_at &&
    attempt.tools[0].tool_times.finished_at);
  assert.equal(attempt.tools[1].tool.status, "unknown");
  attempt.tools[0].tool.status = "cancelled";
  assert.equal(get().nodes[0].attempts[0].tools[0].tool.status, "completed");
  act("resume");
  assert.doesNotMatch(calls[2].prompt, /PRIVATE|approved|outputBytes|attempts|git/);
  calls[2].finish("done");
  await settle();
  assert.doesNotMatch(saved(), /PRIVATE|toolCall/);
  assert.deepEqual(reload(), get());
  assert.equal([...service.usage()].filter((e) => e.source === "node").length, 3);
});

test("retry keeps the last five independent attempts, bounds tool slots and ignores stale events", async (t) => {
  const { calls, get, act, saved } = await setup(t);
  for (let i = 0; i < 6; i++) {
    calls[i].tool(1, { kind: "edit", status: "running" });
    calls[i].reject(Error("PRIVATE"));
    await settle();
    assert.equal(get().nodes[0].attempts.at(-1).reason, "error");
    act("retry");
    calls[i].tool(1, { kind: "edit", status: "completed" });
  }
  const last = calls.at(-1);
  for (let n = 0; n < 120; n++) last.tool(n, { kind: "read", status: "running" });
  last.tool(0, { kind: "read", status: "completed" });
  last.finish("success");
  await settle();
  const history = get().nodes[0].attempts;
  assert.deepEqual(history.map((run) => run.attempt), [3, 4, 5, 6, 7]);
  assert.ok(history.slice(0, 4).every((run) => run.status === "failed" && run.tools[0].tool.status === "unknown"));
  assert.equal(history.at(-1).tools.length, 100);
  assert.equal(history.at(-1).tools_truncated, true);
  assert.equal(history.at(-1).tools[0].tool.status, "completed");
  assert.doesNotMatch(saved(), /PRIVATE/);
});

test("cancel, controlled shutdown and crash recovery distinguish observed times from unknown ones", async (t) => {
  for (const reason of ["cancel", "shutdown", "restart"]) {
    const { calls, service, act, get, reload } = await setup(t);
    calls[0].tool(1, { kind: "execute", status: "pending" });
    if (reason === "cancel") act("cancel");
    if (reason === "shutdown") service.stop();
    const record = reason === "restart" ? reload() : get();
    const attempt = record.nodes[0].attempts[0];
    assert.equal(attempt.reason, reason);
    assert.equal(attempt.status, reason === "cancel" ? "cancelled" : "interrupted");
    assert.equal(attempt.tools[0].tool.status, "unknown");
    assert.equal(Boolean(attempt.recovered_at), reason === "restart");
    assert.equal(Boolean(attempt.finished_at), reason !== "restart");
    assert.equal(calls.length, 1);
    if (reason !== "restart") {
      calls[0].finish("ignored");
      await settle();
      assert.deepEqual(reload(), record);
    }
  }
});

test("workflow files without attempts retain the old execution result", async (t) => {
  const { calls, file, saved, reload } = await setup(t);
  calls[0].finish("legacy result");
  await settle();
  const state = JSON.parse(saved());
  delete state.nodes[0].attempts;
  writeFileSync(file, JSON.stringify(state));
  const old = reload();
  assert.equal(old.nodes[0].summary, "legacy result");
  assert.equal(old.nodes[0].attempts, undefined);
});
