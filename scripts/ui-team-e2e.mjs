// Launch with Electron after `npm run build`:
//   .\node_modules\.bin\electron.cmd scripts/ui-team-e2e.mjs
// Completely isolated temp userData, temp Git repo, offscreen BrowserWindow.
// Never touches a running ADE instance, real store, phone relay, or tunnel.
import { app, BrowserWindow, ipcMain, safeStorage } from "electron";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createCore } from "../dist/core.js";
import { gitRequest } from "../dist/git-operations.js";
import { resolveCredentialCodec } from "../dist/phone/devices.js";
import { projectBranch, projectRequest } from "../dist/project.js";
import { projectMethods } from "../dist/project-access.js";
import { sendDraft } from "../dist/send-draft.js";
import { SettingsDatabase } from "../dist/settings-database.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const entry = pathToFileURL(path.join(root, "web", "index.html")).href;
const preload = path.join(root, "dist", "preload.cjs");

const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ade-ui-team-e2e-")));
// Keep the scheduler's isolated write copies in the same disposable test tree.
process.env.TEMP = process.env.TMP = process.env.TMPDIR = base;
const userDataDir = path.join(base, "userData");
const storeDir = path.join(userDataDir, "store");
const projectDir = path.join(base, "project");
mkdirSync(storeDir, { recursive: true });
mkdirSync(projectDir, { recursive: true });

app.setPath("userData", userDataDir);
app.setPath("sessionData", userDataDir);
app.on("window-all-closed", () => {});

const gitEnv = {
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};
execFileSync("git", ["init", "-q"], { cwd: projectDir, windowsHide: true, env: gitEnv });
writeFileSync(path.join(projectDir, "README.md"), "# UI Team E2E Project\n");
writeFileSync(path.join(projectDir, "app.mjs"), "export const ok = true;\n");
execFileSync("git", ["add", "--all"], { cwd: projectDir, windowsHide: true, env: gitEnv });
execFileSync("git", ["-c", "user.name=ADE", "-c", "user.email=ade@local", "-c", "commit.gpgsign=false", "commit", "-qm", "init"], {
  cwd: projectDir,
  windowsHide: true,
  env: gitEnv,
});

const pendingTurns = new Map();
const steeredPrompts = [];
const pageErrors = [];
let runSeq = 0;

const settings = new SettingsDatabase(storeDir);
const core = createCore(
  storeDir,
  (turn) => {
    const key = `${turn.ownerId}:${turn.nodeId || "single"}:${++runSeq}`;
    const deferred = Promise.withResolvers();
    const record = {
      key,
      turn,
      aborted: false,
      steers: [],
      ...deferred,
    };
    turn.onEvent({ kind: "thread", text: turn.threadId || "thr_" + randomUUID() });
    turn.onModel?.(turn.model || (turn.provider === "claude" ? "sonnet" : "gpt-6.2-sol"));
    // Support live in-flight steer from the real bottom composer
    turn.onSteerReady?.((text, accepted) => {
      record.steers.push(text);
      steeredPrompts.push({ nodeId: turn.nodeId, text });
      accepted(true);
    });
    turn.signal.addEventListener("abort", () => {
      record.aborted = true;
      deferred.reject(new Error("aborted"));
    }, { once: true });
    pendingTurns.set(key, record);
    return deferred.promise;
  },
  async () => [
    { id: "codex", available: true, status: "signed_in" },
    { id: "claude", available: true, status: "signed_in" },
    { id: "antigravity", available: true, status: "signed_in" },
  ],
  async (provider) => ({
    source: "cli",
    models: provider === "claude"
      ? [{ id: "sonnet", name: "Claude Sonnet" }]
      : provider === "antigravity"
        ? [{ id: "gemini-4-neon-high", name: "Gemini Neon" }]
        : [{ id: "gpt-6.2-sol", name: "GPT-6.2 Sol" }, { id: "gpt-6.1-sol", name: "GPT-6.1 Sol" }],
  }),
  undefined,
  settings,
  { triggerScheduler: false }
);

function findPending(ownerId, nodeSuffix) {
  for (const item of pendingTurns.values()) {
    if (item.aborted) continue;
    if (ownerId && item.turn.ownerId !== ownerId) continue;
    if (nodeSuffix && !(item.turn.nodeId === nodeSuffix || item.turn.nodeId?.endsWith(nodeSuffix))) continue;
    return item;
  }
  return null;
}

function finishPending(item, payload) {
  pendingTurns.delete(item.key);
  item.resolve(payload);
}

function failPending(item, err) {
  pendingTurns.delete(item.key);
  item.reject(err);
}

async function waitFor(fn, label, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastErr = err;
    }
    await delay(30);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? " (" + lastErr.message + ")" : ""}`);
}

let win;

async function main() {
  await app.whenReady();
  await core.scan();
  const ws = core.workspaces.add(projectDir);
  const vaultCodec = resolveCredentialCodec(storeDir, safeStorage).codec;

  win = new BrowserWindow({
    width: 1440,
    height: 900,
    useContentSize: true,
    show: false,
    focusable: false,
    skipTaskbar: true,
    webPreferences: {
      preload,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false,
      offscreen: true,
      backgroundThrottling: false,
    },
  });

  win.webContents.on("console-message", (event) => {
    if (event.level === "error") {
      pageErrors.push(`console.error: ${event.message} (${event.sourceId}:${event.lineNumber})`);
    }
  });
  win.webContents.on("render-process-gone", (_e, details) => {
    pageErrors.push(`render-process-gone: ${details.reason}`);
  });

  core.subscribe((event) => {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send("ade:session-update", event);
    }
  });

  ipcMain.handle("ade:request", async (_event, method, body = {}) => {
    try {
      if (projectMethods.has(method)) {
        const workspaceId = typeof body.workspace_id === "string" ? body.workspace_id : "";
        const resolveRoot = (id = workspaceId) => core.workspaces.resolve(id);
        if (method === "project.access") {
          resolveRoot();
          return {
            data: {
              level: "shell",
              agents: core.accessSummary("desktop", workspaceId, true),
              devices: [],
            },
          };
        }
        if (method === "git.request") {
          return { data: await gitRequest(body, resolveRoot, core.workspaces, storeDir) };
        }
        return { data: await projectRequest(method, body, resolveRoot, core.workspaces) };
      }
      switch (method) {
        case "host.pending":
          return { data: "" };
        case "host.login":
          return { data: { supported: false } };
        case "preferences.init":
          return { data: settings.preferences(body.legacy) };
        case "preferences.update":
          return { data: settings.preferences(undefined, body.patch) };
        case "draft.pending":
          return { data: sendDraft(vaultCodec, body) };
        case "appearance.theme":
          return { data: true };
        case "workspace.list":
          return { data: core.workspaces.list() };
        case "workspace.initial":
          return { data: ws.id };
        case "workspace.open": {
          const rootPath = core.workspaces.resolve(String(body.workspace_id || ""));
          if (body.target === "path") return { data: { value: rootPath } };
          if (body.target === "branch") return { data: { value: await projectBranch(rootPath, core.workspaces) } };
          return { data: {} };
        }
        case "phone.status":
          return { data: { enabled: false, devices: [], mobile: { enabled: false, devices: [] } } };
        case "scan":
          await core.scan();
          return { data: await core.dispatch("overview", {}, { clientId: "desktop" }) };
        default:
          return {
            data: await core.dispatch(method, body, {
              clientId: "desktop",
              canElevate: () => true,
              projectLevel: () => ({ level: "shell", remembered: true }),
              confirmFull: async () => true,
              confirmTeamTest: async () => true,
            }),
          };
      }
    } catch (err) {
      return {
        ...(err?.status && err.status < 500 ? { status: err.status } : {}),
        error: err?.message || "操作失败",
      };
    }
  });

  const js = (code) => win.webContents.executeJavaScript(code, true);

  await win.loadURL(entry);
  await js(`
    window.__e2eErrors = [];
    window.addEventListener("error", (e) => window.__e2eErrors.push("error: " + (e.error?.stack || e.message)));
    window.addEventListener("unhandledrejection", (e) => window.__e2eErrors.push("rejection: " + (e.reason?.stack || e.reason?.message || String(e.reason))));
    true;
  `);

  const assertNoFrontendErrors = async (stepLabel) => {
    const rendererErrs = await js(`window.__e2eErrors.slice()`);
    assert.deepEqual(rendererErrs, [], `Renderer uncaught errors at [${stepLabel}]`);
    assert.deepEqual(pageErrors, [], `Console/page errors at [${stepLabel}]`);
  };

  // 1. Wait for main screen boot & initial workspace binding
  await waitFor(
    () => js(`Boolean(document.querySelector('[data-do="team-setup"]') && document.querySelector('#prompt') && document.body.textContent.includes(${JSON.stringify(ws.name)}))`),
    "initial home screen with workspace selected"
  );
  // Verify duplicate home flow-switch ("会话 / 流水线" toggle inside composer) was removed
  const hasOldFlowSwitch = await js(`Boolean(document.querySelector('.composer-bar .flow-switch'))`);
  assert.equal(hasOldFlowSwitch, false, "home composer must not render duplicate flow-switch");
  const writeGoal = goal => js(`(() => {
    const area = document.querySelector("#prompt");
    area.value = ${JSON.stringify(goal)};
    area.dispatchEvent(new Event("input", {bubbles: true}));
  })()`);
  // Exercise keyboard-height compact layouts without connecting a mobile client.
  const desktopSize = win.getContentSize();
  try {
    await writeGoal('');
    await js(`
      document.body.classList.add('mobile-app');
      document.querySelector('#top').insertAdjacentHTML('beforebegin',
        '<div class="mobile-link-summary" role="status" data-e2e-mobile>连接正常 · 国内中继 · 上次重连：连接中断</div>');
    `);
    for (const [width, height] of [[360, 450], [320, 320]]) {
      await writeGoal('');
      win.setContentSize(width, 700);
      await waitFor(() => js(`Math.abs(innerWidth - ${width}) <= 1 && Math.abs(innerHeight - 700) <= 1`), `phone viewport ${width}`);
      await js(`document.querySelector('#prompt').focus()`);
      await waitFor(() => js(`document.activeElement === document.querySelector('#prompt')`), `phone focus ${width}`);
      win.setContentSize(width, height);
      await waitFor(() => js(`Math.abs(innerWidth - ${width}) <= 1 && Math.abs(innerHeight - ${height}) <= 1 && document.body.classList.contains('compact-composer')`), `keyboard viewport ${width}`);
      await writeGoal("帮我");
      const layout = await js(`(() => {
        const model = document.querySelector('.agent-input .model-btn');
        model.classList.add('elevated');
        const rect = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
        return { prompt: rect('#prompt'), suggestion: rect('#tm-suggestion'),
          model: rect('.agent-input .model-btn'), modelFits: model.scrollWidth <= model.clientWidth + 1,
          badge: getComputedStyle(model, '::after').content,
          team: rect('.agent-input [data-do="team-setup"]'), send: rect('.agent-input .submit'),
          enabled: !document.querySelector('.agent-input .submit').disabled,
          focused: document.activeElement === document.querySelector('#prompt'),
          emblemHidden: getComputedStyle(document.querySelector('.landing .emblem')).display === 'none' };
      })()`);
      assert.ok(layout.focused && layout.emblemHidden, `focus retained and decoration hidden at ${width}px`);
      assert.ok(layout.prompt.bottom <= Math.min(layout.model.top, layout.team.top, layout.send.top) + 1,
        `prompt does not cover controls at ${width}px`);
      assert.ok(layout.suggestion.height > 0 && layout.suggestion.top >= layout.send.bottom - 1, `suggestion below controls at ${width}px`);
      assert.ok(layout.suggestion.left <= layout.model.left + 1 && layout.suggestion.right >= layout.send.right - 1, `suggestion spans controls at ${width}px`);
      assert.ok(layout.model.width >= 44 && layout.modelFits && layout.badge.includes('Full access') && layout.team.width > 0 && layout.team.height > 0, `model and team controls fit at ${width}px`);
      assert.ok(layout.model.right <= layout.team.left + 1 && layout.team.right <= layout.send.left + 1, `controls do not overlap at ${width}px`);
      assert.ok(layout.send.width > 0 && layout.send.right <= width && layout.send.bottom <= height && layout.enabled, `send is accessible at ${width}px`);
      await writeGoal("");
      assert.equal(await js(`!!document.getElementById('tm-suggestion')`), false, 'clearing prompt removes suggestion');
      const cleared = await js(`document.querySelector('.agent-input .submit').getBoundingClientRect().toJSON()`);
      assert.ok(Math.abs(cleared.top - layout.send.top) <= 1 && Math.abs(cleared.left - layout.send.left) <= 1, `send position stable at ${width}px`);
      await writeGoal('长文本测试'.repeat(200));
      const long = await js(`(() => {
        const p = document.querySelector('#prompt');
        p.scrollTop = p.scrollHeight;
        const s = document.querySelector('.agent-input .submit').getBoundingClientRect();
        return { scrollable: p.scrollHeight > p.clientHeight && p.scrollTop > 0,
          bottom: s.bottom, right: s.right, focused: document.activeElement === p };
      })()`);
      assert.ok(long.scrollable && long.focused && long.bottom <= height && long.right <= width, `long prompt scrolls with send visible at ${width}px`);
    }
  } finally {
    await writeGoal('');
    await js(`
      document.querySelector('.agent-input .model-btn').classList.remove('elevated');
      document.body.classList.remove('mobile-app');
      document.querySelector('[data-e2e-mobile]')?.remove();
    `);
    win.setContentSize(...desktopSize);
    await waitFor(() => js(`Math.abs(innerWidth - ${desktopSize[0]}) <= 1 && Math.abs(innerHeight - ${desktopSize[1]}) <= 1 && !document.body.classList.contains('compact-composer')`), 'desktop viewport restored');
  }
  await writeGoal("修复按钮文案");
  assert.match(await js(`document.querySelector('#tm-suggestion small').textContent`), /建议单 Agent/);
  assert.equal(await js(`document.getElementById("tm-auto-route").checked`), false);
  await js(`document.getElementById("tm-auto-route").click()`);
  const parallelGoal = "更新前端表单和后端接口";
  await writeGoal(parallelGoal);
  assert.match(await js(`document.querySelector('#tm-suggestion small').textContent`), /确认协作设置/);
  await js(`document.querySelector('.composer .submit').click()`);
  await waitFor(() => js(`document.querySelector('#team-dialog[open] textarea')?.value === ${JSON.stringify(parallelGoal)}`), "suggested team opens setup");
  assert.equal(await js(`document.querySelector('#team-dialog [name="confirmPlan"]').checked`), true);
  assert.equal(await js(`!!document.querySelector('#team-dialog [name="inherit"]')?.checked`), false);
  assert.equal(runSeq, 0, "automatic routing must not start a team before explicit approval");
  await js(`document.querySelector('#team-dialog [data-team-op="dismiss"]').click()`);
  assert.equal(await js(`document.getElementById("prompt").value`), parallelGoal);
  await js(`document.getElementById("tm-auto-route").click()`);
  await writeGoal("");
  await assertNoFrontendErrors("1. boot");
  console.log("PASS 1/9: Main window booted web/index.html with workspace & clean composer");

  // 2. Open Collaboration Setup dialog via real click, verify defaults, submit natural-language goal
  await js(`document.querySelector('[data-do="team-setup"]').click(); true;`);
  const setupDefaults = await waitFor(
    () => js(`(() => {
      const d = document.getElementById("team-dialog");
      if (!d?.open) return null;
      return {
        reviewPolicy: d.querySelector('[name="reviewPolicy"]')?.value,
        independentReview: d.querySelector('[name="independentReview"]')?.checked,
        confirmPlan: d.querySelector('[name="confirmPlan"]')?.checked,
        advancedOpen: d.querySelector(".tm-advanced")?.open,
        preview: d.querySelector("[data-pipeline]")?.textContent,
        submitLabel: d.querySelector('[data-team-op="submit"]')?.textContent?.trim(),
      };
    })()`),
    "team setup dialog open"
  );
  assert.equal(setupDefaults.reviewPolicy, "auto");
  assert.equal(setupDefaults.independentReview, false);
  assert.equal(setupDefaults.confirmPlan, false);
  assert.equal(setupDefaults.advancedOpen, false);
  assert.doesNotMatch(setupDefaults.preview, /测试|验收|审核|确认/);
  assert.match(setupDefaults.submitLabel, /自动协作/);
  const previews = await js(`(() => {
    const d = document.getElementById("team-dialog");
    d.querySelector(".tm-advanced summary").click();
    const policy = d.querySelector('[name="reviewPolicy"]');
    const snapshots = ["all","auto"].map(value => {
      policy.value = value;
      policy.dispatchEvent(new Event("change", {bubbles: true}));
      return d.querySelector("[data-pipeline]").textContent;
    });
    d.querySelector(".tm-advanced summary").click();
    return snapshots;
  })()`);
  assert.match(previews[0], /逐项执行并审核/);
  assert.equal(previews[1], setupDefaults.preview);

  await js(`(() => {
    const d = document.getElementById("team-dialog");
    const area = d.querySelector("textarea");
    area.value = "帮我检查为什么弹窗让用户确认删除时没反应，我想看下原因并顺手重构多模块";
    area.dispatchEvent(new Event("input", { bubbles: true }));
    d.querySelector('[data-team-op="submit"]').click();
    return true;
  })()`);

  // Wait for planner turn & push real streaming partial JSON to verify live planning preview in DOM!
  const planTurn = await waitFor(() => findPending(null, "r1-plan"), "r1-plan turn started");
  const sid1 = planTurn.turn.ownerId;
  planTurn.turn.onEvent({
    kind: "text",
    text: '{"nodes":[{"id":"n1","name":"梳理现有代码","kind":"inspect","agent":"codex"},{"id":"n2","name":"冗余待删节点","kind":"write","agent":"claude"}',
  });

  const planStreamText = await waitFor(
    () => js(`document.querySelector('.team-card [data-live-step="r1-plan"]')?.textContent || ""`),
    "streaming planning preview rendered inside .team-card"
  );
  assert.match(planStreamText, /已拆解 2 个任务.*梳理现有代码.*冗余待删节点/);

  // Resolve planner with 4 sequential tasks (including empty model "" and omitted kind to verify zero planned hold!)
  finishPending(planTurn, {
    threadId: "thr_plan_1",
    text: JSON.stringify({
      nodes: [
        { id: "n1", name: "梳理现有代码", agent: "codex", model: "", instruction: "梳理模块", depends_on: [] },
        { id: "n2", name: "冗余待删节点", kind: "write", agent: "claude", model: "default", instruction: "多余步骤", depends_on: ["n1"] },
        { id: "n3", name: "不稳定外部检查", kind: "inspect", agent: "codex", instruction: "检查外部接口", depends_on: ["n2"] },
        { id: "n4", name: "落地最终改动", kind: "write", agent: "codex", instruction: "完成改动", depends_on: ["n3"] },
      ],
    }),
    inputTokens: 15,
    outputTokens: 25,
  });

  // Verify it transitioned directly to implementing (r1-task-n1 running) WITHOUT pausing in planned!
  const n1Turn = await waitFor(() => findPending(sid1, "r1-task-n1"), "r1-task-n1 auto-dispatched without planned gate");
  n1Turn.turn.onEvent({ kind: "text", text: "正在扫描事件监听与状态分支…" });

  const cardSnapshot = await waitFor(
    () => js(`(() => {
      const card = document.querySelector(".team-card");
      if (!card?.querySelector('[data-do="team-instruct"][data-task="r1-task-n1"]')) return null;
      return {
        text: card.textContent,
        hasChecksBtn: Boolean(card.querySelector('[data-team-op="checks"]')),
        hasStopBtn: card.textContent.includes("停止协作"),
        liveStream: card.querySelector('[data-live-step="r1-task-n1"]')?.textContent || "",
      };
    })()`),
    "implementing team card rendered in DOM"
  );
  assert.equal(cardSnapshot.hasChecksBtn, false, "card must hide 查看验收 when independentReview is off");
  assert.equal(cardSnapshot.hasStopBtn, true, "running card must retain 停止协作 under more actions");
  assert.match(cardSnapshot.text, /梳理现有代码/);
  assert.match(cardSnapshot.text, /冗余待删节点/);
  assert.match(cardSnapshot.text, /不稳定外部检查/);
  assert.match(cardSnapshot.text, /落地最终改动/);
  await waitFor(
    () => js(`(document.querySelector('.team-card [data-live-step="r1-task-n1"]')?.textContent || "").includes("正在扫描")`),
    "worker live stream inside .team-card"
  );
  await assertNoFrontendErrors("2. start & streaming card");
  console.log("PASS 2/9: Real dialog started collaboration, streamed planning & worker output, no forced review/check gates");

  // 3. Bottom composer live steer AFTER analyzing -> implementing fast-path transition!
  const steerSelectVal = await waitFor(
    () => js(`document.getElementById("tm-compose-target")?.value || ""`),
    "#tm-compose-target dynamically mounted on analyzing -> implementing transition"
  );
  assert.equal(steerSelectVal, "steer:r1-task-n1");
  const overLimit = await js(`(() => {
    document.querySelector('[data-do="team-instruct"][data-task="r1-task-n1"]').click();
    const box = document.getElementById("prompt");
    box.value = "询".repeat(4001);
    box.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector("#chat-controls .submit").click();
    return {
      disabled: document.querySelector("#chat-controls .submit").disabled,
      size: box.value.length,
      hint: document.querySelector("#tm-compose-hint").textContent,
    };
  })()`);
  assert.ok(overLimit.disabled);
  assert.equal(overLimit.size, 4001);
  assert.match(overLimit.hint, /4000/);
  assert.equal(steeredPrompts.length, 0);

  await js(`(() => {
    const box = document.getElementById("prompt");
    box.value = "请重点核对 sync 快速刷新分支";
    box.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector("#chat-controls .submit").click();
    return true;
  })()`);

  await waitFor(() => steeredPrompts.some((p) => p.nodeId === "r1-task-n1" && p.text.includes("请重点核对 sync")), "backend active worker received live steer");
  const replanDialogOpened = await js(`Boolean(document.getElementById("team-dialog")?.open)`);
  assert.equal(replanDialogOpened, false, "steering active node must NOT open replanning modal");
  const promptCleared = await waitFor(() => js(`document.getElementById("prompt")?.value === ""`), "#prompt cleared after steer");
  assert.equal(promptCleared, true);
  await assertNoFrontendErrors("3. bottom composer live steer");
  console.log("PASS 3/9: Bottom composer steered active running node directly without modal interruption");

  // 4. Open Workbench -> switch to Collaboration tab -> verify fused #team-panel & live delete pending node r1-task-n2
  await js(`document.querySelector('[data-do="workbench"]').click(); true;`);
  await waitFor(() => js(`Boolean(document.getElementById("workbench-dock"))`), "workbench dock opened");
  await js(`document.querySelector('#workbench-dock [data-wb-tab="team"]').click(); true;`);

  const wbState = await waitFor(
    () => js(`(() => {
      const panel = document.querySelector("#workbench-dock [data-wb-team-host] #team-panel");
      if (!panel) return null;
      const checksTab = panel.querySelector('.tm-tab[data-team-op="checks"]');
      const flowTab = panel.querySelector('.tm-tab[data-team-op="flow"]');
      const badge = document.querySelector('#workbench-dock [data-wb-badge="team"]')?.textContent || "";
      return {
        checksHidden: Boolean(checksTab?.hidden),
        flowLabel: flowTab?.textContent?.trim(),
        handoffsOpen: panel.querySelector("[data-team-handoffs]")?.open,
        diagramCount: panel.querySelectorAll(".tm-flow-board").length,
        hasRawEnglishPhase: panel.textContent.includes("implementing"),
        badge,
      };
    })()`),
    "#team-panel mounted inside #workbench-dock"
  );
  assert.equal(wbState.checksHidden, true, "checks tab hidden when independentReview is false");
  assert.equal(wbState.flowLabel, "流程与分工");
  assert.equal(wbState.handoffsOpen, false, "handoffs available on demand");
  assert.equal(wbState.diagramCount, 1, "the flow tab presents one diagram");
  assert.equal(wbState.hasRawEnglishPhase, false, "no raw English phase name");
  assert.equal(wbState.badge, "0/4");

  const nodeDraft = await js(`(() => {
    const panel = document.getElementById("team-panel");
    panel.querySelector('.tm-box[data-task="r1-task-n1"]').click();
    const box = panel.querySelector(".tm-steer textarea");
    box.value = "询".repeat(4001);
    box.dispatchEvent(new Event("input", {bubbles: true}));
    const blocked = panel.querySelector(".tm-steer button").disabled;
    const hint = panel.querySelector(".tm-steer small").textContent;
    box.value = "保留在第一个任务";
    box.dispatchEvent(new Event("input", {bubbles: true}));
    const available = !panel.querySelector(".tm-steer button").disabled;
    panel.querySelector('.tm-thread-head [data-team-op="flow"]').click();
    return { blocked, hint, available };
  })()`);
  assert.equal(nodeDraft.blocked, true);
  assert.match(nodeDraft.hint, /4001.*4000/);
  assert.equal(nodeDraft.available, true);
  await js(`document.querySelector(".team-card .tm-more > summary").click(); true;`);

  // Click pending node r1-task-n2 inside workbench #team-panel and delete it LIVE while r1-task-n1 is still running!
  await js(`document.querySelector('#workbench-dock #team-panel [data-team-op="node-chat"][data-task="r1-task-n2"]').click(); true;`);
  await waitFor(
    () => js(`Boolean(document.querySelector('#workbench-dock #team-panel [data-team-op="delete-node"][data-task="r1-task-n2"]'))`),
    "delete-node button on pending node r1-task-n2"
  );
  await js(`document.querySelector('#workbench-dock #team-panel [data-team-op="delete-node"][data-task="r1-task-n2"]').click(); true;`);
  const confirmEdit = async (label, affected) => {
    const impact = await waitFor(() => js(`document.querySelector("#team-dialog[open]")?.textContent`), label + " impact");
    assert.ok(impact.includes(affected), label + " must name affected downstream task");
    await js(`document.querySelector('#team-dialog[open] [data-team-op="submit"]').click(); true;`);
  };
  await confirmEdit("delete", "不稳定外部检查");

  await waitFor(
    () => js(`!document.querySelector(".team-card")?.textContent.includes("冗余待删节点") && document.querySelector('#workbench-dock [data-wb-badge="team"]')?.textContent === "0/3"`),
    "pending node r1-task-n2 deleted live & workbench badge updated to 0/3"
  );
  assert.equal(n1Turn.aborted, false, "running sibling r1-task-n1 must NOT abort when deleting pending r1-task-n2");
  assert.equal(await js(`document.querySelector(".team-card .tm-more").open`), true, "live updates retain the open action list");
  await js(`document.querySelector('.team-card [data-team-op="node-chat"][data-task="r1-task-n1"]').click(); true;`);
  assert.equal(await js(`document.querySelector("#team-panel .tm-steer textarea").value`), "保留在第一个任务");
  await assertNoFrontendErrors("4. workbench fusion & live delete_node");
  console.log("PASS 4/9: Workbench Collaboration tab fused #team-panel & deleted pending node live without interrupting running sibling");

  // 5. Finish n1 -> n3 fails -> explicitly confirm skip -> n4 finishes -> auto-accepted.
  finishPending(n1Turn, { threadId: "thr_n1", text: "已完成事件与状态梳理。", inputTokens: 10, outputTokens: 12 });
  const n3Turn = await waitFor(() => findPending(sid1, "r1-task-n3"), "rewired r1-task-n3 started after n1");
  // Verify bottom composer target automatically switched to steer:r1-task-n3!
  await waitFor(
    () => js(`document.getElementById("tm-compose-target")?.value === "steer:r1-task-n3"`),
    "#tm-compose-target auto-updated to steer:r1-task-n3"
  );
  assert.equal(await js(`document.querySelector("#team-panel .tm-steer textarea").value`), "保留在第一个任务");
  assert.equal(await js(`document.querySelector("#team-panel .tm-steer button").disabled`), true);
  assert.equal(steeredPrompts.length, 1, "the side panel draft was never sent");

  failPending(n3Turn, new Error("模拟外部接口 503 超时"));
  await waitFor(
    () => js(`Boolean(document.querySelector('.team-card [data-team-op="skip-node"][data-task="r1-task-n3"]'))`),
    "blocked card rendered optional skip action"
  );
  await js(`document.querySelector('.team-card .tm-more > summary').click(); true;`);
  await js(`document.querySelector('.team-card [data-team-op="skip-node"][data-task="r1-task-n3"]').click(); true;`);
  await confirmEdit("skip", "落地最终改动");

  const n4Turn = await waitFor(() => findPending(sid1, "r1-task-n4"), "downstream r1-task-n4 unblocked after skip-node click");
  const writerDir = n4Turn.turn.workspacePath || projectDir;
  assert.ok(realpathSync.native(writerDir).startsWith(base + path.sep), "writer must stay inside the isolated fixture");
  writeFileSync(path.join(writerDir, "app.mjs"), "export const ok = true;\nexport const fixed = true;\n");
  finishPending(n4Turn, { threadId: "thr_n4", text: "已更新 [app.mjs](app.mjs) 完成最终落地。", inputTokens: 12, outputTokens: 16 });

  const finalUi = await waitFor(
    () => js(`(() => {
      const card = document.querySelector(".team-card");
      if (!card || !card.textContent.includes("协作结束 · 有未完成项")) return null;
      return {
        cardText: card.textContent,
        badge: document.querySelector('#workbench-dock [data-wb-badge="team"]')?.textContent,
        messagesText: document.getElementById("messages")?.textContent || "",
      };
    })()`),
    "collaboration auto-finished to accepted without forced ready gate"
  );
  assert.doesNotMatch(finalUi.cardText, /确认验收/);
  assert.match(finalUi.cardText, /已完成 2\/3 项/);
  assert.match(finalUi.cardText, /不稳定外部检查 · 手动跳过/);
  assert.equal(finalUi.badge, "2/3");
  assert.match(readFileSync(path.join(projectDir, "app.mjs"), "utf8"), /export const fixed = true/);
  assert.match(finalUi.messagesText, /梳理现有代码/);
  assert.match(finalUi.messagesText, /落地最终改动/);
  await assertNoFrontendErrors("5. skip-node & auto-accepted");
  console.log("PASS 5/9: Confirmed skip, downstream ran, delivery and workbench agree on 2/3");

  // 6. Direct 1-step deletion of actively running collaboration sessions (via Rail `...` menu AND Topbar trash icon) + running standalone workflow
  // 6a) Start 2nd collaboration session via UI -> delete while actively running via Rail `...` menu!
  await js(`document.querySelector('#rail [data-do="new"]').click(); true;`);
  await waitFor(() => js(`Boolean(document.querySelector('[data-do="team-setup"]'))`), "back on new session page");
  await js(`document.querySelector('[data-do="team-setup"]').click(); true;`);
  await waitFor(() => js(`Boolean(document.getElementById("team-dialog")?.open)`), "2nd team setup dialog");
  await js(`(() => {
    const d = document.getElementById("team-dialog");
    const area = d.querySelector("textarea");
    area.value = "测试运行中从侧栏菜单一键删除协作会话";
    area.dispatchEvent(new Event("input", { bubbles: true }));
    d.querySelector('[data-team-op="submit"]').click();
    return true;
  })()`);
  const plan2 = await waitFor(() => findPending(null, "r1-plan"), "2nd session r1-plan");
  const sid2 = plan2.turn.ownerId;
  finishPending(plan2, {
    threadId: "thr_p2",
    text: JSON.stringify({
      nodes: [
        { id: "w1", name: "核对接口", kind: "inspect", agent: "codex", instruction: "检查接口", depends_on: [] },
        { id: "w2", name: "核对视图", kind: "inspect", agent: "codex", instruction: "检查视图", depends_on: [] },
      ],
    }),
    inputTokens: 5,
    outputTokens: 5,
  });
  const worker2 = await waitFor(() => findPending(sid2, "r1-task-w1"), "2nd session worker running");
  const sibling = await waitFor(() => findPending(sid2, "r1-task-w2"), "2nd session parallel worker running");
  await waitFor(() => js(`document.querySelectorAll('.team-card [data-do="team-instruct"]').length === 2`), "parallel recipients");
  assert.equal(await js(`document.getElementById("tm-compose-target").value`), "");
  await js(`(() => {
    document.querySelector('.team-card [data-do="team-instruct"][data-task="r1-task-w2"]').click();
  })()`);
  assert.equal(await js(`document.getElementById("tm-compose-target").value`), "steer:r1-task-w2");
  finishPending(sibling, { threadId: "thr_w2", text: "视图核对完成", inputTokens: 2, outputTokens: 3 });
  await waitFor(() => js(`document.getElementById("tm-compose-target")?.value === "" &&
    document.getElementById("tm-compose-hint")?.textContent.includes("重新选择")`), "finished task requires explicit retargeting");
  await js(`(() => {
    const box = document.getElementById("prompt");
    box.value = "仅给视图任务";
    box.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  assert.equal(await js(`document.getElementById("tm-compose-target").value`), "");
  assert.equal(await js(`document.querySelector("#chat-controls .submit").disabled`), true);
  assert.equal(await js(`document.getElementById("prompt").value`), "仅给视图任务");
  assert.deepEqual(worker2.steers, []);
  // Emit a tool event to advance backend revision right before opening rail menu
  worker2.turn.onEvent({ kind: "activity", toolCall: 1, tool: { kind: "write", status: "running" }, text: "" });
  await delay(80);

  await waitFor(() => js(`Boolean(document.querySelector('#rail [data-rail-session="${sid2}"] [data-rail-more]'))`), "rail session row mounted");
  await js(`document.querySelector('#rail [data-rail-session="${sid2}"] [data-rail-more]').click(); true;`);
  const railDelEnabled = await waitFor(
    () => js(`(() => {
      const btn = document.querySelector('#rail-menu [data-rail-op="delete"]');
      return btn ? !btn.disabled : null;
    })()`),
    "rail menu delete item visible"
  );
  assert.equal(railDelEnabled, true, "rail menu delete must be enabled for running collaboration session");
  await js(`document.querySelector('#rail-menu [data-rail-op="delete"]').click(); true;`);
  await waitFor(() => js(`Boolean(document.querySelector('#modal[open] [data-do="accept"]'))`), "delete confirmation modal open");
  await js(`document.querySelector('#modal[open] [data-do="accept"]').click(); true;`);

  await waitFor(() => worker2.aborted, "2nd session worker process aborted immediately upon delete");
  await waitFor(() => js(`!document.querySelector('#rail [data-rail-session="${sid2}"]')`), "2nd session removed from rail");
  await assert.rejects(core.dispatch("session.get", { id: sid2 }, { clientId: "desktop" }), { status: 404 });

  // 6b) Start 3rd collaboration session -> delete while actively running via Topbar trash button (`[data-do="delete-session"]`)!
  await waitFor(() => js(`Boolean(document.querySelector('[data-do="team-setup"]'))`), "returned to new page after rail delete");
  await js(`document.querySelector('[data-do="team-setup"]').click(); true;`);
  await waitFor(() => js(`Boolean(document.getElementById("team-dialog")?.open)`), "3rd team setup dialog");
  await js(`(() => {
    const d = document.getElementById("team-dialog");
    const area = d.querySelector("textarea");
    area.value = "测试运行中从顶栏垃圾桶直接删除";
    area.dispatchEvent(new Event("input", { bubbles: true }));
    d.querySelector('[data-team-op="submit"]').click();
    return true;
  })()`);
  const plan3 = await waitFor(() => findPending(null, "r1-plan"), "3rd session r1-plan");
  const sid3 = plan3.turn.ownerId;
  await waitFor(() => js(`Boolean(document.querySelector('#top [data-do="delete-session"]'))`), "topbar delete-session button visible during analyzing");
  await js(`document.querySelector('#top [data-do="delete-session"]').click(); true;`);
  await waitFor(() => js(`Boolean(document.querySelector('#modal[open] [data-do="accept"]'))`), "topbar delete modal open");
  await js(`document.querySelector('#modal[open] [data-do="accept"]').click(); true;`);
  await waitFor(() => plan3.aborted, "3rd session planner aborted immediately upon topbar delete");
  await assert.rejects(core.dispatch("session.get", { id: sid3 }, { clientId: "desktop" }), { status: 404 });

  await assertNoFrontendErrors("6. 1-step live deletion via rail menu & topbar");
  console.log("PASS 6/9: Parallel recipients protected and running sessions deleted from Rail and Topbar");

  // 7. Pick a conditional blueprint without discarding the form or bypassing confirmation.
  const readTask = (id, name, outcome) => ({
    id, name, kind: "inspect", agent: "codex", instruction: name,
    depends_on: outcome ? ["gate"] : [],
    ...(outcome && { when: { node_id: "gate", outcome } }),
  });
  await core.dispatch("playbook.save", {
    id: "ui-branch", name: "互斥分支", default_mode: "strict",
    nodes: [readTask("gate", "检查输入"), readTask("yes", "正常流程", "completed"), readTask("no", "失败处理", "failed")],
  }, { clientId: "desktop" });
  await waitFor(() => js(`Boolean(document.querySelector('[data-do="team-setup"]'))`), "back to new session");
  const click = selector => js(`document.querySelector(${JSON.stringify(selector)}).click(); true;`);
  await click('[data-do="team-setup"]');
  await js(`(() => {
    const box = document.querySelector("#team-dialog .tm-goal textarea");
    box.value = "只执行符合输入结果的分支";
    box.dispatchEvent(new Event("input", {bubbles:true}));
  })()`);
  await click('#team-dialog [name="confirmPlan"]');
  await click("#team-dialog .tm-advanced summary");
  const selectBlueprint = '#modal[open] [data-pb-use="ui-branch"]';
  for (const select of [false, true]) {
    await click('#team-dialog [data-do="open-playbooks"]');
    await waitFor(() => js(`Boolean(document.querySelector('${selectBlueprint}'))`), "conditional blueprint in catalog");
    await click(select ? selectBlueprint : '#modal [data-do="close"]');
    assert.equal(await js(`document.querySelector("#team-dialog[open] .tm-goal textarea")?.value`), "只执行符合输入结果的分支");
    assert.equal(await js(`document.querySelector('#team-dialog [name="confirmPlan"]').checked`), true);
  }
  await click('#team-dialog [name="blueprintMode"][value="replan"]');
  assert.match(await js(`document.querySelector(".tm-pb-list summary").textContent`), /参考/);
  await click('#team-dialog [name="blueprintMode"][value="strict"]');
  assert.match(await js(`document.querySelector(".tm-pb-list").textContent`), /01 失败时/);
  const submit = '#team-dialog[open] [data-team-op="submit"]';
  const startSeq = runSeq;
  await click(submit);
  await waitFor(() => js(`Boolean(document.querySelector('.team-card [data-team-op="confirm-plan"]'))`), "strict plan held for explicit confirmation");
  assert.equal(runSeq, startSeq, "strict mode must not run the planner or a worker before confirmation");
  await click('.team-card [data-team-op="edit-task"][data-task="r1-task-gate"]');
  assert.equal(await js(`Boolean(document.querySelector('#team-dialog [data-team-op="delete-task"]'))`), false);
  assert.match(await js(`document.querySelector("#team-dialog .tm-remove").textContent`), /触发条件/);
  await click('#team-dialog [data-team-op="dismiss"]');
  await click('.team-card [data-team-op="confirm-plan"]');
  assert.equal(await js(`document.getElementById("team-dialog").open`), false, "visible, non-elevated plans dispatch with one confirmation");
  const gate = await waitFor(() => findPending(null, "r1-task-gate"), "gate released");
  finishPending(gate, {threadId: "thr_gate", text: "输入正常"});
  const selected = await waitFor(() => findPending(gate.turn.ownerId, "r1-task-yes"), "matching branch dispatched");
  await waitFor(() => js(`Boolean(document.querySelector('.team-card [data-do="team-instruct"][data-task="r1-task-yes"]'))`), "last task recipient control");
  assert.equal(await js(`document.getElementById("prompt").value`), "");
  await click('.team-card [data-do="team-instruct"][data-task="r1-task-yes"]');
  finishPending(selected, {threadId: "thr_yes", text: "正常流程完成"});
  await waitFor(() => js(`document.querySelector(".team-card")?.textContent.includes("已交付")`), "strict run delivered");
  await js(`(() => {
    const box = document.getElementById("prompt");
    box.value = "保留最后任务的草稿";
    box.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  assert.equal(await js(`document.querySelector('[data-do="use-team-draft"]')?.disabled`), false);
  assert.equal(await js(`document.querySelector('#chat-controls .submit').disabled`), true);
  await click('[data-do="use-team-draft"]');
  assert.equal(await js(`document.getElementById("prompt").value`), "保留最后任务的草稿");
  assert.equal(await js(`document.querySelector('#chat-controls .submit').disabled`), false);
  await js(`(() => {
    const box = document.getElementById("prompt");
    box.value = "";
    box.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  assert.equal(runSeq, startSeq + 2, "only the gate and matching branch may run");
  const outcome = await js(`document.querySelector(".team-card").textContent`);
  assert.match(outcome, /分支未触发 1 项/);
  assert.doesNotMatch(outcome, /未完成项/);
  await assertNoFrontendErrors("7. conditional blueprint round trip");
  console.log("PASS 7/9: Playbook picker retained the form and strict execution ran only the matching branch");

  // A failed strict gate is recovered by its matching fallback; reuse stays opt-in.
  await click('.team-card [data-do="reuse-team"]');
  await waitFor(() => js(`Boolean(document.querySelector('#team-dialog[open] .tm-pb-list'))`), 'reuse setup loaded');
  assert.equal(await js(`document.querySelector('#team-dialog [name="blueprintMode"][value="replan"]').checked`), true);
  await click('#team-dialog [name="blueprintMode"][value="strict"]');
  const reuseBefore = runSeq;
  assert.equal(await js(`document.querySelector('#team-dialog textarea').value`), '');
  assert.equal(await js(`document.querySelector('#team-dialog [name="confirmPlan"]').checked`), true);
  assert.equal(await js(`Boolean(document.querySelector('#team-dialog [name="inherit"]')?.checked)`), false);
  assert.equal(runSeq, reuseBefore);
  await js(`(()=>{const a = document.querySelector('#team-dialog textarea');a.value='Fallback test';a.dispatchEvent(new Event('input',{bubbles:true}))})()`);
  await click('#team-dialog [data-team-op="submit"]');
  await waitFor(() => js(`Boolean(document.querySelector('.team-card [data-team-op="confirm-plan"]'))`), 'fallback plan approval');
  await click('.team-card [data-team-op="confirm-plan"]');
  const failedGate = await waitFor(() => findPending(null, 'r1-task-gate'), 'fallback gate');
  failPending(failedGate,new Error('mock failure'));
  const fallbackTurn = await waitFor(() => findPending(failedGate.turn.ownerId,'r1-task-no'), 'fallback branch');
  finishPending(fallbackTurn,{threadId:'fallback',text:'Fallback output'});
  await waitFor(() => js(`document.querySelector('.team-card')?.textContent.includes('Fallback output')`), 'fallback delivery');
  const recovered = await js(`document.querySelector('.team-card').textContent`);
  assert.match(recovered,/已恢复/);
  assert.doesNotMatch(recovered,/未完成项/);

  console.log('PASS 8/9: Fallback recovery and reuse');

  await core.dispatch("playbook.save", { id:"pause-case", name:"Pause case", default_mode:"strict", nodes:[
    {id:"task-a",name:"Task A",kind:"inspect",provider:"codex",instruction:"A",depends_on:[]},
    {id:"task-b",name:"Task B",kind:"inspect",provider:"codex",instruction:"B",depends_on:["task-a"]},
    {id:"task-c",name:"Task C",kind:"inspect",provider:"codex",instruction:"C",depends_on:[]}
  ]}, {clientId:"desktop"});
  await click('.team-card [data-do="reuse-team"]');
  await waitFor(() => js(`Boolean(document.querySelector('#team-dialog[open] .tm-pb-list'))`), 'reuse setup loaded');
  assert.equal(await js(`document.querySelector('#team-dialog textarea').value`), '');
  assert.equal(await js(`document.querySelector('#team-dialog [name="confirmPlan"]').checked`), true);
  assert.equal(await js(`Boolean(document.querySelector('#team-dialog [name="inherit"]')?.checked)`), false);
  await js(`(()=>{const a = document.querySelector('#team-dialog textarea');a.value='Pause test';a.dispatchEvent(new Event('input',{bubbles:true}))})()`);
  await click('#team-dialog .tm-advanced summary');
  await click('#team-dialog [data-do="open-playbooks"]');
  await waitFor(() => js(`Boolean(document.querySelector('#modal [data-pb-use="pause-case"]'))`), 'playbook');
  await click('#modal [data-pb-use="pause-case"]');
  await click('#team-dialog [name="blueprintMode"][value="strict"]');
  await click('#team-dialog [data-team-op="submit"]');
  await waitFor(() => js(`Boolean(document.querySelector('.team-card [data-team-op="confirm-plan"]'))`), 'pause plan approval');
  await click('.team-card [data-team-op="confirm-plan"]');
  const a = await waitFor(() => findPending(null, 'r1-task-task-a'),'A');
  const sid = a.turn.ownerId;
  const c = await waitFor(() => findPending(sid, 'r1-task-task-c'),'C');
  finishPending(a,{threadId:'a',text:'A output'});
  const b = await waitFor(() => findPending(sid, 'r1-task-task-b'),'B');
  finishPending(b,{threadId:'b',text:'B output'});
  await waitFor(async () => {
    const result = await core.dispatch("session.get", { id: sid }, { clientId: "desktop" });
    return result.session?.team?.steps?.some(step => step.id === "r1-task-task-b" && step.status === "completed");
  }, "B completed before pause");
  await waitFor(() => js(`Boolean(document.querySelector('.team-card [data-team-op="pause"]'))`), 'pause button');
  await click('.team-card [data-team-op="pause"]');
  await waitFor(() => c.aborted,'C interrupted');
  await waitFor(() => js(`Boolean(document.querySelector('.team-card [data-team-op="compare"]'))`), 'compare');
  await click('.team-card [data-team-op="compare"]');
  await waitFor(() => js(`Boolean(document.querySelector('#team-dialog .tm-restart'))`), 'restart preview');
  const impact = await js(`document.querySelector('#team-dialog .tm-restart').innerText`);
  assert.match(impact,/重新执行[^\n]*Task A[^\n]*Task B/);
  assert.match(impact,/恢复执行[^\n]*Task C/);
  assert.equal(await js(`document.querySelector('#team-dialog [data-team-op="submit"]').textContent`),'发送并继续协作');
  await js(`(()=>{const d=document.querySelector('[data-cmp-draft]');d.value='Continue A';d.dispatchEvent(new Event('input',{bubbles:true}))})()`);
  await click('#team-dialog [data-team-op="submit"]');
  const restartedA = await waitFor(() => findPending(sid, 'r1-task-task-a'), 'A restarted');
  const resumedC = await waitFor(() => findPending(sid, 'r1-task-task-c'), 'C resumed');
  finishPending(restartedA, { threadId: 'a', text: 'A updated' });
  finishPending(resumedC, { threadId: 'c', text: 'C resumed' });
  const restartedB = await waitFor(() => findPending(sid, 'r1-task-task-b'), 'B restarted after A');
  finishPending(restartedB, { threadId: 'b', text: 'B updated' });
  await waitFor(async () => {
    const result = await core.dispatch("session.get", { id: sid }, { clientId: "desktop" });
    const team = result.session?.team;
    return team?.phase === "accepted" && ["A updated", "B updated", "C resumed"].every(output =>
      team.steps.some(step => step.status === "completed" && step.summary?.includes(output)));
  }, "resumed collaboration delivered all outputs");
  await assertNoFrontendErrors("paused followup and fallback recovery");
  console.log('PASS 9/9: Paused followup restarted downstream and resumed sibling');

  console.log("\nALL 9 MAIN-WINDOW UI E2E SCENARIOS PASSED!");
}

const watchdog = setTimeout(() => {
  console.error("FATAL: UI E2E timed out after 60s");
  app.exit(2);
}, 60_000);

async function run() {
  let code = 0;
  try {
    await main();
  } catch (err) {
    console.error("UI E2E FAILED:", err);
    if (pageErrors.length) console.error("Captured page errors:", pageErrors);
    code = 1;
  } finally {
    clearTimeout(watchdog);
    if (win && !win.isDestroyed()) win.destroy();
    core.stop();
    settings.close();
    await delay(200);
    try {
      rmSync(base, { recursive: true, force: true, maxRetries: 5 });
    } catch { /* Chromium lock released on exit */ }
    app.exit(code);
  }
}

void run();
