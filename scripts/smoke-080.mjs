#!/usr/bin/env node
/**
 * 0.8.0 End-to-End Runtime Smoke Test (isolated temp store, real HTTP loopback servers,
 * real PhoneHost pairing/RPC, real ade CLI subprocesses, frontend asset and syntax checks).
 * Never touches user sessions, projects, or running ADE processes.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCore } from "../dist/core.js";
import { PhoneHost } from "../dist/phone/index.js";

const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-smoke-080-")));
const store = join(base, "store");
const proj = join(base, "project");
const pluginDir = join(base, "demo-plugin");
const results = [];

function pass(name, detail = "") {
  results.push({ name, ok: true, detail });
  console.log(`PASS  ${name}${detail ? " — " + detail : ""}`);
}

async function waitFor(fn, label, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for " + label);
}

// 1. Real loopback HTTP server simulating Feishu/DingTalk/WeCom + OpenAI/Anthropic compat APIs
const receivedHooks = [];
const mockServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    const parsed = body ? JSON.parse(body) : {};
    if (req.url?.startsWith("/hook/")) {
      receivedHooks.push({ path: req.url, body: parsed });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 0, msg: "ok" }));
      return;
    }
    if (req.url === "/v1/chat/completions") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ message: { content: "SMOKE-OPENAI-OK" } }],
        usage: { prompt_tokens: 12, completion_tokens: 4 },
      }));
      return;
    }
    if (req.url === "/v1/messages") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        content: [{ type: "text", text: "SMOKE-ANTHROPIC-OK" }],
        usage: { input_tokens: 11, output_tokens: 3 },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
});

let core;
let phoneHost;

try {
  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const port = mockServer.address().port;
  const loopback = `http://127.0.0.1:${port}`;
  pass("Loopback HTTP server started", loopback);

  // Prepare isolated project with .ade/skills + .ade/playbooks + Git init
  mkdirSync(join(proj, ".ade", "skills", "smoke-skill"), { recursive: true });
  mkdirSync(join(proj, ".ade", "playbooks"), { recursive: true });
  writeFileSync(join(proj, "index.html"), "<html><body>Smoke</body></html>");
  writeFileSync(join(proj, ".ade", "skills", "smoke-skill", "SKILL.md"), "---\nname: smoke-skill\ndescription: Smoke test cross-agent skill\n---\nAlways verify output.\n");
  writeFileSync(join(proj, ".ade", "playbooks", "smoke-pb.json"), JSON.stringify({
    id: "smoke-pb",
    name: "冒烟项目蓝图",
    description: "项目目录蓝图",
    nodes: [{ id: "step1", name: "检查", kind: "inspect", depends_on: [], instruction: "检查首页" }],
  }));
  execFileSync("git", ["init", "-q"], { cwd: proj });
  execFileSync("git", ["config", "user.name", "Smoke"], { cwd: proj });
  execFileSync("git", ["config", "user.email", "smoke@example.com"], { cwd: proj });
  execFileSync("git", ["add", "."], { cwd: proj });
  execFileSync("git", ["commit", "-qm", "seed"], { cwd: proj });

  // Prepare declarative plugin pack
  mkdirSync(join(pluginDir, "skills", "plugin-qa"), { recursive: true });
  mkdirSync(join(pluginDir, "playbooks"), { recursive: true });
  writeFileSync(join(pluginDir, "plugin.json"), JSON.stringify({
    id: "smoke-pack",
    name: "冒烟测试套件",
    version: "1.0.0",
    description: "测试声明式插件包全链路",
    permissions: ["skills", "playbooks", "mcp_templates"],
  }));
  writeFileSync(join(pluginDir, "skills", "plugin-qa", "SKILL.md"), "---\nname: plugin-qa\ndescription: QA checklist\n---\nVerify all checks.\n");
  writeFileSync(join(pluginDir, "playbooks", "pack-pb.json"), JSON.stringify({
    id: "pack-pb",
    name: "插件蓝图",
    nodes: [{ id: "qa", name: "质量复核", kind: "inspect", depends_on: [], instruction: "复核质量" }],
  }));
  writeFileSync(join(pluginDir, "mcp.json"), JSON.stringify({
    mcpServers: { docs_ro: { transport: "http", url: `${loopback}/mcp`, read_only: true } },
  }));

  // 2. Start isolated Core with observable mock model runner
  const capturedTurns = [];
  core = createCore(
    store,
    async (turn) => {
      capturedTurns.push({
        provider: turn.provider,
        model: turn.model,
        mode: turn.mode,
        allowedMcp: (turn.allowedMcpServers || []).map((s) => s.id),
        promptHasPreviewCheck: turn.prompt.includes("preview_checks"),
        promptHasHeavyModel: turn.prompt.includes("gemini-heavy-expensive"),
      });
      const native = turn.threadId || randomUUID();
      turn.onEvent({ kind: "thread", text: native });
      turn.onModel?.(turn.model || "gpt-smoke-default");
      if (turn.responseFormat === "json") {
        if (turn.prompt.includes("你是独立验收者")) {
          return {
            threadId: native,
            text: JSON.stringify({ summary: "结合预览证据全部通过", checks: [{ id: "c1", status: "passed", evidence: "已核对首页与预览证据" }] }),
            inputTokens: 20, outputTokens: 15,
          };
        }
        return {
          threadId: native,
          text: JSON.stringify({
            criteria: [{ id: "c1", title: "首页交付并核对预览" }],
            reviewer: { provider: "claude", model: "claude-sonnet-5-5", reason: "独立只读验收" },
            nodes: [
              { id: "n1", name: "更新首页", kind: "write", agent: "antigravity", model: "gemini-heavy-expensive", reason: "写页面", depends_on: [], review_after: true, skills: ["smoke-skill"], instruction: "更新 index.html" },
            ],
          }),
          inputTokens: 20, outputTokens: 20,
        };
      }
      if (turn.prompt.includes("测试直接删除工作流")) {
        return {
          threadId: native,
          text: JSON.stringify({ nodes: [{ id: "a", name: "步骤A", instruction: "做A", agent: "codex", depends_on: [] }] }),
          inputTokens: 5, outputTokens: 5,
        };
      }
      if (turn.workspacePath && turn.mode !== "read-only" && turn.mode !== "plan") {
        writeFileSync(join(turn.workspacePath, "index.html"), "<html><body>Updated Smoke</body></html>");
      }
      return { threadId: native, text: "已更新 [./index.html](./index.html) 与 [index.html](index.html)", inputTokens: 15, outputTokens: 10 };
    },
    async () => [
      { id: "codex", available: true },
      { id: "antigravity", available: true },
      { id: "claude", available: true },
    ],
    async (provider) => {
      if (provider === "antigravity") {
        return { models: [{ id: "gemini-heavy-expensive", name: "Expensive" }, { id: "gemini-3-flash", name: "Flash" }], source: "cli" };
      }
      if (provider === "claude") {
        return { models: [{ id: "claude-opus-heavy", name: "Opus" }, { id: "claude-sonnet-5-5", name: "Sonnet" }], source: "cli" };
      }
      return { models: [{ id: "gpt-6.2-sol", name: "Sol" }], source: "cli" };
    }
  );
  await core.scan();
  const desktop = { clientId: "desktop" };
  const ws = core.workspaces.add(proj).id;

  // Smoke A: Declarative Plugin install + Playbooks + Cross-agent Skills + Controlled MCP
  const prev = await core.dispatch("plugin.preview", { source_dir: pluginDir }, desktop);
  assert.equal(prev.counts.skills, 1);
  await core.dispatch("plugin.install", { source_dir: pluginDir }, desktop);
  const skills = await core.dispatch("composer.list", { provider: "claude", kind: "skill", query: "", workspace_id: ws, refresh: true }, desktop);
  assert.ok(skills.items.some((i) => i.name === "smoke-skill"), "project .ade/skills loaded");
  assert.ok(skills.items.some((i) => i.name === "plugin-qa"), "plugin skill loaded");
  const pbs = await core.dispatch("playbook.list", { workspace_id: ws }, desktop);
  assert.ok(pbs.items.some((p) => p.id === "fullstack-feature"));
  assert.ok(pbs.items.some((p) => p.id === "project:smoke-pb"));
  assert.ok(pbs.items.some((p) => p.id === "plugin:smoke-pack:pack-pb"));
  pass("Phase 1: Plugin install + Cross-agent skills + Builtin/Project/Plugin Playbooks", `${pbs.items.length} playbooks`);

  await core.dispatch("mcp.register", { id: "write_tool", name: "Write Tool", transport: "http", url: `${loopback}/mcp-rw`, read_only: false }, desktop);
  await core.dispatch("mcp.grant", { workspace_id: ws, server_ids: ["docs_ro", "write_tool"] }, desktop);
  const mcpListed = await core.dispatch("mcp.list", { workspace_id: ws }, desktop);
  assert.equal(mcpListed.servers.filter((s) => s.enabled_for_workspace).length, 2);
  pass("Phase 1: Controlled MCP whitelist granted for project", "docs_ro (RO) + write_tool (RW)");

  // Smoke B: Real HTTP Hooks (Feishu + DingTalk) + Real HTTP Adapters (OpenAI + Anthropic compat)
  const hk = await core.dispatch("hook.save", {
    name: "冒烟飞书通知",
    channel: "feishu",
    url: `${loopback}/hook/feishu`,
    events: ["plan_ready", "review_waiting", "team_ready"],
    workspace_id: ws,
    enabled: true,
  }, desktop);
  const testDeliv = await core.dispatch("hook.test", { id: hk.hook.id }, desktop);
  assert.equal(testDeliv.delivery.ok, true);
  assert.equal(receivedHooks.length, 1);
  pass("Phase 2: Feishu Hook live HTTP delivery", `status=${testDeliv.delivery.status}`);

  await core.dispatch("adapter.save", { id: "local-openai", name: "Local OpenAI", kind: "openai_compat", base_url: `${loopback}/v1`, model: "deepseek-chat", enabled: true }, desktop);
  await core.dispatch("adapter.save", { id: "local-anthropic", name: "Local Anthropic", kind: "anthropic_compat", base_url: `${loopback}/v1`, model: "claude-lite", enabled: true }, desktop);
  const ad1 = await core.dispatch("adapter.test", { id: "local-openai" }, desktop);
  const ad2 = await core.dispatch("adapter.test", { id: "local-anthropic" }, desktop);
  assert.equal(ad1.result.summary, "SMOKE-OPENAI-OK");
  assert.equal(ad2.result.summary, "SMOKE-ANTHROPIC-OK");
  pass("Phase 3: OpenAI & Anthropic compat adapters live HTTP calls", `${ad1.result.summary}, ${ad2.result.summary}`);

  // Smoke C: Global Per-Agent Default Model Lock + Full DAG + Hook Auto-Fire + Preview Check + MCP Enforcement + Artifacts Dedup + Playback + Node Workspace
  await core.dispatch("agent.defaults.set", {
    lock_in_dag: true,
    models: { codex: "gpt-6.2-sol", antigravity: "gemini-3-flash", claude: "claude-sonnet-5-5" },
  }, desktop);

  const created = await core.dispatch("session.create", {
    request_id: randomUUID(),
    provider: "codex",
    workspace_id: ws,
    prompt: "执行冒烟 DAG",
    team: { orchestration: "dag", routing: "auto", confirmPlan: true, auto: false, reviewPolicy: "key", independentReview: true },
  }, desktop);
  const sid = created.session.session_id;
  const planned = await waitFor(async () => {
    const s = (await core.dispatch("session.get", { id: sid }, desktop)).session;
    return s.team.phase === "planned" ? s : null;
  }, "planned");
  // Verify default model lock overrode planner's gemini-heavy-expensive!
  const writeStep = planned.team.steps.find((st) => st.kind === "write");
  assert.equal(writeStep.model, "gemini-3-flash", "locked default model enforced");
  assert.equal(capturedTurns[0].promptHasHeavyModel, false, "heavy model excluded from planner catalog");
  await waitFor(() => receivedHooks.some((h) => h.body.card?.header?.title?.content?.includes("计划已生成")), "plan_ready hook");
  pass("DAG Global Default Lock + plan_ready Feishu Hook auto-fired");

  // Dispatch -> awaiting_review
  await core.dispatch("session.command", { id: sid, action: "team", operation: "dispatch", revision: planned.revision, request_id: randomUUID() }, desktop);
  const atReview = await waitFor(async () => {
    const s = (await core.dispatch("session.get", { id: sid }, desktop)).session;
    return s.team.phase === "awaiting_review" ? s : null;
  }, "awaiting_review");
  await waitFor(() => receivedHooks.some((h) => h.body.card?.header?.title?.content?.includes("人工审核")), "review_waiting hook");

  // Record preview check at review gate -> approve -> ready
  const rec = await core.dispatch("session.command", {
    id: sid, action: "team", operation: "record_preview_check",
    url: `${loopback}/`, viewport: "phone (390x780)", passed: true, summary: "冒烟手机视口正常无溢出",
    revision: atReview.revision, request_id: randomUUID(),
  }, desktop);
  await core.dispatch("session.command", {
    id: sid, action: "team", operation: "approve_step", node_id: atReview.team.reviewId,
    revision: rec.session.revision, request_id: randomUUID(),
  }, desktop);
  const ready = await waitFor(async () => {
    const s = (await core.dispatch("session.get", { id: sid }, desktop)).session;
    return s.team.phase === "ready" ? s : null;
  }, "ready");
  await waitFor(() => receivedHooks.some((h) => h.body.card?.header?.title?.content?.includes("最终验收")), "team_ready hook");

  // Verify MCP enforcement: write turn got both docs_ro & write_tool, read-only review turn got ONLY docs_ro!
  const writeTurn = capturedTurns.find((t) => t.provider === "antigravity");
  const reviewTurn = capturedTurns.find((t) => t.provider === "claude");
  assert.deepEqual(writeTurn.allowedMcp.sort(), ["docs_ro", "write_tool"]);
  assert.deepEqual(reviewTurn.allowedMcp, ["docs_ro"], "read-only reviewer never receives write MCP");
  assert.equal(reviewTurn.promptHasPreviewCheck, true, "reviewer received preview_checks evidence");
  assert.equal(ready.team.criteria[0].status, "passed");

  // Artifacts dedup (./index.html + index.html -> 1 entry)
  const arts = await core.dispatch("artifact.list", { id: sid }, desktop);
  assert.equal(arts.items.filter((i) => i.name === "index.html").length, 1);

  // Playback + Replay Preview + Node Workspace retain/release + Permission Diagnose + Multi-Host + Triggers
  const pbRes = await core.dispatch("session.command", { id: sid, action: "team", operation: "playback" }, desktop);
  assert.equal(pbRes.playback.readonly, true);
  assert.ok(Array.isArray(pbRes.playback.timeline[0].attempts));
  const rpRes = await core.dispatch("session.command", { id: sid, action: "team", operation: "replay_preview", node_id: writeStep.id }, desktop);
  assert.equal(rpRes.preview.node_id, writeStep.id);
  assert.ok(Array.isArray(rpRes.preview.invalidated_downstream));
  assert.ok(Array.isArray(rpRes.preview.preserved_branches));
  const retained = await core.dispatch("workspace.node.retain", { session_id: sid, node_id: writeStep.id }, desktop);
  assert.ok(retained.workspace.id);
  const rel = await core.dispatch("workspace.node.release", { id: retained.workspace.id }, desktop);
  assert.equal(rel.released, true);
  const permDiag = await core.dispatch("permission.diagnose", { session_id: sid, workspace_id: ws }, desktop);
  assert.equal(permDiag.report.entries.length, 5);
  await core.dispatch("host.register", { id: "lab-host", name: "测试主机" }, desktop);
  const hlist = await core.dispatch("host.list", {}, desktop);
  assert.ok(hlist.hosts.some((h) => h.id === "lab-host"));
  await core.dispatch("host.revoke", { id: "lab-host" }, desktop);
  const trig = await core.dispatch("trigger.create", { name: "冒烟巡检", kind: "schedule", interval_seconds: 3600, workspace_id: ws, prompt: "检查状态" }, desktop);
  const fired = await core.dispatch("trigger.fire", { id: trig.trigger.id }, desktop);
  assert.ok(fired.run && (fired.run.status === "triggered" || fired.run.status === "gated"), `unexpected trigger fire status: ${fired.run?.status}`);
  // The trigger acknowledges enqueue, not completion. Its first baseline,
  // writer and final checkpoint share the project with the rewind smoke.
  if (fired.run.status === "triggered") {
    assert.ok(fired.run.session_id, "trigger should return the actual session id");
    const done = await waitFor(async () => {
      const {session} = await core.dispatch("session.status", {id:fired.run.session_id}, desktop);
      return ["running","reviewing"].includes(session.status) ? null : session;
    }, "triggered chat completed");
    assert.equal(done.status, "idle");
    await core.waitForSnapshots(ws);
  }
  await core.dispatch("trigger.toggle", { id: trig.trigger.id, enabled: false }, desktop);
  await core.dispatch("trigger.delete", { id: trig.trigger.id }, desktop);
  pass("DAG Full Lifecycle: Preview Evidence + RO-MCP Isolation + Dedup + Playback + Workspaces + Perm + Host + Triggers");

  // Smoke D: Standalone Workflow direct delete + Session Fork & Rewind Preview
  const wf = await core.dispatch("workflow.create", { request_id: randomUUID(), provider: "codex", goal: "测试直接删除工作流" }, desktop);
  const wfReady = await waitFor(async () => {
    const w = (await core.dispatch("workflow.get", { id: wf.workflow.id }, desktop)).workflow;
    return w.status === "review_ready" ? w : null;
  }, "workflow review_ready");
  const wfDel = await core.dispatch("workflow.command", { id: wfReady.id, action: "delete", revision: wfReady.revision, request_id: randomUUID() }, desktop);
  assert.equal(wfDel.deleted, true);
  assert.equal(existsSync(join(store, "workflows", wfReady.id + ".json")), false);

  // Accept team so session is idle, then Fork & Rewind Preview
  await core.dispatch("session.command", { id: sid, action: "team", operation: "accept", revision: ready.revision, request_id: randomUUID() }, desktop);
  const idleSess = (await core.dispatch("session.get", { id: sid }, desktop)).session;
  const forked = await core.dispatch("session.command", { id: sid, action: "fork", revision: idleSess.revision, request_id: randomUUID() }, desktop);
  assert.ok(forked.session.session_id && forked.session.session_id !== sid);
  const targetSeq = forked.session.events.find((e) => e.kind === "assistant" || e.kind === "user")?.sequence ?? 1;
  const rewPrev = await core.dispatch("session.command", { id: forked.session.session_id, action: "rewind_preview", to_sequence: targetSeq }, desktop);
  assert.ok(rewPrev.safe_mode === "fork_only" || rewPrev.safe_mode === "checkpoint_verified");

  // Smoke D2: New Default Zero-Gate Full-Auto Collaboration -> direct accepted + 1-step session delete
  const autoTeam = await core.dispatch("session.create", {
    request_id: randomUUID(),
    provider: "codex",
    workspace_id: ws,
    prompt: "默认全自动零卡点冒烟，我想看下首页并直接完成",
    team: { orchestration: "dag", routing: "auto" },
  }, desktop);
  const autoAccepted = await waitFor(async () => {
    const s = (await core.dispatch("session.get", { id: autoTeam.session.session_id }, desktop)).session;
    if (["planned", "awaiting_review", "ready"].includes(s.team.phase)) {
      throw new Error(`Unexpected gate in default full-auto mode: ${s.team.phase}`);
    }
    return s.team.phase === "accepted" ? s : null;
  }, "default full-auto accepted");
  assert.equal(autoAccepted.team.reviewPolicy, "auto");
  assert.equal(autoAccepted.team.independentReview, false);
  const openTeamToDel = await core.dispatch("session.create", {
    request_id: randomUUID(),
    provider: "codex",
    workspace_id: ws,
    prompt: "待确认状态下直接一键删除协作会话",
    team: { orchestration: "dag", routing: "auto", confirmPlan: true },
  }, desktop);
  const openPlanned = await waitFor(async () => {
    const s = (await core.dispatch("session.get", { id: openTeamToDel.session.session_id }, desktop)).session;
    return s.team.phase === "planned" ? s : null;
  }, "open planned team");
  const openDelRes = await core.dispatch("session.command", {
    id: openPlanned.session_id,
    action: "delete",
    revision: openPlanned.revision,
    request_id: randomUUID(),
  }, desktop);
  assert.equal(openDelRes.deleted, true);
  pass("Workflow Direct Delete + Default Full-Auto DAG + Open Team 1-Step Delete + Session Fork + Rewind Preview");

  // Smoke E: Real PhoneHost LAN Gateway Static Assets + HTTP/Cookie/CSRF RPC + Mobile 403 Security Boundary
  phoneHost = new PhoneHost({
    port: 0,
    assets: join(process.cwd(), "web"),
    dispatch: (method, body) => core.dispatch(method, body, { clientId: "mobile:smoke-phone" }),
  });
  const startedPhone = await phoneHost.start("");
  for (const assetPath of ["/", "/app.js", "/ecosystem.js", "/team.js", "/team-state.js", "/team-recommend.js", "/history.js", "/mobile-monitor.js", "/emqx.js", "/vendor/mqtt.js"]) {
    const assetRes = await fetch(startedPhone.origin + assetPath);
    assert.equal(assetRes.status, 200, `PhoneHost asset ${assetPath} must return 200, got ${assetRes.status}`);
    if (assetPath === "/team-state.js") {
      assert.match(assetRes.headers.get("content-type"), /javascript/);
      assert.match(await assetRes.text(), /export function teamComposer\(/);
    }
    if (assetPath === "/team-recommend.js") {
      assert.match(assetRes.headers.get("content-type"), /javascript/);
      assert.match(await assetRes.text(), /export function draftRecommendation\(/);
    }
  }
  const issued = phoneHost.issue();
  const pairRes = await fetch(startedPhone.origin + "/remote/pair", {
    method: "POST",
    headers: { "content-type": "application/json", origin: startedPhone.origin },
    body: JSON.stringify({ code: issued.code, name: "Smoke Android" }),
  });
  assert.equal(pairRes.status, 200, `PhoneHost /remote/pair should return 200, got ${pairRes.status}`);
  const pairBody = await pairRes.json();
  const cookie = pairRes.headers.get("set-cookie")?.split(";")[0] || "";
  assert.ok(cookie.startsWith("ade_phone="), "pair must issue ade_phone cookie");
  assert.ok(typeof pairBody.csrf === "string" && pairBody.csrf.length > 8, "pair must return csrf token");
  const rpcCall = async (method, body = {}) => {
    const res = await fetch(startedPhone.origin + "/rpc", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: startedPhone.origin,
        cookie,
        "x-csrf-token": pairBody.csrf,
      },
      body: JSON.stringify({ method, body }),
    });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  for (const m of [
    "agent.defaults.get",
    "playbook.list",
    "mcp.list",
    "hook.list",
    "adapter.list",
    "plugin.list",
    "host.list",
    "trigger.list",
    "workspace.node.list",
    "permission.diagnose",
  ]) {
    const r = await rpcCall(m, {});
    assert.equal(r.status, 200, `PhoneHost ${m} should return 200, got ${r.status}`);
  }
  const blockedInstall = await rpcCall("plugin.install", { source_dir: pluginDir });
  assert.equal(blockedInstall.status, 403, "PhoneHost must reject plugin.install from mobile");
  pass("Real PhoneHost Static Assets + HTTP/Cookie/CSRF RPC + Mobile 403 Security Boundary", startedPhone.origin);

  // Smoke F: Real ade-cli.mjs subprocess across ALL subcommands
  for (const sub of ["status", "playbooks", "mcp", "hooks", "adapters", "plugins", "triggers"]) {
    const out = execFileSync(process.execPath, ["scripts/ade-cli.mjs", sub, "--store", store, "--json"], { encoding: "utf8" });
    const parsed = JSON.parse(out);
    assert.ok(parsed && typeof parsed === "object", `ade ${sub} returned valid JSON`);
  }
  pass("Real ade CLI Subprocess Smoke (all 7 commands)");

  // Smoke G: Syntax check of all edited/new frontend web modules & UI E2E script
  const modules = ["web/app.js", "web/team.js", "web/team-state.js", "web/team-recommend.js", "web/workbench.js", "web/rail-menu.js", "web/ecosystem.js",
    "web/views.js", "web/settings.js", "web/git-desk.js", "web/delivery.js", "web/mobile-continuity.js", "web/dag-tools.js",
    "scripts/ui-team-e2e.mjs"];
  for (const mod of modules) {
    execFileSync(process.execPath, ["--check", mod], { encoding: "utf8" });
  }
  pass(`Frontend Web Modules & UI E2E Syntax Smoke (${modules.length} ESM files)`);

  console.log(`\nALL ${results.length} RUNTIME SMOKE CHECKS PASSED!`);
} finally {
  await phoneHost?.stop().catch(() => {});
  core?.stop();
  await new Promise((resolve) => mockServer.close(resolve));
  rmSync(base, { recursive: true, force: true, maxRetries: 5 });
}
