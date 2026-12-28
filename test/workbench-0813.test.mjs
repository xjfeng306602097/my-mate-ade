import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";

import { isolatedAction } from "../dist/live-actions.js";
import { previewOperation } from "../dist/live-preview.js";
import { ProjectAccess } from "../dist/project-access.js";
import { ADAPTER_PRESETS, AdapterStore } from "../dist/adapters.js";

globalThis.window = { mate: {}, innerWidth: 1440 };

const { formatInspectedPrompt, formatPreviewDiagnostics, inspectDetails, previewPollDelay } = await import("../web/live-preview.js");
const { diffRows, diffMarkup, formatDiffComment } = await import("../web/review.js");
const { clampWorkbenchWidth, normalizeWorkbenchLayout } = await import("../web/workbench.js");
const { paletteCommands, paletteCommandsMarkup } = await import("../web/rail-menu.js");
const { start, titlebar, sidebar } = await import("../web/views.js");
const { usagePanel } = await import("../web/usage.js");

test("live.inspect validates shell grant, frame bounds, and never leaks password input values", () => {
  const id = randomUUID();
  const op = previewOperation("live.inspect", { workspace_id: "ws1", id, frame: 2, x: 420, y: 615 });
  assert.deepEqual(op, { kind: "inspect", id, frame: 2, x: 420, y: 615 });
  for (const bad of [{ x: -1 }, { y: 1001 }, { x: 1.5 }, { frame: 0 }, { extra: true }]) {
    assert.throws(() => previewOperation("live.inspect", { workspace_id: "ws1", id, frame: 2, x: 10, y: 20, ...bad }), { status: 400 });
  }

  const access = new ProjectAccess();
  for (const level of ["none", "read", "edit"]) {
    access.set("phone1", "ws1", level);
    assert.throws(() => access.check("phone1", "ws1", "live.inspect"), { status: 403 });
  }
  access.set("phone1", "ws1", "shell");
  access.check("phone1", "ws1", "live.inspect");

  // Run isolatedAction("inspect") in a simulated DOM sandbox.
  class FakeElement {
    constructor(tag, props = {}) {
      this.tagName = tag.toUpperCase();
      this.id = props.id || "";
      this.classList = props.classes || [];
      this.attrs = props.attrs || {};
      this.innerText = props.innerText || "";
      this.textContent = props.innerText || "";
      this.parentElement = null;
      this.children = [];
      this._rect = props.rect || { left: 100, top: 200, width: 300, height: 50 };
    }
    getAttribute(k) { return this.attrs[k] ?? null; }
    getBoundingClientRect() { return this._rect; }
    getClientRects() { return [this._rect]; }
    closest(sel) {
      if (sel === "svg" && this._inSvg) return this._inSvg;
      if (sel.includes("button") && this._inButton) return this._inButton;
      return null;
    }
  }
  class FakeHTMLInputElement extends FakeElement {
    constructor(props) {
      super("input", props);
      this.type = props.type || "text";
      this.value = props.value || "";
      this.labels = props.labels || [];
    }
  }
  class FakeSVGSVGElement extends FakeElement {}

  const body = new FakeElement("body");
  const btn = new FakeElement("button", {
    id: "pay-btn",
    classes: ["cta", "primary"],
    attrs: { role: "button", "aria-label": "立即结账" },
    innerText: "立即支付 ¥99",
    rect: { left: 256, top: 168, width: 256, height: 67 },
  });
  btn.parentElement = body;
  body.children.push(btn);

  const svgPath = new FakeElement("path");
  svgPath._inSvg = new FakeSVGSVGElement("svg");
  svgPath._inButton = btn;

  const pwd = new FakeHTMLInputElement({
    id: "login-pwd",
    type: "password",
    value: "SUPER_SECRET_PASSWORD_123",
    attrs: { placeholder: "输入登录密码", name: "password" },
    labels: [{ innerText: "账户密码" }],
    rect: { left: 100, top: 100, width: 200, height: 40 },
  });
  pwd.parentElement = body;
  body.children.push(pwd);

  let targetEl = svgPath;
  const sandbox = {
    window: { innerWidth: 1024, innerHeight: 672 },
    location: { origin: "http://127.0.0.1:5173", pathname: "/checkout", search: "?step=2&token=PRIVATE_QUERY", hash: "#PRIVATE_HASH" },
    getComputedStyle: () => ({ visibility:"visible", display:"flex", padding:"8px 16px", fontSize:"14px",
      cssText:"PRIVATE_CSS",fontFamily:"url(https://example.invalid/PRIVATE_URL)",backgroundImage:"PRIVATE_IMAGE" }),
    HTMLElement: FakeElement,
    HTMLInputElement: FakeHTMLInputElement,
    HTMLTextAreaElement: class extends FakeElement {},
    HTMLSelectElement: class extends FakeElement {},
    HTMLLabelElement: class extends FakeElement {},
    SVGSVGElement: FakeSVGSVGElement,
    document: {
      activeElement: null,
      body,
      documentElement: { clientWidth: 1024, clientHeight: 672 },
      elementFromPoint: () => targetEl,
    },
  };

  const inspectedBtn = vm.runInNewContext(isolatedAction({ action: "inspect", x: 300, y: 200 }), sandbox);
  assert.equal(inspectedBtn.tag, "button");
  assert.equal(inspectedBtn.selector, "button#pay-btn");
  assert.equal(inspectedBtn.text, "立即支付 ¥99");
  assert.equal(inspectedBtn.path, "/checkout");
  assert.equal(inspectedBtn.style.display,"flex");
  assert.match(inspectDetails(inspectedBtn),/尺寸 256 × 67 px.*内边距 8px 16px.*字号 14px/);
  assert.doesNotMatch(JSON.stringify(inspectedBtn), /PRIVATE_/);
  targetEl = new FakeElement("div",{innerText:"PRIVATE_EDIT"});
  targetEl.closest = s => s.includes("contenteditable") ? targetEl : null;
  assert.equal(vm.runInNewContext(isolatedAction({action:"inspect",x:0,y:0}),sandbox).text,"");
  assert.doesNotMatch(JSON.stringify(inspectedBtn), /PRIVATE_QUERY|PRIVATE_HASH/);
  assert.deepEqual({ ...inspectedBtn.rect }, { x: 250, y: 250, w: 250, h: 100 });

  targetEl = pwd;
  const inspectedPwd = vm.runInNewContext(isolatedAction({ action: "inspect", x: 120, y: 110 }), sandbox);
  assert.equal(inspectedPwd.selector, "input#login-pwd");
  assert.equal(inspectedPwd.inputType, "password");
  assert.equal(inspectedPwd.text, "账户密码");
  assert.doesNotMatch(JSON.stringify(inspectedPwd), /SUPER_SECRET_PASSWORD_123/);

  const prompt = formatInspectedPrompt(inspectedBtn, "把圆角改成 12px 并加深主色", 5173);
  assert.match(prompt, /http:\/\/127\.0\.0\.1:5173\/checkout）/);
  for (const path of ["/checkout?token=PRIVATE_QUERY#PRIVATE_HASH", "/checkout#PRIVATE_HASH", "//PRIVATE_HOST/path", "https://PRIVATE_HOST/"]) {
    const legacy = formatInspectedPrompt({ ...inspectedBtn, path }, "保留用户备注 ?foo", 5173);
    assert.doesNotMatch(legacy,/PRIVATE_/);
    assert.match(legacy,/保留用户备注 \?foo/);
  }
  assert.match(prompt, /`button#pay-btn`/);
  assert.match(prompt, /把圆角改成 12px 并加深主色/);
});

test("diff line comments, workbench layout persistence, and command palette handle edge cases cleanly", () => {
  const rows = diffRows("@@ -4,2 +4,2 @@\n-const oldVal = 1;\n+const newVal = 2;\n");
  const html = diffMarkup(rows);
  assert.match(html, /data-line="4" data-side="old"/);
  assert.match(html, /data-line="4" data-side="new"/);
  assert.equal((html.match(/data-rv-comment/g) || []).length, 2);

  const commentPrompt = formatDiffComment("src/pay.ts", 42, "new", "+const total = price * qty;", "这里需要处理浮点数精度");
  assert.match(commentPrompt, /`src\/pay\.ts:L42`/);
  assert.match(commentPrompt, /这里需要处理浮点数精度/);

  assert.equal(clampWorkbenchWidth(120, 1440), 340);
  assert.equal(clampWorkbenchWidth(2000, 1440), 835);
  const layout = normalizeWorkbenchLayout({ tab: "invalid", width: 520, splitTerm: 1, openByWs: { ws1: true, bad: "yes" } });
  assert.deepEqual(layout, { tab: "files", width: 520, splitTerm: true, openByWs: { ws1: true } });

  const noWsCmds = paletteCommands({ workspaces: [{ id: "w1", name: "Core <App>" }], workspaceId: "" }, ">", true);
  assert.ok(!noWsCmds.some(c => c.id.startsWith("workbench")));
  assert.ok(noWsCmds.some(c => c.id === "project:w1"));

  const wsCmds = paletteCommands({ workspaces: [{ id: "w1", name: "Core <App>" }], workspaceId: "w1" }, "> 终端", true);
  assert.ok(wsCmds.some(c => c.id === "workbench:terminal"));
  const cmdMarkup = paletteCommandsMarkup(noWsCmds, "> Core");
  assert.match(cmdMarkup, /<mark>Core<\/mark> &lt;App&gt;/);
  assert.doesNotMatch(cmdMarkup, /<App>/);
});

test("expanded ACP presets, setup diagnostics, split workbench toggle, and quick mode onboarding render accurately", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ade-acp-presets-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new AdapterStore(dir);
  const acpIds = ADAPTER_PRESETS.filter(p => p.kind === "acp").map(p => p.id);
  for (const expected of ["opencode", "copilot-acp", "goose-acp", "qwen-code-acp", "kimi-acp", "auggie-acp"]) {
    assert.ok(acpIds.includes(expected), `missing ACP preset ${expected}`);
  }
  const listed = store.list();
  assert.ok(listed.presets.every(p => typeof p.install_hint === "string" && p.install_hint.length > 0));

  const freshState = {
    page: "new",
    mode: "single",
    quickMode: true,
    workbenchOpen: true,
    scanning: false,
    agents: [
      { id: "codex", available: false, status: "not_installed" },
      { id: "claude", available: false, status: "needs_sign_in" },
    ],
    workspaces: [{ id: "ws1", name: "Demo" }],
    workspaceId: "",
    project: "",
    draft: "",
    models: {},
    rows: [],
  };
  const landing = start(freshState);
  assert.match(landing, /onboarding-bar/);
  assert.match(landing, /1\. 检测或接入 Agent/);
  assert.match(landing, /2\. 选择项目目录/);
  assert.doesNotMatch(landing, /data-do="effort"|data-do="mode"|data-do="team-setup"/);
  assert.match(landing, /展开高级编排与工具/);

  const boundState = { ...freshState, workspaceId: "ws1", project: "Demo", agents: [...freshState.agents, { id: "ext:opencode", available: true }, { id: "ext:goose", available: true }, { id: "ext:kimi", available: true }] };
  assert.match(titlebar(boundState, false), /data-do="workbench"[^>]*aria-pressed="true"/);
  assert.match(sidebar(boundState), /3 \/ 5/);

  const usageHtml = usagePanel(freshState, 7, "quota");
  assert.match(usageHtml, /npm install -g @openai\/codex/);
  assert.match(usageHtml, /claude auth login/);
  assert.match(usageHtml, /接入更多 ACP \/ API Agent/);
});

test("diagnosis prompts whitelist counters, high refresh cannot raise remote rates", () => {
  const metrics = {consoleErrors:2,serverErrors:3,clientErrors:4,httpErrors:7,blocked:"PRIVATE_ID",raw:["PRIVATE_CONSOLE"]};
  const prompt = formatPreviewDiagnostics(metrics,5173,"phone");
  assert.match(prompt,/HTTP 4xx 4.*HTTP 5xx 3/);
  assert.doesNotMatch(prompt,/PRIVATE/);
  assert.equal(formatPreviewDiagnostics(metrics,"?token=PRIVATE","desktop"),"");
  assert.equal(previewPollDelay(true,true,0,true),42);
  assert.equal(previewPollDelay(true,true,130,true),50);
  assert.equal(previewPollDelay(false,true,20,true),314);
  assert.equal(previewPollDelay(false,false,20,true),1980);
});
