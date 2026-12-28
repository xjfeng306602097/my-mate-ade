// @ts-check
// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { icon } from "./icons.js";
import { esc } from "./views.js";

export const RAIL_VIEW_DEFAULTS = {
  groupBy: "project",
  sortBy: "updated",
  titleMode: "title",
  projectFilter: "",
  showArchived: false,
};

const RAIL_VIEW_KEY = "ade.railView.v1";

export const RAIL_VIEW_LABELS = {
  groupBy: { project: "项目", status: "状态", none: "不分组" },
  sortBy: { updated: "最近更新", created: "创建时间", title: "名称" },
  titleMode: { title: "标题", project_title: "项目 · 标题", provider_title: "Agent · 标题" },
};

/** @param {unknown} raw */
export function normalizeRailView(raw) {
  const v = raw && typeof raw === "object" && !Array.isArray(raw) ? /** @type {Record<string, unknown>} */ (raw) : {};
  const groupBy = v.groupBy === "status" || v.groupBy === "none" ? v.groupBy : "project";
  const sortBy = v.sortBy === "created" || v.sortBy === "title" ? v.sortBy : "updated";
  const titleMode = v.titleMode === "project_title" || v.titleMode === "provider_title" ? v.titleMode : "title";
  const projectFilter = typeof v.projectFilter === "string" ? v.projectFilter.slice(0, 80) : "";
  const showArchived = v.showArchived === true;
  return { groupBy, sortBy, titleMode, projectFilter, showArchived };
}

export function loadRailView() {
  try {
    return normalizeRailView(JSON.parse(globalThis.localStorage?.getItem(RAIL_VIEW_KEY) || "null"));
  } catch {
    return { ...RAIL_VIEW_DEFAULTS };
  }
}

/** @param {ReturnType<typeof normalizeRailView>} view */
export function saveRailView(view) {
  try {
    globalThis.localStorage?.setItem(RAIL_VIEW_KEY, JSON.stringify(view));
  } catch { /* ignore private mode */ }
}

/**
 * Pure renderer for the Paseo-inspired "显示" (Display) bottom sheet.
 * @param {{ view: ReturnType<typeof normalizeRailView>; workspaces?: Array<{id: string; name: string}>; compact?: boolean }} opts
 */
export function displaySheetMarkup({ view, workspaces = [], compact = false }) {
  const wsName = view.projectFilter
    ? (workspaces.find((w) => w.id === view.projectFilter)?.name || "已筛选项目")
    : "全部项目";
  return `<div class="paseo-sheet" data-sheet-kind="display">
    <div class="ps-handle" aria-hidden="true"><span></span></div>
    <h2 class="ps-title">显示</h2>
    <div class="ps-list">
      <button type="button" class="ps-row" data-ps-cycle="groupBy">
        <span class="ps-label">分组</span>
        <span class="ps-value">${esc(RAIL_VIEW_LABELS.groupBy[view.groupBy] || "项目")}${icon("right", 16)}</span>
      </button>
      <button type="button" class="ps-row" data-ps-cycle="sortBy">
        <span class="ps-label">排序</span>
        <span class="ps-value">${esc(RAIL_VIEW_LABELS.sortBy[view.sortBy] || "最近更新")}${icon("right", 16)}</span>
      </button>
      <button type="button" class="ps-row" data-ps-cycle="titleMode">
        <span class="ps-label">标题</span>
        <span class="ps-value">${esc(RAIL_VIEW_LABELS.titleMode[view.titleMode] || "标题")}${icon("right", 16)}</span>
      </button>
      <label class="ps-row ps-toggle">
        <span class="ps-label">紧凑显示</span>
        <input type="checkbox" role="switch" data-ps-toggle="compact" ${compact ? "checked" : ""} aria-label="紧凑显示">
      </label>
    </div>
    <hr class="ps-sep">
    <div class="ps-list">
      <button type="button" class="ps-row" data-ps-cycle="projectFilter">
        <span class="ps-label">项目</span>
        <span class="ps-value">${esc(wsName)}${icon("right", 16)}</span>
      </button>
      <label class="ps-row ps-toggle">
        <span class="ps-label">显示已归档工作区</span>
        <input type="checkbox" role="switch" data-ps-toggle="showArchived" ${view.showArchived ? "checked" : ""} aria-label="显示已归档工作区">
      </label>
    </div>
  </div>`;
}

/**
 * Pure renderer for the Paseo-inspired "Hosts" bottom sheet.
 * @param {{ hosts?: Array<any>; activeHostId?: string; currentHostLabel?: string; currentRoute?: string; offline?: boolean; desktop?: boolean }} opts
 */
export function hostsSheetMarkup({ hosts = [], activeHostId = "local", currentHostLabel = "本机", currentRoute = "", offline = false, desktop = false }) {
  const list = hosts.length
    ? hosts.filter((h) => !h.revoked)
    : [{ id: "local", name: currentHostLabel, online: !offline, active: true, active_route: currentRoute || (desktop ? "本机直连" : "已连接") }];
  const routeLabel = (h) => {
    if (h.id === "local") {
      if (currentRoute) return currentRoute;
      return desktop ? "本机直连 · 桌面主机" : (offline ? "正在重连…" : "当前连接主机");
    }
    if (h.paired_native) return h.supports_remote ? "已配对 · 支持跨网一键切换" : "已配对 · 局域网/USB 切换";
    if (h.active_route) return h.active_route;
    if (h.origin) return "中继 " + String(h.origin).replace(/^https?:\/\//, "");
    return h.online ? "远端在线" : h.connection_state === "offline" ? "离线（可重连）" : "待配对";
  };
  const rows = list.map((h) => {
    const isCurrent = h.active === true || h.id === activeHostId;
    const dotCls = h.online ? "online" : h.connection_state === "offline" ? "offline" : "idle";
    const pendingBadge = h.pending_approvals > 0 ? `<small class="ps-badge">${Number(h.pending_approvals)} 待审</small>` : "";
    const meta = h.id === "local" ? routeLabel(h) : `${routeLabel(h)}${h.sessions?.length ? ` · ${h.sessions.length} 会话` : ""}`;
    return `<button type="button" class="ps-host-row${isCurrent ? " current" : ""}" data-ps-host="${esc(h.id)}"${h.paired_native ? ' data-ps-native="true"' : ""}>
      <b class="ps-dot ${dotCls}" aria-hidden="true"></b>
      <span class="ps-host-icon">${icon("server", 19)}</span>
      <span class="ps-host-meta">
        <strong>${esc(h.id === "local" ? (currentHostLabel || h.name || "本机") : (h.name || h.id))}</strong>
        <small>${icon("globe", 13)}<span>${esc(meta)}</span></small>
      </span>
      ${pendingBadge}${isCurrent ? '<span class="ps-host-tag">当前</span>' : icon("right", 16)}
    </button>`;
  }).join("");
  return `<div class="paseo-sheet" data-sheet-kind="hosts">
    <div class="ps-handle" aria-hidden="true"><span></span></div>
    <h2 class="ps-title">Hosts</h2>
    <div class="ps-list">${rows}</div>
    <hr class="ps-sep">
    <div class="ps-foot-bar">
      <button type="button" class="ps-foot-primary" data-ps-action="add-host">${icon("plus", 17)}<span>添加主机</span></button>
      <button type="button" class="square" data-ps-action="host-settings" aria-label="主机设置" title="主机设置">${icon("settings", 18)}</button>
    </div>
  </div>`;
}

/**
 * Pure renderer for the Paseo-inspired "更多" (More) bottom sheet.
 * @param {{ usageText?: string; archivedCount?: number; triggerCount?: number; desktop?: boolean }} opts
 */
export function moreSheetMarkup({ usageText = "正在加载用量…", archivedCount = 0, triggerCount = 0, desktop = false }) {
  return `<div class="paseo-sheet" data-sheet-kind="more">
    <div class="ps-handle" aria-hidden="true"><span></span></div>
    <h2 class="ps-title">更多</h2>
    <div class="ps-list">
      <button type="button" class="ps-row ps-icon-row" data-ps-action="agents">
        ${icon("gauge", 19)}
        <span class="ps-label" id="ps-usage-label">${esc(usageText)}</span>
        <span class="ps-value">${icon("right", 16)}</span>
      </button>
    </div>
    <hr class="ps-sep">
    <div class="ps-list">
      <button type="button" class="ps-row ps-icon-row" data-ps-action="archive">
        ${icon("archive", 19)}
        <span class="ps-label">已归档</span>
        <span class="ps-value">${archivedCount ? `<small class="ps-badge">${archivedCount}</small>` : ""}</span>
      </button>
      <button type="button" class="ps-row ps-icon-row" data-ps-action="triggers-panel">
        ${icon("calendarClock", 19)}
        <span class="ps-label">计划与触发器</span>
        <span class="ps-value">${triggerCount ? `<small class="ps-badge">${triggerCount}</small>` : ""}</span>
      </button>
      <button type="button" class="ps-row ps-icon-row" data-ps-action="ecosystem">
        ${icon("plugin", 19)}
        <span class="ps-label">蓝图与扩展生态</span>
        <span class="ps-value">${icon("right", 16)}</span>
      </button>
      <button type="button" class="ps-row ps-icon-row" data-ps-action="toolbox-panel">
        ${icon("layers", 19)}
        <span class="ps-label">工作台工具箱</span>
        <span class="ps-value">${icon("right", 16)}</span>
      </button>
    </div>
    <hr class="ps-sep">
    <div class="ps-list">
      <button type="button" class="ps-row ps-icon-row" data-ps-action="manage-projects">
        ${icon("folderPlus", 19)}
        <span class="ps-label">${desktop ? "添加项目" : "切换项目"}</span>
      </button>
      <button type="button" class="ps-row ps-icon-row" data-ps-action="help">
        ${icon("help", 19)}
        <span class="ps-label">帮助与支持</span>
        <span class="ps-value">${icon("right", 16)}</span>
      </button>
    </div>
  </div>`;
}

function prepareSheet(modal) {
  modal.dataset.sheet = "paseo";
  delete modal.dataset.picking;
  modal.addEventListener("close", () => {
    if (modal.dataset.sheet === "paseo") {
      modal.onclick = null;
      modal.onchange = null;
      delete modal.dataset.sheet;
    }
  }, { once: true });
}

/**
 * Interactive controller opening any of the three Paseo-style bottom sheets in #modal.
 * @param {Record<string, any>} ctx
 */
export function openDisplaySheet({ s, modal, render, toggleCompact, isCompact }) {
  prepareSheet(modal);
  const paint = () => {
    const view = normalizeRailView(s.railView);
    s.railView = view;
    modal.innerHTML = displaySheetMarkup({ view, workspaces: s.workspaces || [], compact: isCompact() });
    if (!modal.open) modal.showModal();
    modal.onclick = (e) => {
      if (e.target === modal) { modal.close(); return; }
      const btn = /** @type {HTMLElement | null} */ (/** @type {Element} */ (e.target).closest("[data-ps-cycle]"));
      if (!btn) return;
      const key = btn.dataset.psCycle;
      if (key === "groupBy") {
        const order = ["project", "status", "none"];
        view.groupBy = order[(order.indexOf(view.groupBy) + 1) % order.length];
      } else if (key === "sortBy") {
        const order = ["updated", "created", "title"];
        view.sortBy = order[(order.indexOf(view.sortBy) + 1) % order.length];
      } else if (key === "titleMode") {
        const order = ["title", "project_title", "provider_title"];
        view.titleMode = order[(order.indexOf(view.titleMode) + 1) % order.length];
      } else if (key === "projectFilter") {
        const wsIds = ["", ...(s.workspaces || []).map((w) => w.id)];
        const curIdx = wsIds.indexOf(view.projectFilter);
        view.projectFilter = wsIds[(curIdx + 1) % wsIds.length];
      }
      s.railView = view;
      saveRailView(view);
      render();
      paint();
    };
    modal.onchange = async (e) => {
      const input = /** @type {HTMLInputElement | null} */ (e.target);
      if (!input?.dataset?.psToggle) return;
      if (input.dataset.psToggle === "showArchived") {
        view.showArchived = input.checked;
        s.railView = view;
        saveRailView(view);
        render();
      } else if (input.dataset.psToggle === "compact") {
        await toggleCompact(input.checked);
      }
    };
  };
  paint();
}

/**
 * @param {Record<string, any>} ctx
 */
export async function openHostsSheet({ s, rpc, modal, desktop, mobile, bridge, openHosts, openPhone, openSettingsHost, openConnectionInfo }) {
  const currentHostLabel = desktop ? "本机" : (document.body.dataset.computer || "已配对电脑");
  const currentRoute = desktop
    ? `本机直连 · ${s.workspaces?.length || 0} 项目`
    : (document.body.dataset.link || (s.offline ? "正在重连…" : "已连接"));
  const readNativeHosts = () => {
    if (!mobile || typeof bridge?.pairedHosts !== "function") return [];
    try {
      const parsed = JSON.parse(bridge.pairedHosts() || "[]");
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((h) => h && typeof h.id === "string" && !h.active)
        .map((h) => ({
          id: h.id,
          name: h.name || h.id,
          online: false,
          connection_state: "idle",
          supports_remote: Boolean(h.supports_remote),
          paired_native: true,
        }));
    } catch {
      return [];
    }
  };
  prepareSheet(modal);
  const paint = (hosts, activeHostId = "local") => {
    const merged = [...hosts];
    for (const nh of readNativeHosts()) {
      if (!merged.some((x) => x.id === nh.id)) merged.push(nh);
    }
    modal.innerHTML = hostsSheetMarkup({ hosts: merged, activeHostId, currentHostLabel, currentRoute, offline: s.offline, desktop });
    if (!modal.open) modal.showModal();
    modal.onclick = async (e) => {
      if (e.target === modal) { modal.close(); return; }
      const hostBtn = /** @type {HTMLElement | null} */ (/** @type {Element} */ (e.target).closest("[data-ps-host]"));
      if (hostBtn) {
        const hid = hostBtn.dataset.psHost;
        const isNative = hostBtn.dataset.psNative === "true";
        modal.close();
        if (isNative && hid && typeof bridge?.switchHost === "function") {
          bridge.switchHost(hid);
          return;
        }
        if (hid === "local") {
          if (mobile) openConnectionInfo?.();
          else if (desktop) openPhone?.();
        } else {
          try { if (hid) await rpc("host.switch", { id: hid }); } catch { /* fall through */ }
          openHosts?.();
        }
        return;
      }
      const actBtn = /** @type {HTMLElement | null} */ (/** @type {Element} */ (e.target).closest("[data-ps-action]"));
      if (!actBtn) return;
      const op = actBtn.dataset.psAction;
      modal.close();
      if (op === "add-host") {
        if (mobile && typeof bridge?.home === "function") bridge.home();
        else openHosts?.();
      } else if (op === "host-settings") openSettingsHost?.();
    };
    modal.onchange = null;
  };
  paint([]);
  try {
    const res = await rpc("host.list");
    if (modal.open && modal.querySelector('[data-sheet-kind="hosts"]')) {
      paint(res?.hosts || [], res?.active_host_id || "local");
    }
  } catch { /* keep local fallback */ }
}

/**
 * @param {Record<string, any>} ctx
 */
export async function openMoreSheet({ s, rpc, modal, desktop, runAction, openHelp }) {
  const archivedCount = (s.rows || []).filter((r) => r.archived).length;
  prepareSheet(modal);
  modal.innerHTML = moreSheetMarkup({ usageText: "正在加载用量…", archivedCount, triggerCount: 0, desktop });
  if (!modal.open) modal.showModal();
  modal.onclick = (e) => {
    if (e.target === modal) { modal.close(); return; }
    const btn = /** @type {HTMLElement | null} */ (/** @type {Element} */ (e.target).closest("[data-ps-action]"));
    if (!btn) return;
    const op = btn.dataset.psAction;
    modal.close();
    if (op === "help") openHelp?.();
    else runAction?.(op);
  };
  modal.onchange = null;
  try {
    const summary = await rpc("usage.summary", { days: 1 });
    const label = modal.querySelector("#ps-usage-label");
    if (label && modal.open) {
      const totalTokens = Number(summary?.total?.input_tokens || 0) + Number(summary?.total?.output_tokens || 0);
      const turns = Number(summary?.total?.turns || 0);
      const formatted = totalTokens >= 1_000_000
        ? (totalTokens / 1_000_000).toFixed(1) + "M"
        : totalTokens >= 1000
          ? (totalTokens / 1000).toFixed(1) + "k"
          : String(totalTokens);
      label.textContent = turns ? `今日用量 · ${turns} 轮 / ${formatted} tokens` : "用量与账号额度";
    }
  } catch {
    const label = modal.querySelector("#ps-usage-label");
    if (label && modal.open) label.textContent = "用量与账号额度";
  }
}
