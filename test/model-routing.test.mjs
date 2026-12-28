import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { Sessions } from "../dist/agents/index.js";
import { Workflows } from "../dist/dag/index.js";

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), "ade-models-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const first = { provider: "codex", prompt: "初稿", request_id: "first", model: "model-a" };
const plan = {
  request_id: "create",
  goal: "审阅方案",
  provider: "codex",
  model: "planner-model",
};
const nodes = [
  { id: "design", name: "设计", instruction: "给出设计", depends_on: [], agent: "codex", model: "model-a" },
  { id: "risk", name: "风险", instruction: "发现风险", depends_on: [], agent: "claude", model: "sonnet" },
  {
    id: "end",
    name: "整合",
    instruction: "综合输出",
    depends_on: ["design", "risk"],
    agent: "codex",
    model: "model-b",
  },
];
const reply = (threadId = randomUUID()) => ({ threadId, text: "结果", inputTokens: 1, outputTokens: 1 });

test("a model change keeps the native thread, labels each exchange and survives restart", async (t) => {
  const dir = workspace(t);
  const calls = [];
  const run = async (input) => {
    calls.push(input);
    input.onEvent({ kind: "text", text: "结果" });
    return reply(input.threadId ?? "native");
  };
  let sessions = new Sessions(dir, run);
  const { session_id: id } = sessions.create(first).session;
  const get = () => sessions.get(id).session;
  const send = (request_id, model) => ({
    action: "send",
    prompt: "下一步",
    request_id,
    revision: get().revision,
    ...(model === undefined ? {} : { model }),
  });
  await tick();
  assert.equal(sessions.list().items[0].model, first.model);
  assert.throws(() => sessions.create({ ...first, model: "model-b" }), { status: 409 });
  const unchanged = send("same");
  sessions.command(id, unchanged);
  await tick();
  const changed = send("switch", "model-b");
  sessions.command(id, changed);
  await tick();
  sessions = new Sessions(dir, run);
  assert.equal(get().model, "model-b");
  assert.equal(sessions.command(id, unchanged).session.model, "model-b");
  assert.throws(() => sessions.command(id, { ...changed, model: "model-a" }), { status: 409 });
  sessions.command(id, { action: "review", revision: get().revision, request_id: "review" });
  await tick();
  assert.equal(get().events.find((event) => event.review).model, "model-b");
  const reset = send("reset", "");
  sessions.command(id, reset);
  await tick();
  assert.equal(get().model, undefined);
  assert.throws(() => sessions.command(id, { ...reset, model: undefined }), { status: 409 });
  assert.deepEqual(
    calls.map(({ threadId, model }) => [threadId, model]),
    [
      [null, "model-a"],
      ["native", "model-a"],
      ["native", "model-b"],
      [null, "model-b"],
      ["native", undefined],
    ]
  );
  for (const kind of ["user", "assistant"]) {
    assert.deepEqual(
      get()
        .events.filter((event) => event.kind === kind)
        .map((event) => event.model),
      ["model-a", "model-a", "model-b", undefined]
    );
  }
});

test("each DAG node and its retry use the model stored when creating the plan", async (t) => {
  const dir = workspace(t);
  const calls = [];
  const run = async ({ provider, model }) => {
    calls.push([provider, model]);
    if (calls.length === 1) return { ...reply(), text: JSON.stringify({ nodes }) };
    if (calls.length === 2) throw new Error("retry");
    return reply();
  };
  let service = new Workflows(dir, run);
  const { id } = service.create(plan).workflow;
  await tick();
  const item = service.get(id).workflow;
  assert.deepEqual(
    item.nodes.map((node) => node.model),
    ["model-a", "sonnet", "model-b"]
  );
  assert.equal(calls.length, 1);
  assert.throws(() => service.create({ ...plan, model: "different" }), {
    status: 409,
  });
  service.command(id, { action: "confirm", revision: item.revision, request_id: "confirm" });
  await tick();
  service.stop();
  service = new Workflows(dir, run);
  const failed = service.create(plan).workflow;
  assert.equal(failed.status, "failed");
  service.command(id, { action: "retry", revision: failed.revision, request_id: "retry" });
  await tick();
  assert.equal(service.get(id).workflow.status, "completed");
  assert.deepEqual(calls, [
    ["codex", "planner-model"],
    ["codex", "model-a"],
    ["claude", "sonnet"],
    ["codex", "model-a"],
    ["codex", "model-b"],
  ]);
});

test("empty selections share the default creation receipt and partial plans keep role boundaries", async (t) => {
  const dir = workspace(t);
  const calls = [];
  const run = async ({ model, prompt }) => {
    calls.push(model);
    if (prompt.includes("规划器"))
      return { ...reply(), text: JSON.stringify({ nodes: nodes.map(({ model, ...node }) => node) }) };
    return reply();
  };
  const sessions = new Sessions(dir, run);
  const original = sessions.create({ ...first, model: undefined });
  assert.deepEqual(sessions.create({ ...first, model: "" }), original);
  await tick();
  const service = new Workflows(dir, run);
  const initial = service.create({ ...plan, model: undefined });
  assert.deepEqual(service.create({ ...plan, model: "" }), initial);
  const partial = service.create({ ...plan, request_id: "partial" });
  await tick();
  const { id, revision, nodes: prepared } = service.get(partial.workflow.id).workflow;
  assert.deepEqual(
    prepared.map((n) => n.model),
    ["planner-model", undefined, "planner-model"]
  );
  service.command(id, { action: "confirm", revision, request_id: "confirm" });
  await tick();
  assert.deepEqual(calls, [
    undefined,
    undefined,
    "planner-model",
    "planner-model",
    undefined,
    "planner-model",
  ]);
});

test("invalid model input is rejected before changing session or workflow state", async (t) => {
  const dir = workspace(t);
  let calls = 0;
  const run = async () => {
    calls++;
    return reply();
  };
  const sessions = new Sessions(dir, run);
  const service = new Workflows(dir, run);
  for (const model of ["--flag", "id\nother", 4, [], "sk-abcdefgh12345"]) {
    assert.throws(() => sessions.create({ ...first, model }), { status: 400 });
    assert.throws(() => service.create({ ...plan, model }), { status: 400 });
  }
  assert.equal(calls, 0);
  assert.deepEqual(service.list().items, []);
  const { session_id: id } = sessions.create(first).session;
  await tick();
  const before = sessions.get(id).session;
  const send = { action: "send", prompt: "继续", request_id: "send", revision: before.revision };
  assert.throws(() => sessions.command(id, { ...send, model: "--flag" }), { status: 400 });
  assert.deepEqual(sessions.get(id).session, before);
  assert.equal(calls, 1);
});
