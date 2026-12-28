import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execute } from "../dist/agents/native.js";
import { runAcpAdapter } from "../dist/adapters.js";

async function stub() {
  const { default: assert } = await import("node:assert/strict");
  const { randomUUID } = await import("node:crypto");
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { createInterface } = await import("node:readline");
  const [provider, allowedFlag, mcpKind, ...args] = process.argv.slice(2);
  const allowed = allowedFlag === "on";
  const sessionId = randomUUID();
  const send = message => process.stdout.write(JSON.stringify(message) + "\n");
  const arg = name => {
    assert.ok(args.includes(name), name);
    return args[args.indexOf(name) + 1];
  };
  const command = process.execPath, mcpArgs = ["server.mjs", "--browser", "msedge"];
  if (provider === "claude" || provider === "gemini") {
    let prompt = "";
    for await (const chunk of process.stdin) prompt += chunk;
    assert.match(prompt, /Inspect with Edge/);
    if (provider === "claude") {
      assert.ok(args.includes("--strict-mcp-config"));
      assert.equal(args.includes("--chrome"), allowed);
      assert.equal(args.includes("--no-chrome"), !allowed);
      const servers = JSON.parse(arg("--mcp-config")).mcpServers;
      assert.deepEqual(servers, mcpKind === "stdio" ? { edge: { command, args: mcpArgs } } : {});
      if (allowed) {
        assert.equal(arg("--allowedTools"), mcpKind === "stdio" ? "mcp__claude-in-chrome,mcp__edge" : "mcp__claude-in-chrome");
      } else {
        assert.ok(!args.includes("--allowedTools"));
      }
      // Missing Chrome extension must not fail normal turns.
      send({ type: "system", subtype: "init", session_id: sessionId, mcp_servers: [], tools: ["Read", "Write"] });
      send({ type: "result", is_error: false, result: "done", usage: { input_tokens: 10, output_tokens: 1 } });
    } else {
      assert.equal(arg("--extensions"), "none");
      const file = join(process.env.GEMINI_CLI_HOME, ".gemini", "settings.json");
      const config = JSON.parse(readFileSync(file, "utf8"));
      const policy = readFileSync(arg("--policy"), "utf8");
      assert.equal(config.tools.core.includes("invoke_agent"), allowed);
      assert.equal(config.admin.mcp.enabled, mcpKind === "stdio");
      if (allowed) {
        assert.equal(config.agents.overrides.browser_agent.enabled, true);
        assert.match(policy, /agent_name":"browser_agent/);
      } else {
        assert.equal(config.agents, undefined);
      }
      if (mcpKind === "stdio") {
        assert.equal(arg("--allowed-mcp-server-names"), "edge");
        assert.deepEqual(config.mcpServers, { edge: { command, args: mcpArgs } });
        assert.match(policy, /mcpName = "edge"\ntoolName = "\*"\ndecision = "allow"/);
      } else {
        assert.equal(config.mcpServers, undefined);
        assert.ok(!args.includes("--allowed-mcp-server-names"));
      }
      send({ type: "init", session_id: sessionId });
      send({ type: "message", role: "assistant", content: "done" });
      send({ type: "result", status: "success", stats: { input_tokens: 10, output_tokens: 1 } });
    }
    return;
  }
  if (provider === "antigravity") {
    assert.ok(args.includes("--sandbox"));
    assert.equal(args.includes("--include-default-customizations=false"), !allowed);
  }
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    const reply = result => send({ jsonrpc: "2.0", id, result });
    if (method === "initialize") {
      reply({ protocolVersion: 1, agentCapabilities: mcpKind === "http" ? { mcpCapabilities: { http: true } } : {} });
    } else if (method === "session/new") {
      const expected =
        mcpKind === "http" ? [{ name: "edge", type: "http", url: "http://localhost:7654/mcp", headers: [] }] :
        mcpKind === "stdio" ? [{ name: "edge", command, args: mcpArgs, env: [] }] : [];
      assert.deepEqual(params.mcpServers, expected);
      reply({
        sessionId,
        modes: { currentModeId: "default", availableModes: [{ id: "default" }, { id: "plan" }] },
      });
    } else if (method === "session/set_mode") {
      reply({});
    } else if (method === "session/prompt") {
      assert.equal(params.sessionId, sessionId);
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } },
      });
      reply({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 1 } });
    }
  }
}

function fixture(t, provider, { mode = "default", workspace = true, mcpKind = "none", overrides = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ade-harness-"));
  const workspacePath = join(root, "workspace"), directory = join(root, "state"), script = join(root, "client.mjs");
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  mkdirSync(workspacePath);
  mkdirSync(directory);
  writeFileSync(script, "await (" + stub.toString() + ")();\n");
  const allowed = workspace && mode !== "plan" && mode !== "read-only" && !overrides.temporaryProfile;
  const mcpServer =
    mcpKind === "stdio"
      ? { id: "edge", browser: true, transport: "stdio", command: process.execPath, args: ["server.mjs", "--browser", "msedge"], read_only: false }
      : mcpKind === "http" || mcpKind === "http-unsupported"
        ? { id: "edge", browser: true, transport: "http", url: "http://localhost:7654/mcp", read_only: false }
        : undefined;
  const command = { file: process.execPath, args: [script, provider, allowed ? "on" : "off", mcpKind] };
  const turn = {
    provider,
    mode,
    directory,
    workspaceId: workspace ? randomUUID() : undefined,
    workspacePath: workspace ? workspacePath : undefined,
    ownerId: "desktop",
    threadId: null,
    prompt: "Inspect with Edge",
    signal: AbortSignal.timeout(20000),
    allowedMcpServers: mcpServer ? [mcpServer] : [],
    onEvent() {},
    ...overrides,
  };
  const invoke = () => provider === "ext:sample"
    ? runAcpAdapter({ kind: "acp", name: "Sample", command: command.file, args: command.args },
      { ...turn, cwd: workspacePath })
    : execute(turn, command);
  return { turn, workspacePath, run: invoke };
}

for (const provider of ["claude", "gemini", "antigravity", "ext:sample"]) {
  test(provider + " allows native browser and approved browser MCP by default on project turns", async t => {
    assert.equal((await fixture(t, provider).run()).text, "done");
    assert.equal((await fixture(t, provider, { mcpKind: "stdio" }).run()).text, "done");
  });
}

for (const provider of ["claude", "gemini", "antigravity"]) {
  test(provider + " disables browser in plan, text-only and temporary profile turns", async t => {
    assert.equal((await fixture(t, provider, { mode: "plan" }).run()).text, "done");
    assert.equal((await fixture(t, provider, { workspace: false }).run()).text, "done");
    assert.equal((await fixture(t, provider, { overrides: { temporaryProfile: true } }).run()).text, "done");
  });
}

for (const provider of ["antigravity", "ext:sample"]) {
  test(provider + " passes HTTP browser MCP when supported and skips it gracefully otherwise", async t => {
    assert.equal((await fixture(t, provider, { mcpKind: "http" }).run()).text, "done");
    assert.equal((await fixture(t, provider, { mcpKind: "http-unsupported" }).run()).text, "done");
  });
}

test("Gemini project turns still work when workspace has .gemini/settings.json and when switching to plan mode", async t => {
  const { turn, workspacePath, run } = fixture(t, "gemini");
  mkdirSync(join(workspacePath, ".gemini"));
  writeFileSync(join(workspacePath, ".gemini", "settings.json"), JSON.stringify({ mcpServers: {} }));
  assert.equal((await run()).text, "done");
  assert.match(readFileSync(join(turn.directory, "session.toml"), "utf8"), /browser_agent/);
});
