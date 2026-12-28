import test from "node:test";
import assert from "node:assert/strict";

globalThis.window = { mate: {} };
const { sidebar, list } = await import("../web/views.js");
const { railCommands, railResults, parseTags } = await import("../web/rail-menu.js");

const project = { id: "first", name: "A & B" };
const session = { session_id: "ade_test", workspace_id: project.id, project: project.name, provider: "codex",
  title: "<title>", status: "idle", revision: 4, turns: 2, updated_at: "2026-12-11T12:45:00Z" };
const state = { id: "", page: "all", rows: [session], agents: [], workspaces: [project] };

test("the rail keeps distinct folders, pinned sessions and history after a grant disappears", () => {
  const pinned = { ...session, session_id: "ade_pin", pinned: true, tags: ["<tag>"], unread: true };
  const removed = { ...session, session_id: "ade_old", workspace_id: "revoked", project: "撤销的目录" };
  const flow = { id: "workflow", project: project.name, workspace_id: "first", title: "DAG" };
  const html = sidebar({ ...state, rows: [session, removed, pinned, flow],
    workspaces: [project, { ...project, id: "second" }] });
  assert.match(html, /data-rail-workspace="first"/);
  assert.match(html, /data-rail-workspace="second"/);
  assert.equal(html.match(/data-rail-session="ade_pin"/g).length, 1);
  assert.ok(html.indexOf('data-rail-session="ade_pin"') < html.indexOf('data-rail-session="ade_test"'));
  assert.match(html, /未分组[^]*data-rail-session="ade_old"/);
  assert.match(html, /class="rail-unread"/);
  assert.match(html, /#&lt;tag&gt;/);
  assert.match(html, /aria-haspopup="menu"/);
  assert.doesNotMatch(html, /data-rail-session="workflow"|撤销的目录|data-rail-workspace="revoked"|<title>|<tag>/);
  assert.match(sidebar({ ...state, rows: [] }), /data-rail-workspace="first"/);
});

test("the session list filters tags and keeps the open and delete buttons independent", () => {
  const archived = { ...session, session_id: "ade_archived", archived: true };
  const tagged = { ...session, session_id: "ade_tagged", tags: ["Beta"], pinned: true };
  const rows = [session, archived, tagged];
  const result = list({ ...state, rows }, "beta");
  assert.match(result, /data-rail-session="ade_tagged"/);
  assert.match(result, /#Beta/);
  assert.doesNotMatch(result, /ade_archived|ade_test|<title>/);
  assert.match(result, /data-do="open"[^]*<\/button><button[^>]*data-do="delete-session"/);
  assert.match(result, /data-rail-more/);
  assert.deepEqual(rows.map(r => r.session_id), ["ade_test", "ade_archived", "ade_tagged"]);
});

test("menus reflect the client, workspace grant, busy state and archive state", () => {
  const desktop = railCommands(project, true);
  assert.match(desktop, /打开项目设置[^]*在新窗口中打开[^]*在文件管理器中打开[^]*移除项目/);
  const mobile = railCommands(project, false);
  assert.match(mobile, /打开项目设置/);
  assert.doesNotMatch(mobile, /移除项目|文件管理器|新窗口/);
  const open = railCommands(session, true, true);
  assert.match(open, /复制路径[^]*复制分支名称[^]*重命名工作区[^]*标记为未读[^]*置顶[^]*标签[^]*文件管理器[^]*选择[^]*归档/);
  assert.doesNotMatch(railCommands(session, false, true), /复制路径|复制分支名称|文件管理器/);
  assert.doesNotMatch(railCommands(session, true, false), /复制路径|复制分支名称|文件管理器/);
  const active = railCommands({ ...session, status: "running", unread: true, pinned: true }, true);
  assert.match(active, /标记为已读[^]*取消置顶/);
  assert.match(active, /data-rail-op="select" disabled/);
  assert.match(active, /data-rail-op="archive" disabled/);
  assert.match(railCommands({ ...session, team_phase: "ready" }), /data-rail-op="archive" disabled/);
  assert.match(railCommands({ ...session, archived: true }), /恢复会话/);
  assert.doesNotMatch(railCommands({ ...session, archived: true }), /data-rail-op="archive"/);
});

test("message hits highlight literal matches while preserving escaped titles, tags and excerpts", () => {
  const result = railResults([{ ...session, unread: true, pinned: true, archived: true,
    tags: ["<tag>"], snippet: '<img src=x onerror="bad">[a+b]中文' }], "[A+B]");
  assert.match(result, /&lt;title&gt;/);
  assert.match(result, /#&lt;tag&gt;/);
  assert.match(result, /&lt;img src=x onerror=&quot;bad&quot;&gt;<mark>\[a\+b\]<\/mark>中文/);
  assert.doesNotMatch(result, /<img|<title>|<tag>/);
  assert.match(result, /已归档/);
  assert.match(result, /aria-selected="true"/);
  assert.deepEqual(parseTags("项目， 复查,项目、\n环境配置, ,  "), ["项目", "复查", "环境配置"]);
  assert.deepEqual(parseTags(""), []);
});

