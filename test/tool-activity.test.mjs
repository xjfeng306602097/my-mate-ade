import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { Sessions } from "../dist/agents/index.js";
import { ToolTracker } from "../dist/agents/tool-activity.js";

test("concurrent tool calls keep separate slots and native IDs, paths and output stay out of storage", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ade-tool-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const updates = [];
  const sessions = new Sessions(root, async ({ onEvent }) => {
    const tracker = new ToolTracker(onEvent);
    const cmd = { id: "PRIVATE-A", type: "command_execution", command: "npm test PRIVATE" };
    const file = { id: "PRIVATE-B", type: "file_change", changes: [{ path: "PRIVATE" }] };
    tracker.codex(cmd, false);
    tracker.codex(file, false);
    tracker.codex(file, false);
    onEvent({ kind: "text", text: "ok" });
    tracker.codex({ ...file, status: "completed" }, true);
    tracker.codex({ ...cmd, exit_code: 5, aggregated_output: "PRIVATE!" }, true);
    tracker.codex(cmd, false);
    tracker.codex({ id: "PRIVATE-C", command: "PRIVATE", type: "command_execution" }, false);
    return { threadId: randomUUID(), text: "ok", inputTokens: 1, outputTokens: 1 };
  }, (event) => updates.push(event));
  const { session } = sessions.create({
    request_id: randomUUID(), workspace_id: "demo", provider: "codex", prompt: "test",
  });
  await tick();
  const live = updates.filter((u) => u.entry?.tool).map((u) => u.entry);
  assert.deepEqual(live.map((entry) => entry.sequence), [3, 4, 4, 3, 6, 6]);
  assert.equal(live[0].tool.status, "running");
  const history = new Sessions(root).get(session.session_id).session.events.filter((e) => e.tool);
  assert.ok(history.every((entry) => entry.kind === "activity" && entry.provider === "codex"));
  assert.deepEqual(history.map((e) => e.tool), [
    { kind: "execute", status: "failed", program: "npm", exitCode: 5, outputBytes: 8 },
    { kind: "edit", status: "completed", files: 1 },
    { kind: "execute", status: "unknown" },
  ]);
  const saved = readFileSync(join(root, "sessions", session.session_id + ".json"), "utf8");
  assert.doesNotMatch(saved + JSON.stringify(updates), /PRIVATE|toolCall|npm test/);
});

test("tool summaries tolerate unknown names and nontext results without reflecting native fields", () => {
  const events = [];
  const tracker = new ToolTracker((event) => events.push(event));
  tracker.claude({ type: "tool_use", name: "PRIVATE", id: "a", input: { PRIVATE: "PRIVATE" } });
  tracker.claude({
    type: "tool_result", tool_use_id: "a", is_error: true,
    content: [{ type: "text", text: "字" }, { type: "image", data: "PRIVATE" }, null],
  });
  tracker.codex({ id: "b", status: "declined", command: "C:\\PRIVATE\\git.exe", exitCode: "PRIVATE" }, true);
  tracker.gemini({ type: "tool_result", tool_id: "c", output: { PRIVATE: true } });
  assert.deepEqual(events[1].tool, { kind: "other", status: "failed", fields: 1, outputBytes: 3 });
  assert.deepEqual(events[2].tool, { kind: "execute", status: "denied" });
  assert.equal(events[3].tool.status, "returned");
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE/);
});

test("ACP partial updates preserve a pending decision, final result and masked counters", () => {
  const events = [];
  const tracker = new ToolTracker((event) => events.push(event));
  const call = { toolCallId: "PRIVATE-A", kind: "edit", title: "PRIVATE" };
  tracker.acp({ ...call, status: "pending" });
  tracker.acp({ toolCallId: call.toolCallId, locations: [{ path: "PRIVATE" }] });
  tracker.permission(call, true);
  tracker.acp({ toolCallId: call.toolCallId, status: "failed", rawOutput: { private: "PRIVATE" } });
  tracker.acp({ toolCallId: call.toolCallId, content: [
    { type: "content", content: { type: "text", text: "PRIVATE" } },
    { type: "diff", path: "PRIVATE", newText: "PRIVATE" },
  ] });
  tracker.acp({ ...call, status: "in_progress" });
  assert.deepEqual(events.map(({ tool }) => tool.status), ["pending", "pending", "running", "failed", "failed"]);
  assert.deepEqual(events.at(-1).tool, { kind: "edit", permission: "approved", files: 1, status: "failed", outputBytes: 7 });
  assert.ok(events.every((event) => event.toolCall === 1));
  tracker.acp({ toolCallId: "PRIVATE-B", status: "cancelled", kind: "execute" });
  tracker.acp({ toolCallId: "PRIVATE-C", status: "denied", kind: "read" });
  assert.deepEqual(events.slice(-2).map(({ tool }) => tool.status), ["cancelled", "denied"]);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE/);
});
