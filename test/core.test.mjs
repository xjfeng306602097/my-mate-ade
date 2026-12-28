import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createCore } from "../dist/core.js";
import { PhoneHost } from "../dist/phone/index.js";

test("desktop and paired client share sessions and an explicitly confirmed DAG without a gateway", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "mate-ade-core-"));
  const turns = [];
  const proposal = Promise.withResolvers();
  const run = async ({ provider, model, threadId, prompt, onEvent }) => {
    const thread = threadId || randomUUID();
    turns.push({ provider, model, thread, prompt });
    onEvent({ kind: "thread", text: thread });
    await delay(10);
    const text = model === "planner-1" ? await proposal.promise : "回复 " + provider;
    return { threadId: thread, text, inputTokens: 1, outputTokens: 2 };
  };
  const inspect = async () =>
    ["codex", "claude", "gemini", "antigravity"].map((id) => ({ id, available: true, status: "unverified" }));
  let scans = 0;
  const core = createCore(root, run, inspect, async (id) => {
    scans++;
    return scans < 3
      ? { source: "cli", models: [{ id: id + "-1", name: "First" }] }
      : { source: "none", models: [] };
  });
  const host = new PhoneHost({ assets: join(process.cwd(), "web"), port: 0, dispatch: core.dispatch });
  t.after(async () => {
    await host.stop();
    core.stop();
    rmSync(root, { force: true, recursive: true });
  });
  await core.scan();
  const { origin } = await host.start("");
  const headers = { origin, "content-type": "application/json" };
  const pair = await fetch(origin + "/remote/pair", {
    method: "POST",
    headers,
    body: JSON.stringify({ code: host.issue().code, name: "Mobile" }),
  });
  assert.equal(pair.status, 200);
  headers.cookie = pair.headers.get("set-cookie").split(";")[0];
  const { csrf, device } = await pair.json();
  headers["x-csrf-token"] = csrf;
  async function phone(method, body = {}, expected = 200) {
    const r = await fetch(origin + "/rpc", {
      method: "POST",
      headers,
      body: JSON.stringify({ method, body }),
    });
    const data = await r.json();
    assert.equal(r.status, expected, JSON.stringify(data));
    return data;
  }
  const lookup = { provider: "antigravity" };
  const menu = await phone("models.list", lookup);
  assert.equal(menu.models[0].id, "antigravity-1");
  assert.deepEqual(menu, await core.dispatch("models.list", lookup));
  assert.equal(scans, 1);
  await phone("models.list", { provider: "untrusted" }, 400);
  await core.scan();
  assert.deepEqual(menu, await phone("models.list", lookup));
  assert.equal(scans, 2);
  assert.equal((await phone("models.list", { ...lookup, refresh: true })).source, "cache");
  assert.equal(scans, 3);
  const { session } = await phone("session.create", {
    provider: "antigravity",
    model: menu.models[0].id,
    request_id: randomUUID(),
    project: "demo",
    prompt: "测试手机创建会话",
  });
  const id = session.session_id;
  await delay(35);
  const snap = await core.dispatch("session.get", { id });
  assert.equal(snap.session.status, "idle");
  assert.equal(snap.session.project, "demo");
  await core.dispatch("session.command", {
    id,
    action: "send",
    prompt: "补充说明",
    revision: snap.session.revision,
    request_id: randomUUID(),
  });
  await delay(35);
  assert.equal((await phone("session.get", { id })).session.turns, 2);
  assert.equal(turns[0].thread, turns[1].thread);
  assert.deepEqual(
    turns.map((t) => t.model),
    ["antigravity-1", "antigravity-1"]
  );
  const request = {
    request_id: randomUUID(),
    project: "demo",
    goal: "分析现有销售数据，比较各地区增长和风险，交付报告",
    provider: "gemini",
    model: "planner-1",
  };
  await phone("workflow.create", { ...request, provider: "unknown" }, 400);
  const plan = (await phone("workflow.create", request)).workflow;
  assert.equal(plan.status, "generating");
  assert.ok(core.hasRunning());
  assert.equal((await core.dispatch("workflow.create", request)).workflow.id, plan.id);
  assert.equal(turns.length, 3);
  assert.equal(turns[2].provider, "gemini");
  assert.ok(turns[2].prompt.includes(request.goal));
  assert.ok(turns[2].prompt.includes("antigravity"));
  assert.notEqual(turns[2].thread, turns[1].thread);
  proposal.resolve(
    JSON.stringify({
      nodes: [
        { id: "source", name: "数据", instruction: "收集指标", agent: "codex", depends_on: [] },
        { id: "growth", name: "增长", instruction: "比较增长", agent: "codex", depends_on: ["source"] },
        { id: "risk", name: "风险", instruction: "评估风险", agent: "claude", depends_on: ["source"] },
      ],
    })
  );
  for (let count = 0; count < 100 && core.hasRunning(); count++) await delay(15);
  const ready = (await phone("workflow.get", { id: plan.id })).workflow;
  assert.equal(ready.status, "review_ready");
  assert.equal(turns.length, 3);
  ready.nodes[1].agent = "antigravity";
  ready.nodes[1].model = "antigravity-1";
  ready.nodes.push({
    id: "report",
    name: "报告",
    instruction: "汇总结果",
    agent: "gemini",
    model: "auto",
    depends_on: ["growth", "risk"],
  });
  const edited = (
    await phone("workflow.command", {
      id: plan.id,
      action: "edit",
      revision: ready.revision,
      request_id: randomUUID(),
      nodes: ready.nodes,
    })
  ).workflow;
  assert.equal(edited.total_steps, 4);
  assert.equal(turns.length, 3);
  await phone(
    "workflow.command",
    { id: plan.id, action: "confirm", revision: ready.revision, request_id: randomUUID() },
    409
  );
  const cmd = { id: plan.id, action: "confirm", revision: edited.revision, request_id: randomUUID() };
  await phone("workflow.command", cmd);
  await core.dispatch("workflow.command", cmd);
  for (let count = 0; count < 100 && core.hasRunning(); count++) await delay(15);
  const state = await phone("overview");
  assert.equal(state.workflows[0].status, "completed");
  assert.equal(state.workflows[0].completed_steps, 4);
  const usage = await phone("usage.summary", { days: 0 });
  assert.deepEqual(usage.total, {
    calls: 7,
    reported: 7,
    input: 7,
    output: 14,
    chat: 2,
    plan: 1,
    node: 4,
    review: 0,
  });
  assert.equal(usage.agents.find((a) => a.provider === "antigravity").models[0].calls, 3);
  assert.equal(usage.agents.find((a) => a.provider === "gemini").plan, 1);
  assert.equal((await phone("usage.quota", { provider: "gemini" })).status, "unsupported");
  assert.equal((await fetch(origin + "/usage.js")).status, 200);
  await phone("usage.summary", { days: -10 }, 400);
  await phone("usage.quota", { provider: "other" }, 400);
  assert.equal(turns.length, 7);
  assert.deepEqual(
    turns.slice(3).map((t) => t.provider),
    ["codex", "antigravity", "claude", "gemini"]
  );
  assert.equal(turns[4].model, "antigravity-1");
  assert.equal(turns.at(-1).model, "auto");
  assert.ok(turns.at(-1).prompt.includes("回复 antigravity") && turns.at(-1).prompt.includes("回复 claude"));
  assert.ok(!turns.at(-1).prompt.includes("回复 codex"));
  assert.ok(!JSON.stringify(state).includes(turns[0].thread));
  await phone("phone.issue", {}, 403);
  host.revoke(device.id);
  await phone("overview", {}, 401);
});
