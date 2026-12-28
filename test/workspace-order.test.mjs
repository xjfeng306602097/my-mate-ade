import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createCore } from "../dist/core.js";
import { phoneMethods } from "../dist/phone/index.js";

globalThis.window ??= { mate: {} };
const { sidebar, workspacePicker, orderWorkspaces, workspaceMoveState, reorderWorkspaceIds } = await import("../web/views.js");
const { railCommands } = await import("../web/rail-menu.js");

test("sidebar keeps workspace folders fixed in join/pin order regardless of session activity", () => {
  const wsA = { id: "ws-a", name: "Alpha" };
  const wsB = { id: "ws-b", name: "Beta" };
  const wsC = { id: "ws-c", name: "Gamma" };

  // Session in Gamma is the newest and appears FIRST in s.rows; Alpha has an older session; Beta has none.
  const rows = [
    { session_id: "s-gamma", workspace_id: "ws-c", project: "Gamma", provider: "codex", title: "最新活跃", status: "running", updated_at: "2026-12-17T06:00:00Z" },
    { session_id: "s-alpha", workspace_id: "ws-a", project: "Alpha", provider: "claude", title: "较早会话", status: "idle", updated_at: "2026-12-16T01:00:00Z" },
    { session_id: "s-orphan", workspace_id: "revoked", project: "已移除目录", provider: "codex", title: "历史会话", status: "idle", updated_at: "2026-12-17T05:59:00Z" },
  ];

  const html = sidebar({ id: "", page: "all", rows, agents: [], workspaces: [wsA, wsB, wsC] });
  const posA = html.indexOf('data-rail-workspace="ws-a"');
  const posB = html.indexOf('data-rail-workspace="ws-b"');
  const posC = html.indexOf('data-rail-workspace="ws-c"');
  const posUn = html.indexOf("未分组");
  assert.ok(posA > 0 && posB > 0 && posC > 0 && posUn > 0);
  assert.ok(posA < posB && posB < posC && posC < posUn, "Folders must stay fixed in Alpha -> Beta -> Gamma -> 未分组 order");

  // Pinning Gamma puts Gamma first with pin badge & divider while Alpha -> Beta stay fixed below
  const pinnedHtml = sidebar({ id: "", page: "all", rows, agents: [], workspaces: [wsA, wsB, { ...wsC, pinned: true }] });
  const pC = pinnedHtml.indexOf('data-rail-workspace="ws-c"');
  const pA = pinnedHtml.indexOf('data-rail-workspace="ws-a"');
  const pB = pinnedHtml.indexOf('data-rail-workspace="ws-b"');
  assert.ok(pC < pA && pA < pB, "Pinned workspace must render before unpinned workspaces");
  assert.match(pinnedHtml, /class="group ws-pinned ws-pin-end"[^>]*data-ws-group="ws-c"[^>]*data-ws-pinned="1"/);
  assert.match(pinnedHtml, /data-rail-workspace="ws-c" draggable="true"[^]*ws-pin-mark/);
});

test("reorderWorkspaceIds and workspaceMoveState handle drag-drop and section boundaries cleanly", () => {
  const list = [
    { id: "p1", name: "P1", pinned: true },
    { id: "p2", name: "P2", pinned: true },
    { id: "u1", name: "U1" },
    { id: "u2", name: "U2" },
    { id: "u3", name: "U3" },
  ];

  assert.deepEqual(orderWorkspaces([list[2], list[0], list[3], list[1]]).map((w) => w.id), ["p1", "p2", "u1", "u2"]);

  assert.deepEqual(workspaceMoveState(list, "p1"), { pinned: true, index: 0, total: 2, canUp: false, canDown: true });
  assert.deepEqual(workspaceMoveState(list, "p2"), { pinned: true, index: 1, total: 2, canUp: true, canDown: false });
  assert.deepEqual(workspaceMoveState(list, "u1"), { pinned: false, index: 0, total: 3, canUp: false, canDown: true });
  assert.deepEqual(workspaceMoveState(list, "u3"), { pinned: false, index: 2, total: 3, canUp: true, canDown: false });

  // Drag within unpinned
  assert.deepEqual(reorderWorkspaceIds(list, "u3", "u1", "before"), ["p1", "p2", "u3", "u1", "u2"]);
  assert.deepEqual(reorderWorkspaceIds(list, "u1", "u3", "after"), ["p1", "p2", "u2", "u3", "u1"]);
  // Drag within pinned
  assert.deepEqual(reorderWorkspaceIds(list, "p2", "p1", "before"), ["p2", "p1", "u1", "u2", "u3"]);
  // Cross-section drag snaps cleanly to section boundary without toggling pin state
  assert.deepEqual(reorderWorkspaceIds(list, "u3", "p1", "before"), ["p1", "p2", "u3", "u1", "u2"]);
  assert.deepEqual(reorderWorkspaceIds(list, "p1", "u2", "after"), ["p2", "p1", "u1", "u2", "u3"]);
  // No-op drag returns null
  assert.equal(reorderWorkspaceIds(list, "u1", "p1", "before"), null);
  assert.equal(reorderWorkspaceIds(list, "u1", "u1", "before"), null);
});

test("project menu and workspace picker expose pin and move controls on desktop and mobile", () => {
  const ws = { id: "w1", name: "Repo A", path: "C:\\repo-a" };
  const pinnedWs = { id: "w2", name: "Repo B", path: "C:\\repo-b", pinned: true };

  const desktopMenu = railCommands(ws, true, false, { canUp: false, canDown: true });
  assert.match(desktopMenu, /data-rail-op="ws-pin"[^>]*>.*置顶项目/);
  assert.match(desktopMenu, /data-rail-op="ws-up" disabled/);
  assert.match(desktopMenu, /data-rail-op="ws-down" >/);

  const mobileMenu = railCommands(pinnedWs, false, false, { canUp: true, canDown: false });
  assert.match(mobileMenu, /data-rail-op="ws-pin"[^>]*>.*取消置顶/);
  assert.match(mobileMenu, /data-rail-op="ws-up" >/);
  assert.match(mobileMenu, /data-rail-op="ws-down" disabled/);
  assert.doesNotMatch(mobileMenu, /移除项目|文件管理器|新窗口/);

  const pickerHtml = workspacePicker([ws, pinnedWs], ws.id);
  assert.ok(pickerHtml.indexOf('data-id="w2"') < pickerHtml.indexOf('data-id="w1"'), "Pinned workspace appears first in picker");
  assert.match(pickerHtml, /data-do="pin-workspace" data-id="w2" data-pinned="1"/);
  assert.match(pickerHtml, /data-do="move-workspace"[^>]*data-id="w1" data-dir="up"/);
});

test("core RPCs workspace.pin & workspace.reorder work across desktop/mobile and persist across restart", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-ws-order-rpc-")));
  const store = join(base, "store");
  const projects = join(base, "projects");
  mkdirSync(store, { recursive: true });
  mkdirSync(projects, { recursive: true });

  let core = createCore(
    store,
    async () => ({ threadId: "t1", text: "ok", inputTokens: 1, outputTokens: 1 }),
    async () => [{ id: "codex", available: true }],
    async () => ({ models: [], source: "none" }),
    undefined,
    undefined,
    { triggerScheduler: false }
  );
  t.after(() => {
    core.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  await core.scan();
  const a = core.workspaces.add(projects, "first");
  const b = core.workspaces.add(projects, "second");
  const c = core.workspaces.add(projects, "third");

  assert.equal(phoneMethods.has("workspace.pin"), true);
  assert.equal(phoneMethods.has("workspace.reorder"), true);

  const desktop = { clientId: "desktop" };
  const mobile = { clientId: "mobile:dev-1" };

  // Overview starts in join order
  const ov0 = await core.dispatch("overview", {}, mobile);
  assert.deepEqual(ov0.workspaces, [
    { id: a.id, name: "first" },
    { id: b.id, name: "second" },
    { id: c.id, name: "third" },
  ]);

  // Mobile pins `third` -> response strips host paths while updating order
  const pinRes = await core.dispatch("workspace.pin", { id: c.id, pinned: true }, mobile);
  assert.deepEqual(pinRes.workspaces, [
    { id: c.id, name: "third", pinned: true },
    { id: a.id, name: "first" },
    { id: b.id, name: "second" },
  ]);
  assert.equal("path" in pinRes.workspaces[0], false, "Mobile response must not expose host filesystem paths");

  // Desktop reorders unpinned `second` before `first` -> response includes host paths
  const reorderRes = await core.dispatch("workspace.reorder", { ids: [c.id, b.id, a.id] }, desktop);
  assert.deepEqual(reorderRes.workspaces.map((w) => [w.id, Boolean(w.pinned), Boolean(w.path)]), [
    [c.id, true, true],
    [b.id, false, true],
    [a.id, false, true],
  ]);

  // Mobile moves `first` up via direction RPC
  const moveRes = await core.dispatch("workspace.reorder", { id: a.id, direction: "up" }, mobile);
  assert.deepEqual(moveRes.workspaces.map((w) => w.id), [c.id, a.id, b.id]);

  // Persists across full core restart
  core.stop();
  core = createCore(
    store,
    async () => ({ threadId: "t1", text: "ok", inputTokens: 1, outputTokens: 1 }),
    async () => [{ id: "codex", available: true }],
    async () => ({ models: [], source: "none" }),
    undefined,
    undefined,
    { triggerScheduler: false }
  );
  await core.scan();
  const ovAfter = await core.dispatch("overview", {}, desktop);
  assert.deepEqual(ovAfter.workspaces, [
    { id: c.id, name: "third", pinned: true },
    { id: a.id, name: "first" },
    { id: b.id, name: "second" },
  ]);
});
