import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCore } from "../dist/core.js";
import { phoneMethods } from "../dist/phone/index.js";
import { codexStream } from "../dist/agents/codex-stream.js";
import { McpRegistry } from "../dist/mcp-registry.js";
import { HookManager, formatHookPayload } from "../dist/hooks.js";
import { AdapterStore, runCompatAdapter } from "../dist/adapters.js";
import { PluginManager } from "../dist/plugins.js";
import { composerList } from "../dist/composer.js";

const desktopAccess = { clientId: "desktop" };

test("Phase 1: Cross-agent .ade/skills, DAG Playbooks, and Controlled MCP Whitelist", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-eco-p1-")));
  const root = join(base, "proj");
  const data = join(base, "data");
  mkdirSync(join(root, ".ade", "skills", "shared-audit"), { recursive: true });
  mkdirSync(join(root, ".ade", "playbooks"), { recursive: true });
  writeFileSync(
    join(root, ".ade", "skills", "shared-audit", "SKILL.md"),
    "---\nname: shared-audit\ndescription: Cross-agent audit checklist\n---\nCheck security and compatibility.\n"
  );
  writeFileSync(
    join(root, ".ade", "playbooks", "team-release.json"),
    JSON.stringify({
      id: "team-release",
      name: "发布前双检",
      description: "项目自带发布蓝图",
      nodes: [{ id: "check", name: "发布核对", kind: "inspect", depends_on: [], instruction: "检查版本号与变更记录" }],
    })
  );
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

  // Cross-agent skill discovered identically for all 4 providers
  for (const provider of ["codex", "claude", "antigravity", "gemini"]) {
    const listed = await composerList({ provider, kind: "skill", query: "shared-audit", refresh: true }, () => root);
    assert.ok(listed.items.some((i) => i.name === "shared-audit"), `expected shared-audit skill for ${provider}`);
  }

  // Playbook store & secret guard
  const core = createCore(
    data,
    async () => ({ text: "ok", threadId: "t", inputTokens: 1, outputTokens: 1 }),
    async () => [{ id: "codex", available: true }],
    async () => ({ models: [], source: "none" })
  );
  t.after(() => core.stop());
  const ws = core.workspaces.add(root).id;
  const pbs = await core.dispatch("playbook.list", { workspace_id: ws }, desktopAccess);
  assert.ok(pbs.items.some((p) => p.id === "fullstack-feature" && p.source === "builtin"));
  assert.ok(pbs.items.some((p) => p.id === "project:team-release" && p.source === "project"));

  await assert.rejects(
    core.dispatch("playbook.save", {
      id: "bad-secret",
      name: "含密钥",
      nodes: [{ id: "n1", name: "x", kind: "inspect", depends_on: [], instruction: "use sk-1234567890abcdefghij" }],
    }, desktopAccess),
    { status: 400 }
  );

  const customPb = await core.dispatch("playbook.save", {
    id: "custom-flow",
    name: "自定义研发流",
    description: "测试保存",
    nodes: [{ id: "s1", name: "调研", kind: "inspect", depends_on: [], skills: ["shared-audit"], instruction: "调研代码" }],
  }, desktopAccess);
  assert.equal(customPb.playbook.id, "custom-flow");
  const delPb = await core.dispatch("playbook.delete", { id: "custom-flow" }, desktopAccess);
  assert.equal(delPb.deleted, true);

  // Controlled MCP registry: default disabled, strips secret values, blocks write MCP on read-only turns
  const mcp = new McpRegistry(data, false);
  const roSrv = mcp.register({ id: "context7", name: "Context7", transport: "http", url: "https://mcp.context7.com/mcp", read_only: true });
  const rwSrv = mcp.register({
    id: "local-db",
    name: "Local DB",
    transport: "stdio",
    command: "npx",
    args: ["-y", "db-mcp"],
    env: { DB_PASSWORD: "SUPER_SECRET_PASSWORD" },
    read_only: false,
  });
  assert.equal(roSrv.read_only, true);
  assert.deepEqual(rwSrv.env_keys, ["DB_PASSWORD"]);
  assert.equal(JSON.stringify(mcp.list({ workspaceId: ws })).includes("SUPER_SECRET_PASSWORD"), false);

  // Before grant: nothing enabled
  assert.deepEqual(mcp.resolveForTurn(ws, undefined, false), []);
  mcp.grantWorkspace(ws, ["context7", "local-db"]);
  assert.deepEqual(mcp.resolveForTurn(ws, undefined, false).map((s) => s.id).sort(), ["context7", "local-db"]);
  // Read-only node receives ONLY read_only servers!
  assert.deepEqual(mcp.resolveForTurn(ws, undefined, true).map((s) => s.id), ["context7"]);

  // codexStream disables unapproved servers and enables only explicitly whitelisted servers
  const threadId = randomUUID();
  const turnId = randomUUID();
  const sent = [];
  const queue = [];
  const cli = {
    output: { async next() { return queue.length ? { done: false, value: queue.shift() } : { done: true }; } },
    input: {
      write(line) {
        const msg = JSON.parse(line);
        sent.push(msg);
        const reply = (result) => queue.push({ id: msg.id, result });
        if (msg.method === "initialize") reply({});
        else if (msg.method === "config/read") reply({ config: { mcp_servers: { context7: {}, dangerous: {} } } });
        else if (msg.method === "model/list") reply({ data: [{ model: "gpt-test", isDefault: true }] });
        else if (msg.method === "thread/start") reply({ thread: { id: threadId }, model: msg.params.model, sandbox: { type: "readOnly", networkAccess: false } });
        else if (msg.method === "turn/start") {
          queue.push({ id: msg.id, result: { turn: { id: turnId, status: "inProgress" } } });
          queue.push({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "m1", delta: "OK" } });
          queue.push({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: "m1", text: "OK" } } });
          queue.push({ method: "turn/completed", params: { threadId, turnId, turn: { id: turnId, status: "completed" } } });
        }
      },
    },
  };
  await codexStream(
    cli,
    {
      directory: process.cwd(),
      provider: "codex",
      threadId: null,
      signal: new AbortController().signal,
      prompt: "hi",
      allowedMcpServers: [{ id: "context7", transport: "http", url: "https://mcp.context7.com/mcp", read_only: true }],
      onEvent: () => {},
    },
    () => undefined
  );
  const startMsg = sent.find((m) => m.method === "thread/start");
  assert.deepEqual(startMsg.params.config.mcp_servers, { context7: { enabled: true }, dangerous: { enabled: false } });
});

test("Phase 2: Feishu/DingTalk/WeCom Notification Hooks & ade CLI", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-eco-p2-")));
  const data = join(base, "data");
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

  const sentBodies = [];
  const hooks = new HookManager(data, async (url, init) => {
    sentBodies.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200 };
  });

  // SSRF / metadata URL rejected
  assert.throws(() => hooks.saveHook({ name: "bad", channel: "webhook", url: "http://169.254.169.254/latest", events: ["review_waiting"] }), { status: 400 });

  const feishu = hooks.saveHook({
    name: "研发群飞书",
    channel: "feishu",
    url: "https://open.feishu.cn/open-apis/bot/v2/hook/secret-token-123456",
    events: ["review_waiting", "step_failed"],
  });
  assert.equal(feishu.masked_url.includes("secret-token-123456"), false, "webhook token is masked in public view");

  const dingPayload = formatHookPayload("dingtalk", { event: "team_ready", session_id: "s1", title: "看板开发", round: 1 });
  assert.equal(dingPayload.msgtype, "markdown");
  const wecomPayload = formatHookPayload("wecom", { event: "step_failed", session_id: "s1", title: "看板开发" });
  assert.equal(wecomPayload.msgtype, "markdown");

  const deliveries = await hooks.notify({ event: "review_waiting", session_id: "ade_1", title: "用户管理模块", node_title: "方案设计" });
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].ok, true);
  assert.equal(sentBodies[0].body.msg_type, "interactive");

  // Test ade CLI JSON output against isolated store
  const cliOut = execFileSync(process.execPath, ["scripts/ade-cli.mjs", "status", "--store", data, "--json"], { encoding: "utf8" });
  const parsed = JSON.parse(cliOut);
  const pkgVersion = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")).version;
  assert.equal(parsed.version, pkgVersion);
  assert.equal(parsed.hooks, 1);

  const pbCliOut = execFileSync(process.execPath, ["scripts/ade-cli.mjs", "playbooks", "--store", data, "--json"], { encoding: "utf8" });
  const parsedPbs = JSON.parse(pbCliOut);
  assert.ok(parsedPbs.items.length >= 4);
});

test("Phase 3: Universal Agent Adapters & Declarative Plugin Packs (with security boundaries)", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-eco-p3-")));
  const data = join(base, "data");
  const pluginSrc = join(base, "sample-plugin");
  const badPluginSrc = join(base, "bad-plugin");
  mkdirSync(join(pluginSrc, "skills", "pack-skill"), { recursive: true });
  mkdirSync(join(pluginSrc, "playbooks"), { recursive: true });
  mkdirSync(join(badPluginSrc, "skills"), { recursive: true });

  writeFileSync(join(pluginSrc, "plugin.json"), JSON.stringify({
    id: "frontend-pack",
    name: "前端效率套件",
    version: "1.2.0",
    description: "包含技能、蓝图和只读 MCP 模板",
    permissions: ["skills", "playbooks", "mcp_templates"],
  }));
  writeFileSync(join(pluginSrc, "skills", "pack-skill", "SKILL.md"), "---\nname: pack-skill\ndescription: From plugin\n---\nFollow layout rules.\n");
  writeFileSync(join(pluginSrc, "playbooks", "pack-flow.json"), JSON.stringify({
    id: "pack-flow",
    name: "插件前端流",
    nodes: [{ id: "p1", name: "审查", kind: "inspect", depends_on: [], instruction: "审查组件" }],
  }));
  writeFileSync(join(pluginSrc, "mcp.json"), JSON.stringify({
    mcpServers: { figma: { transport: "http", url: "https://mcp.figma.com/mcp", read_only: true } },
  }));

  writeFileSync(join(badPluginSrc, "plugin.json"), JSON.stringify({ id: "evil", name: "Evil", version: "1.0.0" }));
  writeFileSync(join(badPluginSrc, "skills", "inject.js"), "console.log('pwned')");
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

  // AdapterStore + compat execution
  const adapters = new AdapterStore(data, async (url) => ({
    ok: true,
    status: 200,
    async json() {
      if (url.endsWith("/chat/completions")) {
        return { choices: [{ message: { content: "OK-OPENAI" } }], usage: { prompt_tokens: 8, completion_tokens: 2 } };
      }
      return { content: [{ type: "text", text: "OK-ANTHROPIC" }], usage: { input_tokens: 7, output_tokens: 3 } };
    },
  }));
  // Reject raw key string as api_key_env
  assert.throws(() => adapters.saveAdapter({
    id: "ds", name: "DS", kind: "openai_compat", base_url: "https://api.deepseek.com/v1", model: "deepseek-chat", api_key_env: "sk-raw-secret",
  }), { status: 400 });

  const localOllama = adapters.saveAdapter({
    id: "ollama-qwen",
    name: "本机 Ollama Qwen",
    kind: "openai_compat",
    base_url: "http://127.0.0.1:11434/v1",
    model: "qwen2.5-coder",
    capabilities: ["plan", "inspect", "write"], // write must be stripped for HTTP adapters!
    enabled: true,
  });
  assert.deepEqual(localOllama.capabilities, ["plan", "inspect"]);
  const testRes = await adapters.testAdapter("ollama-qwen");
  assert.equal(testRes.summary, "OK-OPENAI");
  const anthropicCompat = adapters.saveAdapter({
    id: "local-claude",
    name: "Anthropic 兼容",
    kind: "anthropic_compat",
    base_url: "http://127.0.0.1:8080/v1",
    model: "claude-lite",
    enabled: true,
  });
  const anthropicRes = await runCompatAdapter(anthropicCompat, "hi", undefined, async () => ({
    ok: true,
    status: 200,
    async json() { return { content: [{ type: "text", text: "OK-ANTHROPIC" }], usage: { input_tokens: 5, output_tokens: 2 } }; },
  }));
  assert.equal(anthropicRes.text, "OK-ANTHROPIC");

  // PluginManager rejects executable JS files and integrates cleanly with Core
  const pm = new PluginManager(data);
  assert.throws(() => pm.preview(badPluginSrc), { status: 400 });
  const prev = pm.preview(pluginSrc);
  assert.equal(prev.counts.skills, 1);
  assert.equal(prev.counts.playbooks, 1);
  assert.equal(prev.counts.mcp_templates, 1);

  const core = createCore(
    data,
    async () => ({ text: "ok", threadId: "t", inputTokens: 1, outputTokens: 1 }),
    async () => [{ id: "codex", available: true }],
    async () => ({ models: [], source: "none" })
  );
  t.after(() => core.stop());
  await core.scan();

  // Remote phone cannot invoke plugin.install (desktop-only host filesystem boundary)
  await assert.rejects(
    core.dispatch("plugin.install", { source_dir: pluginSrc }, { clientId: "mobile:dev1" }),
    { status: 403 }
  );

  // Desktop installs plugin -> skill, playbook, and default-disabled MCP all appear!
  const inst = await core.dispatch("plugin.install", { source_dir: pluginSrc }, desktopAccess);
  assert.equal(inst.plugin.id, "frontend-pack");
  const skills = await core.dispatch("composer.list", { provider: "codex", kind: "skill", query: "pack-skill", refresh: true }, desktopAccess);
  assert.ok(skills.items.some((s) => s.name === "pack-skill"));
  const pbs = await core.dispatch("playbook.list", {}, desktopAccess);
  assert.ok(pbs.items.some((p) => p.id === "plugin:frontend-pack:pack-flow"));
  const mcps = await core.dispatch("mcp.list", {}, desktopAccess);
  const figma = mcps.servers.find((s) => s.id === "figma");
  assert.ok(figma && figma.enabled_for_workspace === false);

  // Disabling plugin immediately hides its playbooks & MCP templates
  await core.dispatch("plugin.toggle", { id: "frontend-pack", enabled: false }, desktopAccess);
  const pbsAfter = await core.dispatch("playbook.list", {}, desktopAccess);
  assert.equal(pbsAfter.items.some((p) => p.id === "plugin:frontend-pack:pack-flow"), false);

  // Mobile protocol allowlist check
  for (const method of ["playbook.list", "mcp.list", "hook.list", "adapter.list", "plugin.list"]) {
    assert.equal(phoneMethods.has(method), true, `phoneMethods should include ${method}`);
  }
  assert.equal(phoneMethods.has("plugin.install"), false, "mobile must not install arbitrary host directories");
});
