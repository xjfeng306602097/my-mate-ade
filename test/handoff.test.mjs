import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createCore } from "../dist/core.js";
import { detectSystemProxies, environment, providers } from "../dist/agents/discovery.js";

function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ade-handoff-")));
  const calls = [];
  const inspect = async () => providers.map((id) => ({ id, available: true, status: "signed_in" }));
  const run = async (turn) => {
    calls.push(turn);
    const threadId = turn.threadId ?? randomUUID();
    turn.onEvent({ kind: "thread", text: threadId });
    if (turn.model === "bad") throw new Error("private diagnostics");
    return { text: "Result from " + turn.provider, threadId, inputTokens: 1, outputTokens: 2 };
  };
  const start = () => createCore(join(root, "store"), run, inspect);
  const core = start();
  t.after(() => {
    core.stop();
    rmSync(root, { recursive: true, force: true });
  });
  return { core, calls, start, root };
}
const request = (body) => ({ request_id: randomUUID(), ...body });
test("logical session moves across harnesses, retaining context and stable per-turn labels, never sharing a thread ID", async (t) => {
  const { core, calls, start } = setup(t);
  await core.scan();
  const { session } = await core.dispatch(
    "session.create",
    request({ prompt: "Remember violet", provider: "codex", model: "A" })
  );
  const id = session.session_id;
  await delay(5);
  const swap = request({
    id,
    action: "send",
    revision: (await core.dispatch("session.get", { id })).session.revision,
    prompt: "What colour?",
    provider: "claude",
    model: "B",
  });
  await core.dispatch("session.command", swap);
  await delay(5);
  const moved = (await core.dispatch("session.command", swap)).session;
  assert.equal(calls.length, 2);
  assert.equal(calls[1].threadId, null);
  assert.match(calls[1].prompt, /Remember violet/);
  assert.match(calls[1].prompt, /Result from codex/);
  assert.equal(moved.session_id, id);
  assert.deepEqual(
    moved.events.filter((e) => e.kind === "assistant").map((e) => [e.provider, e.model]),
    [
      ["codex", "A"],
      ["claude", "B"],
    ]
  );
  assert.equal(moved.events.filter((e) => e.kind === "user")[1].text, "What colour?");
  await assert.rejects(core.dispatch("session.command", { ...swap, provider: "gemini" }), { status: 409 });
  core.stop();
  const next = start();
  await next.scan();
  await next.dispatch(
    "session.command",
    request({ id, action: "send", revision: moved.revision, prompt: "Continue", model: "C" })
  );
  await delay(5);
  assert.ok(calls[2].threadId);
  assert.equal(calls[2].provider, "claude");
  assert.equal(calls[2].prompt, "Continue");
  const command = async (provider, model) => {
    const { revision } = (await next.dispatch("session.get", { id })).session;
    await next.dispatch(
      "session.command",
      request({ id, action: "send", revision, prompt: "Again", provider, model })
    );
    await delay(5);
  };
  await command("codex", "bad");
  await command("codex", "A");
  assert.equal(calls[4].threadId, null);
  assert.match(calls[4].prompt, /Remember violet/);
  assert.doesNotMatch(calls[4].prompt, /private diagnostics/);
  next.stop();
});

test("only registered folders reach a run, with read-only independent review and revocation", async (t) => {
  const { core, calls, root } = setup(t);
  await core.scan();
  const ws = core.workspaces.add(root, "项目 测试");
  const overview = await core.dispatch("overview");
  assert.deepEqual(overview.workspaces, [{ id: ws.id, name: ws.name }]);
  await assert.rejects(core.dispatch("workspace.add", { path: root }), { status: 400 });
  await assert.rejects(
    core.dispatch("session.create", request({ provider: "codex", workspace_id: root, prompt: "bad" }))
  );
  const { session } = await core.dispatch(
    "session.create",
    request({ provider: "codex", workspace_id: ws.id, workspacePath: root, prompt: "test" })
  );
  const id = session.session_id;
  await delay(5);
  assert.equal(calls[0].workspacePath, ws.path);
  const get = async () => (await core.dispatch("session.get", { id })).session;
  await core.dispatch("session.command", request({ id, action: "review", revision: (await get()).revision }));
  await delay(5);
  assert.equal(calls[1].workspacePath, undefined);
  core.workspaces.remove(ws.id);
  await assert.rejects(
    core.dispatch(
      "session.command",
      request({ id, action: "send", revision: (await get()).revision, prompt: "continue" })
    )
  );
  assert.equal(calls.length, 2);
});

test("honor OS proxy for CLI connections without changing app-wide proxy settings", async (t) => {
  for (const key of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"]) {
    const previous = process.env[key];
    delete process.env[key];
    t.after(() => {
      if (previous !== undefined) process.env[key] = previous;
    });
  }
  const cmd = { file: process.execPath, args: [] };
  await detectSystemProxies(async (url) =>
    url.includes("chatgpt") ? "PROXY 127.0.0.1:8765; DIRECT" : "DIRECT"
  );
  assert.equal(environment("codex", cmd).HTTPS_PROXY, "http://127.0.0.1:8765");
  assert.equal(environment("claude", cmd).HTTPS_PROXY, undefined);
  assert.equal(process.env.HTTPS_PROXY, undefined);
  await detectSystemProxies(async () => "DIRECT");
  assert.equal(environment("codex", cmd).HTTPS_PROXY, undefined);
});
