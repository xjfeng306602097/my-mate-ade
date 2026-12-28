import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { Sessions } from "../dist/agents/index.js";
import { ToolTracker } from "../dist/agents/tool-activity.js";

const markers = (session) => session.events.filter((e) => e.lifecycle);
const result = (threadId) => ({ threadId, text: "response", inputTokens: 11, outputTokens: 2 });
function setup(t, run) {
  const dir = mkdtempSync(join(tmpdir(), "ade-history-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const packets = [];
  const open = () => new Sessions(dir, run, (packet) => packets.push(packet), () => "Project");
  const sessions = open();
  const first = sessions.create({
    provider: "codex", model: "model-a", prompt: "hello", request_id: randomUUID(), workspace_id: "project",
  }).session;
  const id = first.session_id;
  const file = join(dir, "sessions", id + ".json");
  const get = () => sessions.get(id).session;
  const act = (action, args = {}) =>
    sessions.command(id, { action, request_id: randomUUID(), revision: get().revision, ...args }).session;
  return { first, id, file, get, act, open, packets, stop: () => sessions.stop() };
}

test("one marker per attempt survives model changes, provider and workspace handoffs, reviews and archive", async (t) => {
  const calls = [];
  const app = setup(t, async (turn) => {
    const id = turn.threadId ?? randomUUID();
    calls.push({ id, resume: turn.threadId });
    turn.onEvent({ kind: "thread", text: id });
    turn.onEvent({ kind: "text", text: "first" });
    return result(id);
  });
  const start = markers(app.first)[0];
  assert.equal(start.lifecycle.status, "running");
  assert.equal(start.lifecycle.native_bound, true);
  assert.ok(start.lifecycle.bound_at && start.lifecycle.first_response_at);
  await tick();
  const stream = app.packets.filter((p) => p.entry?.lifecycle).map((p) => p.entry);
  assert.ok(stream.every((entry) => entry.sequence === start.sequence));
  assert.equal(stream[0].lifecycle.status, "running");
  assert.equal(stream[0].lifecycle.first_response_at, undefined);
  assert.equal(stream.at(-1).lifecycle.status, "completed");
  app.act("send", { model: "model-b", prompt: "continue" });
  await tick();
  app.act("review");
  await tick();
  app.act("send", { provider: "claude", model: "model-c", prompt: "handoff" });
  await tick();
  app.act("workspace", { workspace_id: null });
  app.act("send", { prompt: "text only" });
  await tick();
  app.act("send", { provider: "antigravity", prompt: "finish" });
  await tick();
  const completed = app.get();
  const history = markers(completed);
  assert.deepEqual(history.map(({ lifecycle: life, provider, model }) =>
    [life.turn, life.mode, life.native, provider, model, life.workspace]), [
    [1, "chat", "new", "codex", "model-a", true],
    [2, "chat", "resume", "codex", "model-b", true],
    [2, "review", "review", "codex", "model-b", false],
    [3, "chat", "handoff", "claude", "model-c", true],
    [4, "chat", "handoff", "claude", "model-c", false],
    [5, "chat", "handoff", "antigravity", undefined, false],
  ]);
  assert.equal(calls[1].resume, calls[0].id);
  assert.ok(calls.slice(2).every((turn) => turn.resume === null));
  assert.ok(history[1].lifecycle.model_changed);
  assert.equal(history[1].lifecycle.provider_changed, undefined);
  assert.ok(history[3].lifecycle.provider_changed);
  assert.equal(history[4].lifecycle.provider_changed, undefined);
  for (const { lifecycle: life, created_at, text } of history) {
    assert.equal(life.status, "completed");
    assert.equal(life.duration_ms, Date.parse(life.finished_at) - Date.parse(created_at));
    assert.equal(life.native_bound, true);
    assert.doesNotMatch(JSON.stringify(life) + text, /hello|continue|"response"/);
  }
  assert.equal(completed.events.filter((entry) => entry.usage).length, 6);
  for (const { id } of calls) assert.ok(!JSON.stringify([completed, app.packets]).includes(id));
  const archived = app.act("archive");
  assert.equal(archived.observation, completed.observation);
  const restored = app.act("restore");
  assert.deepEqual(restored.events.map((e) => e.session_action).filter(Boolean),
    ["provider", "workspace", "provider", "archive", "restore"]);
  assert.deepEqual(app.open().get(app.id).session, restored);
});

test("tool decisions and final status stay with the original call even when the following review fails", async (t) => {
  let count = 0;
  const original = randomUUID();
  const app = setup(t, async ({ onEvent, threadId }) => {
    count++;
    if (count === 1) {
      const emit = (tool) => onEvent({ kind: "activity", toolCall: 1, text: "private", tool });
      emit({ kind: "read", status: "pending" });
      emit({ kind: "read", status: "running", permission: "approved" });
      emit({ kind: "read", status: "completed", permission: "approved" });
    } else if (count === 2) {
      onEvent({ kind: "thread", text: "review-private" });
      onEvent({ kind: "text", text: "draft" });
      throw new Error("private");
    } else assert.equal(threadId, original);
    return result(original);
  });
  await tick();
  app.act("review");
  await tick();
  const session = app.get();
  const review = markers(session).at(-1).lifecycle;
  assert.equal(review.status, "failed");
  assert.equal(review.reason, "error");
  assert.ok(review.native_bound);
  assert.equal(session.events.filter((entry) => entry.usage).length, 1);
  const calls = session.events.filter((entry) => entry.tool);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tool.permission, "approved");
  const times = calls[0].tool_times;
  assert.ok(times.requested_at <= times.decided_at && times.decided_at <= times.finished_at);
  assert.doesNotMatch(JSON.stringify(session) + readFileSync(app.file, "utf8"), /private/);
  app.act("send", { prompt: "again" });
  await tick();
  assert.equal(app.get().status, "idle");
});

test("interrupt, restart and retry keep a failed handoff isolated without a fabricated duration", async (t) => {
  let calls = 0;
  const app = setup(t, async ({ signal, onEvent, threadId }) => {
    assert.equal(threadId, null);
    const id = randomUUID();
    onEvent({ kind: "thread", text: id });
    if (++calls === 2) {
      onEvent({ kind: "activity", toolCall: 7, text: "", tool: { kind: "edit", status: "pending" } });
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    }
    return result(id);
  });
  await tick();
  app.act("send", { provider: "claude", prompt: "handoff" });
  const snapshot = readFileSync(app.file);
  app.act("interrupt");
  await tick();
  const interrupted = markers(app.get()).at(-1).lifecycle;
  assert.ok(interrupted.interrupt_requested_at);
  assert.equal(interrupted.status, "interrupted");
  assert.equal(interrupted.reason, "interrupt");
  assert.equal(interrupted.native_bound, false);
  writeFileSync(app.file, snapshot);
  const reopened = app.open();
  const recovered = reopened.get(app.id).session;
  const last = markers(recovered).at(-1).lifecycle;
  assert.equal(last.status, "interrupted");
  assert.equal(last.reason, "restart");
  assert.ok(last.recovered_at);
  assert.equal(last.duration_ms, undefined);
  assert.equal(recovered.native_bound, false);
  const pending = recovered.events.find((entry) => entry.tool);
  assert.equal(pending.tool.status, "unknown");
  assert.ok(pending.tool_times.requested_at);
  assert.equal(pending.tool_times.decided_at, undefined);
  assert.deepEqual(reopened.get(app.id).session, recovered);
  assert.equal(calls, 2);
  reopened.command(app.id, {
    action: "send", prompt: "retry", revision: recovered.revision, request_id: randomUUID(),
  });
  await tick();
  const retry = markers(reopened.get(app.id).session).at(-1).lifecycle;
  assert.equal(retry.native, "handoff");
  assert.equal(retry.status, "completed");
});

test("legacy host receipts restore history without inventing timestamps or rewriting the file", async (t) => {
  const id = randomUUID();
  const app = setup(t, async () => result(id));
  await tick();
  app.act("review");
  await tick();
  const old = JSON.parse(readFileSync(app.file, "utf8"));
  for (const entry of old.events) {
    if (entry.lifecycle) {
      delete entry.lifecycle;
      delete entry.provider;
      delete entry.model;
    }
    delete entry.usage;
    if (entry.review) entry.text = "正在独立复核会话记录。";
    if (entry.kind === "assistant") entry.text = "上次执行被中断，未自动重发。";
  }
  const original = JSON.stringify(old);
  writeFileSync(app.file, original);
  const restored = app.open().get(app.id).session;
  assert.equal(readFileSync(app.file, "utf8"), original);
  const [chat, review] = markers(restored);
  assert.equal(markers(restored).length, 2);
  assert.ok(chat.lifecycle.legacy && review.lifecycle.legacy);
  assert.equal(chat.lifecycle.status, "completed");
  assert.equal(chat.lifecycle.native, "new");
  assert.equal(chat.provider, "codex");
  assert.equal(chat.model, "model-a");
  assert.equal(review.lifecycle.mode, "review");
  assert.equal(review.lifecycle.duration_ms, undefined);
  assert.deepEqual(restored.events.filter((e) => e.usage).map((e) => e.usage.input), [11, null]);
});

test("late native snapshots enrich a completed tool only within their own live turn", async (t) => {
  const id = randomUUID();
  const callbacks = [];
  const app = setup(t, async ({ onEvent, signal }) => {
    callbacks.push(onEvent);
    if (callbacks.length === 1) {
      const tools = new ToolTracker(onEvent);
      const command = { id: "private-call", type: "commandExecution", command: "git status" };
      tools.codex(command, false);
      onEvent({ kind: "text", text: "first" });
      tools.codex({ ...command, status: "completed" }, true);
      await tick();
      tools.codex({ ...command, status: "completed", exitCode: 0, durationMs: 15 }, true);
      tools.codex(command, false);
      onEvent({ kind: "text", text: " chunk" });
      return { ...result(id), text: "first chunk and final answer" };
    }
    onEvent({ kind: "text", text: "kept" });
    onEvent({ kind: "text", text: " partial" });
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    onEvent({ kind: "text", text: "stale" });
    return { ...result(id), text: "stale" };
  });
  await tick();
  await tick();
  const first = app.get();
  const toolPackets = app.packets.filter((p) => p.entry?.tool).map((p) => p.entry);
  assert.deepEqual(toolPackets.map((entry) => entry.tool.status), ["running", "completed", "completed"]);
  assert.equal(toolPackets[2].tool_times.finished_at, toolPackets[1].tool_times.finished_at);
  assert.equal(toolPackets[2].tool.durationMs, 15);
  assert.equal(first.events.find((e) => e.kind === "assistant").text, "first chunk and final answer");
  app.act("send", { prompt: "next" });
  callbacks[0]({ kind: "activity", toolCall: 1, text: "", tool: { kind: "execute", status: "failed" } });
  callbacks[0]({ kind: "text", text: "stale" });
  app.stop();
  await tick();
  const stopped = app.get();
  assert.deepEqual(stopped.events.slice(0, first.events.length), first.events);
  assert.equal(markers(stopped).at(-1).lifecycle.reason, "shutdown");
  assert.equal(stopped.events.findLast((e) => e.kind === "assistant").text, "kept partial");
  assert.equal(app.packets.findLast((p) => p.entry?.kind === "assistant").entry.text, "kept partial");
  assert.doesNotMatch(JSON.stringify([stopped, app.packets]), /stale|private-call/);
});

const minute = 60_000;

function timedSession(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  // Node's built-in AbortSignal.timeout uses an internal timer outside the mock clock.
  t.mock.method(AbortSignal, "timeout", (ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("Timeout", "TimeoutError")), ms);
    return controller.signal;
  });
  const turns = [];
  const app = setup(t, ({ signal, onEvent, onProgress, threadId }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    turns.push({
      signal,
      progress: onProgress,
      retry: () => onEvent({ kind: "activity", text: "retrying", retry: true }),
      tracker: new ToolTracker(onEvent, undefined, onProgress),
      text: (text) => onEvent({ kind: "text", text }),
      tool: (toolCall, status) => onEvent({
        kind: "activity", text: "", toolCall, tool: { kind: "execute", status },
      }),
      finish: () => resolve(result(threadId ?? randomUUID())),
    });
  }));
  const advance = (ms) => t.mock.timers.tick(ms);
  async function expectTimeoutIn(ms) {
    const { signal } = turns.at(-1);
    advance(ms - 1);
    assert.equal(signal.aborted, false);
    advance(1);
    assert.equal(signal.aborted, true);
    await tick();
    const life = markers(app.get()).at(-1).lifecycle;
    assert.equal(life.status, "failed");
    assert.equal(life.reason, "timeout");
    return life;
  }
  return { ...app, turns, advance, expectTimeoutIn };
}

test("silent chat times out after 15 minutes without inventing a native binding", async (t) => {
  const app = timedSession(t);
  const life = await app.expectTimeoutIn(15 * minute);
  assert.equal(life.native_bound, false);
  assert.equal(life.bound_at, undefined);
  assert.match(app.get().events.findLast(e => e.kind === "error").text, /15 分钟/);
});

test("private progress renews chat inactivity, repeated reconnect notices do not", async (t) => {
  const app = timedSession(t);
  const [chat] = app.turns;
  app.advance(14 * minute);
  chat.progress();
  app.advance(14 * minute);
  chat.retry();
  await app.expectTimeoutIn(minute);
});

test("tools beyond the 100-entry display limit still extend and release the idle window", async (t) => {
  const app = timedSession(t);
  const [{ tracker }] = app.turns;
  for (let i = 0; i < 100; i++) tracker.codex({ id: String(i), exitCode: 0 }, true);
  tracker.codex({ id: "extra" }, false);
  app.advance(59 * minute);
  tracker.codex({ id: "extra", exitCode: 0 }, true);
  await app.expectTimeoutIn(15 * minute);
  assert.equal(app.get().events.filter(e => e.tool).length, 100);
});

test("each text chunk and tool update renews the chat inactivity window", async (t) => {
  const app = timedSession(t);
  const [chat] = app.turns;
  app.advance(14 * minute);
  chat.text("first");
  app.advance(14 * minute);
  chat.text(" and second");
  app.advance(14 * minute);
  chat.tool(1, "completed");
  await app.expectTimeoutIn(15 * minute);
  assert.equal(app.get().events.find((e) => e.kind === "assistant").text, "first and second");
});

test("running tools get 60 minutes of inactivity from the latest progress", async (t) => {
  const app = timedSession(t);
  const [chat] = app.turns;
  chat.tool(1, "running");
  app.advance(59 * minute);
  chat.text("working");
  await app.expectTimeoutIn(60 * minute);
  assert.match(app.get().events.findLast(e => e.kind === "error").text, /60 分钟/);
});

test("chat returns to 15 minutes of inactivity only after the last parallel tool ends", async (t) => {
  const app = timedSession(t);
  const [chat] = app.turns;
  chat.tool(1, "running");
  chat.tool(2, "running");
  app.advance(59 * minute);
  chat.tool(1, "completed");
  app.advance(59 * minute);
  chat.tool(2, "failed");
  await app.expectTimeoutIn(15 * minute);
});

test("chat completion and manual interrupt both clear inactivity timers", async (t) => {
  const app = timedSession(t);
  const [chat] = app.turns;
  chat.finish();
  await tick();
  assert.equal(app.get().status, "idle");
  app.act("send", { prompt: "continue" });
  const second = app.turns[1];
  second.tool(1, "running");
  app.act("interrupt");
  await tick();
  assert.equal(second.signal.aborted, true);
  assert.equal(markers(app.get()).at(-1).lifecycle.reason, "interrupt");
  const stoppedAt = Date.now();
  t.mock.timers.runAll();
  assert.equal(Date.now(), stoppedAt, "no outstanding chat timers");
  assert.equal(chat.signal.aborted, false);
});

test("independent review retains its fixed five-minute deadline despite output", async (t) => {
  const app = timedSession(t);
  app.turns[0].finish();
  await tick();
  app.act("review");
  const review = app.turns[1];
  app.advance(4 * minute);
  review.text("draft");
  const life = await app.expectTimeoutIn(minute);
  assert.equal(life.mode, "review");
});
