import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createCore } from "../dist/core.js";
import { MultiHostRegistry } from "../dist/multi-host.js";
import { globalMonitor, canExecuteAlertAction } from "../web/attention.js";

globalThis.window ??= {};
const { createCompareController, compareNodesMarkup } = await import("../web/dag-tools.js");

async function waitFor(check, reason) {
  const limit = Date.now() + 15_000;
  while (!await check()) {
    if (Date.now() >= limit) assert.fail(reason);
    await delay(15);
  }
}

test("P1-04 Persistent Independent Workspaces: retain, re-enter, process/unmerged guards, and never delete user dir", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-batch-f-")));
  const root = join(base, "user-project");
  const data = join(base, "data");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "app.js"), "console.log('v1');\n");

  const core = createCore(
    data,
    async (turn) => {
      const native = turn.threadId || randomUUID();
      turn.onEvent({ kind: "thread", text: native });
      if (turn.responseFormat === "json") {
        return {
          threadId: native,
          text: JSON.stringify({
            criteria: [{ id: "c1", title: "完成" }],
            nodes: [{ id: "dev", name: "开发节点", kind: "write", agent: "codex", depends_on: [], instruction: "开发" }],
          }),
          inputTokens: 5, outputTokens: 5,
        };
      }
      return { threadId: native, text: "完成", inputTokens: 5, outputTokens: 5 };
    },
    async () => [{ id: "codex", available: true }, { id: "claude", available: true }],
    async () => ({ models: [], source: "none" })
  );
  t.after(() => {
    core.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  });
  await core.scan();
  const ws = core.workspaces.add(root).id;
  const created = await core.dispatch("session.create", {
    request_id: randomUUID(), provider: "codex", workspace_id: ws, prompt: "开发",
    team: { orchestration: "dag", agents: [{ provider: "codex" }, { provider: "claude" }], writer: { provider: "codex" }, reviewer: { provider: "claude" }, auto: false, reviewPolicy: "auto" },
  });
  const sid = created.session.session_id;
  await waitFor(async () => (await core.dispatch("session.get", { id: sid })).session.team.phase === "planned", "planned");
  const devNode = (await core.dispatch("session.get", { id: sid })).session.team.steps.find(s => s.id.endsWith("-dev"));

  // Retain workspace for devNode
  const retained1 = (await core.dispatch("workspace.node.retain", { session_id: sid, node_id: devNode.id })).workspace;
  assert.ok(retained1.id.startsWith("nw_"));
  assert.notEqual(retained1.path, root, "retained workspace must be isolated copy, never user dir");
  assert.equal(retained1.files_count, 1);

  // Re-enter returns exact same workspace!
  const retained2 = (await core.dispatch("workspace.node.retain", { session_id: sid, node_id: devNode.id })).workspace;
  assert.equal(retained2.id, retained1.id);
  assert.equal(retained2.path, retained1.path);

  // Active process blocks release (409)
  core.nodeWorkspaces.setActiveProcesses(retained1.id, 1);
  await assert.rejects(core.dispatch("workspace.node.release", { id: retained1.id }), { status: 409 });
  core.nodeWorkspaces.setActiveProcesses(retained1.id, 0);

  // Unmerged edit inside retained workspace blocks non-forced release (409)
  writeFileSync(join(retained1.path, "app.js"), "console.log('debug-change');\n");
  const listed = (await core.dispatch("workspace.node.list")).items;
  assert.deepEqual(listed[0].unmerged_changes, ["app.js"]);
  await assert.rejects(core.dispatch("workspace.node.release", { id: retained1.id }), { status: 409 });

  // Forced release removes ONLY managed directory; user project remains 100% intact!
  const released = await core.dispatch("workspace.node.release", { id: retained1.id, force: true });
  assert.equal(released.released, true);
  assert.equal(existsSync(retained1.path), false);
  assert.equal(readFileSync(join(root, "app.js"), "utf8"), "console.log('v1');\n");
});

test("P1-05 Multi-Agent Split & Compare: preserves scroll/drafts per node and strictly prevents cross-node message delivery", () => {
  const ctrl = createCompareController("r1-task-fe", "r1-task-be", "split");
  ctrl.saveScroll("r1-task-fe", 320);
  ctrl.setDraft("r1-task-fe", "前端请加上移动端断点");
  ctrl.focus("r1-task-be");
  ctrl.saveScroll("r1-task-be", 145);
  ctrl.setDraft("r1-task-be", "后端请返回 total 字段");

  // Switching back restores exact scroll & draft without losing sibling draft
  const restoredFe = ctrl.focus("r1-task-fe");
  assert.equal(restoredFe.scroll, 320);
  assert.equal(restoredFe.draft, "前端请加上移动端断点");
  assert.equal(ctrl.getDraft("r1-task-be"), "后端请返回 total 字段");

  // Attempting to send to non-focused node throws!
  assert.throws(() => ctrl.prepareSend("r1-task-be"), /焦点节点不匹配/);

  // Sending to focused node clears ONLY its own draft; sibling draft stays intact!
  const sent = ctrl.prepareSend("r1-task-fe");
  assert.deepEqual(sent, { targetNodeId: "r1-task-fe", text: "前端请加上移动端断点" });
  assert.equal(ctrl.getDraft("r1-task-fe"), "");
  assert.equal(ctrl.getDraft("r1-task-be"), "后端请返回 total 字段");

  // Render desktop side-by-side vs mobile toggle markup
  const team = {
    steps: [
      { id: "r1-task-fe", title: "前端", provider: "antigravity", status: "completed", summary: "HTML ok" },
      { id: "r1-task-be", title: "后端", provider: "codex", status: "running", summary: "API ok" },
    ],
  };
  const desktopHtml = compareNodesMarkup(team, "r1-task-fe", "r1-task-be", "split", "r1-task-fe");
  assert.match(desktopHtml, /tm-compare-split/);
  assert.match(desktopHtml, /前端/);
  assert.match(desktopHtml, /后端/);

  const mobileHtml = compareNodesMarkup(team, "r1-task-fe", "r1-task-be", "toggle", "r1-task-be");
  assert.match(mobileHtml, /tm-compare-toggle/);
  assert.match(mobileHtml, /后端/);
  assert.doesNotMatch(mobileHtml, /HTML ok/);
});

test("P1-06 Multi-Host Management: disambiguates same-named projects, isolates offline host, and revokes across all routes", () => {
  const reg = new MultiHostRegistry();
  reg.upsertHost({ id: "host-a", name: "办公室电脑", online: true, active_route: "wss://relay1", routes: ["wss://relay1", "wss://emqx-cn"] });
  reg.upsertHost({ id: "host-b", name: "家用电脑", online: true, active_route: "wss://relay2", routes: ["wss://relay2"] });

  reg.syncHostState("host-a", {
    projects: [{ id: "ws-1", name: "my-app" }],
    sessions: [{ session_id: "s-a1", workspace_id: "ws-1", project: "my-app", title: "任务 A", provider: "codex", status: "running", revision: 3 }],
    grants: [{ workspace_id: "ws-1", level: "shell", remembered: true }],
  });
  reg.syncHostState("host-b", {
    projects: [{ id: "ws-1", name: "my-app" }],
    sessions: [{ session_id: "s-b1", workspace_id: "ws-1", project: "my-app", title: "任务 B", provider: "claude", status: "idle", team_phase: "awaiting_review", revision: 2 }],
    grants: [{ workspace_id: "ws-1", level: "read", remembered: false }],
  });

  // Same project name cleanly distinguished by host!
  const projects = reg.listProjects();
  assert.deepEqual(projects.map(p => p.display_name), ["办公室电脑 · my-app", "家用电脑 · my-app"]);
  assert.equal(reg.getGrant("host-a", "ws-1").level, "shell");
  assert.equal(reg.getGrant("host-b", "ws-1").level, "read");

  // Drafts isolated per host
  reg.setDraft("host-a", "s-a1", "草稿 A");
  reg.setDraft("host-b", "s-b1", "草稿 B");

  // Host A goes offline -> Host B remains completely unaffected!
  reg.setOnline("host-a", false);
  assert.equal(reg.canAccess("host-a", "wss://relay1"), false);
  assert.equal(reg.canAccess("host-b", "wss://relay2"), true);
  assert.equal(reg.listSessions({ onlineOnly: true }).length, 1);
  assert.equal(reg.listSessions({ onlineOnly: true })[0].host_id, "host-b");

  // Revoking Host A blocks access on ALL routes including alternate EMQX route and clears drafts/grants!
  reg.revokeHost("host-a");
  assert.equal(reg.canAccess("host-a", "wss://relay1"), false);
  assert.equal(reg.canAccess("host-a", "wss://emqx-cn"), false);
  assert.equal(reg.getDraft("host-a", "s-a1"), "");
  assert.equal(reg.getGrant("host-a", "ws-1"), undefined);
  assert.equal(reg.getDraft("host-b", "s-b1"), "草稿 B");
});

test("P1-10 Global Task Monitor: filters across hosts/projects/agents, shows offline status, and blocks stale alert approval", () => {
  const esc = s => String(s ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
  const hosts = [
    { id: "h1", name: "开发机", online: true, revoked: false },
    { id: "h2", name: "测试机", online: false, revoked: false },
  ];
  const rows = [
    { host_id: "h1", session_id: "ade_1", workspace_id: "w1", project: "web", title: "前端并行", provider: "antigravity", status: "running", revision: 4, active_node_id: "r1-task-page", spent_calls: 3, spent_tokens: 1200 },
    { host_id: "h2", session_id: "ade_2", workspace_id: "w2", project: "api", title: "接口审核", provider: "codex", status: "idle", team_phase: "awaiting_review", revision: 7, round: 2, active_node_id: "r2-task-spec" },
  ];

  const all = globalMonitor({ hosts, rows }, esc);
  assert.equal(all.total, 2);
  assert.equal(all.unread, 1);
  assert.equal(all.offlineCount, 1);
  assert.match(all.html, /主机离线/);
  assert.match(all.html, /data-node="r1-task-page"/);
  assert.match(all.html, /调用 3 \/ Token 1200/);

  const onlyCodex = globalMonitor({ hosts, rows, filterAgent: "codex" }, esc);
  assert.equal(onlyCodex.total, 1);
  assert.match(onlyCodex.html, /接口审核/);

  // Stale notification cannot directly approve a newer round or revision!
  const liveTask = rows[1];
  assert.equal(canExecuteAlertAction({ host_id: "h2", session_id: "ade_2", revision: 7, round: 2 }, liveTask), true);
  assert.equal(canExecuteAlertAction({ host_id: "h2", session_id: "ade_2", revision: 6, round: 2 }, liveTask), false);
  assert.equal(canExecuteAlertAction({ host_id: "h2", session_id: "ade_2", revision: 7, round: 1 }, liveTask), false);
  assert.equal(canExecuteAlertAction({ host_id: "h1", session_id: "ade_2", revision: 7, round: 2 }, liveTask), false);
});
