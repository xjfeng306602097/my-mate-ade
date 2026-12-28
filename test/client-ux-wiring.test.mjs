import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCore } from "../dist/core.js";
import { phoneMethods } from "../dist/phone/index.js";

test("Multi-host RPC (host.list / host.register / host.revoke) & phoneMethods allowlist", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-ux-host-")));
  const root = join(base, "proj");
  const data = join(base, "data");
  mkdirSync(root, { recursive: true });

  const core = createCore(
    data,
    async () => ({ text: "ok", threadId: "t", inputTokens: 1, outputTokens: 1 }),
    async () => [{ id: "codex", available: true }],
    async () => ({ models: [], source: "none" })
  );
  t.after(() => {
    core.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });
  core.workspaces.add(root);

  const initial = await core.dispatch("host.list", {}, { clientId: "desktop" });
  assert.ok(initial.hosts.some((h) => h.id === "local" && h.online === true));
  assert.equal(initial.hosts.find((h) => h.id === "local").workspaces.length, 1);

  const reg = await core.dispatch("host.register", { id: "office-pc", name: "公司主机", routes: ["emqx", "lan"] }, { clientId: "desktop" });
  assert.equal(reg.host.id, "office-pc");
  assert.equal(reg.host.name, "公司主机");

  const afterReg = await core.dispatch("host.list", {}, { clientId: "desktop" });
  assert.equal(afterReg.hosts.length, 2);

  await assert.rejects(core.dispatch("host.revoke", { id: "local" }, { clientId: "desktop" }), { status: 400 });
  const revoked = await core.dispatch("host.revoke", { id: "office-pc" }, { clientId: "desktop" });
  assert.equal(revoked.revoked, true);
  const afterRevoke = await core.dispatch("host.list", {}, { clientId: "desktop" });
  assert.equal(afterRevoke.hosts.some((h) => h.id === "office-pc"), false);

  assert.equal(phoneMethods.has("host.list"), true);
  assert.equal(phoneMethods.has("host.register"), true);
  assert.equal(phoneMethods.has("host.revoke"), true);
});

test("Client UI wiring renders preview evidence, fork/rewind, compare, playback, replay, workspaces, CI rework, and monitor buttons", async () => {
  globalThis.window ??= { location: { href: "http://127.0.0.1/" } };
  globalThis.document ??= { body: { dataset: {} } };
  const { teamCard, teamFlow, teamChecks, nodeThread } = await import("../web/team.js");
  const { message, approvals, esc } = await import("../web/views.js");
  const { inbox } = await import("../web/attention.js");
  const { toolboxMarkup } = await import("../web/ops-panels.js");

  const sampleTeam = {
    goal: "开发看板",
    orchestration: "dag",
    phase: "awaiting_review",
    round: 1,
    reviewId: "r1-n1",
    reviewPolicy: "key",
    lead: { provider: "codex" },
    writer: { provider: "antigravity" },
    reviewer: { provider: "claude" },
    criteria: [{ id: "c1", title: "响应式布局", status: "pending", evidence: "" }],
    preview_checks: [{ url: "http://127.0.0.1:5173", viewport: "phone (390x780)", passed: true, summary: "手机视图无溢出", at: "2026-12-14T10:00:00Z" }],
    steps: [
      { id: "r1-plan", round: 1, kind: "plan", title: "规划", provider: "codex", status: "completed", summary: "ok", depends_on: [], attempts: [] },
      { id: "r1-n1", round: 1, kind: "write", title: "页面结构", provider: "antigravity", status: "completed", summary: "已写 index.html", depends_on: ["r1-plan"], review_after: true, attempts: [] },
      { id: "r1-n2", round: 1, kind: "write", title: "样式表", provider: "antigravity", status: "completed", summary: "已写 styles.css", depends_on: ["r1-plan"], attempts: [] },
    ],
  };

  const cardHtml = teamCard(sampleTeam);
  assert.match(cardHtml, /运行预览并记录证据/);
  assert.match(cardHtml, /data-tab="live"/);
  assert.match(cardHtml, /已记录 1 条桌面预览证据/);
  assert.match(cardHtml, /data-team-op="compare"/);

  const blockedCard = teamCard({
    ...sampleTeam,
    phase: "blocked",
    reviewId: undefined,
    diagnostic: { category: "permission", stage: "isolate", retryable: true, summary: "缺少项目操作授权", next_action: "确认授权" },
  });
  assert.match(blockedCard, /data-do="diagnose-perm"/);

  const flowHtml = teamFlow(sampleTeam);
  assert.match(flowHtml, /data-team-op="compare"/);
  assert.match(flowHtml, /data-team-op="playback"/);
  assert.match(flowHtml, /data-team-op="node-workspaces"/);

  const checksHtml = teamChecks(sampleTeam);
  assert.match(checksHtml, /桌面预览证据/);
  assert.match(checksHtml, /手机视图无溢出/);

  const threadHtml = nodeThread({ ...sampleTeam, phase: "ready", reviewId: undefined }, sampleTeam.steps[1]);
  assert.match(threadHtml, /data-team-op="replay-preview"/);

  // Message header renders fork & rewind buttons for completed assistant replies only
  const sessionObj = { session_id: "ade_1", provider: "codex", archived: false, events: [] };
  const replyEvent = { sequence: 2, kind: "assistant", provider: "codex", text: "完成", created_at: "2026-12-14T10:00:00Z" };
  const completedMsg = message(sessionObj, replyEvent, false);
  assert.match(completedMsg, /data-do="fork-session"/);
  assert.match(completedMsg, /data-do="rewind-session"/);
  assert.match(completedMsg, /data-seq="2"/);
  const streamingMsg = message(sessionObj, replyEvent, true);
  assert.doesNotMatch(streamingMsg, /data-do="fork-session"/);
  const archivedMsg = message({ ...sessionObj, archived: true }, replyEvent, false);
  assert.doesNotMatch(archivedMsg, /data-do="fork-session"/);

  // Approvals card includes permission diagnose shortcut
  const approvalHtml = approvals({
    id: "ade_1",
    offline: false,
    responding: new Set(),
    detail: { team: sampleTeam },
    permissions: [{ id: "p1", owner_id: "ade_1", provider: "antigravity", kind: "edit", title: "edit index.html", expires_at: "2026-12-14T10:10:00Z" }],
  });
  assert.match(approvalHtml, /data-do="diagnose-perm"/);

  // Inbox toolbar stays uncluttered (project filter + Workspace Toolbox + Notification shortcut),
  // while the secondary Workspace Toolbox modal hub exposes all 6 ops & ecosystem panels cleanly.
  const inboxHtml = inbox(
    { rows: [], workspaces: [], permissions: [] },
    () => "",
    "",
    esc
  );
  assert.match(inboxHtml, /data-do="toolbox-panel"/);
  assert.match(inboxHtml, /data-do="attention-settings"/);
  assert.doesNotMatch(inboxHtml, /data-do="global-monitor"/);
  assert.doesNotMatch(inboxHtml, /data-do="hosts-panel"/);
  assert.doesNotMatch(inboxHtml, /data-do="triggers-panel"/);
  const toolboxHtml = toolboxMarkup(esc);
  assert.match(toolboxHtml, /data-do="global-monitor"/);
  assert.match(toolboxHtml, /data-do="hosts-panel"/);
  assert.match(toolboxHtml, /data-do="triggers-panel"/);
  assert.match(toolboxHtml, /data-do="ecosystem"/);
  assert.match(toolboxHtml, /data-do="diagnose-perm"/);
  assert.match(toolboxHtml, /data-do="attention-settings"/);
});

test("Android Workspace bridge, live-preview evidence hooks, and git-desk CI rework are wired", () => {
  const workspaceJava = readFileSync("android/src/main/java/com/mymate/ade/Workspace.java", "utf8");
  assert.match(workspaceJava, /public String systemRestrictions\(\)/);
  assert.match(workspaceJava, /public boolean openNotificationSettings\(\)/);
  assert.match(workspaceJava, /public boolean openBatterySettings\(\)/);

  const settingsJs = readFileSync("web/settings.js", "utf8");
  assert.match(settingsJs, /Android 通知权限自检/);
  assert.match(settingsJs, /Android 电池优化自检/);
  assert.match(settingsJs, /data-do="android-open-notif"/);
  assert.match(settingsJs, /data-do="android-open-battery"/);

  const livePreviewJs = readFileSync("web/live-preview.js", "utf8");
  assert.match(livePreviewJs, /data-record-check/);
  assert.match(livePreviewJs, /data-record-manual/);
  assert.match(livePreviewJs, /onRecordCheck/);

  const gitDeskJs = readFileSync("web/git-desk.js", "utf8");
  assert.match(gitDeskJs, /case "ciRework":/);
  assert.match(gitDeskJs, /case "ciAnalyze":/);
  assert.match(gitDeskJs, /case "ciRun":/);
});

test("Standalone workflow plans can be deleted directly (with revision & idempotency guards) and UI exposes delete buttons", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-wf-del-")));
  const data = join(base, "data");
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

  const makeCore = () =>
    createCore(
      data,
      async (turn) => {
        const native = turn.threadId || randomUUID();
        turn.onEvent({ kind: "thread", text: native });
        return {
          threadId: native,
          text: JSON.stringify({
            nodes: [
              { id: "n1", name: "步骤一", instruction: "完成步骤一", agent: "codex", depends_on: [] },
            ],
          }),
          inputTokens: 5,
          outputTokens: 5,
        };
      },
      async () => [{ id: "codex", available: true }],
      async () => ({ models: [], source: "none" })
    );

  let core = makeCore();
  await core.scan();
  const created = await core.dispatch(
    "workflow.create",
    { request_id: randomUUID(), provider: "codex", goal: "测试直接删除工作流计划" },
    { clientId: "desktop" }
  );
  const wfId = created.workflow.id;

  // Wait for review_ready
  let detail;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    detail = (await core.dispatch("workflow.get", { id: wfId }, { clientId: "desktop" })).workflow;
    if (detail.status === "review_ready") break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(detail.status, "review_ready");
  assert.ok(detail.actions.includes("delete"), "review_ready workflow exposes delete action");

  // UI renders direct delete button on both workflow plan page and workflow list, and team planned card
  globalThis.window ??= { location: { href: "http://127.0.0.1/" } };
  globalThis.document ??= { body: { dataset: {} } };
  const { workflow: renderWorkflow, list: renderList } = await import("../web/views.js");
  const { teamCard } = await import("../web/team.js");

  const wfHtml = renderWorkflow({
    detail,
    plan: { nodes: detail.nodes, selected: detail.nodes[0].id, dirty: false },
    permissions: [],
    responding: new Set(),
    offline: false,
    savingPlan: false,
    teamLimits: true,
    models: {},
  });
  assert.match(wfHtml, /data-do="delete-workflow"/);
  assert.match(wfHtml, /删除计划/);

  const listHtml = renderList({ page: "workflow", rows: [detail], offline: false }, "");
  assert.match(listHtml, /data-do="delete-workflow"/);

  const plannedCard = teamCard({
    goal: "测试协作计划删除",
    orchestration: "dag",
    phase: "planned",
    round: 1,
    lead: { provider: "codex" },
    writer: { provider: "codex" },
    reviewer: { provider: "codex" },
    criteria: [{ id: "c1", title: "c1", status: "pending", evidence: "" }],
    steps: [{ id: "r1-n1", round: 1, kind: "write", title: "写代码", provider: "codex", status: "pending", summary: "", depends_on: [], attempts: [] }],
  });
  assert.match(plannedCard, /删除计划/);

  // Wrong revision rejected with 409
  await assert.rejects(
    core.dispatch("workflow.command", { id: wfId, action: "delete", revision: detail.revision - 1, request_id: randomUUID() }, { clientId: "desktop" }),
    { status: 409 }
  );

  // Valid delete succeeds, removes file, and same request_id is idempotent
  const reqId = randomUUID();
  const deleted = await core.dispatch(
    "workflow.command",
    { id: wfId, action: "delete", revision: detail.revision, request_id: reqId },
    { clientId: "desktop" }
  );
  assert.deepEqual(deleted, { deleted: true, id: wfId });
  assert.equal(existsSync(join(data, "workflows", wfId + ".json")), false);

  const replayDelete = await core.dispatch(
    "workflow.command",
    { id: wfId, action: "delete", revision: detail.revision, request_id: reqId },
    { clientId: "desktop" }
  );
  assert.deepEqual(replayDelete, { deleted: true, id: wfId });

  await assert.rejects(core.dispatch("workflow.get", { id: wfId }, { clientId: "desktop" }), { status: 404 });
  core.stop();

  // Stays deleted across restart
  core = makeCore();
  const ov = await core.dispatch("overview", {}, { clientId: "desktop" });
  assert.equal(ov.workflows.some((w) => w.id === wfId), false);
  core.stop();
});

test("Timer & trigger panel adapts fields by mode, converts human units, binds heartbeat session, and shares .tm-input CSS", async () => {
  const teamCss = readFileSync("web/team.css", "utf8");
  const dagCss = readFileSync("web/dag-tools.css", "utf8");
  assert.doesNotMatch(teamCss, /#team-dialog\s+\.tm-input\s*\{/, ".tm-input must not be scoped only to #team-dialog");
  assert.match(teamCss, /^\.tm-input\s*\{/m);
  assert.match(dagCss, /details\.tm-section\s*\{/);

  const { openTriggersPanel } = await import("../web/ops-panels.js");
  const created = [];
  const triggers = [];
  const byId = new Map();
  let kindBtns = [], presetBtns = [], htmlOut = "";
  const makeEl = (id, value = "") => ({ id, value, textContent: "", hidden: false, onclick: null, oninput: null, onchange: null, dataset: {}, setAttribute(k, v) { this[k] = v; } });
  const mount = (html) => {
    htmlOut = html;
    byId.clear();
    for (const id of ["tr-cycle-box", "tr-misfire-box", "tr-ws-box", "tr-sess-box", "tr-source-box", "tr-prompt-label", "tr-create", "tr-amount", "tr-unit", "tr-ws", "tr-session", "tr-misfire", "tr-source", "tr-prompt", "tr-name"]) {
      const valMatch = new RegExp(`id="${id}"[^>]*?value="([^"]*)"`).exec(html);
      const selBlock = new RegExp(`<select[^>]*id="${id}"[^>]*>([\\s\\S]*?)<\\/select>`).exec(html);
      const optVal = selBlock ? (/value="([^"]*)"[^>]*selected/.exec(selBlock[1])?.[1] ?? /value="([^"]*)"/.exec(selBlock[1])?.[1] ?? "") : "";
      byId.set(id, makeEl(id, valMatch ? valMatch[1] : optVal));
    }
    kindBtns = ["schedule", "heartbeat", "webhook"].map(k => Object.assign(makeEl("k-" + k), { dataset: { trKind: k } }));
    presetBtns = [900, 3600, 21600, 86400].map(p => Object.assign(makeEl("p-" + p), { dataset: { trPreset: String(p) } }));
  };
  const modal = {
    querySelectorAll(sel) {
      if (sel === "[data-tr-kind]") return kindBtns;
      if (sel === "[data-tr-preset]") return presetBtns;
      return [];
    },
  };
  let toast = "";
  const ctx = {
    s: { workspaces: [{ id: "ws-1", name: "DemoProj" }], rows: [{ session_id: "sess-9", title: "线上巡检会话" }] },
    rpc: async (method, body) => {
      if (method === "trigger.list") return { items: triggers };
      if (method === "trigger.create") {
        created.push(body);
        triggers.push({ id: "trg_" + created.length, enabled: true, runs: [], next_run_at: "2026-12-16T18:00:00Z", ...body });
        return triggers.at(-1);
      }
      return {};
    },
    dialog: (_title, content) => mount(content),
    modal,
    $: (id) => byId.get(id),
    esc: (v) => String(v ?? ""),
    notify: (msg) => { toast = msg; },
    change: () => {},
    schedule: () => {},
    workspaceSelection: () => ({ id: "ws-1" }),
  };

  await openTriggersPanel(ctx);
  assert.match(htmlOut, /tm-card-form/, "opens creation card directly when no triggers exist");
  assert.equal(byId.get("tr-cycle-box").hidden, false);
  assert.equal(byId.get("tr-sess-box").hidden, true);

  // 1) Click 15-minute preset, omit name -> auto-names from prompt and sends 900s
  presetBtns[0].onclick();
  assert.equal(byId.get("tr-amount").value, "15");
  assert.equal(byId.get("tr-unit").value, "60");
  byId.get("tr-prompt").value = "运行全量冒烟并检查构建结果";
  await byId.get("tr-create").onclick();
  assert.equal(created[0].kind, "schedule");
  assert.equal(created[0].interval_seconds, 900);
  assert.equal(created[0].workspace_id, "ws-1");
  assert.equal(created[0].name, "运行全量冒烟并检查构建结果");
  assert.match(htmlOut, /每 15 分钟/, "renders human-friendly interval pill");

  // 2) Switch to Heartbeat -> hides workspace, shows session selector, passes session_id
  kindBtns[1].onclick();
  assert.equal(byId.get("tr-ws-box").hidden, true);
  assert.equal(byId.get("tr-sess-box").hidden, false);
  byId.get("tr-amount").value = "2";
  byId.get("tr-unit").value = "3600";
  byId.get("tr-prompt").value = "检查长任务进度";
  await byId.get("tr-create").onclick();
  assert.equal(created[1].kind, "heartbeat");
  assert.equal(created[1].session_id, "sess-9");
  assert.equal(created[1].interval_seconds, 7200);

  // 3) Switch to Webhook -> hides cycle & misfire, shows event_source
  kindBtns[2].onclick();
  assert.equal(byId.get("tr-cycle-box").hidden, true);
  assert.equal(byId.get("tr-misfire-box").hidden, true);
  assert.equal(byId.get("tr-source-box").hidden, false);
  byId.get("tr-source").value = "git.post-commit";
  byId.get("tr-prompt").value = "审查最新提交";
  await byId.get("tr-create").onclick();
  assert.equal(created[2].kind, "webhook");
  assert.equal(created[2].interval_seconds, undefined);
  assert.equal(created[2].event_source, "git.post-commit");
  assert.ok(toast.includes("已创建"));
});
