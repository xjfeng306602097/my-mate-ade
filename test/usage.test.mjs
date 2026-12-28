import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { setImmediate as tick } from "node:timers/promises";
import { createCore } from "../dist/core.js";
import { summarize, sessionUsage } from "../dist/usage/summary.js";
import { Quotas } from "../dist/usage/accounts.js";

const inspect = async () =>
  ["codex", "claude", "gemini", "antigravity"].map((id) => ({ id, available: true, status: "signed_in" }));
const temporary = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ade-usage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("local usage follows model switches, independent review, duplicates and restart without carrying prompts", async (t) => {
  const dir = temporary(t);
  const run = async (input) => {
    if (input.prompt === "fail") throw Error("private_failure");
    return {
      text: "PRIVATE RESPONSE",
      threadId: input.threadId ?? randomUUID(),
      inputTokens: input.provider === "claude" ? null : 20,
      outputTokens: input.provider === "claude" ? null : 5,
    };
  };
  const core = createCore(dir, run, inspect);
  await core.scan();
  const create = { provider: "codex", model: "one", prompt: "PRIVATE REQUEST", request_id: randomUUID() };
  const {
    session: { session_id: id },
  } = await core.dispatch("session.create", create);
  await tick();
  await core.dispatch("session.create", create);
  const act = async (action, body = {}) => {
    const {
      session: { revision },
    } = await core.dispatch("session.get", { id });
    await core.dispatch("session.command", { id, action, request_id: randomUUID(), revision, ...body });
    await tick();
  };
  await act("review");
  await act("send", { provider: "claude", model: "two", prompt: "switch" });
  await act("send", { prompt: "fail" });
  await act("archive");
  const report = await core.dispatch("usage.summary");
  assert.deepEqual(report.total, {
    calls: 3,
    reported: 2,
    input: 40,
    output: 10,
    chat: 2,
    review: 1,
    plan: 0,
    node: 0,
  });
  assert.equal(report.agents[0].models[0].model, "one");
  assert.equal(report.agents[1].models[0].model, "two");
  assert.equal(report.agents[1].reported, 0);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE|private_failure|ade_[0-9a-f]{64}/);
  core.stop();
  const restarted = createCore(dir, run, inspect);
  assert.deepEqual((await restarted.dispatch("usage.summary")).agents, report.agents);
  restarted.stop();
});

test("legacy receipts restore only host counts, with local calendar boundaries and no duplicate entries", () => {
  const now = new Date(2026, 11, 12, 12);
  const at = (days) => new Date(2026, 11, 12 - days, 0).toISOString();
  const receipt = "第 1 轮已结束 · 输入 11 / 输出 4 tokens。尚未验收，可独立复核或转入 DAG。";
  const source = () =>
    sessionUsage(
      [
        { kind: "user", provider: "codex", model: "astra", text: receipt },
        { kind: "assistant", text: receipt },
        { kind: "supervisor", created_at: at(6), text: receipt },
        { kind: "supervisor", created_at: at(6), text: receipt },
        { kind: "user", provider: "claude", text: "test" },
        { kind: "error", text: "error" },
        { kind: "supervisor", created_at: at(0), text: receipt },
        { kind: "supervisor", review: true, incomplete: true, created_at: at(0), text: receipt },
        { kind: "supervisor", review: true, provider: "codex", created_at: at(0), text: receipt },
        { kind: "user", provider: "antigravity", text: "test" },
        { kind: "supervisor", created_at: at(7), text: "第 2 轮已结束。尚未验收，可独立复核或转入 DAG。" },
      ],
      "gemini"
    );
  const report = (days) => summarize([source()], days, now);
  assert.equal(report(0).total.calls, 3);
  assert.equal(report(7).total.calls, 2);
  assert.equal(report(7).total.input, 11);
  assert.equal(report(7).agents[0].models[0].model, "astra");
  assert.equal(report(1).total.reported, 0);
  assert.equal(report(1).total.review, 1);
});

test("a malformed DAG proposal still counts, as does a successful replan", async (t) => {
  const dir = temporary(t);
  let attempts = 0;
  const run = async () => ({
    threadId: randomUUID(),
    text:
      ++attempts === 1
        ? "invalid"
        : JSON.stringify({
            nodes: [{ id: "a", name: "a", instruction: "a", agent: "codex", depends_on: [] }],
          }),
    inputTokens: 17,
    outputTokens: 6,
  });
  const core = createCore(dir, run, inspect);
  await core.scan();
  const {
    workflow: { id },
  } = await core.dispatch("workflow.create", { goal: "test", provider: "codex", request_id: randomUUID() });
  await tick();
  const { workflow } = await core.dispatch("workflow.get", { id });
  assert.equal(workflow.status, "failed");
  await core.dispatch("workflow.command", {
    id,
    action: "retry",
    revision: workflow.revision,
    request_id: randomUUID(),
  });
  await tick();
  assert.equal((await core.dispatch("workflow.get", { id })).workflow.status, "review_ready");
  const expected = (await core.dispatch("usage.summary")).total;
  assert.equal(expected.plan, 2);
  assert.equal(expected.input, 34);
  core.stop();
  const restarted = createCore(dir, run, inspect);
  assert.deepEqual((await restarted.dispatch("usage.summary")).total, expected);
  restarted.stop();
});

test("quota readers are lazy, collapse simultaneous sessions, isolate failures and remove private fields", async (t) => {
  const root = temporary(t);
  let reads = 0;
  const q = {
    codex: async () => {
      reads++;
      return [
        { label: "7 天", usedPercent: 37 + reads, windowMinutes: 10080, secret: "PRIVATE" },
        { label: "invalid", usedPercent: 101 },
      ];
    },
    antigravity: async () => {
      throw new Error("PRIVATE");
    },
  };
  const core = createCore(
    root,
    async () => {
      throw Error("no paid inference");
    },
    inspect,
    undefined,
    q
  );
  await core.scan();
  await core.dispatch("overview");
  await core.dispatch("usage.summary");
  assert.equal(reads, 0);
  const load = () => core.dispatch("usage.quota", { provider: "codex" });
  const [a, b] = await Promise.all([load(), load()]);
  assert.equal(reads, 1);
  assert.deepEqual(a, b);
  assert.deepEqual(a.windows, [{ label: "7 天", usedPercent: 38, windowMinutes: 10080 }]);
  assert.equal((await load()).windows[0].usedPercent, 39);
  assert.equal(reads, 2);
  await core.scan();
  await load();
  assert.equal(reads, 3);
  const other = await core.dispatch("usage.quota", { provider: "antigravity" });
  assert.equal(other.status, "unavailable");
  assert.doesNotMatch(JSON.stringify(other), /PRIVATE/);
  core.stop();
});

test("rescanning aborts any pending account query and discards its results", async () => {
  const q = new Quotas({
    codex: (signal) =>
      new Promise((_, reject) => signal.addEventListener("abort", () => reject(Error("aborted")))),
  });
  const ongoing = q.read("codex");
  await tick();
  q.reset();
  assert.equal((await ongoing).status, "unavailable");
});

test("Claude only displays unexpired observed limits, discarding them after a rescan", async (t) => {
  const root = temporary(t);
  const run = async (input) => {
    input.onQuota([
      { label: "7 天", usedPercent: 0, resetsAt: new Date(Date.now() + 60000).toISOString() },
      { label: "5 小时", usedPercent: 81, resetsAt: new Date(Date.now() - 5000).toISOString() },
    ]);
    return { text: "ok", threadId: randomUUID(), inputTokens: 2, outputTokens: 1 };
  };
  const core = createCore(root, run, inspect);
  await core.scan();
  const load = () => core.dispatch("usage.quota", { provider: "claude" });
  assert.equal((await load()).status, "awaiting");
  await core.dispatch("session.create", { provider: "claude", prompt: "test", request_id: randomUUID() });
  await tick();
  const current = await load();
  assert.equal(current.passive, true);
  assert.deepEqual(
    current.windows.map((w) => w.usedPercent),
    [0]
  );
  await core.scan();
  assert.equal((await load()).status, "awaiting");
  core.stop();
});

test("usage view distinguishes missing tokens from measured zero and suppresses markup", async () => {
  globalThis.window = { mate: {} };
  const { quotaDetails, usageReport } = await import("../web/usage.js");
  const limit = quotaDetails({
    at: new Date().toISOString(),
    status: "ok",
    windows: [{ label: "<test>", usedPercent: 0 }],
  });
  assert.match(limit, /已用 0%/);
  assert.doesNotMatch(limit, /<test>/);
  const report = summarize(
    [[{ at: new Date().toISOString(), source: "chat", provider: "antigravity", input: null, output: null }]],
    7
  );
  const html = usageReport(report);
  assert.match(html, /0 次提供了完整/);
  assert.match(html, /CLI 默认模型/);
  assert.match(html, /1 次未上报/);
  assert.match(html, /已记录的 tokens<\/small><strong>—/);
});
