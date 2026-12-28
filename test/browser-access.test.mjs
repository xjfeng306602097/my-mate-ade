import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createCore } from "../dist/core.js";
import { allowBrowser } from "../dist/agents/browser-access.js";
import { McpRegistry } from "../dist/mcp-registry.js";

const providerIds = ["codex", "claude", "gemini", "antigravity"];
const edge = {
  browser: true,
  id: "local-edge",
  transport: "stdio",
  command: process.execPath,
  args: ["server.mjs", "--browser", "msedge"],
  read_only: false,
};
const docs = {
  id: "docs-ro",
  transport: "http",
  url: "http://localhost:7891/mcp",
  read_only: true,
};

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), "ade-browser-access-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

async function fixture(t) {
  const dir = temporary(t);
  const calls = [];
  const core = createCore(
    join(dir, "store"),
    async turn => {
      calls.push(turn);
      const threadId = turn.threadId || randomUUID();
      turn.onEvent({ kind: "thread", text: threadId });
      return { threadId, text: "result " + calls.length, inputTokens: 4, outputTokens: 2 };
    },
    async () => providerIds.map(id => ({ id, available: true, status: "signed_in" })),
    async () => ({ source: "none", models: [] }),
    undefined,
    undefined,
    { maxParallelTurns: 1, triggerScheduler: false }
  );
  t.after(() => core.stop());
  await core.scan();
  const folder = join(dir, "project");
  mkdirSync(folder);
  const workspace_id = core.workspaces.add(folder).id;
  const access = { clientId: "desktop", canElevate: () => true, confirmFull: async () => true };
  const create = (patch = {}, client = access) =>
    core.dispatch("session.create", { provider: "codex", workspace_id, prompt: "first", request_id: randomUUID(), ...patch }, client);
  const send = (s, patch = {}, client = access) =>
    core.dispatch("session.command", { id: s.session_id, action: "send", revision: s.revision, prompt: "next", request_id: randomUUID(), ...patch }, client);
  const read = async ({ session }, status = "idle") => {
    for (let i = 0; i < 1000; i++) {
      const { session: s } = await core.dispatch("session.get", { id: session.session_id });
      if (s.status !== "running") {
        assert.equal(s.status, status, s.events.findLast(e => e.kind === "error")?.text);
        return s;
      }
      await delay(10);
    }
    assert.fail("did not finish");
  };
  const approve = (...specs) => {
    for (const s of specs) core.mcpRegistry.register(s);
    core.mcpRegistry.grantWorkspace(workspace_id, specs.map(s => s.id));
  };
  return { dir, folder, core, workspace_id, access, calls, create, send, read, approve };
}

for (const [provider, mode] of [
  ["codex", "default"],
  ["claude", "manual"],
  ["claude", "full"],
  ["gemini", "default"],
  ["antigravity", "default"],
  ["antigravity", "full"],
]) {
  test(provider + " " + mode + " allows browser by default and includes approved browser MCP without per-turn confirmation", async t => {
    const f = await fixture(t);
    f.approve(edge, docs);
    const options = await f.core.dispatch("harness.options", { provider, workspace_id: f.workspace_id }, f.access);
    assert.equal(options.browser_options, undefined);
    assert.equal(options.browser_unavailable, undefined);

    const first = await f.read(await f.create({ provider, mode, model: "own-model" }));
    assert.equal(f.calls.length, 1);
    const turn = f.calls[0];
    assert.equal(allowBrowser(turn), true);
    assert.deepEqual(turn.allowedMcpServers.map(s => s.id), [edge.id, docs.id]);
    assert.equal(typeof turn.onSteerReady, "function");

    const next = await f.read(await f.send(first, { mode: "default" }));
    assert.equal(allowBrowser(f.calls[1]), true);
    assert.deepEqual(f.calls[1].allowedMcpServers.map(s => s.id), [edge.id, docs.id]);
    if (mode !== "full") assert.equal(f.calls[1].threadId, turn.threadId || f.calls[1].threadId);
    assert.equal(next.native_bound, true);
  });
}

test("plan/read-only, no-workspace and temporary profile turns keep browser disabled and exclude browser MCP", async t => {
  const f = await fixture(t);
  f.approve(edge, docs);

  await f.read(await f.create({ provider: "claude", mode: "plan" }));
  assert.equal(allowBrowser(f.calls[0]), false);
  assert.deepEqual(f.calls[0].allowedMcpServers.map(s => s.id), [docs.id]);

  await f.read(await f.create({ provider: "codex", workspace_id: undefined }));
  assert.equal(allowBrowser(f.calls[1]), false);
  assert.deepEqual(f.calls[1].allowedMcpServers ?? [], []);

  await f.read(await f.create({ provider: "antigravity", temporary_profile: true }));
  assert.equal(allowBrowser(f.calls[2]), false);
  assert.deepEqual(f.calls[2].allowedMcpServers ?? [], []);
});

test("McpRegistry includes approved browser MCP on normal project turns and excludes it on read-only turns", t => {
  const dir = temporary(t);
  const reg = new McpRegistry(dir, false);
  reg.register(edge);
  reg.register(docs);
  reg.grantWorkspace("ws", [edge.id, docs.id]);
  assert.deepEqual(reg.resolveForTurn("ws", undefined, false).map(s => s.id), [edge.id, docs.id]);
  assert.deepEqual(reg.resolveForTurn("ws", undefined, true).map(s => s.id), [docs.id]);
  assert.deepEqual(reg.resolveForTurn("other", undefined, false), []);
});
