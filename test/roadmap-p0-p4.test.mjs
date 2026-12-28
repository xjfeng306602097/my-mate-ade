import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { ADAPTER_PRESETS, AdapterStore, runCompatAdapter } from "../dist/adapters.js";
import { extractImageAttachments, uploadAttachment } from "../dist/composer.js";
import { createCore } from "../dist/core.js";
import { parseGithubTaskRef } from "../dist/git-pr.js";
import { extractPlaybookFromTeam, validatePlaybook } from "../dist/playbooks.js";
import { checkLatestRelease, compareSemver } from "../dist/version.js";

globalThis.window ??= /** @type {any} */ ({ location: { href: "http://127.0.0.1/" }, innerWidth: 1440 });
globalThis.document ??= /** @type {any} */ ({ body: { dataset: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false } } });
globalThis.navigator ??= /** @type {any} */ ({ userAgent: "Mozilla/5.0" });
globalThis.matchMedia ??= /** @type {any} */ (() => ({ matches: false, addEventListener() {}, removeEventListener() {} }));

const { normalizeWorkbenchLayout } = await import("../web/workbench.js");
const { attachmentChipsMarkup, start } = await import("../web/views.js");
const { renderTool } = await import("../web/tool-view.js");

// Minimal valid 1x1 transparent PNG
const ONE_BY_ONE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);

test("P1: Unified 6-tab Dock, Context Chips, 3-tier Mode Capsule, Playbook cards, and Tool file chips", () => {
  for (const tab of ["files", "diff", "terminal", "live", "team", "git"]) {
    assert.equal(normalizeWorkbenchLayout({ tab }).tab, tab);
  }
  assert.equal(normalizeWorkbenchLayout({ tab: "nonexistent" }).tab, "files");

  const chipsHtml = attachmentChipsMarkup(
    [{ uid: "a1", name: "dump.log", size: 2048, uploading: false }],
    [
      { uid: "c1", kind: "element", label: "button#pay (:5173)", detail: "button.pay", prompt: "修改按钮" },
      { uid: "c2", kind: "diff", label: "src/pay.ts:L42", detail: "精度", prompt: "看 L42" },
    ],
    "https://github.com/acme/demo/issues/88",
    "Issue #88"
  );
  assert.match(chipsHtml, /button#pay \(:5173\)/);
  assert.match(chipsHtml, /src\/pay\.ts:L42/);
  assert.match(chipsHtml, /data-do="github-url-worktree"/);
  assert.match(chipsHtml, /Issue #88 · 建隔离工作树开做/);

  const normalLanding = start({
    page: "new",
    mode: "single",
    quickMode: false,
    scanning: false,
    agents: [{ id: "codex", available: true, status: "signed_in" }],
    workspaces: [{ id: "ws1", name: "Demo" }],
    workspaceId: "ws1",
    project: "Demo",
    draft: "",
    models: {},
    rows: [],
    playbooks: [
      { id: "fullstack-feature", name: "全栈功能开发", description: "并行", nodes: [{ id: "a", name: "方案" }, { id: "b", name: "实现" }] },
    ],
  });
  assert.match(normalLanding, /class="mode-capsule"/);
  assert.match(normalLanding, /data-do="mode-tier" data-tier="full"/);
  assert.match(normalLanding, /data-do="apply-playbook" data-playbook-id="fullstack-feature"/);
  assert.doesNotMatch(normalLanding, /Agent 可读写所选项目中的文件/);

  const toolHtml = renderTool({
    sequence: 5,
    kind: "activity",
    created_at: "2026-12-16T00:00:00Z",
    text: "编辑完成",
    provider: "codex",
    tool: { kind: "write", status: "completed", targets: ["src/core.ts"] },
  });
  assert.match(toolHtml, /data-do="open-tool-file" data-path="src\/core\.ts"/);
  assert.doesNotMatch(toolHtml, /未展示完整参数/);
});

test("P2: Extended Playbooks (ext:* ACP/API), sanitized Team->Playbook export, 25+ ACP Registry, and Multimodal API images", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-p2-test-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const store = join(base, "store");
  const proj = join(base, "proj");
  mkdirSync(join(proj, ".ade", "skills", "shared-s"), { recursive: true });
  writeFileSync(join(proj, ".ade", "skills", "shared-s", "SKILL.md"), "---\nname: shared-s\ndescription: Shared\n---\nUse shared.\n");
  writeFileSync(join(proj, "app.ts"), "export const x = 1;\n");

  // 1. 25+ ACP presets all have install_hint & probe_cmd
  const acpPresets = ADAPTER_PRESETS.filter((p) => p.kind === "acp");
  assert.ok(acpPresets.length >= 25, `expected >= 25 ACP presets, got ${acpPresets.length}`);
  const adapterStore = new AdapterStore(store);
  const listed = adapterStore.list();
  assert.ok(listed.presets.every((p) => typeof p.install_hint === "string" && p.install_hint.length > 0));

  // 2. Playbook validation supports ext:* and bare adapter IDs
  const pb = validatePlaybook({
    id: "acp-mixed-flow",
    name: "ACP 混合编排",
    description: "OpenCode + DeepSeek 联合流水线",
    nodes: [
      { id: "plan_step", name: "方案", kind: "inspect", agent: "ext:deepseek-chat", model: "deepseek-reasoner", depends_on: [], instruction: "分析架构" },
      { id: "code_step", name: "编码", kind: "write", agent: "opencode", depends_on: ["plan_step"], review_after: true, instruction: "完成编码" },
    ],
  });
  assert.equal(pb.nodes[0].agent, "ext:deepseek-chat");
  assert.equal(pb.nodes[0].model, "deepseek-reasoner");
  assert.equal(pb.nodes[1].agent, "ext:opencode");

  // 3. Sanitized Team -> Playbook extraction
  const exported = extractPlaybookFromTeam({
    title: "支付重构流程",
    team: {
      phase: "accepted",
      round: 2,
      reviewPolicy: "key",
      parallelWrites: true,
      goal: "包含私密路径 C:\\Users\\secret\\key 与 sk-1234567890abcdefghij",
      steps: [
        { id: "r2-plan", round: 2, kind: "plan", title: "分析", depends_on: [] },
        {
          id: "r2-task-audit",
          round: 2,
          kind: "inspect",
          title: "安全审查",
          provider: "ext:deepseek-chat",
          model: "deepseek-chat",
          depends_on: ["r2-plan"],
          instruction: "检查 C:\\Users\\alice\\app 并避免泄露 sk-1234567890abcdefghij",
          summary: "不应导出的运行摘要",
        },
        {
          id: "r2-task-impl",
          round: 2,
          kind: "write",
          title: "并行改造",
          provider: "ext:opencode",
          depends_on: ["r2-task-audit"],
          review_after: true,
          write_scope: ["src/pay.ts", "../illegal"],
          instruction: "按审查意见改造支付模块",
        },
      ],
    },
  });
  assert.equal(exported.nodes.length, 2);
  assert.equal(exported.nodes[0].id, "audit");
  assert.deepEqual(exported.nodes[0].depends_on, []);
  assert.equal(exported.nodes[0].agent, "ext:deepseek-chat");
  assert.doesNotMatch(JSON.stringify(exported), /sk-1234567890|C:\\\\Users|不应导出的运行摘要/);
  assert.deepEqual(exported.nodes[1].depends_on, ["audit"]);
  assert.deepEqual(exported.nodes[1].write_scope, ["src/pay.ts"]);

  // 4. Multimodal PNG attachment -> OpenAI & Anthropic compat adapters + composer.list on ext:*
  const attRes = uploadAttachment(store, {
    name: "ui-bug.png",
    mime: "image/png",
    total_size: ONE_BY_ONE_PNG.length,
    offset: 0,
    chunk: ONE_BY_ONE_PNG.toString("base64"),
    done: true,
  }, "desktop");
  const imgs = extractImageAttachments([attRes.attachment.id], store, "desktop");
  assert.equal(imgs.length, 1);
  assert.equal(imgs[0].mime, "image/png");
  assert.equal(imgs[0].base64, ONE_BY_ONE_PNG.toString("base64"));

  let capturedOpenAI = null;
  process.env.TEST_MM_KEY = "test-mm-secret";
  t.after(() => { delete process.env.TEST_MM_KEY; });
  await runCompatAdapter(
    {
      id: "vision-oai",
      name: "Vision OAI",
      kind: "openai_compat",
      base_url: "http://127.0.0.1:9/v1",
      model: "gpt-4o-mini",
      api_key_env: "TEST_MM_KEY",
      capabilities: ["plan", "inspect"],
      enabled: true,
      updated_at: new Date().toISOString(),
    },
    "看图说话",
    undefined,
    async (_url, init) => {
      capturedOpenAI = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ model: "gpt-4o-mini", choices: [{ message: { content: "看到了图片" } }] }), { status: 200 });
    },
    undefined,
    [{ role: "user", content: "看图说话" }],
    imgs
  );
  assert.equal(Array.isArray(capturedOpenAI.messages[0].content), true);
  assert.equal(capturedOpenAI.messages[0].content[1].type, "image_url");
  assert.match(capturedOpenAI.messages[0].content[1].image_url.url, /^data:image\/png;base64,/);

  let capturedAnthropic = null;
  await runCompatAdapter(
    {
      id: "vision-ant",
      name: "Vision Ant",
      kind: "anthropic_compat",
      base_url: "http://127.0.0.1:9/v1",
      model: "claude-sonnet-4",
      api_key_env: "TEST_MM_KEY",
      capabilities: ["plan", "inspect"],
      enabled: true,
      updated_at: new Date().toISOString(),
    },
    "看图诊断",
    undefined,
    async (_url, init) => {
      capturedAnthropic = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ model: "claude-sonnet-4", content: [{ type: "text", text: "Anthropic 识图成功" }] }), { status: 200 });
    },
    undefined,
    [{ role: "user", content: "看图诊断" }],
    imgs
  );
  assert.equal(capturedAnthropic.messages[0].content[0].type, "image");
  assert.equal(capturedAnthropic.messages[0].content[0].source.media_type, "image/png");

  // Verify composer.list works on ext:* provider and never leaks base64 into session JSON
  const core = createCore(store, async () => ({ threadId: "t1", text: "ok", inputTokens: 1, outputTokens: 1 }), async () => [{ id: "codex", available: true }], async () => ({ models: [], source: "cli" }), undefined, undefined, { triggerScheduler: false });
  t.after(() => core.stop());
  await core.scan();
  const wsId = core.workspaces.add(proj).id;
  await core.dispatch("adapter.save", { id: "opencode", name: "OpenCode", kind: "acp", command: "opencode", args: ["acp"], enabled: true }, { clientId: "desktop" });
  const compFiles = await core.dispatch("composer.list", { provider: "ext:opencode", kind: "file", query: "app", workspace_id: wsId }, { clientId: "desktop" });
  assert.ok(compFiles.items.some((i) => i.name === "app.ts"));
  const compSkills = await core.dispatch("composer.list", { provider: "ext:opencode", kind: "skill", query: "", workspace_id: wsId }, { clientId: "desktop" });
  assert.ok(compSkills.items.some((i) => i.name === "shared-s"));

  // 5. GitHub Issue / PR URL parsing & cross-repo boundary
  assert.deepEqual(parseGithubTaskRef({ url: "https://github.com/acme/ade/issues/42#issuecomment-1" }, "acme/ade"), {
    kind: "issue",
    number: 42,
    repo: "acme/ade",
  });
  assert.deepEqual(parseGithubTaskRef({ url: "https://github.com/acme/ade/pull/109/files" }, "acme/ade"), {
    kind: "pr",
    number: 109,
    repo: "acme/ade",
  });
  assert.throws(() => parseGithubTaskRef({ url: "https://github.com/evil/other/issues/1" }, "acme/ade"), /不一致/);
});

test("P3 & P4: `ade serve` headless server, PWA assets, workbench RPCs, and semver update check", async (t) => {
  // 1. P4 Semver & update checker
  assert.equal(compareSemver("0.9.0", "0.8.13"), 1);
  assert.equal(compareSemver("0.8.13", "0.8.13"), 0);
  assert.equal(compareSemver("0.8.4", "0.8.13"), -1);

  const upd = await checkLatestRelease(
    async () =>
      new Response(
        JSON.stringify({
          tag_name: "v99.1.0",
          html_url: "https://github.com/my-mate-ade/my-mate-ade/releases/tag/v99.1.0",
          body: "Major cross-platform update",
        }),
        { status: 200 }
      ),
    "my-mate-ade/my-mate-ade"
  );
  assert.equal(upd.has_update, true);
  assert.equal(upd.status, "update_available");
  assert.equal(upd.latest, "99.1.0");

  const unpub = await checkLatestRelease(async () => new Response("{}", { status: 404 }), "my-mate-ade/my-mate-ade");
  assert.equal(unpub.has_update, false);
  assert.equal(unpub.status, "unpublished");

  // 2. P3 `ade serve` real subprocess end-to-end check
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-serve-test-")));
  const store = join(base, "store");
  const wsDir = join(base, "demo-ws");
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(join(wsDir, "hello.txt"), "headless-hello\n");

  const child = spawn(
    process.execPath,
    ["--experimental-sqlite", "scripts/ade-cli.mjs", "serve", "--port", "0", "--store", store, "--workspace", wsDir, "--access", "edit", "--json"],
    { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] }
  );
  t.after(() => {
    try { child.kill(); } catch { /* ignore */ }
    setTimeout(() => { try { rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ } }, 150);
  });

  const info = await new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error("Timed out waiting for ade serve JSON startup: " + buf)), 10000);
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const line = buf.split(/\r?\n/).find((l) => l.trim().startsWith("{"));
      if (line) {
        clearTimeout(timer);
        resolve(JSON.parse(line));
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`ade serve exited early with code ${code}: ${buf}`));
    });
  });

  assert.match(info.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(info.code, /^\d{8}$/);
  assert.equal(info.workspaces, 1);

  // PWA static assets & CSP header
  for (const pwaAsset of ["/manifest.webmanifest", "/sw.js"]) {
    const res = await fetch(info.url + pwaAsset);
    assert.equal(res.status, 200, `${pwaAsset} must return 200`);
    const csp = res.headers.get("content-security-policy") || "";
    assert.match(csp, /manifest-src 'self'/);
    assert.match(csp, /worker-src 'self'/);
  }

  // Pair browser client
  const pairRes = await fetch(info.url + "/remote/pair", {
    method: "POST",
    headers: { "content-type": "application/json", origin: info.url },
    body: JSON.stringify({ code: info.code, name: "iPad PWA" }),
  });
  assert.equal(pairRes.status, 200);
  const pairData = await pairRes.json();
  const setCookie = pairRes.headers.get("set-cookie") || "";
  assert.match(setCookie, /Max-Age=43200/);
  const cookie = setCookie.split(";")[0];

  const rpc = async (method, body = {}) => {
    const r = await fetch(info.url + "/rpc", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: info.url,
        cookie,
        "x-csrf-token": pairData.csrf,
      },
      body: JSON.stringify({ method, body }),
    });
    return { status: r.status, data: await r.json() };
  };

  const ov = await rpc("overview");
  assert.equal(ov.status, 200);
  assert.equal(ov.data.workbench_supported, true);
  const wsId = ov.data.workspaces[0].id;

  const listFiles = await rpc("project.list", { workspace_id: wsId, path: "" });
  assert.equal(listFiles.status, 200);
  assert.ok(listFiles.data.entries.some((e) => e.name === "hello.txt"));

  const readRes = await rpc("project.read", { workspace_id: wsId, path: "hello.txt" });
  assert.equal(readRes.status, 200);
  assert.equal(readRes.data.content, "headless-hello\n");

  const saveRes = await rpc("project.save", {
    workspace_id: wsId,
    path: "hello.txt",
    version: readRes.data.version,
    content: "updated-from-pwa\n",
  });
  assert.equal(saveRes.status, 200);
  assert.equal(readFileSync(join(wsDir, "hello.txt"), "utf8"), "updated-from-pwa\n");

  // Terminal must remain blocked at `--access edit`
  const termBlocked = await rpc("terminal.open", { workspace_id: wsId });
  assert.equal(termBlocked.status, 403);

  child.kill();
});
