// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { firstTask } from "./first-task.js";
import { taskLimit } from "./limits.js";
import { icon as i, mark, agents } from "./icons.js";
import { category, inbox, queueMarkup } from "./attention.js";
import { nodeDelivery } from "./delivery.js";
import { desktop, android, mobile } from "./client.js";
import { descendants, layout, maxSteps } from "./plan.js";
import { attachmentThumbKey, cachedAttachmentThumb } from "./preview.js";
import { renderMarkdown } from "./rich.js";
import { isTool, isStep, isSteer, steerText, renderTool, renderToolGroup } from "./tool-view.js";
import { runStamp } from "./timeline.js";
import { teamComposer } from "./team-state.js";
export const esc = (value) =>
  String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
export const currentId = (item) => item.session_id || item.id;
export const waiting = (t) => !!category(t);
export const busy = (t) => ["running", "reviewing", "generating"].includes(t?.status);
export const names = {
  generating: "规划中",
  idle: "可继续",
  review_ready: "待确认",
  failed: "失败",
  interrupted: "已中断",
  reviewing: "复核中",
  paused: "已暂停",
  running: "执行中",
  completed: "已完成",
  cancelled: "已取消",
  queued: "等待中",
};
const titles = { new: "新建会话", workflow: "工作流", inbox: "待处理", archive: "已归档", all: "全部会话" };
const actions = {
  confirm: "确认并执行",
  interrupt: "中断",
  review: "独立复核",
  pause: "暂停",
  resume: "继续执行",
  retry: "重试",
  cancel: "取消执行",
  archive: "归档",
  restore: "恢复",
};
const stamp = (at) => {
  const date = new Date(at);
  return date.toDateString() === new Date().toDateString()
    ? date.toTimeString().slice(0, 5)
    : date.getMonth() + 1 + "/" + date.getDate();
};
export function btn(action, text, glyph = "", cls = "", extra = "") {
  return `<button type="button" class="${cls}" data-do="${action}" ${extra}>${glyph ? i(glyph, 17) : ""}${text}</button>`;
}
export const small = (op, name, tip, more = "") =>
  btn(op, "", name, "square", `aria-label="${tip}" title="${tip}" ${more}`);
function deleteButton(item, labeled = false) {
  const isSession = Boolean(item?.session_id);
  const isWorkflow = !isSession && Boolean(item?.id);
  if (!isSession && !isWorkflow) return "";
  if ((isSession && busy(item) && !item.team_phase && !item.team) || (item.actions && !item.actions.includes("delete"))) return "";
  const op = isSession ? "delete-session" : "delete-workflow";
  const label = isSession ? "删除会话" : "删除工作流计划";
  const id = isSession ? item.session_id : item.id;
  if (labeled) return btn(op, label, "trash", "danger", `data-id="${esc(id)}"`);
  return small(op, "trash", label, `data-id="${esc(id)}"`);
}
export function recordActions(detail, labeled = false,delivery = false) {
  if (!detail) return "";
  const cmd = detail.archived ? "restore" : "archive";
  const label = detail.archived ? "恢复" : "归档";
  const attr = 'data-cmd="' + cmd + '"';
  const archive = !detail.actions.includes(cmd) ? "" : labeled
    ? btn("cmd", label, cmd, "quiet", attr) : small("cmd", cmd, label, attr);
  const handoffBtn = detail.session_id && !detail.archived && detail.actions.includes("archive")
    ? (labeled ? btn("portable-handoff", "跨模型交接", "upRight", "quiet") : small("portable-handoff", "upRight", "跨模型结构化交接"))
    : "";
  const versions=delivery&&detail.workspace_id?(labeled?btn("versions","产物与版本","layers","quiet"):
    small("versions","layers","产物与版本")):"";
  return handoffBtn + versions + archive + deleteButton(detail, labeled);
}
export function titlebar(s, compact = false) {
  const detail = s.detail;
  const title = detail ? esc(detail.title) : titles[s.page];
  const approval = detail && s.permissions?.some((p) => p.owner_id === currentId(detail));
  const actions = recordActions(detail,false,s.deliverySupported);
  const wsSel = workspaceSelection(s);
  const canSplit = (desktop || mobile || s.workbenchSupported) && wsSel.id && !wsSel.missing && ["new", "session", "plan"].includes(s.page);
  const splitBtn = canSplit
    ? btn("workbench", compact ? "" : "<span>工作台</span>", "layers", (compact ? "square" : "quiet") + " wb-toggle",
        `aria-pressed="${!!s.workbenchOpen}" title="右侧上下文坞：文件、变更、终端、预览、协作与 Git (Ctrl+\\)" aria-label="右侧上下文坞"`)
    : "";
  const link = mobile && (document.body.dataset.link || "连接详情");
  return `<div class="crumb">${android ? small("home", "back", "返回", 'id="back"') : small("sidebar", "side", "切换侧栏")}<span title="${title}">${title}</span>
    ${detail?.project ? `<span class="project-tag">${i("folder", 14)}${esc(detail.project)}</span>` : ""}</div>
    <div class="tools">${s.offline && (!mobile || mobile.connection) ? '<span class="warn">正在恢复连接…</span>' : ""}
    ${detail ? pill(detail, s.offline, approval) : ""}
    ${splitBtn}
    ${compact && actions ? small("record-actions","dots","更多操作",'aria-haspopup="dialog"') : actions}
    ${desktop ? btn("phone", "<span>手机连接</span>", "phone", "quiet") : mobile ? btn("connection-info", compact && detail ? "" : esc(s.offline ? "已离线" : link), "monitor", (compact && detail ? "square" : "quiet") + (s.offline ? " link-offline" : ""), `title="连接详情与切换电脑" aria-label="连接详情与切换电脑，${esc(s.offline ? "已离线" : link)}"`) : small("logout", "upRight", "断开配对")}</div>`;
}
function liveSession(item, offline) {
  return item.session_id && !offline && !item.archived && busy(item);
}
function pill(item, offline, approval) {
  if (approval || item.approval) return '<span class="pill review_ready">待授权</span>';
  if (item.team_phase === "planned" && !item.archived) return '<span class="pill review_ready">待确认计划</span>';
  if (item.team_phase === "awaiting_review" && !item.archived) return '<span class="pill review_ready">待审核</span>';
  return `<span class="pill ${item.status}${liveSession(item, offline) ? " session-live" : ""}">${item.archived ? "已归档" : names[item.status] || "未知"}</span>`;
}
function recentStatus(item, offline) {
  if (item.approval) return '<small class="approval-badge">待授权</small>';
  if (item.team_phase === "planned") return '<small class="approval-badge">待确认</small>';
  if (item.team_phase === "awaiting_review") return '<small class="approval-badge">待审核</small>';
  if (liveSession(item, offline))
    return `<small class="recent-live"><b class="dot session-live" aria-hidden="true"></b>${names[item.status]}</small>`;
  return waiting(item) || (busy(item) && !offline) ? `<b class="dot ${item.status}"></b>` : "";
}
const railMore = label => `<button type="button" class="square rail-more" data-rail-more aria-haspopup="menu" aria-label="${esc(label)}" title="更多操作">${i("dots", 16)}</button>`;
export const railPin = '<svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.7" fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="m14 3 7 7-3 1-4 4-.5 4-9-9 4-.5 4-4zM9 15l-6 6"/></svg>';
const unread = t => t.unread ? '<b class="rail-unread" aria-label="未读" title="未读"></b>' : "";
const BADGE_COLORS = ["#2b6a8e", "#366899", "#4f52b2", "#237a67", "#7c5295", "#945f2c", "#506478"];
function projectBadge(label) {
  const clean = String(label || "?").trim();
  let hash = 0;
  for (let idx = 0; idx < clean.length; idx++) hash = (hash * 31 + clean.charCodeAt(idx)) >>> 0;
  const color = BADGE_COLORS[hash % BADGE_COLORS.length];
  const initial = (clean[0] || "?").toUpperCase();
  return `<b class="proj-badge" style="background:${color}" aria-hidden="true">${esc(initial)}</b>`;
}
function railStatusDot(item, offline) {
  if (liveSession(item, offline)) return '<b class="rail-status-dot live" aria-hidden="true"></b>';
  if (item.approval || item.team_phase === "planned" || item.team_phase === "awaiting_review")
    return '<b class="rail-status-dot warn" aria-hidden="true"></b>';
  if (item.status === "failed") return '<b class="rail-status-dot err" aria-hidden="true"></b>';
  return '<b class="rail-status-dot" aria-hidden="true"></b>';
}
function formatRailTitle(t, view) {
  const mode = view?.titleMode || "title";
  if (mode === "project_title" && t.project) return `${t.project} · ${t.title}`;
  if (mode === "provider_title" && t.provider) return `${agents[t.provider] || t.provider} · ${t.title}`;
  return t.title;
}
function sortRailRows(rows, sortBy) {
  if (sortBy === "title") {
    return [...rows].sort((a, b) => String(a.title || "").localeCompare(String(b.title || ""), "zh-CN"));
  }
  if (sortBy === "created") {
    return [...rows].sort((a, b) => String(b.created_at || b.updated_at || "").localeCompare(String(a.created_at || a.updated_at || "")));
  }
  return rows;
}
function recent(t, s) {
  const id = esc(currentId(t));
  const tags = t.tags?.length ? `<small>${esc(t.tags.map(tag => "#" + tag).join("  "))}</small>` : "";
  const title = [t.title, t.pinned && t.project, ...(t.tags || [])].filter(Boolean).join(" · ");
  const displayTitle = formatRailTitle(t, s.railView);
  const content = `<button data-do="open" data-id="${id}" class="recent ${s.id === currentId(t) ? "active" : ""}" title="${esc(title)}">
    ${railStatusDot(t, s.offline)}${unread(t)}<span>${esc(displayTitle)}${tags}</span>${recentStatus(t, s.offline)}</button>`;
  return t.session_id ? `<div class="rail-session" data-rail-session="${id}">${content}${railMore("会话操作 · " + t.title)}</div>` : content;
}
export function orderWorkspaces(items) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  const pinned = [];
  const rest = [];
  for (const ws of list) {
    if (ws.pinned) pinned.push(ws);
    else rest.push(ws);
  }
  return [...pinned, ...rest];
}
export function workspaceMoveState(items, id) {
  const ordered = orderWorkspaces(items);
  const target = ordered.find((w) => w.id === id);
  if (!target) return { pinned: false, index: -1, total: 0, canUp: false, canDown: false };
  const section = ordered.filter((w) => Boolean(w.pinned) === Boolean(target.pinned));
  const index = section.findIndex((w) => w.id === id);
  return {
    pinned: Boolean(target.pinned),
    index,
    total: section.length,
    canUp: index > 0,
    canDown: index >= 0 && index < section.length - 1,
  };
}
export function reorderWorkspaceIds(items, draggedId, targetId, position = "before") {
  const ordered = orderWorkspaces(items);
  if (!draggedId || !targetId || draggedId === targetId) return null;
  const dragged = ordered.find((w) => w.id === draggedId);
  const target = ordered.find((w) => w.id === targetId);
  if (!dragged || !target) return null;
  const pinned = ordered.filter((w) => w.pinned);
  const unpinned = ordered.filter((w) => !w.pinned);
  const sameSection = Boolean(dragged.pinned) === Boolean(target.pinned);
  const section = dragged.pinned ? pinned : unpinned;
  const fromIdx = section.findIndex((w) => w.id === draggedId);
  if (fromIdx < 0) return null;
  section.splice(fromIdx, 1);
  if (sameSection) {
    const targetIdx = section.findIndex((w) => w.id === targetId);
    const insertAt = position === "after" ? targetIdx + 1 : targetIdx;
    section.splice(Math.max(0, insertAt), 0, dragged);
  } else if (!dragged.pinned && target.pinned) {
    // Dragging an unpinned folder up into the pinned area snaps it to the top of unpinned folders
    section.unshift(dragged);
  } else {
    // Dragging a pinned folder down into the unpinned area snaps it to the bottom of pinned folders
    section.push(dragged);
  }
  const nextIds = [...pinned, ...unpinned].map((w) => w.id);
  const prevIds = ordered.map((w) => w.id);
  if (nextIds.length === prevIds.length && nextIds.every((id, idx) => id === prevIds[idx])) return null;
  return nextIds;
}
function railTree(items, s) {
  const view = s.railView || {};
  const orderedWorkspaces = orderWorkspaces(s.workspaces || []);
  const workspaces = new Map(orderedWorkspaces.map((p) => [p.id, p]));
  const filtered = view.projectFilter
    ? items.filter((t) => t.workspace_id === view.projectFilter)
    : items;
  const ordered = sortRailRows(filtered, view.sortBy || "updated");
  const rows = entries => entries.map(t => recent(t, s)).join("");
  const pinned = [];
  const rest = [];
  for (const t of ordered) {
    if (t.pinned && t.session_id) pinned.push(t);
    else rest.push(t);
  }
  const top = pinned.length ? `<details open class="group rail-pins"><summary>${i("drop",13)}${railPin}<span>置顶</span></summary>${rows(pinned)}</details>` : "";

  if (view.groupBy === "none") {
    return top + rows(rest) || '<div class="rail-empty">还没有会话</div>';
  }
  if (view.groupBy === "status") {
    const buckets = [
      { key: "active", label: "进行中", list: /** @type {any[]} */ ([]) },
      { key: "attention", label: "待处理", list: /** @type {any[]} */ ([]) },
      { key: "idle", label: "其他会话", list: /** @type {any[]} */ ([]) },
    ];
    for (const t of rest) {
      if (busy(t)) buckets[0].list.push(t);
      else if (waiting(t)) buckets[1].list.push(t);
      else buckets[2].list.push(t);
    }
    const grouped = buckets
      .filter((b) => b.list.length > 0)
      .map((b) => `<details open class="group"><summary>${i("drop", 13)}<span>${esc(b.label)}</span><small class="group-count">${b.list.length}</small></summary>${rows(b.list)}</details>`)
      .join("");
    return top + grouped || '<div class="rail-empty">还没有会话</div>';
  }

  // Always seed workspace groups in stable workspace order (pinned first, then join/user order)
  // BEFORE bucketing sessions, so session activity never causes folders to jump around.
  const groups = new Map();
  if (!view.projectFilter) {
    for (const ws of orderedWorkspaces) groups.set(ws.id, []);
  } else if (workspaces.has(view.projectFilter)) {
    groups.set(view.projectFilter, []);
  }
  for (const t of rest) {
    // Rows survive a revoked folder grant. Only the current workspace roster
    // can create an actionable folder, never a name from historical text.
    const key = workspaces.has(t.workspace_id) ? t.workspace_id : s.workspaces ? "" : t.workspace_id || t.project || "";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }
  const groupList = [...groups];
  const hasUnpinnedWs = groupList.some(([key]) => {
    const p = workspaces.get(key);
    return p && !p.pinned;
  });
  let lastPinnedKey = "";
  for (const [key] of groupList) {
    if (workspaces.get(key)?.pinned) lastPinnedKey = key;
  }
  const folders = groupList.map(([key, entries]) => {
    const project = workspaces.get(key);
    const label = project?.name || (key && entries[0]?.project) || "未分组";
    const attrs = project ? `data-rail-workspace="${esc(key)}" draggable="true"` : "";
    const groupAttrs = project ? ` data-ws-group="${esc(key)}" data-ws-pinned="${project.pinned ? "1" : "0"}"` : "";
    const groupCls = "group" + (project?.pinned ? " ws-pinned" : "") + (project && key === lastPinnedKey && hasUnpinnedWs ? " ws-pin-end" : "");
    const pinMark = project?.pinned ? `<b class="ws-pin-mark" aria-label="已置顶" title="已置顶">${railPin}</b>` : "";
    const add = small("new-project", "plus", "在此项目中新建", `data-project="${esc(project?.name)}" data-workspace="${esc(project?.id)}"`);
    return `<details open class="${groupCls}"${groupAttrs}><summary ${attrs}>${project ? projectBadge(label) : i("folder", 15)}<span title="${esc(label)}">${esc(label)}</span>${pinMark}${i("drop", 13)}
      ${project ? railMore("项目操作 · " + label) : ""}${add}</summary>${rows(entries)}</details>`;
  }).join("");
  return top + folders || '<div class="rail-empty">还没有会话</div>';
}
export function sidebar(s) {
  const view = s.railView || {};
  const items = view.showArchived ? s.rows : s.rows.filter((t) => !t.archived);
  const total = s.rows.filter((t) => !t.archived).filter(waiting).length;
  const num = s.agents.filter((a) => a.available).length;
  const hasCustomView = Boolean(
    (view.groupBy && view.groupBy !== "project") ||
    (view.sortBy && view.sortBy !== "updated") ||
    (view.titleMode && view.titleMode !== "title") ||
    view.projectFilter ||
    view.showArchived
  );
  const nav = (key, glyph, count) =>
    btn(
      key,
      titles[key] + (count ? '<b class="count">' + count + "</b>" : ""),
      glyph,
      "nav " + (s.page === key ? "active" : "")
    );
  return `<div class="identity"><img src="./logo.svg" alt="" width="27"><strong>My Mate</strong><small>ADE</small>
    <div class="rail-top-pill" role="group" aria-label="视图与主机">
      <button type="button" data-do="display-sheet" class="${hasCustomView ? "active-filter" : ""}" aria-label="显示与筛选" title="显示与筛选">${i("filter", 16)}</button>
      <button type="button" data-do="hosts-sheet" aria-label="主机与连接" title="Hosts 主机切换">${i("server", 16)}<b class="host-dot${s.offline ? " offline" : ""}" aria-hidden="true"></b></button>
    </div></div>
  <nav>${btn("new", "新建会话 <kbd>Ctrl N</kbd>", "plus", "nav start")}
  ${nav("workflow", "dag")}${nav("inbox", "inbox", total)}</nav>
  <div class="rail-heading">${btn("all", "Workspaces", "", s.page === "all" ? "link" : "")}${small("search", "search", "搜索会话  Ctrl K")}</div>
  <div class="tree">${railTree(items, s)}</div>
  <div class="rail-foot">
  ${btn("agents", 'Agent 用量 <span class="count ready">' + (s.scanning ? "检测中" : num + " / " + Math.max(4, s.agents.length)) + "</span>", "monitor", "nav", 'title="本机 Agent、账号额度和用量"')}
  <div class="rail-foot-bar">
    ${btn("settings", "设置", "settings", "nav", 'title="设置 (Ctrl+,)"')}
    ${btn("more-sheet", "更多", "dots", "nav", 'title="更多：用量、已归档、计划、扩展与项目" aria-haspopup="dialog"')}
  </div></div>`;
}
export function providerLabel(a) {
  if (!a) return "正在检测";
  if (a.extension && a.reason) return a.reason;
  if (a.extension && a.status === "ready") return a.readiness_state_label || "已握手";
  return (
    {
      signed_in: "已登录",
      needs_sign_in: "请先在电脑登录",
      configured: "已配置",
      unverified: "首次使用时验证",
      not_installed: "未安装",
    }[a.status] || (a.available ? "已检测" : "不可用")
  );
}
export function modelTarget(s, nodeId = "") {
  if (nodeId) {
    const node = s.plan?.nodes.find((n) => n.id === nodeId);
    return { provider: node?.agent, model: node?.model || "" };
  }
  return s.models[s.id || "new"] ?? { provider: s.detail?.provider || s.agent, model: s.detail?.model || "" };
}

export function modelButton(s, nodeId = "") {
  const { provider, model } = modelTarget(s, nodeId);
  const name = esc(model || "默认模型");
  const source = agents[provider] || "选择模型";
  const title = source + " · " + name + (s.detail?.account_id ? " · 独立账号 " + esc(s.detail.account_id.slice(0,8)) : "");
  return btn(
    "model",
    `${mark(provider, 16)}<span>${provider ? name : "选择模型"}</span>${provider ? "<small>" + source + "</small>" : ""}${i("drop", 13)}`,
    "",
    "model-btn" + (model ? " selected" : ""),
    `data-node="${esc(nodeId)}" aria-haspopup="dialog" aria-label="选择模型，${title}" title="${title}" ${busy(s.detail) || s.savingPlan ? "disabled" : ""}`
  );
}

export function modelChoices(groups, selected, query = "") {
  const term = query.trim().toLowerCase();
  return (
    groups
      .map(({ provider, models, source, hint, loading }) => {
        const items = [{ id: "", name: provider==="claude" ? "默认模型 · 跟随本机 Claude Code 配置" : "默认模型" }, ...models];
        if (selected.provider === provider && selected.model && !items.some((m) => m.id === selected.model))
          items.push({ id: selected.model, name: selected.model });
        const hits = items.filter(({ id, name }) => {
          const words=[name, id, provider, agents[provider]].join(" ").toLowerCase();
          return term.split(/\s+/).every(part=>words.includes(part));
        }).sort((a,b)=> {
          const rank = m => term && m.id.toLowerCase()===term ? 0 :
            selected.provider===provider && selected.model===m.id ? 1 : m.id ? 3 : 2;
          return rank(a)-rank(b);
        });
        if (!hits.length) return "";
        const label = {
          cli: "本机 CLI",
          cache: "本机缓存",
          aliases: "常用别名",
          none: "未获取清单",
          loading: "加载中…",
        }[source];
        return `<section class="model-group" aria-label="${agents[provider]}">
      <h3>${mark(provider, 16)}${agents[provider]}<small>${loading ? "加载中…" : label}</small></h3>
      ${hint && !loading ? '<p class="model-issue">' + esc(hint) + '</p>' : ""}
      ${hits
        .map(({ id, name }) => {
          const picked = selected.provider === provider && selected.model === id;
          return btn(
            "pick-model",
            `<span>${esc(name)}${id && name !== id && name.toLowerCase() !== id.toLowerCase() ? "<small>" + esc(id) + "</small>" : ""}</span>${picked ? i("check", 17) : ""}`,
            "",
            "model-choice",
            `data-provider="${provider}" data-value="${esc(id)}" aria-pressed="${picked}"`
          );
        })
        .join("")}
    </section>`;
      })
      .join("") ||
    `<p class="no-model">${groups.some((g) => g.source === "loading") ? "仍在加载其他模型…" : "没有匹配的模型，可手动输入模型 ID。"}</p>`
  );
}
// A new-session draft can have a different project from the open conversation.
export function workspaceSelection(s) {
  const session = s.detail?.session_id ? s.detail : null;
  const id = (session ? session.workspace_id : s.workspaceId) || "";
  const name = (session ? session.project : s.project) || "";
  const missing = !!id && !s.workspaces?.some((item) => item.id === id);
  return { id, name, missing };
}
function workspaceButton(s, dag) {
  const { id, name, missing } = workspaceSelection(s);
  const locked = !!s.detail && !s.detail.actions.includes("workspace");
  const label = missing ? "授权失效" : id ? (dag ? name : "Agent · " + name) : dag ? "项目目录" : "仅对话";
  const hint = locked
    ? busy(s.detail)
      ? "本轮结束后可切换模式"
      : "请更新并重启桌面端后切换模式"
    : missing
      ? "目录授权已撤销，请重新选择"
      : id
        ? "可读写此项目，点击切换目录或退出项目"
        : "选择项目目录以启用 Agent 模式";
  const title = esc(label + " · " + hint);
  return btn(
    "project",
    `<span>${esc(label)}</span>${locked ? "" : i("drop", 13)}`,
    id || dag ? "folder" : "chats",
    "project" + (missing ? " revoked" : id ? " bound" : ""),
    `aria-haspopup="dialog" aria-label="${title}" title="${title}" ${locked ? "disabled" : ""}`
  );
}
export function workspacePicker(items, current, dag = false) {
  const ordered = orderWorkspaces(items || []);
  const choice = ({ id = "", name = "", path = "", pinned = false }) =>
    btn(
      "choose-project",
      `<span>${esc(name) || (dag ? "仅处理文本" : "仅对话")}${pinned ? '<b class="ws-pin-mark" aria-label="已置顶" title="已置顶">' + railPin + "</b>" : ""}${!id ? "<small>只处理消息与附件，不使用项目工具</small>" : path ? "<small>" + esc(path) + "</small>" : ""}</span>${id === current ? i("check", 17) : ""}`,
      id ? "folder" : "chats",
      "workspace-item",
      `data-id="${esc(id)}" data-name="${esc(name)}" aria-pressed="${id === current}"`
    );
  const rows = ordered
    .map((item) => {
      const nav = workspaceMoveState(ordered, item.id);
      const pinBtn = `<button type="button" class="square ws-act-pin${item.pinned ? " pinned" : ""}" data-do="pin-workspace" data-id="${esc(item.id)}" data-pinned="${item.pinned ? "1" : "0"}" aria-label="${item.pinned ? "取消置顶" : "置顶项目"}" title="${item.pinned ? "取消置顶" : "置顶项目"}">${railPin}</button>`;
      const upBtn = small("move-workspace", "arrowUp", "上移", `data-id="${esc(item.id)}" data-dir="up" ${nav.canUp ? "" : "disabled"}`);
      const downBtn = small("move-workspace", "arrowDown", "下移", `data-id="${esc(item.id)}" data-dir="down" ${nav.canDown ? "" : "disabled"}`);
      return `<div class="row workspace-row${item.pinned ? " ws-pinned" : ""}">
    ${choice(item)}
    <div class="ws-row-actions">${pinBtn}${upBtn}${downBtn}${desktop ? small("unregister", "close", "撤销目录授权", `data-id="${esc(item.id)}"`) : ""}</div>
    </div>`;
    })
    .join("");
  return `<div class="workspace-picker">
    ${choice({})}
    <h3>${i("robot", 16)}Agent 模式</h3>
    <p>${dag ? "规划时只处理文本，确认执行后节点可读写所选项目。" : "选择项目后，Agent 可读写该目录中的文件。项目默认按加入顺序固定，可置顶或调整顺序。"}${desktop ? "已配对的设备也能使用授权目录。" : "添加目录请在电脑端操作。"}</p>
    ${rows ? `<div class="workspace-list">${rows}</div>` : desktop ? "" : '<p class="workspace-empty">暂无授权目录。请在电脑端打开「仅对话」，选择「打开已有目录」或「新建目录」。</p>'}
    ${desktop ? `<div class="row workspace-tools">${btn("add-folder", "打开已有目录", "folder", "soft")}${btn("new-folder", "新建目录", "plus", "soft")}</div>` : ""}
    </div>`;
}
export function teamTargetPicker({ choices, target, stale }) {
  if (!stale && choices.length < 2) return "";
  const placeholder = !target ? `<option value="" disabled selected>${stale ? "重新选择发送目标" : "选择任务"}</option>` : "";
  return `<select class="tm-compose-target" id="tm-compose-target" aria-label="指令发送目标">${placeholder}${choices.map(c =>
    `<option value="${esc(c.value)}"${c === target ? " selected" : ""}>${esc(c.label)}</option>`).join("")}</select>`;
}

function composer(s, chat = false) {
  const dag = !chat && s.mode === "team";
  if (chat && collaborating(s.detail)) {
    const route = teamComposer(s);
    return `<div class="composer tm-compose">
    <div class="prompt-input"><textarea rows="2" placeholder="${esc(route.placeholder)}" aria-label="协作指令或补充要求" aria-describedby="tm-compose-hint" id="prompt">${esc(s.draft)}</textarea></div>
    <div class="composer-bar">
      <span class="tm-recipient">${teamTargetPicker(route)}</span>
      <span id="tm-compose-hint" role="status" class="tm-compose-hint">${esc(route.hint)}</span>
      <span class="space"></span><span class="counter"></span>
      ${busy(s.detail) && s.detail.team.orchestration !== "dag" ? '<button type="button" class="interrupt" aria-label="暂停协作" title="暂停协作" data-team-op="pause">' + i("stop",16) + '</button>' : ""}
      ${btn("send", "", "send", "primary submit arrow", 'aria-label="发送协作指令" title="发送" disabled')}
    </div></div>`;
  }
  const inactive = chat && !s.detail.actions.includes("send");
  const enqueue = chat && s.chatQueue && s.detail.status==="running";
  const value = s.draft;
  const option = (op, label, glyph) => btn(op, "<span>" + label + "</span>" + i("drop", 12), glyph,
    "turn-option", `aria-haspopup="dialog" aria-label="${label}" ${busy(s.detail) ? "disabled" : ""}`);
  const queueTip = s.detail?.mode === "full" ? "排队，本轮结束后发送（排队消息使用普通权限）" : "排队，本轮结束后发送";
  const atts = Array.isArray(s.attachments) ? s.attachments : [];
  const chips = Array.isArray(s.contextChips) ? s.contextChips : [];
  const ghMatch = !dag && s.workspaceId && typeof value === "string"
    ? /https?:\/\/(?:github\.com\/[\w.-]+\/[\w.-]+\/(issues|pull)\/([1-9]\d{0,8})|[\w.-]+\/[\w.-]+(?:\/[\w.-]+)+\/-\/(issues|merge_requests)\/([1-9]\d{0,8})|gitee\.com\/[\w.-]+\/[\w.-]+\/(issues|pulls)\/([A-Za-z0-9]+))(?:\/[^\s?#]*)?(?:[?#]\S*)?/i.exec(value)
    : null;
  const ghUrl = ghMatch ? ghMatch[0] : "";
  const ghKind = (ghMatch?.[1] || ghMatch?.[3] || ghMatch?.[5] || "").toLowerCase();
  const ghNum = ghMatch?.[2] || ghMatch?.[4] || ghMatch?.[6] || "";
  const ghLabel = ghMatch ? `${ghKind === "merge_requests" ? "MR !" : ghKind === "pull" || ghKind === "pulls" ? "PR #" : "Issue #"}${ghNum}` : "";
  const uploading = atts.some((a) => a.uploading);
  const hasReadyAtts = atts.some((a) => !a.uploading && a.id) || chips.length > 0;
  const hasChipBar = atts.length > 0 || chips.length > 0 || Boolean(ghUrl);
  const hasQueueInput = Boolean(value.trim() || hasReadyAtts || uploading);
  const canSteer = Boolean(value.trim() && !atts.length && !chips.length);
  const modeCapsule = dag || (!chat && s.quickMode)
    ? ""
    : `<div class="mode-capsule" role="group" aria-label="权限档位">` +
        `<button type="button" data-do="mode-tier" data-tier="read" title="只读 / 规划模式">👁 只读</button>` +
        `<button type="button" data-do="mode-tier" data-tier="edit" title="项目文件读写模式">✎ 编辑</button>` +
        `<button type="button" data-do="mode-tier" data-tier="full" class="tier-full" title="完全访问（高权限，琥珀色警示边框）">⚡ 完全</button>` +
      `</div>` +
      option("mode", "模式细项", "shield");
  const flowSwitch = "";
  const held = chat && s.teamDraftTargets?.has(s.id)
    ? `<div class="tm-held-draft" role="status">协作已结束，原发送目标已失效。${btn("use-team-draft", "转为普通消息", "", "tm-link")}</div>` : "";
  return `${chat ? queueMarkup(s.detail, esc, s.queueUI) : ""}${held}<div class="composer${dag ? "" : " agent-input"}">
    <div class="prompt-input">
    <div class="composer-attachments" id="composer-attachments" ${hasChipBar ? "" : "hidden"}>${attachmentChipsMarkup(atts, chips, ghUrl, ghLabel)}</div>
    <textarea rows="${chat ? 2 : 3}" aria-describedby="prompt-warning" placeholder="${dag ? "描述目标，生成独立批量 DAG 工作流…" : enqueue ? "继续输入或附加图片/文件，本轮结束后自动发送" : (chat ? "发消息" : "描述任务") + "，支持拖拽/粘贴文件，@文件，/命令"}" aria-label="任务内容" id="prompt">${esc(value)}</textarea></div>
    <div id="prompt-warning" class="prompt-warning" role="status" hidden></div>
    <div class="composer-bar">${dag ? small("attach", "clip", "附加文件") : small("insert", "plus", "附加文件、命令或技能")}
    <input id="file" type="file" hidden multiple>
    ${workspaceButton(s, dag)}
    ${modelButton(s)}
    ${dag ? "" : !chat && s.quickMode ? (s.workspaceId ? option("mode", "权限", "shield") : "") : option("effort", "思考强度", "thinking") + modeCapsule}
      ${!dag && !inactive && s.teamSupported !== false && (chat || !s.quickMode || (s.workspaceId && s.agents.some(a => a.available))) ? btn("team-setup", "协作", "dag", "quiet", s.teamAuto
        ? 'title="多 Agent 自动拆解与并行协作 (/team)" aria-haspopup="dialog"'
        : 'title="在会话中规划和调度多个 Agent (/team)" aria-haspopup="dialog"') : ""}
    <span class="space"></span>${flowSwitch}<span class="counter">${value.length > 19200 ? value.length + " / 24,000" : ""}</span>
    ${
      chat && s.detail.actions.includes("interrupt")
        ? btn("cmd", "", "stop", "interrupt", `data-cmd="interrupt" aria-label="中断" title="中断" ${s.offline ? "disabled" : ""} ${enqueue && hasQueueInput ? "hidden" : ""}`) +
          (enqueue && s.detail.live_steer ? btn("queue", "纠偏", "", "quiet queue-steer",
            `data-value="steer" title="立即发给正在进行的这一轮（仅纯文本）" ${canSteer ? "" : "hidden"} disabled`) : "") +
          (enqueue ? btn("queue", "", "send", "primary submit arrow",
            `data-value="add" aria-label="${queueTip}" title="${queueTip} (Enter)" ${hasQueueInput ? "" : "hidden"} disabled`) : "")
        : btn(
            "send",
            dag ? "生成计划" : "",
            "send",
            dag ? "primary submit" : "primary submit arrow",
            `aria-label="${dag ? "生成计划" : "发送"}" title="${dag ? "生成计划（规划时只处理文本）" : "发送"} (Enter)" ${inactive || uploading || (!value.trim() && !hasReadyAtts) ? "disabled" : ""}`
          )
    }
    </div></div>`;
}
// Context and user instructions are indivisible. The attachment caption is
// optional because the server receives the attachment IDs separately.
export function composeMessageWithAttachments(rawText, atts, chips = []) {
  const trimmed = (rawText || "").trim();
  const chipPrompts = (chips || []).map((c) => (c?.prompt || "").trim()).filter(Boolean);
  const body = [...chipPrompts, trimmed].filter(Boolean).join("\n\n");
  if (!atts.length) return body;
  const tag = "📎 " + atts.map((a) => `${a.name} (${formatFileSize(a.size)})`).join(" · ");
  if (!body) return tag;
  const combined = body + "\n\n" + tag;
  return combined.length <= taskLimit ? combined : body;
}

export function messageLimitWarning(message) {
  const over = message.length - taskLimit;
  return over > 0 ? `超出 24,000 字上限 ${over} 字。请移除部分引用或缩短正文后再发送，内容未截断。` : "";
}

export function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) return (bytes || 0) + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1).replace(/\.0$/, "") + " KB";
  return (bytes / (1024 * 1024)).toFixed(2).replace(/\.?0+$/, "") + " MB";
}
/**
 * Validate a batch of selected files against the per-message cap and size limit.
 * @param {number} existingCount
 * @param {Iterable<any>} files
 * @param {number} [maxBytes]
 * @param {number} [maxCount]
 */
export function planAttachmentQueue(existingCount, files, maxBytes = 32 * 1024 * 1024, maxCount = 8) {
  const accepted = [];
  const emptyNames = [];
  const oversizeNames = [];
  let skippedLimit = 0;
  let slots = Math.max(0, maxCount - Math.max(0, Number(existingCount) || 0));
  for (const file of files || []) {
    if (!file) continue;
    const name = String(file.name || "attachment");
    const size = Number(file.size) || 0;
    if (size <= 0) {
      emptyNames.push(name);
      continue;
    }
    if (size > maxBytes) {
      oversizeNames.push(name);
      continue;
    }
    if (slots <= 0) {
      skippedLimit++;
      continue;
    }
    slots--;
    accepted.push(file);
  }
  return { accepted, skippedLimit, emptyNames, oversizeNames };
}
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|avif|svg|ico)$/i;
export function isImageAttachment(att) {
  if (!att) return false;
  if (att.is_image === true) return true;
  if (typeof att.mime === "string" && /^image\//i.test(att.mime)) return true;
  return typeof att.name === "string" && IMAGE_EXT_RE.test(att.name);
}

function attachmentExtBadge(name, mime = "") {
  const leaf = String(name || "").trim();
  const dot = leaf.lastIndexOf(".");
  const ext = dot > 0 && dot < leaf.length - 1 ? leaf.slice(dot + 1).toUpperCase().slice(0, 5) : "";
  if (mime === "application/pdf" || ext === "PDF") return { label: "PDF", tone: "pdf" };
  if (mime.startsWith("image/") || IMAGE_EXT_RE.test(leaf)) return { label: ext || "IMG", tone: "img" };
  if (/^(?:TS|TSX|JS|JSX|MJS|CJS|PY|GO|RS|JAVA|KT|SWIFT|C|CPP|H|CS|RB|SH|PS1|SQL|VUE|SVELTE|CSS|SCSS|HTML|HTM)$/.test(ext))
    return { label: ext, tone: "code" };
  if (/^(?:JSON|YAML|YML|TOML|XML|CSV|TSV|INI|ENV)$/.test(ext) || mime === "application/json" || mime === "text/csv")
    return { label: ext || "DATA", tone: "data" };
  if (/^(?:ZIP|TAR|GZ|TGZ|7Z|RAR|APK|DMG)$/.test(ext)) return { label: ext, tone: "archive" };
  if (/^(?:MD|MARKDOWN|TXT|LOG|DIFF|PATCH)$/.test(ext) || mime.startsWith("text/"))
    return { label: ext || "TXT", tone: "doc" };
  return { label: ext || "FILE", tone: "file" };
}

function parseAttachmentTagLine(line) {
  if (typeof line !== "string" || !line.startsWith("📎 ")) return null;
  const rest = line.slice("📎 ".length).trim();
  if (!rest) return null;
  const parts = rest.split(" · ");
  const parsed = [];
  for (const part of parts) {
    const m = /^(.+?)\s+\((\d+(?:\.\d+)?\s*(?:B|KB|MB|GB))\)$/.exec(part.trim());
    if (!m) return null;
    parsed.push({ name: m[1].trim(), sizeLabel: m[2].trim() });
  }
  return parsed.length ? parsed : null;
}

/**
 * Separate user prose from structured or legacy `📎 name (size)` attachment markers.
 * @param {{ text?: string, attachments?: any[] }} event
 */
export function splitUserAttachmentDisplay(event) {
  const raw = typeof event?.text === "string" ? event.text : "";
  const structured = Array.isArray(event?.attachments) && event.attachments.length ? event.attachments : null;
  if (structured) {
    const exactTag = "📎 " + structured.map((a) => `${a.name} (${formatFileSize(a.size)})`).join(" · ");
    let textOut = raw;
    if (raw === exactTag) {
      textOut = "";
    } else if (raw.endsWith("\n\n" + exactTag)) {
      textOut = raw.slice(0, -(exactTag.length + 2));
    } else {
      const splitAt = raw.lastIndexOf("\n\n");
      const tail = splitAt >= 0 ? raw.slice(splitAt + 2) : raw;
      const parsedTail = parseAttachmentTagLine(tail);
      if (parsedTail && parsedTail.length === structured.length) {
        textOut = splitAt >= 0 ? raw.slice(0, splitAt) : "";
      }
    }
    return { text: textOut, attachments: structured };
  }
  const splitAt = raw.lastIndexOf("\n\n");
  const tail = splitAt >= 0 ? raw.slice(splitAt + 2) : raw;
  const parsed = parseAttachmentTagLine(tail);
  if (!parsed) return { text: raw, attachments: [] };
  const legacyAttachments = parsed.map((p) => ({
    name: p.name,
    sizeLabel: p.sizeLabel,
    is_image: IMAGE_EXT_RE.test(p.name),
    legacy: true,
  }));
  return {
    text: splitAt >= 0 ? raw.slice(0, splitAt) : "",
    attachments: legacyAttachments,
  };
}

export function messageAttachmentsMarkup(attachments = [], sequence = null, workflowId = "") {
  if (!Array.isArray(attachments) || !attachments.length) return "";
  const imageItems = [];
  const fileItems = [];
  for (const att of attachments) {
    if (!att || !att.name) continue;
    const sizeLabel = typeof att.size === "number" ? formatFileSize(att.size) : String(att.sizeLabel || "");
    const thumbKey = attachmentThumbKey(att.name, sizeLabel);
    const cachedThumb = cachedAttachmentThumb(att.id || "", thumbKey);
    const isImg = isImageAttachment(att);
    if (isImg && (att.id || cachedThumb)) {
      imageItems.push({ att, sizeLabel, thumbKey, cachedThumb });
    } else {
      fileItems.push({ att, sizeLabel, thumbKey });
    }
  }
  const imagesHtml = imageItems.length
    ? `<div class="msg-att-images ${imageItems.length === 1 ? "single" : "multi"}">` +
      imageItems
        .map(({ att, sizeLabel, thumbKey, cachedThumb }) => {
          const attrs =
            `data-do="preview-attachment" data-name="${esc(att.name)}" data-size="${esc(att.size ?? "")}" ` +
            `data-thumb-key="${esc(thumbKey)}"` +
            (att.id ? ` data-att-id="${esc(att.id)}"` : "") +
            (workflowId ? ` data-workflow-id="${esc(workflowId)}"` : Number.isSafeInteger(sequence) ? ` data-seq="${sequence}"` : "");
          const thumbInner = cachedThumb
            ? `<img src="${esc(cachedThumb)}" alt="${esc(att.name)}" decoding="async">`
            : `${i("image", 24)}`;
          const title = `${att.name}${sizeLabel ? " (" + sizeLabel + ")" : ""}`;
          return (
            `<button type="button" class="msg-att-img" ${attrs} title="${esc(title)}" aria-label="预览图片 ${esc(att.name)}">` +
            `<span class="msg-att-thumb${cachedThumb ? "" : " loading"}">${thumbInner}</span>` +
            `<span class="msg-att-caption"><span class="msg-att-img-name">${esc(att.name)}</span>` +
            (sizeLabel ? `<small>${esc(sizeLabel)}</small>` : "") +
            `</span></button>`
          );
        })
        .join("") +
      `</div>`
    : "";
  const filesHtml = fileItems.length
    ? `<div class="msg-att-files">` +
      fileItems
        .map(({ att, sizeLabel, thumbKey }) => {
          const badge = attachmentExtBadge(att.name, att.mime || "");
          const metaParts = [sizeLabel, att.is_text && typeof att.lines === "number" ? `${att.lines} 行` : ""].filter(Boolean);
          const metaText = metaParts.join(" · ");
          const inner =
            `<span class="msg-att-badge tone-${esc(badge.tone)}" aria-hidden="true">${esc(badge.label)}</span>` +
            `<span class="msg-att-meta"><strong class="msg-att-file-name">${esc(att.name)}</strong>` +
            (metaText ? `<small>${esc(metaText)}</small>` : "") +
            `</span>`;
          if (att.id) {
            const attrs =
              `data-do="preview-attachment" data-att-id="${esc(att.id)}" data-name="${esc(att.name)}" ` +
              `data-size="${esc(att.size ?? "")}" data-thumb-key="${esc(thumbKey)}"` +
              (workflowId ? ` data-workflow-id="${esc(workflowId)}"` : Number.isSafeInteger(sequence) ? ` data-seq="${sequence}"` : "");
            return `<button type="button" class="msg-att-file" ${attrs} title="预览 ${esc(att.name)}" aria-label="预览文件 ${esc(att.name)}">${inner}</button>`;
          }
          return `<span class="msg-att-file legacy" title="${esc(att.name)}">${inner}</span>`;
        })
        .join("") +
      `</div>`
    : "";
  return `<div class="msg-attachments">${imagesHtml}${filesHtml}</div>`;
}

const CHIP_PREFIX = { element: "🎯", diff: "⇄", file: "📄", github: "⎇" };
export function attachmentChipsMarkup(items = [], contextChips = [], ghUrl = "", ghLabel = "") {
  const fileHtml = items
    .map((item) => {
      const sub = item.uploading ? (item.queued ? "等待中" : `${item.progress || 0}%`) : formatFileSize(item.size);
      const hasThumb = typeof item.thumb === "string" && item.thumb.startsWith("data:image/");
      const lead = hasThumb
        ? `<img class="att-thumb" src="${esc(item.thumb)}" width="24" height="24" alt="">`
        : i(isImageAttachment(item) ? "image" : "clip", 13);
      const body = `${lead}<span class="att-name">${esc(item.name)}</span><small>${esc(sub)}</small>`;
      const interactive = !item.uploading && (item.id || hasThumb)
        ? `<button type="button" class="att-chip-open" data-do="preview-draft-attachment" data-uid="${esc(item.uid)}" title="预览 ${esc(item.name)}">${body}</button>`
        : body;
      return (
        `<span class="att-chip${hasThumb ? " att-image" : ""}${item.uploading ? " uploading" : ""}" title="${esc(item.name)} (${esc(sub)})">` +
        interactive +
        `<button type="button" class="att-remove" data-do="remove-attachment" data-uid="${esc(item.uid)}" title="移除附件" aria-label="移除 ${esc(item.name)}">×</button></span>`
      );
    })
    .join("");
  const clearHtml = items.length >= 2
    ? `<button type="button" class="att-clear" data-do="clear-attachments" title="移除全部 ${items.length} 个待发送附件" aria-label="清空全部 ${items.length} 个待发送附件">${i("trash", 12)}清空 (${items.length})</button>`
    : "";
  const ctxHtml = contextChips
    .map((chip) => {
      const badge = CHIP_PREFIX[chip.kind] || "📌";
      return (
        `<span class="att-chip ctx-chip" title="${esc(chip.detail || chip.label)}">` +
        `<button type="button" class="ctx-chip-open" data-do="preview-context-chip" data-uid="${esc(chip.uid)}">` +
        `<b>${badge}</b><span class="att-name">${esc(chip.label)}</span>${chip.prompt ? `<small>${chip.prompt.trim().length} 字</small>` : ""}` +
        `</button>` +
        `<button type="button" class="att-remove" data-do="remove-context-chip" data-uid="${esc(chip.uid)}" title="移除上下文" aria-label="移除 ${esc(chip.label)}">×</button></span>`
      );
    })
    .join("");
  const ghChip = ghUrl
    ? `<button type="button" class="att-chip ctx-gh-action" data-do="github-url-worktree" data-url="${esc(ghUrl)}" title="拉取 ${esc(ghLabel)} 并在独立 Git worktree 中开启隔离任务">⎇ ${esc(ghLabel)} · 建隔离工作树开做</button>`
    : "";
  return ctxHtml + fileHtml + clearHtml + ghChip;
}
function firstTaskGuide(s, workspace) {
  const step = firstTask(s, modelTarget(s), workspace, desktop);
  if (!step) return "";
  const name = step.selected?.name || agents[step.selected?.id] || step.selected?.id;
  const actions = [];
  const button = (action, label, attrs = "") =>
    actions.push(btn(action, esc(label), "", (actions.length ? "soft" : "primary") + " ob-action", attrs));
  switch (step.step) {
    case "setup":
      button("agents", "1. 检测或接入 Agent");
      if (step.command) button("copy-link", step.login ? "复制登录命令" : "复制安装命令", 'data-url="' + esc(step.command) + '"');
      button("ecosystem", "接入 ACP / API", 'data-tab="adapters"');
      if (desktop) button("quick-scan", "重新检测");
      button("project", "2. 选择项目目录");
      break;
    case "switch":
      button("choose-ready-agent", "选择可用 Agent");
      break;
    case "revoked":
    case "project":
      if (step.single) button("first-project", "使用 " + step.single.name, 'data-id="' + esc(step.single.id) + '"');
      else if (desktop && !s.workspaces?.length) button("first-folder", "打开项目目录");
      else button("project", "2. 选择项目目录");
      break;
    case "prompt":
      button("starter-prompt", "试试首条任务", 'data-prompt="' + (step.chatOnly
        ? "帮我列出一次代码审查需要检查的重点。" : "请阅读项目，说明如何启动和测试，并列出关键入口。先不要修改文件。") + '"');
      break;
  }
  if (step.step === "project" || step.step === "prompt") button("dismiss-onboarding", "收起引导");
  return '<section class="onboarding-bar" aria-label="快速上手步骤">' +
    (step.selected ? '<span class="ob-agent">' + mark(step.selected.id,16) + esc(name) + ' · ' + esc(providerLabel(step.selected)) + '</span>' : "") +
    '<span class="ob-note" role="status">' + esc(step.note) + (step.command ? ' <code>' + esc(step.command) + '</code>' : "") + '</span>' +
    '<div class="ob-actions">' + actions.join("") + '</div></section>';
}
export function start(s) {
  const dag = s.mode === "team", wsSel = workspaceSelection(s);
  const onboarding = firstTaskGuide(s, wsSel);
  const playbooks = !s.quickMode && !dag && Array.isArray(s.playbooks) ? s.playbooks.slice(0, 4) : [];
  const playbookCards = playbooks.length
    ? `<div class="playbook-cards" aria-label="多 Agent 编排模板">` +
      playbooks.map((pb) => {
        const stepsPreview = (pb.nodes || []).slice(0, 4).map((nd) => esc(nd.name)).join(" → ");
        return `<button type="button" class="pb-card" data-do="apply-playbook" data-playbook-id="${esc(pb.id)}">` +
          `<strong>${i("dag", 14)}${esc(pb.name)}</strong>` +
          `<small>${stepsPreview || esc(pb.description || "")}</small>` +
        `</button>`;
      }).join("") +
      `</div>`
    : "";
  const statusNotice = s.scanning
    ? '<p class="note">正在检测本机 Agent…</p>'
    : wsSel.missing && !onboarding
      ? btn("project", "目录授权已失效，重新选择", "folder", "link notice")
      : "";
  return `<div class="landing"><div class="stage">
    <div class="emblem"><svg viewBox="0 0 252 74" aria-hidden="true">
      <g stroke="#cccaf5" fill="none" stroke-width="1.45">
        <path d="M17 18H42Q50 18 58 28T74 38H113M53 57H66Q73 57 80 48T95 38M139 38H164Q170 38 178 29T196 18H213M139 38H181Q190 38 197 47T211 56H237"/>
        <circle cx="17" cy="18" r="4" fill="#eeeefe"/><circle cx="53" cy="57" r="3.5" fill="white"/>
        <circle cx="214" cy="18" r="3.5" fill="#e9e8ff"/><circle cx="237" cy="56" r="4" fill="white"/>
      </g><circle cx="74" cy="38" r="3.4" fill="#9d97fa"/><circle cx="164" cy="38" r="3.4" fill="#9d97fa"/></svg><img src="./logo.svg" alt=""></div>
    <h1>${dag ? "想让流水线完成什么？" : "想完成什么任务？"}</h1>
    ${onboarding}

    ${composer(s)}
    ${statusNotice}
    ${playbookCards}
    <div class="quick-start" aria-label="快捷入口">
      ${!dag && (s.accountProfiles || s.branchTask || s.temporaryProfile || s.taskOptions) ? btn("task-options",
        s.taskOptions ? esc([s.taskOptions.branch ? "分支 " + s.taskOptions.branch.name + " · " + s.taskOptions.head + (s.taskOptions.branch.environment ? " · 启动环境" : "") : "", s.taskOptions.temporary ? "临时配置" : "", s.taskOptions.account?.name].filter(Boolean).join(" · ")) :
          s.branchTask && wsSel.id ? "独立分支与任务选项" : "任务选项", "folder", "soft quick-chip task-options") : ""}
      ${!s.quickMode ? `<button type="button" class="soft quick-chip" data-do="open-playbooks">${i("dag", 14)}全部蓝图</button>
      <button type="button" class="soft quick-chip" data-do="ecosystem" data-tab="adapters">${i("robot", 14)}ACP 扩展目录</button>
      <button type="button" class="soft quick-chip" data-do="toolbox-panel">${i("layers", 14)}工具箱</button>` : ""}
      <button type="button" class="quiet quick-chip" data-do="toggle-quick" aria-pressed="${!!s.quickMode}">${i("lightning", 14)}${s.quickMode ? "展开高级编排与工具" : "精简快速模式"}</button>
    </div>
  </div></div>`;
}
export function list(s, query = "") {
  if (s.page === "inbox") return inbox(s,renderRows,query,esc);
  return renderRows(s,query);
}
function renderRows(s,query) {
  const filtered = s.rows
    .filter((t) => {
      if (s.page === "archive") return t.archived;
      if (t.archived) return false;
      if (s.page === "workflow") return !!t.id;
      return s.page !== "inbox" || waiting(t);
    })
    .filter((t) =>
      [t.title, t.project, agents[t.provider], t.model,t.reason, ...(t.tags || [])].join(" ").toLowerCase().includes(query.toLowerCase())
    ).sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
  return filtered.length
    ? filtered
        .map(
          (t) => `<div class="list-row" ${t.session_id ? `data-rail-session="${esc(t.session_id)}"` : ""}><button class="list-item" data-do="open" data-id="${esc(currentId(t))}">
    ${t.id ? i("dag", 23) : mark(t.provider, 23)}<span class="list-summary"><strong>${unread(t)}${t.pinned ? railPin : ""}${esc(t.title)}</strong><small>${esc(t.project) || "未分组"} · ${t.id ? "DAG 协作" : agents[t.provider]} · ${t.id ? (t.total_steps ? t.completed_steps + " / " + t.total_steps + " 步" : "生成计划") : t.turns + " 轮"}</small>
    ${t.reason ? '<small class="attention-reason">'+esc(t.reason)+'</small>' : ""}
    ${t.tags?.length ? `<small class="rail-tags">${esc(t.tags.map(tag => "#" + tag).join("  "))}</small>` : ""}</span>
    ${pill(t, s.offline)}<time>${stamp(t.updated_at)}</time>${i("right", 15)}</button>${deleteButton(t)}${t.session_id ? railMore("会话操作 · " + t.title) : ""}</div>`
        )
        .join("")
    : `<div class="empty">${i(s.page === "workflow" ? "dag" : s.page === "archive" ? "archive" : "inbox", 34)}
    <h3>${query ? "没有匹配的会话" : { workflow: "还没有工作流", archive: "暂无归档", inbox: "没有待处理事项", all: "还没有会话" }[s.page] || "暂无会话"}</h3>
    <p>${query ? "试试其他关键词" : { workflow: "描述目标，让模型生成工作流，再调整节点和依赖。", inbox: "待授权的操作、待确认的计划、暂停和执行异常会出现在这里。", archive: "归档后仍可查看完整记录，也可以随时恢复。" }[s.page] || ""}</p></div>`;
}
export function collection(s) {
  return `<div class="container"><div class="row"><h2>${titles[s.page]}</h2>${["workflow", "all"].includes(s.page) && (s.page !== "workflow" || s.teamSupported !== false) ? btn(s.page === "workflow" ? "new-team" : "new", s.page === "workflow" ? "新建工作流" : "新建会话", "plus", "primary") : ""}</div>
    <div class="search-box">${i("search", 17)}<input id="filter" aria-label="筛选列表" placeholder="筛选标题、项目、标签或 Agent">${s.page === "all" ? btn("search", "搜索消息", "", "link rail-fulltext") : ""}</div><div id="results">${list(s)}</div></div>`;
}
function command(key, label = actions[key], disabled = false) {
  return btn(
    "cmd",
    label,
    { review: "review", retry: "retry", confirm: "lightning" }[key] || "",
    ["confirm", "retry", "resume"].includes(key) ? "primary" : key === "cancel" ? "danger" : "soft",
    'data-cmd="' + key + '"' + (disabled ? " disabled" : "")
  );
}
export const text = renderMarkdown;
// Keep unchanged Markdown blocks in place, including horizontal table scroll
// and any selection in earlier paragraphs. Only the trailing blocks usually change.
export function patchMarkdown(content, value) {
  const template = document.createElement("template");
  template.innerHTML = renderMarkdown(value);
  const before = content.firstElementChild;
  const after = template.content.firstElementChild;
  if (!before?.matches(".md") || !after?.matches(".md")) {
    content.replaceChildren(template.content);
    return;
  }
  let index = 0;
  while (before.children[index]?.isEqualNode(after.children[index] ?? null)) index++;
  while (before.children.length > index) before.lastElementChild.remove();
  while (after.children[index]) before.append(after.children[index]);
}
const operation = {
  read: "读取",
  edit: "编辑",
  write: "写入",
  execute: "执行命令",
  bash: "执行命令",
  command: "执行命令",
  fetch: "网络请求",
  search: "搜索",
  delete: "删除",
  move: "移动",
};
export function approvals(s) {
  return s.permissions
    .filter((p) => p.owner_id === s.id)
    .map((p) => {
      const node = s.detail.nodes?.find((n) => n.id === p.node_id) || s.detail.team?.steps.find(n => n.id === p.node_id);
      const action = Object.hasOwn(operation, p.kind) ? operation[p.kind] : p.kind;
      const extra = `data-id="${esc(p.id)}" ${s.responding.has(p.id) || s.offline ? "disabled" : ""}`;
      return `<section class="approval"><div class="approval-title">
      ${i("shield", 16)}<strong>${esc(agents[p.provider] || p.provider)} 请求授权 · ${esc(action)}</strong>
      ${p.node_id ? "<span>节点 · " + esc(node?.name || node?.title || p.node_id) + "</span>" : ""}
      </div><pre tabindex="0" dir="ltr"><code>${esc(p.title)}</code></pre>
      <div class="approval-actions"><small>${stamp(p.expires_at)} 到期</small>
      ${btn("diagnose-perm", "权限诊断", "shield", "quiet")}
      ${btn("decline", "拒绝", "", "soft", extra)}
      ${btn("allow-once", "仅允许一次", "", "primary", extra)}</div></section>`;
    })
    .join("");
}
// The store keeps a single authoritative reply for handoff, voice, copy and
// file references. Only the presentation is split at recorded tool boundaries.
export function conversationRows(events) {
  const rows = [];
  let reply, from = 0, part = 0;
  function through(end) {
    if (!reply || end <= from) return;
    const value = reply.text.slice(from, end);
    if (value.trim()) rows.push({ event: { ...reply, text: value }, part: part++, from, end });
    from = end;
  }
  for (const event of events) {
    if (isStep(event)) {
      // Old ADE versions merged the answer at its first token and did not
      // record boundaries. Place that whole answer after the tool batch.
      if (reply && event.reply_sequence === reply.sequence && Number.isSafeInteger(event.reply_offset))
        through(Math.min(reply.text.length, event.reply_offset));
      if (!rows.at(-1)?.tools) rows.push({ tools: [] });
      rows.at(-1).tools.push(event);
      continue;
    }
    if (isSteer(event)) {
      if (reply && event.reply_sequence === reply.sequence && Number.isSafeInteger(event.reply_offset))
        through(Math.min(reply.text.length, event.reply_offset));
      rows.push({ event });
      continue;
    }
    if (event.kind === "activity") continue;
    if (event.kind === "supervisor" && !event.review && !event.lifecycle && !event.chrome_report) continue;
    if (reply) through(reply.text.length);
    from = part = 0;
    reply = event.kind === "assistant" || event.review ? event : undefined;
    if (!reply) rows.push({ event });
  }
  if (reply) through(reply.text.length);
  return rows;
}

export function conversationMarkup(t, row) {
  if (row.tools) return renderToolGroup(row.tools, t);
  if (!row.part) return message(t, row.event);
  const { event, part } = row;
  return `<section class="message ${esc(event.kind)} continued" data-seq="${event.sequence}" data-part="${part}"><div class="prose">${text(event.text)}</div></section>`;
}
function firstRewindButton(t, event) {
  return event?.kind === "user" && t.initial_rewind && !t.event_offset && !t.archived &&
    !t.team && !busy(t) && event === t.events.find(e => e.kind === "user")
    ? small("rewind-session", "restore", "回到首轮执行前", 'data-seq="0"') : "";
}

// Streaming keeps existing user rows mounted. Only touch the header when the
// run settles, preserving attachments, selection and the rest of the history.
export function syncFirstRewind(t, messages) {
  if (!messages || !t.initial_rewind || t.event_offset) return;
  const first = t.events.find(e => e.kind === "user");
  const html = firstRewindButton(t, first);
  if (!html) return;
  const header = messages.querySelector('.message.user[data-seq="' + first.sequence + '"] > header');
  if (header && !header.querySelector('[data-do="rewind-session"][data-seq="0"]'))
    header.querySelector('[data-do="copy-message"]')?.insertAdjacentHTML("beforebegin", html);
}
export function message(t, event, streaming = false) {
  if (isTool(event)) return renderTool(event, t);
  if (event.lifecycle) return runStamp(event);
  if (event.kind === "supervisor" && event.chrome_report) {
    // Keep untrusted web content as plain text. Do not generate previews,
    // clickable links or project file actions from the browser's report.
    return `<section class="message supervisor chrome-report" data-seq="${event.sequence}">
      <header>${i("globe", 16)}Chrome 检查<small class="turn-model">历史记录</small><time>${stamp(event.created_at)}</time>${small("copy-message", "copy", "复制检查结果")}</header>
      <div class="prose">${esc(event.chrome_report)}</div></section>`;
  }
  if (isSteer(event)) {
    return `<section class="message user steer" data-seq="${event.sequence}"><header>你<small class="turn-model steer-tag">本轮纠偏</small><time>${stamp(event.created_at)}</time>${small("copy-message", "copy", "复制消息")}</header><div class="prose">${esc(steerText(event))}</div></section>`;
  }
  if (event.kind === "activity" || (event.kind === "supervisor" && !event.review)) return "";
  const userParts = event.kind === "user" ? splitUserAttachmentDisplay(event) : null;
  const bodyText = userParts ? userParts.text : event.text;
  const attHtml = userParts?.attachments?.length
    ? messageAttachmentsMarkup(userParts.attachments, event.sequence)
    : "";
  const proseHtml = event.team_report && event.kind === "assistant" && !streaming
    ? `<details class="tm-full-report" open data-seq="${event.sequence}"><summary>${esc(bodyText.split("\n", 1)[0])} · 完整交付记录</summary><div class="prose">${text(bodyText)}</div></details>`
    : bodyText || !attHtml
    ? `<div class="prose">${streaming || (!event.review && event.kind !== "assistant") ? esc(bodyText) : text(bodyText)}</div>`
    : "";
  return `<section class="message ${esc(event.kind)}" data-seq="${event.sequence}"><header>${event.kind === "assistant" ? mark(event.provider || t.provider, 19) : event.kind === "supervisor" ? i("shield", 16) : ""}
      ${{ user: "你", supervisor: "My Mate 复核", assistant: agents[event.provider || t.provider], error: "执行异常", activity: "运行记录" }[event.kind]}
      ${event.model && event.kind !== "user" ? '<small class="turn-model">' + esc(event.model) + "</small>" : ""}
    <time>${stamp(event.created_at)}</time>${firstRewindButton(t, event)}${!streaming && event.kind === "assistant" && t.session_id && !t.archived ? small("fork-session", "dag", "从此处分叉会话", `data-seq="${event.sequence}"`) + small("rewind-session", "restore", "回退到此处", `data-seq="${event.sequence}"`) : ""}${small("copy-message", "copy", "复制消息")}</header>${proseHtml}${attHtml}
      ${event.kind === "error" && t.status === "failed" && !t.archived && event === t.events.findLast((e) => e.kind === "error") ? btn("reuse-message", "填回上次输入", "retry", "quiet") : ""}</section>`;
}
// Only describe the current turn. Tool updates replace older entries in place,
// so the last event isn't necessarily the one still running.
export function turnProgress(s) {
  const t = s.detail;
  if (!t?.session_id || t.archived || t.team || !busy(t) || s.offline) return;
  const events = t.events || [];
  let start, tool, reply, boundary;
  for (let at = events.length - 1; at >= 0; --at) {
    const e = events[at];
    if (e.lifecycle || e.kind === "user") { start = e; break; }
    if (e.tool?.status === "running") tool ??= e.tool;
    if (e.kind === "assistant" || e.review) reply ??= e;
    if (isStep(e)) boundary ??= e;
  }
  const waiting = s.permissions?.some(p => p.owner_id === t.session_id);
  const streaming = reply && (!boundary || reply.sequence > boundary.sequence ||
    (boundary.reply_sequence === reply.sequence && reply.text?.length > boundary.reply_offset));
  const action = tool && ({
    execute:"正在运行命令", read:"正在读取文件", edit:"正在编辑文件", write:"正在写入文件",
    search:"正在搜索", list:"正在查看目录", fetch:"正在读取网页"
  })[tool.kind];
  const phase = start?.lifecycle?.interrupt_requested_at ? "正在中断" : waiting ? "等待授权"
    : start?.lifecycle?.quota_wait_until ? "账号限流，等待 " + new Date(start.lifecycle.quota_wait_until).toLocaleString("zh-CN") + " 后继续"
    : start?.lifecycle?.slot_wait ? "等待空闲 Agent 名额"
    : start?.lifecycle?.retry_wait ? "启动暂时失败，正在重试一次"
    : start?.lifecycle?.snapshot_wait ? start.lifecycle.turn === 1 ? "正在保存首轮前快照" : "正在保存上轮快照"
    : start?.lifecycle?.browser_action ? "浏览器 · " + start.lifecycle.browser_action
    : start?.lifecycle?.chrome_running ? "正在检查网页"
    : tool ? action || "正在使用工具" : t.status === "reviewing" ? "正在复核"
    : streaming ? "正在回复" : !start?.lifecycle?.bound_at && !boundary && !reply ? "正在启动" : "正在处理";
  return { phase, waiting:!!waiting, started:Date.parse(start?.created_at) };
}
export function elapsedTime(started, now = Date.now()) {
  if (!Number.isFinite(started) || started > now) return "";
  const seconds = Math.floor((now - started) / 1000);
  return seconds < 60 ? seconds + "s" : Math.floor(seconds / 60) + "m " + seconds % 60 + "s";
}
function progressBadge(s) {
  const progress = turnProgress(s);
  return `<span id="turn-progress" class="turn-progress" data-waiting="${!!progress?.waiting}" ${progress ? "" : "hidden"}>
    <i aria-hidden="true"></i><span role="status">${esc(progress?.phase)}</span><time aria-hidden="true">${elapsedTime(progress?.started)}</time></span>`;
}
export function switchHint(s) {
  if (collaborating(s.detail)) return "";
  const provider = modelTarget(s).provider;
  return s.detail && provider !== s.detail.provider
    ? `<p class="switch-hint">${i("upRight", 14)}下一轮会将可见的对话上下文交给 ${esc(agents[provider])}。</p>` : "";
}
export const collaborating = t => !!t?.team && !["accepted","cancelled"].includes(t.team.phase);
export function recoveryCard(t, offline = false) {
  const info = t.recovery;
  if (!info || t.archived || t.team || !["interrupted","failed"].includes(t.status)) return "";
  const cause = {auth:"登录失效", quota:"额度或限流", permission:"权限不足", model_route:"模型不可用",
    resource:"本机资源不足", connection:"连接异常", idle_timeout:"等待超时"}[info.diagnostic?.category] ||
    (info.reason === "restart" ? "主机重启" : t.status === "interrupted" ? "任务中断" : "执行失败");
  const facts = [info.thread_retained ? "原生会话已保留" : "将交接可见上下文", info.tool_count && "已有 " + info.tool_count + " 次工具调用",
    info.partial_reply && "部分回复已保留", info.auto_retries && "已自动重试 1 次", info.had_attachments && "续作不会重发附件",
    t.queue_paused && "队列保持暂停"].filter(Boolean).join(" · ");
  return `<aside class="chat-recovery" role="status"><div><strong>${esc(cause)}</strong> · ${esc(facts)}
    <p>${esc(info.diagnostic?.next_action || "请核对项目改动和工具记录，再继续剩余工作。")}</p></div>
    ${t.actions.includes("send") ? btn("recover-chat","继续任务","retry","soft",offline ? "disabled" : "") : ""}</aside>`;
}
export function chatControls(s) {
  const t = s.detail;
  const action = (op, label, glyph, style, extra = "") =>
    btn(op, "<span>" + label + "</span>", glyph, style, `aria-label="${label}" title="${label}" ${extra}`);
  return t.archived
    ? `<div class="actions">${btn("log", "运行记录", "shield", "quiet")}<span class="space"></span>${command("restore")}</div>`
    : `${recoveryCard(t,s.offline)}<div class="actions chat-actions">
      ${action("log", "运行记录", "shield", "quiet")}
      <span id="review-anchor" hidden></span>${progressBadge(s)}<span class="space"></span>
      ${t.actions.includes("review") ? action("cmd", actions.review, "review", "soft", 'data-cmd="review"') : ""}
      ${!busy(t) && !collaborating(t) ? action("handoff", "转为工作流", "dag", "soft") : ""}
    </div>${switchHint(s)}${composer(s, true)}`;
}
export function thread(s, teamMarkup = "") {
  const t = s.detail;
  const rows = conversationRows(t.events);
  const last = rows.at(-1);
  const showProgress = !t.team && busy(t) && !last?.tools && !last?.event?.review && last?.event?.kind !== "assistant";
  return `<div class="chat-log"><div class="reading" id="messages">
    ${t.event_offset ? '<button class="earlier" data-do="earlier">加载更早记录</button>' : ""}
    ${rows.map((row) => conversationMarkup(t, row)).join("")}
    ${teamMarkup}
    <div id="reply-progress" role="status" class="progress" ${showProgress ? "" : "hidden"}>${esc(t.events.at(-1)?.kind === "activity" && !isSteer(t.events.at(-1)) ? t.events.at(-1).text : "正在处理…")}</div>
    </div></div>
    <div class="chat-bottom reading"><button id="jump-latest" data-do="latest" aria-label="回到最新消息" hidden>${i("drop", 18)}最新消息</button>
      <div id="approvals" aria-live="polite">${approvals(s)}</div>
      <div id="chat-controls">${chatControls(s)}</div></div>`;
}
function graph({ nodes, selected }) {
  const { points, edges, width, height, cardWidth, cardHeight } = layout(nodes);
  const focused = (e) => e.to === selected || e.from === selected;
  const number = (id) => String(nodes.findIndex((n) => n.id === id) + 1).padStart(2, "0");
  const paths = edges
    .sort((a, b) => Number(focused(a)) - Number(focused(b)))
    .map((e) => `<path d="${e.d}" class="${focused(e) ? "focus-edge" : ""}" marker-end="url(#edge-arrow)"/>`)
    .join("");
  return `<div class="graph" id="graph" aria-label="工作流依赖图">
    <div class="graph-surface" style="width:${width}px;height:${height}px">
    <svg class="edges" width="${width}" height="${height}" aria-hidden="true">
      <defs><marker id="edge-arrow" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto"><path d="M0 0L6 3L0 6Z" fill="#8981d1"/></marker></defs>
      ${paths}
    </svg>
    ${nodes
      .map((n) => {
        const { x, y } = points.get(n.id);
        const source = agents[n.agent],
          label = n.model || source + " 默认";
        const depends = n.depends_on.length ? "依赖 " + n.depends_on.map(number).join("、") : "起点";
        return `<button type="button" data-do="node" data-id="${esc(n.id)}" aria-pressed="${n.id === selected}" title="${esc(n.name + " · " + source + " · " + label)}" class="step ${n.status || "queued"}" style="top:${y}px;left:${x}px;width:${cardWidth}px;height:${cardHeight}px">
        <span class="step-line"><b>${number(n.id)}</b><span>${depends}</span>${n.status && n.status !== "queued" ? pill(n) : ""}</span>
        <strong>${esc(n.name || "未命名节点")}</strong>
        <span class="node-source">${mark(n.agent, 15)}<span>${esc(label)}</span></span>
      </button>`;
      })
      .join("")}
    </div></div>`;
}

function inspector(s, node, canEdit) {
  const { nodes } = s.plan;
  const index = nodes.indexOf(node) + 1;
  const locked = descendants(nodes, node.id);
  const upstream = nodes.filter((n) => node.depends_on.includes(n.id));
  const dependencies = nodes
    .map((n, i) => {
      if (locked.has(n.id)) return "";
      return `<label><input type="checkbox" name="upstream" value="${esc(n.id)}" ${upstream.includes(n) ? "checked" : ""}>${i + 1} · ${esc(n.name)}</label>`;
    })
    .join("");
  const heading = `<div class="row"><strong>节点 ${index}</strong>${
    canEdit
      ? btn("delete-node", "删除节点", "close", "quiet remove-node", nodes.length <= 1 ? "disabled" : "")
      : pill(node)
  }</div>`;
  if (!canEdit)
    return `<section class="node-details">${heading}
    <h3>${esc(node.name)}</h3>
    ${nodeDelivery(node)}
    <p class="node-source">${mark(node.agent, 16)}${agents[node.agent]} · ${esc(node.model || "默认模型")}</p>
    <p class="prose">${esc(node.instruction)}</p>
    ${upstream.length ? `<p class="deps-text">依赖 ${esc(upstream.map((n) => n.name).join("、"))}</p>` : ""}
  </section>`;
  return `<fieldset class="node-details" ${s.savingPlan ? "disabled" : ""}>
    ${heading}
    <div class="node-fields">
      <label>节点名称<input class="field" id="node-name" maxlength="100" value="${esc(node.name)}"></label>
      <div><span>执行模型</span>${modelButton(s, node.id)}</div>
    </div>
    <label>任务说明<textarea rows="3" id="node-task" class="field" maxlength="4000" placeholder="描述这个节点要完成的任务…">${esc(node.instruction)}</textarea></label>
    <div>上游依赖 <small>不选依赖可直接开始</small></div>
    <div class="dependencies">${dependencies || "<small>当前没有可选的上游节点。</small>"}</div>
  </fieldset>`;
}

export function nodeHistory(node) {
  return (node.attempts || []).slice().reverse().map((run) => {
    const label = [agents[run.provider], run.model, names[run.status] || "未知", run.tools.length + " 次工具调用"];
    if (Number.isFinite(run.duration_ms)) label.push((run.duration_ms / 1000).toFixed(1) + " 秒");
    const details = [new Date(run.started_at).toLocaleString("zh-CN")];
    if (run.reportedModel) details.push("CLI 回报 · " + run.reportedModel);
    if (run.failure) details.push(run.failure);
    if (run.snapshot_wait_ms > 0) details.push("等待快照 " + (run.snapshot_wait_ms / 1000).toFixed(1) + "s");
    if (run.bound_at) details.push("原生会话已就绪");
    if (run.first_response_at) details.push("首段回复 " + stamp(run.first_response_at));
    if (run.reason) details.push(({ error: "执行失败", timeout: "执行超时", cancel: "已取消",
      restart: "重启时发现中断", shutdown: "服务停止" })[run.reason]);
    if (run.usage?.input != null) details.push("输入 " + run.usage.input + " tokens");
    if (run.usage?.output != null) details.push("输出 " + run.usage.output + " tokens");
    if (run.tools_truncated) details.push("仅记录前 100 次工具调用");
    return `<details class="node-history" data-attempt="${esc(node.id + "/" + run.attempt)}">
      <summary>第 ${esc(run.attempt)} 次执行 · ${esc(label.filter(Boolean).join(" · "))}</summary>
      <p>${esc(details.filter(Boolean).join(" · "))}</p>
      ${run.verdict ? `<div class="tm-quote" dir="auto">${esc(run.verdict)}</div>` : ""}
      ${run.tools.map((e) => renderTool(e, { status: run.status })).join("")}</details>`;
  }).join("");
}
export function workflow(s) {
  const w = s.detail;
  const p = s.plan;
  const canEdit = w.actions.includes("edit");
  const selected = p.nodes.find((n) => n.id === p.selected);
  const planning = !w.nodes.length;
  const current = w.provider
    ? `<span class="node-source">${mark(w.provider, 16)}${esc(w.model || agents[w.provider] + " 默认")} 规划</span>`
    : "";
  const actions = w.actions
    .filter((a) => a !== "archive" && a !== "edit" && a !== "followup" && a !== "delete")
    .map((a) =>
      command(
        a,
        a === "retry" && planning ? "重新生成" : a === "cancel" && planning ? "停止生成" : undefined,
        s.savingPlan || (a === "confirm" && p.dirty)
      )
    )
    .join("");
  const wfParts = splitUserAttachmentDisplay({ text: w.objective, attachments: w.attachments });
  const wfAttHtml = wfParts.attachments.length ? messageAttachmentsMarkup(wfParts.attachments, null, w.id) : "";
  return `<div class="container workflow">
    <div id="approvals" aria-live="polite">${approvals(s)}</div>
    <div class="row"><h2>工作流计划</h2>${current}</div>
    ${wfParts.text || !wfAttHtml ? `<p class="prose objective">${esc(wfParts.text)}</p>` : ""}
    ${wfAttHtml}
    ${w.status === "generating" ? '<p class="progress" role="status">正在拆分目标，生成节点与依赖关系…</p>' : ""}
    ${w.status === "failed" ? `<div class="message error" role="alert"><strong>${planning ? "计划生成失败" : "节点执行失败"}</strong><div class="prose">${esc(w.error || (planning ? "请重试或选择其他模型。" : "请检查下方执行结果。"))}</div></div>` : ""}
    <div class="actions plan-controls">
    ${planning ? "" : `<span>${canEdit ? p.nodes.length + " 个节点" : w.completed_steps + " / " + p.nodes.length + " 步"}</span>`}
    ${canEdit && s.teamLimits ? `<label>并发上限 <select id="workflow-parallelism">${[1,2,3,4,5,6,7,8].map(n=>`<option value="${n}" ${n===(p.parallelism ?? 3)?"selected":""}>${n}</option>`).join("")}</select></label>` : ""}
    ${!canEdit && w.parallelism ? `<span>并发上限 ${esc(w.parallelism)}</span>` : ""}
    ${canEdit ? btn("add-node", "添加节点", "plus", "soft", p.nodes.length >= maxSteps || s.savingPlan ? "disabled" : "") : ""}
    <span class="space"></span>
    ${canEdit ? `<div class="edit-actions" ${p.dirty ? "" : "hidden"}>${btn("reset-plan", "撤销修改", "", "quiet", s.savingPlan ? "disabled" : "")}${btn("save-plan", s.savingPlan ? "保存中…" : "保存修改", "check", "primary", s.savingPlan ? "disabled" : "")}</div>` : ""}
    ${!w.archived && ["failed", "cancelled", "completed"].includes(w.status) ? btn("handoff", "重新规划", "dag", "soft") : ""}
    ${w.actions.includes("delete") ? btn("delete-workflow", "删除计划", "trash", "danger", `data-id="${esc(w.id)}"` + (s.savingPlan ? " disabled" : "")) : ""}
    ${actions}</div>
    ${selected ? graph(p) + (canEdit ? '<p class="plan-tip">选择节点可修改任务、模型和依赖。保存后再确认执行。</p>' : "") + inspector(s, selected, canEdit) : ""}
    ${w.nodes
      .filter((n) => n.status === "running")
      .map(
        (n) =>
          `<section class="output node-live"><h3>${esc(n.name)} · ${agents[n.agent]} ${pill(n)}</h3><div tabindex="0" class="prose" data-preview="${esc(n.id)}">${esc(n.preview || "正在等待首段回复…")}</div><div data-attempts="${esc(n.id)}">${nodeHistory(n)}</div></section>`
      )
      .join("")}
    ${w.nodes
      .slice()
      .reverse()
      .filter((n) => n.status !== "running" && (n.summary || n.attempts?.length))
      .map(
        (n) =>
          `<section class="output" data-node="${esc(n.id)}"><h3>${esc(n.name)} · ${agents[n.agent]}${n.summary ? small("copy-message", "copy", "复制节点结果") : ""}</h3><div class="prose">${text(n.summary)}</div><div data-attempts="${esc(n.id)}">${nodeHistory(n)}</div></section>`
      )
      .join("")}
  </div>`;
}
