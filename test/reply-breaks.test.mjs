import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { Sessions } from "../dist/agents/index.js";

function setup(t, respond) {
  const dir = mkdtempSync(join(tmpdir(), "ade-reply-breaks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const updates = [];
  const run = async ({ onEvent, signal, threadId }) => {
    const text = (text) => onEvent({ kind: "text", text });
    const tool = (toolCall, status = "running") => onEvent({
      kind: "activity", text: "hidden input", toolCall, tool: { kind: "read", status },
    });
    return {
      threadId: threadId ?? randomUUID(),
      text: await respond({ text, tool, signal }),
      inputTokens: 8, outputTokens: 3,
    };
  };
  const sessions = new Sessions(dir, run, (packet) => {
    if (packet.entry) updates.push(packet.entry);
  });
  const { session } = sessions.create({
    request_id: randomUUID(), provider: "codex", workspace_id: "demo", prompt: "inspect",
  });
  const id = session.session_id;
  const get = () => sessions.get(id).session;
  const act = (action) => sessions.command(id, {
    action, request_id: randomUUID(), revision: get().revision, ...(action === "send" ? { prompt: "continue" } : {}),
  });
  const reopen = () => new Sessions(dir, run).get(id).session;
  const saved = () => readFileSync(join(dir, "sessions", id + ".json"), "utf8");
  return { updates, get, act, reopen, saved };
}

const tools = (session) => session.events.filter((entry) => entry.tool);
const replies = (session) => session.events.filter((entry) => entry.kind === "assistant");

test("tool starts flush redacted text, preserving one assistant, UTF-16 offsets and simultaneous calls", async (t) => {
  const first = "第一步🚀 token=[已隐藏]";
  const second = first + "\n第二步";
  const app = setup(t, ({ text, tool }) => {
    tool(1);
    text("第一步🚀 ");
    text("token=PRIVATE_PART");
    tool(2, "pending");
    tool(3);
    text("_CONTINUED\n第二步");
    tool(2, "completed");
    tool(4);
    text("\n完成");
    tool(3, "failed");
    tool(1, "completed");
    tool(4, "completed");
    return "第一步🚀 token=PRIVATE_PART_CONTINUED\n第二步\n完成";
  });
  await tick();
  const session = app.get();
  assert.equal(replies(session).length, 1);
  const [reply] = replies(session);
  assert.equal(reply.text, second + "\n完成");
  const [early, a, b, c] = tools(session);
  assert.equal(early.reply_sequence, undefined);
  assert.equal(early.reply_offset, undefined);
  assert.ok(early.sequence < reply.sequence);
  for (const [call, prefix] of [[a, first], [b, first], [c, second]]) {
    assert.equal(call.reply_sequence, reply.sequence);
    assert.equal(call.reply_offset, prefix.length);
    const frames = app.updates.filter((event) => event.sequence === call.sequence);
    assert.ok(frames.length >= 2);
    assert.ok(frames.every((frame) => frame.reply_offset === prefix.length));
    const start = app.updates.indexOf(frames[0]);
    assert.equal(app.updates.slice(0, start).findLast((e) => e.sequence === reply.sequence).text, prefix);
  }
  assert.equal(session.events.filter((e) => e.usage).length, 1);
  assert.doesNotMatch(app.saved() + JSON.stringify(app.updates), /PRIVATE_PART|CONTINUED|hidden input/);
  assert.deepEqual(app.reopen(), session);
});

test("a rewritten final answer cannot place new content before a tool, even if the answer grew", async (t) => {
  for (const [final, offsets] of [
    ["新", [0, 0, 0]],
    ["完全不同且更长的最终回复，没有原先的前缀", [0, 0, 0]],
    ["已读。最终校正后的新结论", [3, 3, 3]],
  ]) {
    const app = setup(t, ({ text, tool }) => {
      text("已读。");
      tool(1, "completed");
      text("正在统计。");
      tool(2, "completed");
      tool(3, "completed");
      text("草稿");
      return final;
    });
    await tick();
    const session = app.reopen();
    assert.equal(replies(session)[0].text, final);
    assert.deepEqual(tools(session).map((e) => e.reply_offset), offsets);
    const last = app.updates.findIndex((event) => event.kind === "assistant" && !event.incomplete);
    assert.ok(last > 0);
    for (const tool of tools(session)) {
      const frame = app.updates.slice(0, last).findLast((e) => e.sequence === tool.sequence);
      assert.equal(frame.reply_offset, tool.reply_offset);
      assert.ok(tool.reply_offset <= final.length);
    }
  }
});

test("interrupt preserves pending text and tool locations across reopen and a subsequent turn", async (t) => {
  let turn = 0;
  const app = setup(t, async ({ text, tool, signal }) => {
    if (++turn === 1) {
      text("一");
      text("二");
      tool(1);
      text("三");
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      text("late");
      tool(1, "completed");
      return "late";
    }
    tool(1, "completed");
    text("下一轮");
    tool(2, "completed");
    return "下一轮结束";
  });
  app.act("interrupt");
  await tick();
  const interrupted = app.reopen();
  assert.equal(interrupted.status, "interrupted");
  const [reply] = replies(interrupted);
  assert.equal(reply.text, "一二三");
  assert.ok(reply.incomplete);
  const [first] = tools(interrupted);
  assert.equal(first.tool.status, "unknown");
  assert.equal(first.reply_sequence, reply.sequence);
  assert.equal(first.reply_offset, 2);
  app.act("send");
  await tick();
  const next = app.reopen();
  assert.deepEqual(next.events.slice(0, interrupted.events.length), interrupted.events);
  const [, early, last] = tools(next);
  assert.equal(early.reply_sequence, undefined);
  assert.equal(last.reply_sequence, replies(next)[1].sequence);
  assert.equal(last.reply_offset, "下一轮".length);
  assert.doesNotMatch(app.saved() + JSON.stringify(app.updates), /late/);
});
