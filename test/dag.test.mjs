import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { Workflows } from "../dist/dag/index.js";
import { execute } from "../dist/agents/native.js";

const plan = {
  request_id: "create",
  goal: "提出三项具体改进措施",
  project: "展示名称",
  provider: "codex",
};
const template = [
  { id: "roadmap", name: "项目路径", instruction: "制定改进步骤", agent: "codex", depends_on: [] },
  { id: "risks", name: "风险", instruction: "分析交付风险", agent: "claude", depends_on: [] },
  {
    id: "report",
    name: "报告",
    instruction: "整合步骤和风险",
    agent: "gemini",
    depends_on: ["roadmap", "risks"],
  },
];
const rejected = (status) => (error) => error.status === status;
function start(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ade-dag-"));
  const calls = [];
  function run(input) {
    const { promise, resolve, reject } = Promise.withResolvers();
    calls.push({
      ...input,
      fail: reject,
      finish: (text) => resolve({ text, threadId: "native", inputTokens: 1, outputTokens: 2 }),
    });
    return promise;
  }
  let service = new Workflows(dir, run);
  t.after(() => {
    service.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const { id } = service.create({ ...plan, ...options }).workflow;
  const get = () => service.get(id).workflow;
  return {
    calls,
    get,
    dir,
    get service() {
      return service;
    },
    act(action, revision = get().revision, request_id = action + revision) {
      return service.command(id, { action, revision, request_id }).workflow;
    },
    restart() {
      service.stop();
      service = new Workflows(dir, run);
    },
  };
}

async function setup(t, nodes = template, options) {
  const app = start(t, options);
  const planning = app.calls.shift();
  planning.finish(JSON.stringify({ nodes }));
  await settle();
  assert.equal(app.get().status, "review_ready");
  return app;
}

test("Codex planner parses an actual subprocess JSON stream with a preamble and an assistant proposal", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ade-dag-codex-"));
  const command = join(dir, "mock.cjs");
  writeFileSync(
    command,
    `
    const assert = require("node:assert/strict");
    const args=process.argv.slice(2);
    assert.ok(args.includes("--json"));
    assert.equal(args[args.indexOf("--model")+1],"test-planner");
    const prompt=JSON.parse(require("node:fs").readFileSync(0,"utf8").split("User message (JSON):\\n")[1]);
    assert.ok(prompt.includes("depends_on") && prompt.includes("提出三项具体改进措施"));
    const send=frame=>console.log(JSON.stringify(frame));
    const proposal = {nodes:[{id:"brief",name:"整理建议",instruction:"列出 3 项措施，并用 "+String.fromCharCode(96).repeat(3)+" 标注代码",agent:"codex",depends_on:[]}]};
    send({type:"thread.started",thread_id:require("node:crypto").randomUUID()});
    send({type:"turn.started"});
    send({type:"item.completed",item:{type:"agent_message",id:"1",text:"以下是工作流方案。"}});
    send({type:"item.completed",item:{type:"agent_message",id:"2",text:JSON.stringify(proposal)}});
    send({type:"turn.completed",usage:{input_tokens:100,output_tokens:90}});
  `
  );
  let run;
  const service = new Workflows(
    dir,
    (input) => (run = execute(input, { file: process.execPath, args: [command] }))
  );
  t.after(() => {
    service.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const { id } = service.create({ ...plan, model: "test-planner" }).workflow;
  await run;
  await settle();
  const result = service.get(id).workflow;
  assert.equal(result.status, "review_ready");
  assert.equal(result.nodes[0].name, "整理建议");
  assert.equal(result.nodes[0].model, "test-planner");
});

test("planner generates a task-specific DAG with My Mate edges, structured output and explicit confirmation", async (t) => {
  const workspace_id = "3292a16f-cef0-48be-91d6-7934b0781fa2";
  const { calls, act, get, service } = start(t, {
    available_agents: ["codex"],
    model: "model-1",
    workspace_id,
  });
  assert.equal(calls.length, 1);
  const [planner] = calls;
  assert.equal(planner.provider, "codex");
  assert.equal(planner.model, "model-1");
  assert.equal(planner.workspaceId, undefined);
  assert.ok(!planner.prompt.includes(workspace_id));
  assert.ok(planner.prompt.includes(plan.goal));
  assert.ok(planner.prompt.includes("depends_on"));
  assert.equal(get().status, "generating");
  assert.equal(get().nodes.length, 0);
  assert.throws(() => act("confirm"), rejected(409));
  assert.deepEqual(service.create({ ...plan, model: "model-1", workspace_id }).workflow, get());
  assert.equal(calls.length, 1);
  const generated = {
    draft_template: {
      nodes: template.map(({ depends_on, ...node }) => node).reverse(),
      edges: [
        { from: "roadmap", to: "report" },
        { from: "risks", to: "report" },
      ],
    },
  };
  planner.finish("以下是规划\n```json\n" + JSON.stringify(generated) + "\n```");
  await settle();
  const item = get();
  assert.equal(item.status, "review_ready");
  assert.equal(item.workspace_id, workspace_id);
  assert.equal(calls.length, 1);
  assert.deepEqual(
    item.nodes.map((n) => n.id),
    ["risks", "roadmap", "report"]
  );
  assert.ok(item.nodes.every((n) => n.agent === "codex" && n.model === "model-1"));
  act("confirm");
  assert.equal(calls.length, 3);
  assert.ok(
    calls.slice(1).every((c) => c.workspaceId === workspace_id && c.prompt.includes("已选定项目目录"))
  );
});

test("invalid generated graphs fail visibly, preserve receipts and retry without a substitute graph", async (t) => {
  const { calls, get, act, restart } = start(t);
  const [a, b] = template;
  for (const invalid of [
    "not a graph",
    { nodes: [] },
    { nodes: [a, a] },
    { nodes: [{ ...a, id: "../../other" }] },
    { nodes: [{ ...a, depends_on: ["other"] }] },
    { nodes: [a], edges: [{ from: "other", to: a.id }] },
    {
      nodes: [a, b],
      edges: [
        { from: a.id, to: b.id },
        { from: b.id, to: a.id },
      ],
    },
    { nodes: [{ ...a, depends_on: [a.id] }] },
    { nodes: [{ ...a, instruction: "a".repeat(4001) }] },
    { nodes: Array.from({ length: 25 }, (_, i) => ({ ...a, id: "node" + i })) },
  ]) {
    calls.at(-1).finish(JSON.stringify(invalid));
    await settle();
    assert.equal(get().status, "failed");
    assert.equal(get().nodes.length, 0);
    assert.ok(get().error);
    const revision = get().revision,
      count = calls.length;
    const again = act("retry");
    assert.equal(again.status, "generating");
    assert.deepEqual(act("retry", revision), again);
    assert.equal(calls.length, count + 1);
  }
  calls.at(-1).finish(JSON.stringify([a]));
  await settle();
  restart();
  assert.equal(get().status, "review_ready");
  assert.equal(get().nodes.length, 1);
  assert.equal(get().error, undefined);
});

test("aborted or interrupted planning never auto-replays or accepts late output", async (t) => {
  const { calls, act, get, restart } = start(t);
  restart();
  assert.equal(get().status, "failed");
  assert.match(get().error, /中断/);
  assert.equal(calls.length, 1);
  act("retry");
  assert.equal(calls.length, 2);
  const cancelled = act("cancel");
  assert.ok(calls.every((c) => c.signal.aborted));
  calls[0].finish(JSON.stringify(template));
  calls[1].finish(JSON.stringify(template));
  await settle();
  restart();
  assert.deepEqual(get(), cancelled);
  assert.equal(get().status, "cancelled");
});

test("edits replace the graph atomically and execution only receives direct upstream outputs", async (t) => {
  const app = await setup(t);
  const { get, act, calls, restart } = app;
  const { revision, id } = get();
  const a = { ...template[0], id: "x", name: "X", agent: "antigravity", model: "sample" };
  const b = { ...template[1], id: "y", depends_on: ["x"] };
  const c = { ...a, id: "z", depends_on: ["y"] };
  const d = { ...b, id: "end", depends_on: ["z"] };
  const edit = (nodes) =>
    app.service.command(id, { action: "edit", request_id: "edit", revision, nodes }).workflow;
  for (const nodes of [
    [],
    [a, a],
    [a, c],
    [{ ...a, agent: "unknown" }],
    [{ ...a, model: "--bad" }],
    [{ ...a, depends_on: ["y"] }, b],
    [{ ...a, name: " " }],
    [{ ...a, instruction: "" }],
    [{ ...a, id: "0" }],
  ])
    assert.throws(() => edit(nodes), rejected(400));
  assert.equal(get().revision, revision);
  const edited = edit([d, a, b, c]);
  restart();
  assert.deepEqual(edited, edit([d, a, b, c]));
  assert.throws(() => edit([a, b]), rejected(409));
  assert.deepEqual(
    get().nodes.map((n) => n.id),
    ["x", "y", "z", "end"]
  );
  assert.equal(calls.length, 0);
  act("confirm");
  assert.throws(
    () =>
      app.service.command(id, { action: "edit", request_id: "late", revision: get().revision, nodes: [a] }),
    rejected(409)
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].provider, "antigravity");
  assert.equal(calls[0].model, "sample");
  calls[0].finish("first-output");
  await settle();
  assert.match(calls[1].prompt, /first-output/);
  calls[1].finish("second-output");
  await settle();
  assert.doesNotMatch(calls[2].prompt, /first-output/);
  assert.match(calls[2].prompt, /second-output/);
  calls[2].finish("third-output");
  await settle();
  calls[3].finish("done");
  await settle();
  assert.equal(get().status, "completed");
  assert.equal(get().completed_steps, 4);
});

test("an existing v1 record can be viewed and retried without spending a planner turn", async (t) => {
  const { dir, get, act, calls, restart } = await setup(t);
  const { id } = get();
  writeFileSync(
    join(dir, "workflows", id + ".json"),
    JSON.stringify({
      version: 1,
      id,
      objective: plan.goal,
      project: plan.project,
      archived: false,
      status: "failed",
      revision: 2,
      updated_at: new Date().toISOString(),
      receipts: [],
      nodes: [
        { id: "draft", agent: "codex", model: "user-choice", summary: "已完成的方案", status: "completed" },
        { id: "critique", agent: "claude", summary: "网络异常", status: "failed" },
        { id: "synthesis", agent: "codex", summary: "", status: "queued" },
      ],
    })
  );
  restart();
  assert.equal(get().nodes[0].model, "user-choice");
  assert.deepEqual(get().nodes[2].depends_on, ["draft", "critique"]);
  assert.equal(calls.length, 0);
  act("retry");
  calls[0].finish("重试成功");
  await settle();
  assert.match(calls[1].prompt, /已完成的方案[\s\S]*重试成功/);
  calls[1].finish("综合结论");
  await settle();
  restart();
  assert.equal(get().status, "completed");
});

test("confirmation launches two independent roles and synthesis waits for both", async (t) => {
  const { calls, get, act, service } = await setup(t);
  const initial = get();
  assert.equal(initial.status, "review_ready");
  assert.deepEqual(
    initial.nodes.map((n) => n.depends_on),
    [[], [], ["roadmap", "risks"]]
  );
  assert.equal(calls.length, 0);
  assert.throws(() => act("run"), rejected(409));
  assert.throws(() => act(" confirm ", initial.revision, "noncanonical"), rejected(409));
  initial.nodes[0].agent = "claude";
  initial.nodes[2].depends_on.length = 0;
  const running = act("confirm");
  assert.deepEqual(
    running.nodes.map((n) => n.status),
    ["running", "running", "queued"]
  );
  assert.deepEqual(
    calls.map((c) => c.provider),
    ["codex", "claude"]
  );
  assert.notEqual(calls[0].prompt, calls[1].prompt);
  calls[1].finish("风险清单");
  await settle();
  assert.equal(get().completed_steps, 1);
  assert.equal(calls.length, 2);
  calls[0].finish("初稿正文");
  await settle();
  assert.equal(calls[2].provider, "gemini");
  assert.match(calls[2].prompt, /初稿正文[\s\S]*风险清单/);
  assert.equal(new Set(calls.map((c) => c.directory)).size, 3);
  for (const call of calls) {
    assert.ok(isAbsolute(call.directory) && !call.directory.includes(plan.project));
    assert.deepEqual(readdirSync(call.directory), []);
    assert.equal(call.threadId, null);
    assert.ok(call.prompt.includes(plan.goal));
  }
  calls[2].finish("综合结论");
  await settle();
  assert.equal(get().status, "completed");
  assert.equal(get().nodes[2].summary, "综合结论");
  const {
    items: [item],
  } = service.list();
  assert.equal(item.completed_steps, 3);
  assert.equal(item.total_steps, 3);
  assert.equal(item.revision, get().revision);
  assert.equal(item.project, plan.project);
  assert.ok(!("objective" in item || "nodes" in item || "receipts" in item));
  assert.throws(() => act("retry"), rejected(409));
});

test("invalid requests are rejected before invoking a planner and each agent can plan", async (t) => {
  const { service, calls } = await setup(t);
  for (const invalid of [
    { goal: "  " },
    { goal: "x".repeat(24001) },
    { request_id: "" },
    { project: "x\n" },
    { provider: undefined },
    { provider: "unknown" },
    { workspace_id: "../other" },
  ])
    assert.throws(() => service.create({ ...plan, ...invalid }), rejected(400));
  for (const provider of ["codex", "claude", "gemini", "antigravity"]) {
    const { workflow } = service.create({ ...plan, request_id: provider, provider });
    assert.equal(workflow.provider, provider);
    assert.equal(calls.at(-1).provider, provider);
  }
  assert.equal(service.list().items.length, 5);
  assert.throws(() => service.get("../outside"), rejected(404));
  assert.equal(calls.length, 4);
});

test("request receipts survive restart and cannot authorize different commands or stale revisions", async (t) => {
  const app = await setup(t);
  const { get, act, restart, calls } = app;
  const first = get();
  assert.deepEqual(app.service.create(plan).workflow, first);
  assert.throws(() => app.service.create({ ...plan, goal: "改写" }), rejected(409));
  assert.throws(() => act("confirm", String(first.revision)), rejected(400));
  const running = act("confirm");
  assert.deepEqual(act("confirm", first.revision), running);
  assert.throws(() => act("pause", first.revision), rejected(409));
  assert.throws(() => act("pause", running.revision, "confirm" + first.revision), rejected(409));
  act("cancel");
  const archived = act("archive");
  assert.deepEqual(archived.actions, ["restore", "delete"]);
  assert.equal(archived.archived, true);
  restart();
  assert.deepEqual(app.service.create(plan).workflow, archived);
  assert.deepEqual(act("confirm", first.revision), archived);
  assert.deepEqual(
    app.service.list().items.map((item) => item.archived),
    [true]
  );
  assert.equal(act("restore").archived, false);
  assert.equal(calls.length, 2);
});

test("pause drains the current steps, survives restart and blocks downstream dispatch until resume", async (t) => {
  const { act, calls, restart, get } = await setup(t);
  act("confirm");
  act("pause");
  calls[0].finish("已起草");
  calls[1].finish("已复核");
  await settle();
  assert.equal(get().status, "paused");
  assert.equal(calls.length, 2);
  restart();
  assert.deepEqual(get().actions, ["resume", "cancel", "delete"]);
  assert.equal(calls.length, 2);
  act("resume");
  assert.equal(calls[2].provider, "gemini");
  assert.ok(calls[2].prompt.includes("已起草"));
  calls[2].finish("完成");
  await settle();
  assert.equal(get().status, "completed");
});

test("cancellation aborts both workers and late results cannot change the saved decision", async (t) => {
  const { act, calls, get, restart } = await setup(t);
  act("confirm");
  act("pause");
  act("resume");
  const cancelled = act("cancel");
  assert.ok(cancelled.nodes.every((node) => node.status === "cancelled"));
  assert.ok(calls.every((call) => call.signal.aborted));
  calls[0].finish("迟到的结果");
  calls[1].fail(new Error("aborted"));
  await settle();
  assert.deepEqual(get(), cancelled);
  assert.equal(calls.length, 2);
  restart();
  assert.deepEqual(get(), cancelled);
});

test("retry preserves completed work, waits for the sibling and runs in a fresh directory", async (t) => {
  const { act, calls, get } = await setup(t);
  act("confirm");
  calls[0].fail(new Error("test failure"));
  await settle();
  assert.equal(get().nodes[0].status, "failed");
  assert.throws(() => act("retry"), rejected(409));
  calls[1].finish("保留的复核");
  await settle();
  assert.equal(get().status, "failed");
  act("retry");
  assert.equal(calls[2].provider, "codex");
  assert.notEqual(calls[2].directory, calls[0].directory);
  calls[2].finish("成功的初稿");
  await settle();
  assert.ok(calls[3].prompt.includes("保留的复核"));
  calls[3].finish(" ");
  await settle();
  assert.equal(get().status, "failed");
  act("retry");
  calls[4].finish("完成");
  await settle();
  assert.equal(get().status, "completed");
  assert.deepEqual(
    calls.map((c) => c.provider),
    ["codex", "claude", "codex", "gemini", "gemini"]
  );
});

test("interrupted execution is never replayed, even if confirmation is delivered again", async (t) => {
  const { act, calls, restart, get } = await setup(t);
  const { revision } = get();
  act("confirm");
  calls[0].finish("持久化的初稿");
  await settle();
  restart();
  assert.ok(calls[1].signal.aborted);
  assert.equal(get().status, "failed");
  assert.deepEqual(
    get().nodes.map((n) => n.status),
    ["completed", "failed", "queued"]
  );
  assert.match(get().nodes[1].summary, /中断/);
  act("confirm", revision);
  assert.equal(calls.length, 2);
  act("retry");
  calls[1].finish("上次中断的复核");
  calls[2].finish("新的复核");
  await settle();
  assert.deepEqual(
    calls.map((c) => c.provider),
    ["codex", "claude", "claude", "gemini"]
  );
  assert.match(calls[3].prompt, /持久化的初稿[\s\S]*新的复核/);
  assert.doesNotMatch(calls[3].prompt, /上次中断/);
});

test("oversized inputs keep both conclusions and visibly disclose excerpts without changing the originals", async (t) => {
  const { calls, get, act } = await setup(t);
  act("confirm");
  const draft = "初稿开头" + "甲".repeat(60_000) + "初稿结尾";
  const critique = "风险开头" + "乙".repeat(60_000) + "风险结尾";
  calls[0].finish(draft);
  calls[1].finish(critique);
  await settle();
  assert.ok(Buffer.byteLength(JSON.stringify(calls[2].prompt)) < 128_000);
  assert.match(calls[2].prompt, /初稿开头[\s\S]*初稿结尾[\s\S]*风险开头[\s\S]*风险结尾/);
  calls[2].finish("汇总文本");
  await settle();
  const { nodes } = get();
  assert.equal(nodes[0].summary, draft);
  assert.equal(nodes[1].summary, critique);
  assert.match(nodes[2].summary, /摘录[\s\S]*汇总文本/);
});

test("neither raw credentials nor runtime errors enter history or the downstream prompt", async (t) => {
  const { calls, dir, get, act } = await setup(t);
  act("confirm");
  calls[0].finish("API_KEY=private-value");
  calls[1].fail(new Error("sensitive error"));
  await settle();
  assert.doesNotMatch(JSON.stringify(get()), /private-value|sensitive error/);
  assert.doesNotMatch(
    readFileSync(join(dir, "workflows", get().id + ".json"), "utf8"),
    /private-value|sensitive error/
  );
  act("retry");
  calls[2].finish("独立分析");
  await settle();
  assert.doesNotMatch(calls[3].prompt, /private-value|sensitive error/);
});

test("a linked workspace directory cannot redirect native runs", async (t) => {
  const { dir, calls, get, act } = await setup(t);
  const target = join(dir, "target");
  mkdirSync(target);
  renameSync(join(dir, "workspaces"), join(dir, "original"));
  symlinkSync(target, join(dir, "workspaces"), "junction");
  act("confirm");
  await settle();
  assert.equal(get().status, "failed");
  assert.equal(calls.length, 0);
  assert.deepEqual(readdirSync(target), []);
});

test("a wide graph runs at most three nodes concurrently and drains all ready work", async (t) => {
  const many = Array.from({ length: 9 }, (_, i) => ({ ...template[0], id: "task_" + i }));
  const { act, get, calls } = await setup(t, many);
  act("confirm");
  assert.equal(calls.length, 3);
  for (let i = 0; i < many.length; i++) {
    calls[i].finish("ok");
    await settle();
    assert.ok(get().nodes.filter((n) => n.status === "running").length <= 3);
    assert.equal(calls.length, Math.min(i + 4, many.length));
  }
  assert.equal(get().status, "completed");
});

test("a global capacity rejection keeps a confirmation retryable", async (t) => {
  const { service, calls, get } = await setup(t);
  const plans = [get()];
  for (let i = 0; i < 4; i++) {
    const { id } = service.create({ ...plan, request_id: "plan-" + i }).workflow;
    calls.shift().finish(JSON.stringify({ nodes: template }));
    await settle();
    plans.push(service.get(id).workflow);
  }
  const confirm = ({ id, revision }) =>
    service.command(id, { action: "confirm", revision, request_id: "start-" + id });
  for (const item of plans.slice(0, 4)) confirm(item);
  const waiting = plans.at(-1);
  assert.throws(() => confirm(waiting), rejected(429));
  assert.deepEqual(service.get(waiting.id).workflow, waiting);
  assert.equal(calls.length, 8);
  calls[0].fail(new Error());
  calls[1].finish("完成");
  await settle();
  confirm(waiting);
  assert.equal(calls.length, 10);
});
