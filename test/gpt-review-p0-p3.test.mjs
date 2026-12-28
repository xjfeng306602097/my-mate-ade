import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { APP_VERSION, checkLatestRelease, compareSemver } from "../dist/version.js";
import { AdapterStore, computeStaticMatrix, TOP_ADAPTER_IDS } from "../dist/adapters.js";
import { extractPlaybookFromTeam, PlaybookStore } from "../dist/playbooks.js";
import { createTeam } from "../dist/dag/team.js";
import { origin } from "../dist/git-host.js";
import { parseTaskRef } from "../dist/git-pr.js";
import { PluginManager } from "../dist/plugins.js";
import { parseInboundCommand, parseInboundWebhook, verifyDingtalkSignature } from "../dist/inbound-chat.js";
import { createCore } from "../dist/core.js";
import { SettingsDatabase } from "../dist/settings-database.js";
import { auditManifests, auditPackEntry } from "../scripts/audit-release-pack.mjs";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

// ---------------------------------------------------------------------------
// P0: Version management, npm pack whitelist & public/personal isolation
// ---------------------------------------------------------------------------
test("P0: version set to 1.0.0 and packaging manifests stay synchronized", () => {
  const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8"));
  const lock = JSON.parse(readFileSync(join(process.cwd(), "package-lock.json"), "utf8"));
  assert.equal(pkg.version, "1.0.0");
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[""].version, pkg.version);
  assert.equal(APP_VERSION, pkg.version);
  const manifestRes = auditManifests(process.cwd(), pkg.version);
  assert.equal(manifestRes.ok, true, manifestRes.errors.join("; "));
});

test("P0: auditPackEntry blocks binary archives and personal relay configs", () => {
  const bad = auditPackEntry({
    size: 500_000,
    unpackedSize: 1_500_000,
    files: [
      { path: "package.json" },
      { path: "dist/My-Mate-ADE-0.8.13-Windows-x64.zip" },
      { path: "hosted-relay.local.json" },
      { path: "emqx.bin" },
      { path: "accounts.csv" },
    ],
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.includes(".zip")));
  assert.ok(bad.errors.some((e) => e.includes("hosted-relay.local.json")));
  assert.ok(bad.errors.some((e) => e.includes("emqx.bin")));
  assert.ok(bad.errors.some((e) => e.includes("accounts.csv")));

  const entry = {
    size: 1_400_000,
    unpackedSize: 4_800_000,
    files: [
      { path: "package.json" },
      { path: "LICENSE" },
      { path: "NOTICE" },
      { path: "TRADEMARK.md" },
      { path: "README.md" },
      { path: "dist/main.js" },
      { path: "dist/core.js" },
      { path: "dist/preload.cjs" },
      { path: "dist/build-files.cjs" },
      { path: "dist/build-identity.js" },
      { path: "dist/install-check.js" },
      { path: "dist/tournament-suite.js" },
      { path: "dist/workbench-checks.js" },
      { path: "dist/host-graph.js" },
      { path: "dist/integration-checks.js" },
      { path: "web/limits.js" },
      { path: "web/chat-drafts.js" },
      { path: "web/workbench-checks.js" },
      { path: "dist/cli-build-info.json" },
      { path: "dist/task-cli.js" },
      { path: "dist/task-client.js" },
      { path: "dist/orchestrator-spi.js" },
      { path: "dist/orchestrator-loader.js" },
      { path: "dist/project-tests.js" },
      { path: "dist/ci-log.js" },
      { path: "dist/atomic-publish.js" },
      { path: "dist/playbook-schema.js" },
      { path: "dist/tournament-selection.js" },
      { path: "web/build-info.js" },
      { path: "scripts/ade-cli.mjs" },
      { path: "cloudflare-relay/worker.mjs" },
      { path: "cloudflare-relay/wrangler.jsonc" },
      { path: "web/index.html" },
      { path: "web/app.js" },
      { path: "dist/compat-stream.js" },
      { path: "dist/agents/browser-access.js" },
      { path: "dist/agents/codex-browser.js" },
      { path: "dist/sdk.js" },
      { path: "dist/desktop-updates.js" },
      { path: "dist/github-review.js" },
      { path: "dist/playbook-bundle.js" },
      { path: "dist/phone/companion-apk.js" },
      { path: "dist/terminal-bridge.js" },
      { path: "dist/terminal-worker.js" },
      { path: "web/first-task.js" },
      { path: "web/terminal-layout.js" },
      { path: "web/github-review.js" },
      { path: "web/vendor/editor.js" },
      { path: "web/vendor/editor-language.js" },
      { path: "web/vendor/editor.LICENSE.txt" },
      { path: "web/manifest.webmanifest" },
      { path: "web/sw.js" },
    ],
  };
  const good = auditPackEntry(entry);
  assert.equal(good.ok, true, good.errors.join("; "));
  assert.equal(auditPackEntry({...entry, size:3.25*1024*1024+1}).ok,false);
  assert.equal(auditPackEntry({...entry, unpackedSize:12*1024*1024+1}).ok,false);
  const huge = entry.files.map(f=>f.path==="web/vendor/editor-language.js"?{...f,size:4.25*1024*1024+1}:f);
  assert.equal(auditPackEntry({...entry,files:huge}).ok,false);
  for (const required of ["LICENSE", "NOTICE", "TRADEMARK.md", "cloudflare-relay/worker.mjs", "cloudflare-relay/wrangler.jsonc", "dist/task-cli.js",
    "dist/task-client.js", "dist/cli-build-info.json", "web/build-info.js", "dist/build-files.cjs", "dist/build-identity.js", "dist/tournament-selection.js",
    "dist/install-check.js", "dist/tournament-suite.js", "dist/workbench-checks.js", "dist/host-graph.js", "dist/integration-checks.js", "web/limits.js", "web/chat-drafts.js", "web/workbench-checks.js"]) {
    const missing = auditPackEntry({ ...entry, files: entry.files.filter((f) => f.path !== required) });
    assert.ok(missing.errors.some((error) => error.includes(required)));
  }
  assert.equal(auditPackEntry({ ...entry, files: [...entry.files, { path: "cloudflare-relay/.dev.vars" }] }).ok, false);
});

// ---------------------------------------------------------------------------
// P1: ACP registry sync, real capability matrix probe & cross-platform CLI
// ---------------------------------------------------------------------------
test("P1: AdapterStore probes ACP handshake & HTTP compat with explicit capability limitations", async () => {
  const dir = makeTempDir("ade-p1-adapters-");
  try {
    const mockFetch = async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: "deepseek-chat" }] }) });
    const store = new AdapterStore(dir, mockFetch);

    // Save custom ACP adapter pointing to node (always present on PATH)
    store.saveAdapter({
      id: "demo-acp",
      name: "Demo ACP",
      kind: "acp",
      enabled: true,
      capabilities: ["plan", "inspect", "write"],
      command: "node",
      args: ["--version"],
    });

    const acpVer = await store.probeAdapter("demo-acp", {
      handshakeFn: async () => ({
        ok: true,
        agentName: "DemoACP",
        version: "2.1.0",
        loadSession: true,
        switchModel: true,
        latencyMs: 42,
      }),
    });
    assert.equal(acpVer.status, "verified");
    assert.equal(acpVer.version, "2.1.0");
    assert.equal(acpVer.matrix.protocol_verified, true);
    assert.equal(acpVer.matrix.can_write, true);
    assert.equal(acpVer.matrix.can_resume_session, true);

    // HTTP compat adapter explicitly marks read-only limitation
    const httpMatrix = computeStaticMatrix("openai_compat", ["plan", "inspect"], true);
    assert.equal(httpMatrix.can_write, false);
    assert.equal(httpMatrix.can_isolated_write, false);
    assert.ok(httpMatrix.limitations.some((l) => l.includes("不能直接改写项目文件")));

    // Ollama local HTTP probe (no API key env needed)
    const httpVer = await store.probeAdapter("ollama-local");
    assert.equal(httpVer.status, "verified");
    assert.equal(httpVer.matrix.can_write, false);
    assert.equal(httpVer.matrix.protocol_verified, true);

    // Official ACP Registry sync with mock payload
    const syncRes = await store.syncOfficialRegistry(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        agents: [
          {
            id: "registry-nova",
            name: "Nova ACP (Registry)",
            command: "nova-cli",
            args: ["acp"],
            description: "Official registry sample agent",
          },
        ],
      }),
    }));
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.synced_count, 1);
    const listed = store.list();
    assert.ok(listed.presets.some((p) => p.id === "registry-nova" && p.source === "registry"));
    assert.deepEqual(listed.top_ids, [...TOP_ADAPTER_IDS]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P1: ade doctor --json reports cross-platform diagnostics cleanly", () => {
  const out = execFileSync(process.execPath, ["scripts/ade-cli.mjs", "doctor", "--json"], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
  const report = JSON.parse(out);
  assert.equal(report.version, APP_VERSION);
  assert.equal(report.node.ok, true);
  assert.equal(report.sqlite.ok, true);
  assert.equal(typeof report.tools.git, "boolean");
  assert.equal(report.top_adapters.length, 5);
});

// ---------------------------------------------------------------------------
// P2-A: Strict Blueprint Execution vs Replan & Showcase Playbook
// ---------------------------------------------------------------------------
test("P2: createTeam in strict blueprint mode skips planner and preserves exact graph, write_scope, review_after & criteria", () => {
  const dir = makeTempDir("ade-p2-pb-");
  try {
    const store = new PlaybookStore(dir);
    const all = store.list();
    const showcase = all.find((p) => p.id === "issue-to-pr-strict");
    assert.ok(showcase, "Built-in issue-to-pr-strict showcase playbook should exist");
    assert.equal(showcase.default_mode, "strict");
    assert.equal(showcase.acceptance_criteria?.length, 3);

    const team = createTeam(
      "实现 Issue #42 登录限流功能",
      { provider: "codex" },
      {
        orchestration: "dag",
        routing: "auto",
        auto: true,
        test: true,
        reviewPolicy: "key",
        blueprintMode: "strict",
        blueprint: {
          id: showcase.id,
          name: showcase.name,
          nodes: showcase.nodes.map((n) => ({ ...n, title: n.name })),
          criteria: showcase.acceptance_criteria,
        },
      }
    );

    assert.equal(team.blueprintMode, "strict");
    assert.equal(team.phase, "implementing");
    const planStep = team.steps.find((s) => s.kind === "plan");
    assert.equal(planStep?.status, "completed");

    const spec = team.steps.find((s) => s.id === "r1-task-spec");
    const coreStep = team.steps.find((s) => s.id === "r1-task-impl_core");
    const testStep = team.steps.find((s) => s.id === "r1-task-impl_tests");
    const integrate = team.steps.find((s) => s.id === "r1-task-integrate");
    assert.ok(spec && coreStep && testStep && integrate);
    assert.equal(spec.review_after, true);
    assert.deepEqual(coreStep.write_scope, ["src"]);
    assert.deepEqual(testStep.write_scope, ["test"]);
    assert.deepEqual(coreStep.depends_on, ["r1-task-spec"]);
    assert.deepEqual(integrate.depends_on.sort(), ["r1-task-impl_core", "r1-task-impl_tests"]);
    assert.equal(integrate.review_after, true);

    // Criteria preserve node_id links + host-test
    assert.equal(team.criteria.length, 4);
    assert.equal(team.criteria[0].node_id, "r1-task-impl_core");
    assert.equal(team.criteria[3].id, "host-test");

    // Extracting playbook back from completed team preserves acceptance_criteria & strict default
    const readyTeam = { ...team, phase: "ready" };
    const exported = extractPlaybookFromTeam({ title: "Demo Strict", team: readyTeam });
    assert.equal(exported.default_mode, "strict");
    assert.equal(exported.acceptance_criteria?.length, 3);
    assert.equal(exported.acceptance_criteria?.[0].node_id, "impl_core");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// P2-B: Multi-Host Git (GitHub, GitLab, Gitee) parsing
// ---------------------------------------------------------------------------
test("P2: origin() and parseTaskRef() support GitHub, GitLab (incl. self-hosted) and Gitee", () => {
  assert.deepEqual(origin("https://github.com/acme/app.git"), {
    target: "github.com/acme/app",
    repo: "acme/app",
    provider: "github",
    host: "github.com",
  });
  assert.deepEqual(origin("git@gitlab.com:org/sub/service.git"), {
    target: "gitlab.com/org/sub/service",
    repo: "org/sub/service",
    provider: "gitlab",
    host: "gitlab.com",
  });
  assert.deepEqual(origin("https://gitlab.corp.local/team/core.git"), {
    target: "gitlab.corp.local/team/core",
    repo: "team/core",
    provider: "gitlab",
    host: "gitlab.corp.local",
  });
  assert.deepEqual(origin("https://gitee.com/myorg/demo.git"), {
    target: "gitee.com/myorg/demo",
    repo: "myorg/demo",
    provider: "gitee",
    host: "gitee.com",
  });

  const glMr = parseTaskRef(
    { url: "https://gitlab.com/org/sub/service/-/merge_requests/88" },
    "org/sub/service",
    "gitlab"
  );
  assert.equal(glMr.provider, "gitlab");
  assert.equal(glMr.kind, "pr");
  assert.equal(glMr.number, 88);

  const giteePr = parseTaskRef(
    { url: "https://gitee.com/myorg/demo/pulls/15" },
    "myorg/demo",
    "gitee"
  );
  assert.equal(giteePr.provider, "gitee");
  assert.equal(giteePr.kind, "pr");
  assert.equal(giteePr.number, 15);

  const shortMr = parseTaskRef({ url: "mr #42" }, "org/sub/service", "gitlab");
  assert.equal(shortMr.kind, "pr");
  assert.equal(shortMr.number, 42);
});

// ---------------------------------------------------------------------------
// P3: Update channels, curated plugin catalog & Feishu/DingTalk/WeCom inbound
// ---------------------------------------------------------------------------
test("P3: compareSemver & checkLatestRelease support stable and beta prerelease channels", async () => {
  assert.equal(compareSemver("0.9.0-beta.1", "0.8.14"), 1);
  assert.equal(compareSemver("0.9.0-beta.2", "0.9.0-beta.1"), 1);
  assert.equal(compareSemver("0.9.0", "0.9.0-beta.2"), 1);
  assert.equal(compareSemver("0.8.14-beta.1", "0.8.14"), -1);

  const betaFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => [
      { tag_name: "v1.0.0", html_url: "https://github.com/acme/ade/releases/tag/v1.0.0", prerelease: false, draft: false },
      { tag_name: "v99.0.0-beta.1", html_url: "https://github.com/acme/ade/releases/tag/v99.0.0-beta.1", prerelease: true, draft: false, body: "Beta preview" },
    ],
  });
  const res = await checkLatestRelease(betaFetch, "acme/ade", "beta");
  assert.equal(res.channel, "beta");
  assert.equal(res.has_update, true);
  assert.equal(res.latest, "99.0.0-beta.1");
  assert.equal(res.prerelease, true);
});

test("P3: PluginManager curated catalog supports one-click zero-script install", () => {
  const dir = makeTempDir("ade-p3-plugins-");
  try {
    const pm = new PluginManager(dir);
    const catalog = pm.listCatalog();
    assert.ok(catalog.length >= 3);
    assert.equal(catalog.find((c) => c.id === "cn-team-delivery")?.installed, false);

    const installed = pm.installFromCatalog("cn-team-delivery");
    assert.equal(installed.id, "cn-team-delivery");
    assert.equal(installed.enabled, true);
    assert.equal(installed.counts.skills, 1);
    assert.equal(installed.counts.playbooks, 1);
    assert.equal(pm.enabledPlaybookDirs().length, 1);
    assert.equal(pm.enabledSkillDirs().length, 1);
    assert.equal(pm.listCatalog().find((c) => c.id === "cn-team-delivery")?.installed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P3: Feishu, DingTalk & WeCom inbound webhooks verify signatures/tokens and parse directives", async () => {
  // 1. Feishu URL verification challenge
  const challenge = parseInboundWebhook(
    "feishu",
    { type: "url_verification", challenge: "ch_xyz_123", token: "sec-1" },
    {},
    { secret: "sec-1" }
  );
  assert.equal(challenge.challenge, "ch_xyz_123");

  // 2. Feishu message callback with @mention & Chinese directive
  const feishuTask = parseInboundWebhook(
    "feishu",
    {
      header: { event_id: "evt_001", token: "sec-1" },
      event: {
        sender: { sender_id: { open_id: "ou_alice" } },
        message: { content: JSON.stringify({ text: "@_user_1 修复支付超时问题并跑测试" }) },
      },
    },
    {},
    { secret: "sec-1" }
  );
  assert.equal(feishuTask.directive.kind, "task");
  assert.equal(feishuTask.directive.prompt, "修复支付超时问题并跑测试");
  assert.equal(feishuTask.delivery_id, "evt_001");

  // 3. DingTalk HMAC-SHA256 signature verification
  const nowMs = 1_700_000_000_000;
  const ts = String(nowMs);
  const secret = "SEC_dingtalk_demo";
  const sign = createHmac("sha256", secret).update(`${ts}\n${secret}`).digest("base64");
  assert.equal(verifyDingtalkSignature(ts, sign, secret, nowMs), true);
  assert.equal(verifyDingtalkSignature(ts, "bad-sign", secret, nowMs), false);

  const dtApprove = parseInboundWebhook(
    "dingtalk",
    { msgId: "dt_9", senderNick: "阿轰", text: { content: "@ADE 通过" } },
    { timestamp: ts, sign },
    { secret, nowMs }
  );
  assert.equal(dtApprove.directive.kind, "approve");

  // 4. WeCom reject command parsing
  const wcReject = parseInboundWebhook(
    "wecom",
    { MsgId: "wc_7", FromUserName: "zhangsan", text: { content: "驳回 缺少边界单元测试" } },
    { "x-ade-token": "wc-secret" },
    { secret: "wc-secret" }
  );
  assert.equal(wcReject.directive.kind, "reject");
  assert.equal(wcReject.directive.reason, "缺少边界单元测试");
  assert.equal(parseInboundCommand("/status").kind, "status");

  // 5. End-to-end core dispatch for trigger.inbound_receive
  const dir = makeTempDir("ade-p3-core-");
  const db = new SettingsDatabase(dir);
  const core = createCore(dir, undefined, undefined, undefined, undefined, db, { triggerScheduler: false });
  try {
    const created = await core.dispatch("trigger.create", {
      kind: "webhook",
      name: "飞书研发群",
      prompt: "响应群聊任务",
    }, { clientId: "desktop" });
    const trigId = created.trigger.id;

    const statusRes = await core.dispatch("trigger.inbound_receive", {
      channel: "feishu",
      trigger_id: trigId,
      secret: "tok123",
      payload: {
        header: { event_id: "ev_status", token: "tok123" },
        event: { message: { content: JSON.stringify({ text: "状态" }) } },
      },
    }, { clientId: "desktop" });
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.action, "status");
  } finally {
    core.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P1/P3: ade serve exposes /healthz and authenticated /webhook/feishu/:id challenge without weakening /rpc", async () => {
  const dir = makeTempDir("ade-serve-health-");
  const child = spawn(
    process.execPath,
    ["--experimental-sqlite", "scripts/ade-cli.mjs", "serve", "--port", "0", "--store", dir, "--webhook-secret", "sec_feishu_test", "--json"],
    { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] }
  );
  try {
    const info = await new Promise((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("ade serve startup timeout")), 12_000);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        buf += chunk;
        const nl = buf.indexOf("\n");
        if (nl >= 0) {
          clearTimeout(timer);
          try { resolve(JSON.parse(buf.slice(0, nl))); } catch (e) { reject(e); }
        }
      });
      child.on("exit", (code) => { clearTimeout(timer); reject(new Error("ade serve exited early: " + code)); });
    });

    const healthRes = await fetch(info.url + "/healthz");
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.version, APP_VERSION);
    assert.equal(health.capabilities.pwa, true);
    assert.ok(health.capabilities.inbound_webhooks.includes("feishu"));

    // Feishu URL verification works directly on /webhook/feishu/<id> when authenticated
    const whRes = await fetch(info.url + "/webhook/feishu/test-trig", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "url_verification", challenge: "ping_ok", token: "sec_feishu_test" }),
    });
    assert.equal(whRes.status, 200);
    const whData = await whRes.json();
    assert.equal(whData.challenge, "ping_ok");

    // /rpc remains strictly protected (403 without matching Origin)
    const rpcRes = await fetch(info.url + "/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: "overview", body: {} }),
    });
    assert.equal(rpcRes.status, 403);
  } finally {
    const exited = new Promise((r) => child.once("exit", r));
    child.kill();
    await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});
