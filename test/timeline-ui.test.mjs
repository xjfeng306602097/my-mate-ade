import { test } from "node:test";
import assert from "node:assert/strict";
import { groupRuns, runStamp, timeline } from "../web/timeline.js";

globalThis.window = { mate: {} };
const { applyEntry } = await import("../web/client.js");
const { message, thread } = await import("../web/views.js");
const now = "2026-12-13T10:20:10.000Z";
const later = "2026-12-13T10:20:12.000Z";
const entry = (kind, text, rest) => ({ kind, text, created_at: now, ...rest });
const start = (provider, turn, mode, native, status, rest) => entry("supervisor", "运行记录", {
  provider, model: "my-model", lifecycle: { turn, mode, native, status, ...rest },
});
const events = [
  entry("user", "先阅读"),
  start("codex", 1, "chat", "new", "completed", { native_bound: true, bound_at: now,
    first_response_at: later, finished_at: later, duration_ms: 2000 }),
  entry("activity", "读取", { tool: { kind: "read", status: "completed" } }),
  entry("assistant", "查看原文 <script>"),
  entry("supervisor", "已结束", { usage: { input: 55, output: 12 } }),
  start("codex", 1, "review", "review", "completed", { finished_at: later }),
  entry("supervisor", "通过", { review: true }),
  entry("supervisor", "已从 codex 切换到 claude。", { session_action: "provider" }),
  entry("user", "换一个模型"),
  start("claude", 2, "chat", "handoff", "failed", { provider_changed: true, finished_at: later, reason: "error" }),
  entry("error", "服务异常"),
  entry("user", "再试一次"),
  start("antigravity", 3, "chat", "handoff", "running", { workspace: true }),
  entry("activity", "等待授权", { tool: { kind: "execute", status: "pending" }, tool_times: { requested_at: now } }),
].map((e, i) => ({ ...e, sequence: i + 1 }));
const session = { session_id: "ade_x", provider: "antigravity", status: "running", turns: 3, revision: 3, events };

test("timeline respects native, review and handoff boundaries and points back to the original messages", () => {
  const groups = groupRuns(events);
  assert.deepEqual(groups.map((group) => group.items.map((e) => e.sequence)), [[1,2,3,4,5], [6,7], [8,9,10,11], [12,13,14]]);
  const result = timeline(session, "all", 1);
  assert.match(result, /Codex/);
  assert.match(result, /Claude Code/);
  assert.match(result, /Antigravity/);
  assert.match(result, /首段回复 2.0 秒/);
  assert.match(result, /输入 55 \/ 输出 12 tokens/);
  assert.match(result, /交接上下文/);
  assert.match(result, /独立复核/);
  assert.match(result, /data-do="jump-entry" data-seq="4"/);
  assert.match(result, /data-do="jump-permission"/);
  assert.match(result, /申请授权/);
  assert.doesNotMatch(result, /<script>/);
  assert.ok(result.indexOf("Antigravity") < result.indexOf("Codex"));
  assert.match(message(session, events[1]), /data-do="log" data-seq="2"/);
  assert.match(runStamp(events[9]), /失败/);
});

test("filters separate real tool requests, decisions and errors, and archived sessions keep the timeline", () => {
  assert.equal(timeline(session, "tools").match(/class="tool-entry"/g).length, 2);
  assert.equal(timeline(session, "grants").match(/class="tool-entry"/g).length, 1);
  const issues = timeline(session, "issues");
  assert.match(issues, /服务异常/);
  assert.doesNotMatch(issues, /等待授权|查看原文/);
  const archived = { ...session, status: "idle", archived: true, actions: ["restore", "delete"] };
  assert.match(thread({ id: "ade_x", detail: archived, permissions: [] }), /data-do="log"/);
});

test("status-only lifecycle updates paint without duplicating a native run", () => {
  const state = structuredClone(session);
  const finish = { ...state.events[12], lifecycle: { ...state.events[12].lifecycle,
    status: "interrupted", reason: "restart", recovered_at: later } };
  const packet = { entry: finish, id: session.session_id, revision: 3 };
  assert.equal(applyEntry(state, packet), "paint");
  assert.equal(applyEntry(state, packet), "ignore");
  assert.equal(state.events.length, session.events.length);
  assert.match(timeline(state, "issues"), /桌面重启后检测到中断/);
  assert.match(runStamp(state.events[12]), /已中断/);
});
