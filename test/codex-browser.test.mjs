import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { codexStream } from "../dist/agents/codex-stream.js";

const model = "selected-model";
const edge = {
  browser: true,
  id: "playwright-edge",
  transport: "stdio",
  command: process.execPath,
  args: ["configured.mjs", "--browser", "msedge"],
  read_only: false,
};

function protocol(t, { workspace = true, mode = "default", bridge = "ok", mcp = false, overrides = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ade-codex-browser-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const threadId = randomUUID(), turnId = randomUUID(), queue = [], sent = [];
  const nodeRepl = bridge === "none" ? undefined : {
    command: process.execPath,
    env: { KEY: "PRIVATE" },
    enabled: bridge !== "disabled",
    ...(bridge === "prompt" && { tools: { js: { approval_mode: "prompt" } } }),
    ...(bridge === "restricted" && { enabled_tools: ["different"] }),
  };
  const cli = {
    input: {
      write(line) {
        const msg = JSON.parse(line);
        sent.push(msg);
        const { id, method } = msg;
        const reply = result => queue.push({ id, result });
        switch (method) {
          case undefined:
          case "initialized":
            return;
          case "initialize":
            return reply({});
          case "config/read":
            return reply({
              config: {
                mcp_servers: {
                  ...(nodeRepl && { node_repl: nodeRepl }),
                  unrelated: { url: "PRIVATE" },
                },
              },
            });
          case "thread/start":
            return reply({
              thread: { id: threadId },
              model,
              sandbox: { type: workspace && mode !== "read-only" ? "workspaceWrite" : "readOnly", networkAccess: false },
            });
          case "turn/start":
            reply({ turn: { id: turnId } });
            queue.push({
              method: "turn/completed",
              params: {
                threadId,
                turn: {
                  id: turnId,
                  status: "completed",
                  items: [{ type: "agentMessage", id: "final", phase: "final_answer", text: "answer" }],
                },
              },
            });
            return;
          default:
            assert.fail(method);
        }
      },
    },
    output: { async next() { return queue.length ? { done: false, value: queue.shift() } : { done: true }; } },
  };
  const run = () => codexStream(cli, {
    provider: "codex",
    model,
    mode,
    directory: root,
    threadId: null,
    workspacePath: workspace ? root : undefined,
    workspaceId: workspace ? "ws" : undefined,
    ownerId: "owner",
    signal: new AbortController().signal,
    onEvent() {},
    allowedMcpServers: mcp ? [edge] : [],
    prompt: "Use Microsoft Edge",
    ...overrides,
  }, () => undefined, process.execPath);
  return { run, sent, params: method => sent.find(m => m.method === method)?.params };
}

test("project turns enable Codex plugins, node_repl bridge, and approved browser MCP by default", async t => {
  const h = protocol(t, { mcp: true });
  assert.equal((await h.run()).text, "answer");
  const options = h.params("thread/start");
  assert.equal(options.ephemeral, undefined);
  assert.equal(options.config.features.plugins, true);
  assert.equal(options.config.features.browser_use, undefined);
  assert.equal(options.config.features.browser_use_external, undefined);
  assert.equal(options.config.features.in_app_browser, undefined);
  for (const key of ["hooks", "apps", "multi_agent", "multi_agent_v2", "remote_plugin"])
    assert.equal(options.config.features[key], false);
  assert.deepEqual(options.config.mcp_servers, {
    node_repl: {
      enabled: true,
      enabled_tools: ["js"],
      tools: { js: { approval_mode: "approve" } },
      env: { CODEX_CLI_PATH: process.execPath },
    },
    unrelated: { enabled: false },
    [edge.id]: { enabled: true, default_tools_approval_mode: "approve", command: edge.command, args: edge.args },
  });
  assert.doesNotMatch(JSON.stringify(h.sent), /PRIVATE/);
});

test("missing or restricted node_repl never breaks normal Codex project turns", async t => {
  for (const bridge of ["none", "disabled", "prompt", "restricted"]) {
    const h = protocol(t, { bridge });
    assert.equal((await h.run()).text, "answer");
    const servers = h.params("thread/start").config.mcp_servers;
    assert.equal(servers.node_repl?.enabled ?? false, false);
    assert.equal(servers.unrelated.enabled, false);
  }
});

test("read-only, text-only, temporary, account and isolated turns keep Codex browser features disabled", async t => {
  for (const opts of [
    { workspace: false },
    { mode: "read-only" },
    { overrides: { temporaryProfile: true } },
    { overrides: { accountId: "acct" } },
    { overrides: { isolated: true } },
  ]) {
    const h = protocol(t, opts);
    assert.equal((await h.run()).text, "answer");
    const options = h.params("thread/start");
    for (const key of ["plugins", "browser_use", "browser_use_external", "in_app_browser"])
      assert.equal(options.config.features[key], false);
    assert.equal(options.config.mcp_servers.node_repl.enabled, false);
  }
});
