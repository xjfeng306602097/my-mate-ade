// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { editorContext, issueLocations, mountChecks, servicePort } from "./workbench-checks.js";
import { taskLimit } from "./limits.js";
import { desktop, mobile, receiptScope, rpc } from "./client.js";
import { icon } from "./icons.js";
import { teamProgress } from "./team-state.js";
import { mountProjectPages } from "./project-pages.js";
import { openPreview } from "./preview.js";
import { mountTerminalDock } from "./terminal-layout.js";
import { openLivePreview } from "./live-preview.js";
import { openGitDesk } from "./git-desk.js";
import { bindDiffComments, closeReviewPanel, diffMarkup, diffRows, formatDiffComment, reviewTree, treeMarkup } from "./review.js";
import { fileDrafts, mountFileEditor, showFileRecovery } from "./code-editor.js";

const STORAGE_KEY = "ade.workbench.v1";
const TABS = [
  ["files", "文件"],
  ["diff", "变更"],
  ["terminal", "终端"],
  ["live", "预览"],
  ["team", "协作"],
  ["git", "Git"],
];
const VALID_TABS = new Set(TABS.map(([k]) => k));
const WIDE_QUERY = "(min-width: 1080px)";

const esc = v => String(v ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const bytes = size => size > 1048576 ? (size / 1048576).toFixed(1) + " MB" :
  size > 1024 ? Math.ceil(size / 1024) + " KB" : size + " B";
const parentDir = p => p.split("/").slice(0, -1).join("/");

export function taskChangeScope(s, workspaceId) {
  const t = s.detail;
  if (!s.sessionChanges || s.offline || !t?.session_id || t.workspace_id !== workspaceId ||
      !t.initial_rewind || t.team || t.archived || ["running","reviewing"].includes(t.status)) return null;
  return {id:t.session_id, revision:t.revision, workspace_id:workspaceId};
}

export async function readTaskInventory(scope, request = rpc) {
  const [inventory,git] = await Promise.all([request("session.changes",scope),
    request("project.changes",{workspace_id:scope.workspace_id,scope:"all"}).catch(()=>null)]);
  if (inventory.workspace_id !== scope.workspace_id || inventory.session_id !== scope.id || inventory.revision !== scope.revision)
    throw new Error("会话或项目已变化，请重新核对。");
  return {inventory,git};
}

export function taskInventoryMarkup(inventory, git, modal = false) {
  const action = (act,key="") => modal ? ' data-act="' + act + '" data-key="' + esc(key) + '"' : "";
  const current = new Set((git?.entries || []).map(e=>e.path));
  const names = {added_since:"新增",deleted_since:"删除",modified:"修改"};
  const rows = inventory.entries.map(entry =>
    '<li><span>' + esc(names[entry.status] || "变化") + '</span><strong>' + esc(entry.path) + '</strong>' +
    (entry.external ? '<small>快照后有改动</small>' : '') +
    (current.has(entry.path) ? '<button type="button" class="quiet" data-path="' + esc(entry.path) + '"' + action("diff",entry.path) + '>Git 差异</button>' : '') +
    (entry.status !== "deleted_since" ? '<button type="button" class="quiet" data-wb-view="' + esc(entry.path) + '"' + action("preview",entry.path) + '>查看文件</button>' : '') +
    '</li>').join("");
  return '<div class="wb-subbar"><button type="button" class="quiet" data-wb-diff-back' + action("tab","git") + '>全部 Git 变更</button>' +
    '<strong>首轮前至今 · ' + esc(inventory.total) + ' 个文件</strong>' +
    '<button type="button" class="soft" data-wb-task-changes' + action("task-changes") + '>刷新</button></div>' +
    '<div class="wb-task-changes"><p>与这段会话首次执行前的文件比较，包含其间其他任务和手工编辑。行差异按 Git 基准展示。</p>' +
    (inventory.latest_verified===false ? '<p>末轮快照未完成，无法排除任务结束后的手工编辑。</p>' : '') +
    (inventory.external_count ? '<p>最近一次快照后有 ' + esc(inventory.external_count) + ' 处变化，请核对后再恢复。</p>' : '') +
    (inventory.truncated ? '<p>仅展示前 1000 个文件。</p>' : '') +
    '<ul>' + rows + '</ul><button type="button" class="soft" data-wb-rewind' + action("task-rewind") + '>查看首轮回退预览</button></div>';
}

export function clampWorkbenchWidth(value, viewportWidth = 1440) {
  const max = Math.max(380, Math.min(960, Math.floor(viewportWidth * 0.58)));
  const num = Number(value);
  if (!Number.isFinite(num)) return Math.min(500, max);
  return Math.max(340, Math.min(max, Math.round(num)));
}

export function normalizeWorkbenchLayout(raw) {
  const obj = raw && typeof raw === "object" ? raw : {};
  const tab = VALID_TABS.has(obj.tab) ? obj.tab : "files";
  const width = clampWorkbenchWidth(obj.width, typeof window !== "undefined" ? window.innerWidth || 1440 : 1440);
  const splitTerm = Boolean(obj.splitTerm);
  const openByWs = {};
  if (obj.openByWs && typeof obj.openByWs === "object") {
    for (const [k, v] of Object.entries(obj.openByWs).slice(0, 32)) {
      if (k && k.length <= 256 && typeof v === "boolean") openByWs[k] = v;
    }
  }
  return { tab, width, splitTerm, openByWs };
}

function loadLayout() {
  try {
    return normalizeWorkbenchLayout(JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) || "{}"));
  } catch {
    return normalizeWorkbenchLayout({});
  }
}

function saveLayout(layout) {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(normalizeWorkbenchLayout(layout)));
  } catch { /* Private mode or quota full: keep in-memory state. */ }
}

let active = null;
// Client-only navigation history. Never reuse a file, port or test result from
// another host or checkout, even if the displayed project name is the same.
const historyByProject=new Map();
export function workbenchPosition(scope,workspace) {
  const key=JSON.stringify([scope,workspace]);
  const position=historyByProject.get(key) || {};
  historyByProject.delete(key);
  historyByProject.set(key,position);
  if (historyByProject.size>32) historyByProject.delete(historyByProject.keys().next().value);
  return position;
}

export function isWorkbenchOpen() {
  return Boolean(active?.dock?.isConnected);
}

export function closeWorkbench(rememberClosed = false) {
  if (!active) return false;
  const ctx = active;
  active = null;
  ctx.checks?.dispose();
  Object.assign(ctx.position,{tab:ctx.tab,splitTerm:ctx.splitTerm,diffFile:ctx.diffFile,dir:ctx.dir});
  if (rememberClosed && ctx.workspaceId) {
    const layout = loadLayout();
    layout.openByWs[ctx.workspaceId] = false;
    saveLayout(layout);
  }
  if (ctx.dock.querySelector("#team-panel")) ctx.actions?.unmountTeamPanel?.();
  ctx.cleanupSubPanes();
  ctx.wideMedia?.removeEventListener("change", ctx.onMediaChange);
  window.removeEventListener("ade-sidepanel", ctx.onOtherPanel);
  ctx.dock.remove();
  ctx.onToggle?.();
  if (rememberClosed && ctx.dirty) ctx.actions.notify?.("已保留本页草稿，重新打开工作台可继续编辑。");
  return true;
}

export function workbenchBack() {
  if (!active) return false;
  if (active.tab === "files" && active.editing && !active.dirty) {
    void active.renderFiles(active.dir);
    return true;
  }
  if (active.tab === "diff" && active.diffFile) {
    active.diffFile = "";
    active.paintDiffTree();
    return true;
  }
  if (active.tab === "diff" && active.taskView) {
    active.switchTab("diff");
    return true;
  }
  return closeWorkbench(true);
}

function resolveActiveWorkspace(s) {
  const id = (s.detail?.session_id ? s.detail.workspace_id : s.detail?.workspace_id || s.workspaceId) || "";
  if (!id) return null;
  return (s.workspaces || []).find(w => w.id === id) || null;
}

export function toggleWorkbench(s, actions, requestedTab = "") {
  const ws = resolveActiveWorkspace(s);
  if (!ws) {
    actions.notify?.("请先选择一个项目目录后再开启分屏工作台。");
    return false;
  }
  const wide = typeof window !== "undefined" && window.matchMedia?.(WIDE_QUERY).matches;
  if (!wide) {
    const deskTab = requestedTab === "diff" ? "git" : requestedTab === "git" ? "deliver" : requestedTab === "team" ? "sessions" : requestedTab || "files";
    actions.openModalDesk?.(ws.id, deskTab);
    return true;
  }
  const nextTab = VALID_TABS.has(requestedTab) ? requestedTab : "";
  if (active && active.workspaceId === ws.id && active.scope===receiptScope()) {
    if (nextTab && active.tab !== nextTab) {
      active.switchTab(nextTab);
      return true;
    }
    closeWorkbench(true);
    return false;
  }
  openWorkbench(s, ws, actions, nextTab);
  return true;
}

export function openWorkbenchFile(s, actions, { tab = "diff", path = "" } = {}) {
  const ws = resolveActiveWorkspace(s);
  if (!ws || !path) return false;
  const wide = typeof window !== "undefined" && window.matchMedia?.(WIDE_QUERY).matches;
  if (!wide) {
    actions.openModalDesk?.(ws.id, tab === "diff" ? "git" : "files");
    return true;
  }
  const targetTab = tab === "files" ? "files" : "diff";
  if (!active || active.workspaceId !== ws.id || active.scope!==receiptScope()) {
    openWorkbench(s, ws, actions, targetTab, path);
  } else {
    active.openTargetPath(targetTab, path);
  }
  return true;
}

export function teamBadgeText(s) {
  return teamProgress(s?.detail?.team).fraction;
}

function openWorkbench(s, workspace, actions, initialTab = "", initialPath = "") {
  closeWorkbench(false);
  closeReviewPanel();
  window.dispatchEvent(new CustomEvent("ade-sidepanel", { detail: "workbench" }));

  const layout = loadLayout();
  const scope = receiptScope();
  const recent=workbenchPosition(scope,workspace.id);
  let files=editorContext(scope,recent.checkout);
  let position=workbenchPosition(files.scope,workspace.id);
  if (position.tab) layout.tab=position.tab;
  if (position.splitTerm!==undefined) layout.splitTerm=position.splitTerm;
  if (initialTab && VALID_TABS.has(initialTab)) layout.tab = initialTab;
  layout.openByWs[workspace.id] = true;
  saveLayout(layout);

  const dock = document.createElement("aside");
  dock.id = "workbench-dock";
  dock.setAttribute("aria-label", "分屏工作台 · " + workspace.name);
  dock.style.width = clampWorkbenchWidth(layout.width, window.innerWidth) + "px";
  dock.innerHTML =
    `<div class="wb-resizer" role="separator" aria-orientation="vertical" aria-label="拖动调整工作台宽度" tabindex="0"></div>` +
    `<header class="wb-head">` +
      `<strong title="${esc(workspace.name)}">${icon("folder", 15)}<span>${esc(workspace.name)}</span></strong>` +
      `<div class="wb-head-actions">` +
        `<button type="button" class="square" data-wb-act="modal" title="权限与项目详情" aria-label="权限与项目详情">${icon("shield", 15)}</button>` +
        `<button type="button" class="square" data-wb-act="close" title="收起上下文坞 (Ctrl+\\)" aria-label="收起上下文坞">${icon("close", 17)}</button>` +
      `</div>` +
    `</header>` +
    `<nav class="wb-tabbar" aria-label="工作台视图">` +
      `<div class="wb-tabs" role="tablist" aria-label="上下文坞">` +
        TABS.map(([id, label]) => `<button type="button" role="tab" data-wb-tab="${id}" aria-selected="${id === layout.tab}"><span>${label}</span><em class="wb-badge" data-wb-badge="${id}" hidden></em></button>`).join("") +
      `</div>` +
    `</nav>` +
    `<section class="wb-checks" aria-label="工作树测试" hidden></section>` +
    `<div class="wb-note" role="status" hidden></div>` +
    `<div class="wb-body"></div>`;

  const shell = document.getElementById("shell");
  if (!shell) return;
  shell.append(dock);

  const body = /** @type {HTMLElement} */ (dock.querySelector(".wb-body"));
  const noteEl = /** @type {HTMLElement} */ (dock.querySelector(".wb-note"));
  const resizer = /** @type {HTMLElement} */ (dock.querySelector(".wb-resizer"));

  const ctx = {
    dock,
    workspace,
    workspaceId: workspace.id,
    scope,
    state: s,
    actions,
    tab: layout.tab,
    splitTerm: layout.splitTerm,
    dir: position.dir || "",
    position, checks: null,
    editing: null,
    dirty: false,
    editor: null,
    diffData: null,
    taskScope: "",
    taskView: false,
    diffFile: initialTab === "diff" && initialPath ? initialPath : position.diffFile || "",
    initialEditPath: (initialTab === "files" && initialPath) || "",
    livePort: "",
    diffClosed: new Set(),
    ticket: 0,
    disposers: [],
    wideMedia: window.matchMedia?.(WIDE_QUERY),
    onToggle: actions.onToggle,
    onMediaChange: () => {
      if (ctx.wideMedia && !ctx.wideMedia.matches) closeWorkbench(false);
    },
    onOtherPanel: (/** @type {any} */ e) => {
      if (e.detail === "team" && ctx.state?.detail?.team) {
        if (ctx.tab !== "team") ctx.switchTab("team");
        return;
      }
      if (e.detail !== "workbench") closeWorkbench(false);
    },
    cleanupSubPanes() {
      ctx.editor?.dispose();
      ctx.editor = null;
      while (ctx.disposers.length) {
        try { ctx.disposers.pop()?.(); } catch { /* ignore */ }
      }
    },
    note(msg = "") {
      noteEl.textContent = msg;
      noteEl.hidden = !msg;
    },
    keepAndLeave(action) {
      ctx.note("文件尚未保存，草稿已在本机加密暂存。");
      const leave = document.createElement("button");
      leave.className = "soft";
      leave.textContent = "保留草稿并继续";
      leave.onclick = () => { ctx.dirty = false; action(); };
      noteEl.append(leave);
    },
    switchTab(next) {
      if (!VALID_TABS.has(next)) return;
      if (ctx.dirty) {
        ctx.keepAndLeave(() => ctx.switchTab(next));
        return;
      }
      if (ctx.tab === "team" && next !== "team" && dock.querySelector("#team-panel")) {
        ctx.actions?.unmountTeamPanel?.();
      }
      ctx.tab = next;
      const cur = loadLayout();
      cur.tab = next;
      saveLayout(cur);
      for (const b of /** @type {NodeListOf<HTMLElement>} */ (dock.querySelectorAll("[data-wb-tab]"))) {
        b.setAttribute("aria-selected", String(b.dataset.wbTab === next));
      }
      void renderActiveTab();
    },
    openTargetPath(targetTab, targetPath, line=0) {
      if (active!==ctx || scope!==receiptScope()) return;
      if (ctx.tab==="files" && targetTab==="files" && targetPath===ctx.editing?.path && ctx.editor) {
        ctx.editor.goToLine(line);
        return;
      }
      if (ctx.dirty) {
        ctx.keepAndLeave(() => ctx.openTargetPath(targetTab, targetPath, line));
        return;
      }
      ctx.tab = targetTab;
      const cur = loadLayout();
      cur.tab = targetTab;
      saveLayout(cur);
      for (const b of /** @type {NodeListOf<HTMLElement>} */ (dock.querySelectorAll("[data-wb-tab]"))) {
        b.setAttribute("aria-selected", String(b.dataset.wbTab === targetTab));
      }
      if (targetTab === "files") {
        const dirPart = parentDir(targetPath);
        void renderFiles(dirPart, targetPath, line);
      } else {
        void renderDiff(targetPath);
      }
    },
    updateBadges() {
      const setBadge = (id, val) => {
        const el = /** @type {HTMLElement | null} */ (dock.querySelector(`[data-wb-badge="${id}"]`));
        if (!el) return;
        el.textContent = val || "";
        el.hidden = !val;
      };
      if (ctx.diffData?.entries) {
        const n = ctx.diffData.entries.length;
        setBadge("diff", n ? String(n) : "");
      }
      setBadge("terminal", ctx.tab === "terminal" ? (ctx.splitTerm ? "●2" : "●1") : "");
      setBadge("live", ctx.livePort ? `:${ctx.livePort}` : "");
      setBadge("team", teamBadgeText(ctx.state));
      const drafts = fileDrafts.paths(files.scope, workspace.id);
      setBadge("files", drafts.length ? "●" + drafts.length : "");
    },
    renderFiles,
    paintDiffTree,
  };
  active = ctx;
  const openFile=(path,line=0)=>ctx.openTargetPath("files",path,line);
  if (s.workbenchChecks && (desktop || s.testWorkspaces?.includes(workspace.id))) {
    ctx.checks=mountChecks(dock.querySelector(".wb-checks"),{
      workspace,request:rpc,valid:()=>active===ctx && receiptScope()===scope,openFile,
      hasDrafts:()=>fileDrafts.paths(files.scope,workspace.id).length>0,
      onCiRework: actions.ciRework,
      getDagSession: () => {
        const d = ctx.state?.detail;
        return d?.workspace_id === workspace.id && !d.archived && d.team?.orchestration === "dag" &&
          ["ready","needs_fix","paused","blocked"].includes(d.team.phase) ? d.session_id : "";
      },
    });
  }
  ctx.wideMedia?.addEventListener("change", ctx.onMediaChange);
  window.addEventListener("ade-sidepanel", ctx.onOtherPanel);
  bindDiffComments(
    body,
    () => ctx.diffFile,
    () => (text, meta) => {
      if (actions.onContextChip && meta) {
        actions.onContextChip(ctx.workspace, {
          kind: "diff",
          label: `${meta.path}:L${meta.line}`,
          detail: meta.comment || meta.code || "",
          prompt: text,
        });
      } else {
        actions.onDraft?.(ctx.workspace, text);
      }
    }
  );

  resizer.onpointerdown = e => {
    e.preventDefault();
    resizer.setPointerCapture(e.pointerId);
    dock.classList.add("wb-resizing");
    const move = ev => {
      const nextWidth = clampWorkbenchWidth(window.innerWidth - ev.clientX, window.innerWidth);
      dock.style.width = nextWidth + "px";
    };
    const finish = ev => {
      try { resizer.releasePointerCapture(ev.pointerId); } catch {}
      dock.classList.remove("wb-resizing");
      resizer.removeEventListener("pointermove", move);
      resizer.removeEventListener("pointerup", finish);
      resizer.removeEventListener("pointercancel", finish);
      const cur = loadLayout();
      cur.width = clampWorkbenchWidth(dock.getBoundingClientRect().width, window.innerWidth);
      saveLayout(cur);
    };
    resizer.addEventListener("pointermove", move);
    resizer.addEventListener("pointerup", finish);
    resizer.addEventListener("pointercancel", finish);
  };
  resizer.ondblclick = () => {
    const resetWidth = clampWorkbenchWidth(500, window.innerWidth);
    dock.style.width = resetWidth + "px";
    const cur = loadLayout();
    cur.width = resetWidth;
    saveLayout(cur);
  };
  resizer.onkeydown = e => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const curWidth = dock.getBoundingClientRect().width;
    const nextWidth = clampWorkbenchWidth(curWidth + (e.key === "ArrowLeft" ? 36 : -36), window.innerWidth);
    dock.style.width = nextWidth + "px";
    const cur = loadLayout();
    cur.width = nextWidth;
    saveLayout(cur);
  };

  async function checkAccess() {
    const ticket=ctx.ticket;
    const access=await rpc("project.access", { workspace_id: workspace.id, with_checkout:true });
    if (active!==ctx || receiptScope()!==scope || ticket!==ctx.ticket || access.level==="none") return access;
    const next=editorContext(scope,access.checkout);
    if (next.scope!==files.scope) {
      Object.assign(position,{splitTerm:ctx.splitTerm,diffFile:ctx.diffFile,dir:ctx.dir});
      recent.checkout=access.checkout;
      files=next;
      position=ctx.position=workbenchPosition(files.scope,workspace.id);
      ctx.dir=position.dir || "";
      ctx.diffFile=position.diffFile || "";
      ctx.splitTerm=position.splitTerm ?? layout.splitTerm;
      ctx.diffData=null;
      ctx.diffClosed.clear();
      ctx.updateBadges();
    }
    return access;
  }

  async function renderFiles(dir = ctx.dir, editPath = "", line=0, resume=false) {
    if (active!==ctx || receiptScope()!==scope) return;
    ctx.cleanupSubPanes();
    ctx.note();
    ctx.editing = null;
    ctx.dirty = false;
    const t = ++ctx.ticket;
    const valid = () => active === ctx && ctx.ticket === t && ctx.tab === "files" && receiptScope() === scope;
    let canRecover = false;
    body.innerHTML = '<p class="wb-empty">正在读取项目文件…</p>';
    try {
      const access = await checkAccess();
      if (!valid()) return;
      if (access.level === "none") {
        body.innerHTML = '<p class="wb-empty">当前设备尚未获得此项目的文件浏览权限。</p>';
        return;
      }
      const {scope:editorScope,guard}=files;
      if (resume) {
        editPath=ctx.initialEditPath || position.file || fileDrafts.paths(editorScope,workspace.id).at(-1) || "";
        dir=editPath ? parentDir(editPath) : ctx.dir;
        line=editPath===position.file ? position.line||0 : 0;
      }
      ctx.initialEditPath="";
      ctx.dir=dir;
      position.file=editPath;
      position.line=line;
      if (editPath) {
        canRecover = ["edit", "shell"].includes(access.level);
        const file = await rpc("project.read", { workspace_id: workspace.id, path: editPath, ...guard });
        if (!valid()) return;
        const canEdit = file.editable && file.encoding === "utf8" && ["edit", "shell"].includes(access.level);
        if (!canEdit) {
          const draft = canRecover && fileDrafts.recover(files.scope, workspace.id, editPath, 415);
          if (draft) return showFileRecovery(body, draft, () => void renderFiles());
          openPreview(file.name, () => file);
          return renderFiles(dir, "");
        }
        ctx.editing = file;
        const linesCount = file.content.split("\n").length;
        body.innerHTML =
          `<div class="wb-subbar">` +
            `<button type="button" class="square" data-wb-dir="${esc(dir)}" title="返回目录" aria-label="返回目录">${icon("back", 16)}</button>` +
            `<strong title="${esc(file.path)}">${esc(file.path)}</strong>` +
            `<input type="search" class="wb-find-input" data-wb-find placeholder="查找 / :行号 ↵" aria-label="文件内查找或跳行">` +
            `<button type="button" class="soft" data-wb-quote>引用到会话</button>` +
            `<button type="button" class="quiet" data-wb-discard hidden>放弃</button>` +
            `<button type="button" class="primary" data-wb-save disabled>保存</button>` +
          `</div>` +
          `<div class="wb-editor-wrap">` +
            `<pre class="wb-gutter" aria-hidden="true"></pre>` +
            `<div class="ce-stage">` +
              `<pre class="ce-backdrop" aria-hidden="true"><code data-wb-hl></code></pre>` +
              `<textarea class="wb-editor ce-input" aria-label="编辑文件 ${esc(file.path)}" spellcheck="false" autocapitalize="off"></textarea>` +
            `</div>` +
          `</div>` +
          `<div class="wb-editor-status"><span data-wb-pos>行 1, 列 1 · ${linesCount} 行 · Ctrl+S 保存</span></div>`;
        ctx.editor = mountFileEditor({
          root: body, scope:editorScope, workspace: workspace.id, file, note: ctx.note,
          write: data => valid() ? rpc("project.save", { workspace_id: workspace.id, ...data, ...guard }) : Promise.reject(Error("连接已切换，请重新打开工作台。")),
          read: () => valid() ? rpc("project.read", { workspace_id: workspace.id, path: file.path, ...guard }) : Promise.resolve(null),
          readImport:path => valid() ? rpc("project.read",{workspace_id:workspace.id,path,...guard}) : Promise.resolve(null),
          openDefinition:(path,line) => { if (valid()) openFile(path,line); },
          onState: model => {
            if (ctx.dirty && !model.dirty && valid()) { ctx.diffData=null; ctx.checks?.saved(); }
            ctx.dirty = model.dirty;
            ctx.updateBadges();
          },
        });
        if (line>0) ctx.editor.goToLine(line);
        /** @type {HTMLElement} */ (body.querySelector("[data-wb-quote]")).onclick = () => {
          const sel = ctx.editor.selectedText().trim();
          const text = sel
            ? `请查看 \`${file.path}\` 中的以下代码片段：\n\`\`\`\n${sel}\n\`\`\`\n`
            : `请查看项目文件 \`${file.path}\`：`;
          if (text.trim().length > taskLimit) return ctx.note("引用超过 24,000 字，请缩小选择范围。");
          if (actions.onContextChip) {
            actions.onContextChip(workspace, {
              kind: "file",
              label: file.path,
              detail: sel ? sel.slice(0, 120) : "项目文件引用",
              prompt: text,
            });
          } else {
            actions.onDraft?.(workspace, text);
          }
          ctx.note("已添加文件引用芯片到会话输入框。");
        };
        return;
      }
      const res = await rpc("project.list", { workspace_id: workspace.id, path: dir });
      if (!valid()) return;
      const rows = (res.entries || []).map(e => {
        const isDir = e.kind === "directory";
        const canEdit = !isDir && e.editable && ["edit", "shell"].includes(access.level);
        return `<div class="wb-row">` +
          `<button type="button" class="wb-item" data-wb-${isDir ? "dir" : "view"}="${esc(e.path)}">` +
            icon(isDir ? "folder" : "file", 16) + `<span>${esc(e.name)}</span>` +
            (isDir ? icon("right", 14) : `<small>${bytes(e.size)}</small>`) +
          `</button>` +
          (e.pageable ? `<button type="button" class="quiet" data-wb-page="${esc(e.path)}">分页查看</button>` : "") +
          (canEdit ? `<button type="button" class="quiet" data-wb-edit="${esc(e.path)}">编辑</button>` : "") +
        `</div>`;
      }).join("");
      const drafts = ["edit", "shell"].includes(access.level) ? fileDrafts.paths(files.scope, workspace.id) : [];
      const activeQuery = String(ctx.searchQuery || "").trim();
      let searchMarkup = "";
      if (activeQuery) {
        const found = await rpc("project.search", { workspace_id: workspace.id, query: activeQuery, ...guard });
        if (!valid()) return;
        const canWrite = ["edit", "shell"].includes(access.level);
        const hitRows = (found.matches || []).map(m => {
          const loc = m.line > 0 ? `${m.path}:${m.line}` : m.path;
          const attr = m.editable && canWrite
            ? `data-wb-hit="${esc(m.path)}" data-wb-hit-line="${m.line || 0}"`
            : `data-wb-view="${esc(m.path)}"`;
          return `<div class="wb-row"><button type="button" class="wb-item" ${attr} title="${esc(loc)}">` +
            icon("file", 16) + `<span>${esc(loc)}</span><small>${esc(m.preview)}</small></button></div>`;
        }).join("");
        searchMarkup = `<div class="wb-list">${hitRows || '<p class="wb-empty">未找到匹配的文件或代码内容。</p>'}</div>`;
      }
      body.innerHTML =
        `<div class="wb-subbar">` +
          (activeQuery
            ? `<button type="button" class="square" data-wb-clear-search title="退出搜索" aria-label="退出搜索">${icon("back", 16)}</button>`
            : dir ? `<button type="button" class="square" data-wb-dir="${esc(parentDir(dir))}" title="上一级" aria-label="上一级">${icon("back", 16)}</button>` : "") +
          `<strong>${esc(activeQuery ? "搜索 · " + activeQuery : dir || workspace.name)}</strong>` +
          `<input type="search" class="wb-find-input" data-wb-search value="${esc(activeQuery)}" placeholder="搜文件名或代码 ↵" aria-label="全项目搜索文件名或代码内容">` +
          `<small>${activeQuery ? "" : res.truncated ? "部分条目" : res.entries.length + " 项"}</small>` +
          `<button type="button" class="square" data-wb-refresh title="刷新" aria-label="刷新">${icon("retry", 15)}</button>` +
        `</div>` +
        (searchMarkup || `<div class="wb-list">${drafts.map(path => `<button class="ce-resume" type="button" data-wb-edit="${esc(path)}">继续草稿 · ${esc(path)}</button>`).join("")}` +
        `${rows || '<p class="wb-empty">当前目录没有可显示的普通文件。</p>'}</div>`);
      const searchBox = /** @type {HTMLInputElement | null} */ (body.querySelector("[data-wb-search]"));
      if (searchBox) {
        searchBox.onkeydown = ev => {
          if (ev.key === "Enter") {
            ev.preventDefault();
            ctx.searchQuery = searchBox.value.trim();
            void renderFiles(ctx.dir);
          } else if (ev.key === "Escape" && ctx.searchQuery) {
            ev.preventDefault();
            ctx.searchQuery = "";
            void renderFiles(ctx.dir);
          }
        };
      }
    } catch (err) {
      const draft = valid() && canRecover && fileDrafts.recover(files.scope, workspace.id, editPath, err.status);
      if (draft) return showFileRecovery(body, draft, () => void renderFiles(""));
      if (valid()) body.innerHTML = (editPath ? '<button type="button" class="quiet" data-wb-dir="">返回文件列表</button>' : "") +
        `<p class="wb-empty">${esc(err.message || "读取文件失败。")}</p>`;
    }
  }

  function paintDiffTree() {
    if (!ctx.diffData) return;
    ctx.taskView = false;
    ctx.taskScope = JSON.stringify(taskChangeScope(ctx.state, workspace.id));
    const { entries, branch, truncated } = ctx.diffData;
    const tree = reviewTree(entries, truncated);
    body.innerHTML =
      `<div class="wb-subbar">` +
        icon("dag", 16) + `<strong>${esc(branch || "工作区变更")}</strong>` +
        `<small>${truncated ? "前 " : ""}${entries.length} 个文件 · +${tree.additions} / -${tree.deletions}</small>` +
        (taskChangeScope(ctx.state, workspace.id) ? '<button type="button" class="soft" data-wb-task-changes>自首轮开始</button>' : '') +
        `<button type="button" class="square" data-wb-refresh title="刷新变更" aria-label="刷新变更">${icon("retry", 15)}</button>` +
      `</div>` +
      (entries.length
        ? `<div class="rv-tree">${treeMarkup(tree, ctx.diffClosed)}</div>`
        : '<p class="wb-empty">工作区当前没有可显示的 Git 变更。</p>');
  }

  async function showTaskInventory() {
    const scope = taskChangeScope(ctx.state,workspace.id);
    if (!scope || ctx.tab !== "diff" || ctx.scope !== receiptScope()) return;
    const t = ++ctx.ticket;
    ctx.taskView = true;
    ctx.taskScope = JSON.stringify(scope);
    const valid = () => active === ctx && t === ctx.ticket && ctx.tab === "diff" &&
      ctx.scope === receiptScope() && JSON.stringify(taskChangeScope(ctx.state,workspace.id)) === ctx.taskScope;
    body.innerHTML = '<p class="wb-empty" role="status">正在核对首轮前的文件快照…</p>';
    try {
      const {inventory,git} = await readTaskInventory(scope);
      if (!valid()) return;
      ctx.diffData = git;
      body.innerHTML = taskInventoryMarkup(inventory,git);
    } catch (error) {
      if (valid()) body.innerHTML = '<p class="wb-empty">' + esc(error.message) +
        '</p><button type="button" class="soft" data-wb-diff-back>返回 Git 变更</button>';
    }
  }

  async function renderDiff(selectedPath = "") {
    ctx.taskView = false;
    ctx.cleanupSubPanes();
    ctx.note();
    ctx.editing = null;
    ctx.dirty = false;
    const t = ++ctx.ticket;
    const valid = () => active === ctx && ctx.ticket === t && ctx.tab === "diff" && receiptScope() === scope;
    ctx.diffFile = selectedPath;
    if (!selectedPath) {
      body.innerHTML = '<p class="wb-empty">正在读取 Git 变更…</p>';
      try {
        ctx.diffData = await rpc("project.changes", { workspace_id: workspace.id, scope: "all" });
        if (!valid()) return;
        ctx.updateBadges();
        paintDiffTree();
      } catch (err) {
        if (valid()) body.innerHTML = `<p class="wb-empty">${esc(err.message || "无法读取 Git 变更。")}</p>` +
          (taskChangeScope(ctx.state,workspace.id) ? '<button type="button" class="soft" data-wb-task-changes>核对首轮前的文件快照</button>' : '');
      }
      return;
    }
    body.innerHTML =
      `<div class="wb-subbar">` +
        `<button type="button" class="square" data-wb-diff-back title="返回变更列表" aria-label="返回变更列表">${icon("back", 16)}</button>` +
        `<strong title="${esc(selectedPath)}">${esc(selectedPath)}</strong>` +
        `<button type="button" class="soft" data-wb-edit-diff hidden>编辑文件</button>` +
        `<small>点行号编辑，点 + 批注</small>` +
      `</div><p class="wb-empty">正在读取差异…</p>`;
    try {
      body.querySelector(".wb-empty")?.remove();
      await mountProjectPages(body, cursor => rpc("project.diff", {
        workspace_id:workspace.id,scope:"all",path:selectedPath,...cursor,
      }), valid, (view,result,context) => {
        const rows = diffRows(result.diff,context,result.continuation);
        if (rows.some(row=>row.next!=null)) /** @type {HTMLButtonElement} */ (body.querySelector("[data-wb-edit-diff]")).hidden=false;
        view.innerHTML = rows.length
          ? `<div class="rv-patch wrap" tabindex="0" aria-label="逐行变更">${diffMarkup(rows,true)}</div>`
          : '<p class="wb-empty">没有可显示的文本差异。</p>';
      });
    } catch (err) {
      if (valid()) {
        const msg = body.querySelector(".wb-empty");
        if (msg) msg.textContent = err.message || "读取差异失败。";
      }
    }
  }

  async function renderTerminals() {
    ctx.cleanupSubPanes();
    ctx.note();
    ctx.editing = null;
    ctx.dirty = false;
    const t = ++ctx.ticket;
    const valid = () => active === ctx && ctx.ticket === t && ctx.tab === "terminal" && receiptScope() === scope;
    body.innerHTML = '<p class="wb-empty">正在准备终端…</p>';
    try {
      const access = await checkAccess();
      if (!valid()) return;
      if (access.level !== "shell") {
        body.innerHTML = '<p class="wb-empty">终端功能需要「编辑与终端」权限。请在桌面权限中心开启。</p>';
        return;
      }
      await mountTerminalDock({
        body, workspace, rpc, valid, note:ctx.note, initial:ctx.splitTerm,
        key:"ade.terminal.panes/" + JSON.stringify([files.scope,workspace.id]),
        onDraft:text => actions.onDraft?.(workspace,text),
        dispose:fn => ctx.disposers.push(fn),
        changed:split => {
          if (!valid() || split === ctx.splitTerm) return;
          ctx.splitTerm = position.splitTerm = split;
          ctx.updateBadges();
        },
        onLocation:output=>{
          const target=issueLocations(output,workspace.path).at(-1);
          if (!valid() || !target) return false;
          openFile(target.path,target.line);
          return true;
        },
      });
    } catch (err) {
      if (valid()) body.innerHTML = `<p class="wb-empty">${esc(err.message || "无法启动终端。")}</p>`;
    }
  }

  async function renderLive() {
    ctx.cleanupSubPanes();
    ctx.note();
    ctx.editing = null;
    ctx.dirty = false;
    const t = ++ctx.ticket;
    const valid = () => active === ctx && ctx.ticket === t && ctx.tab === "live" && receiptScope()===scope;
    body.innerHTML = '<p class="wb-empty">正在检查预览权限…</p>';
    try {
      const access = await checkAccess();
      if (!valid()) return;
      if (access.level !== "shell") {
        body.innerHTML = '<p class="wb-empty">运行预览需要「编辑与终端」权限。</p>';
        return;
      }
      body.replaceChildren();
      const sNow = ctx.state;
      let preferred=position.livePort || 0;
      if (desktop) {
        const env=await rpc("environment.status",{workspace_id:workspace.id}).catch(()=>null);
        if (!valid()) return;
        if (env?.state==="ready") {
          const ports=env.services.map(s=>servicePort(s.url)).filter(Boolean);
          if (ports.length && !ports.includes(preferred)) preferred=ports[0];
        }
      }
      const dispose = openLivePreview(workspace, {
        mount: body, initialPort:preferred,
        messages: sNow.detail?.workspace_id === workspace.id ? sNow.detail.events : [],
        onDraft: text => actions.onDraft?.(workspace, text),
        onContextChip: actions.onContextChip ? chip => actions.onContextChip(workspace, chip) : undefined,
        onPortChange: port => { if (!valid()) return; if (port) position.livePort=port; ctx.livePort = port ? String(port) : ""; ctx.updateBadges(); },
        onRecordCheck: actions.recordPreviewCheck && sNow.detail?.workspace_id === workspace.id &&
          sNow.detail?.team?.orchestration === "dag" && !["accepted", "cancelled"].includes(sNow.detail.team.phase)
          ? payload => actions.recordPreviewCheck(payload)
          : undefined,
      });
      ctx.disposers.push(() => { ctx.livePort = ""; ctx.updateBadges(); dispose?.(); });
    } catch (err) {
      if (valid()) body.innerHTML = `<p class="wb-empty">${esc(err.message || "无法打开运行预览。")}</p>`;
    }
  }

  function renderTeamDock() {
    ctx.cleanupSubPanes();
    ctx.note();
    ctx.editing = null;
    ctx.dirty = false;
    const team = ctx.state?.detail?.team;
    if (!team) {
      if (body.querySelector("#team-panel")) ctx.actions?.unmountTeamPanel?.();
      const pbs = Array.isArray(ctx.state?.playbooks) ? ctx.state.playbooks.slice(0, 6) : [];
      body.innerHTML =
        `<div class="wb-subbar"><strong>多 Agent 协作编排</strong>` +
        `<button type="button" class="primary" data-wb-team-start>发起协作</button></div>` +
        `<div class="wb-list">` +
        (pbs.map((pb) =>
          `<div class="wb-row"><button type="button" class="wb-item" data-wb-pb="${esc(pb.id)}">` +
          `${icon("dag", 15)}<span>${esc(pb.name)}</span><small>${pb.nodes?.length || 0} 节点</small></button></div>`
        ).join("") || '<p class="wb-empty">选择上方「发起协作」拆解并行 DAG 任务。</p>') +
        `</div>`;
      return;
    }
    let hostEl = /** @type {HTMLElement | null} */ (body.querySelector("[data-wb-team-host]"));
    if (!hostEl) {
      body.innerHTML = '<div class="wb-team-host" data-wb-team-host></div>';
      hostEl = /** @type {HTMLElement | null} */ (body.querySelector("[data-wb-team-host]"));
    }
    if (hostEl && ctx.actions?.mountTeamPanel) {
      ctx.actions.mountTeamPanel(hostEl);
    }
  }

  async function renderGitDock() {
    ctx.cleanupSubPanes();
    ctx.note();
    ctx.editing = null;
    ctx.dirty = false;
    const t = ++ctx.ticket;
    const valid = () => active === ctx && ctx.ticket === t && ctx.tab === "git" && receiptScope()===scope;
    body.innerHTML = '<p class="wb-empty">正在读取 Git 仓库…</p>';
    try {
      const access = await checkAccess();
      if (!valid()) return;
      await openGitDesk(
        body,
        workspace,
        access,
        valid,
        (wsId) => {
          if (!valid() || !wsId) return;
          const next=loadLayout();
          next.openByWs[wsId]=true;
          saveLayout(next);
          actions.onSelectWorkspace?.(wsId);
        },
        {
          sessions: ctx.state.rows || [],
          onEdit: path=>openFile(path),
          onDiff: path=>ctx.openTargetPath("diff",path),
          onChanged: async ()=>{
            if (!valid()) return;
            ctx.diffData=null;
            await checkAccess().catch(()=>{});
            if (valid()) ctx.checks?.saved();
          },
          onPreview:url=>{
            const port=servicePort(url);
            if (!valid() || !port) return;
            position.livePort=port;
            ctx.switchTab("live");
          },
          onCiRework: actions.ciRework,
          onDraft: (text) => actions.onDraft?.(workspace, text),
          onTaskWorktree: actions.onTaskWorktree,
        }
      );
    } catch (err) {
      if (valid()) body.innerHTML = `<p class="wb-empty">${esc(err.message || "无法读取 Git 状态。")}</p>`;
    }
  }

  async function renderActiveTab() {
    ctx.updateBadges();
    if (ctx.tab === "files") {
      await renderFiles(ctx.dir,"",0,true);
    } else if (ctx.tab === "diff") await renderDiff(ctx.diffFile);
    else if (ctx.tab === "terminal") await renderTerminals();
    else if (ctx.tab === "team") renderTeamDock();
    else if (ctx.tab === "git") await renderGitDock();
    else await renderLive();
  }

  dock.onclick = e => {
    const target = /** @type {HTMLElement | null} */ (/** @type {Element} */ (e.target).closest("button"));
    if (!target) return;
    if (ctx.tab==="diff" && ctx.diffFile && (target.dataset.wbLine || target.hasAttribute("data-wb-edit-diff"))) {
      openFile(ctx.diffFile,Number(target.dataset.wbLine) || 0);
      return;
    }
    if (target.dataset.wbTab) {
      ctx.switchTab(target.dataset.wbTab);
      return;
    }
    if (target.dataset.wbAct === "close") {
      closeWorkbench(true);
      return;
    }
    if (target.dataset.wbAct === "modal") {
      closeWorkbench(false);
      actions.openModalDesk?.(workspace.id, "devices");
      return;
    }
    if (target.hasAttribute("data-wb-team-start")) {
      actions.openTeamSetup?.();
      return;
    }
    if (target.dataset.wbPb) {
      actions.applyPlaybookById?.(target.dataset.wbPb);
      return;
    }
    if (target.hasAttribute("data-wb-team-panel")) {
      actions.openTeamPanel?.("flow");
      return;
    }
    if (target.dataset.wbTeamStep) {
      actions.openTeamPanel?.("flow", target.dataset.wbTeamStep);
      return;
    }
    if (target.hasAttribute("data-wb-export-pb")) {
      actions.exportTeamPlaybook?.();
      return;
    }
    if (target.hasAttribute("data-wb-task-changes")) return void showTaskInventory();
    if (target.hasAttribute("data-wb-rewind")) {
      const scope = taskChangeScope(ctx.state,workspace.id);
      if (scope && ctx.scope === receiptScope() && ctx.taskScope === JSON.stringify(scope))
        void ctx.actions.reviewBaseline?.(scope.id,scope.revision);
      return;
    }
    if (target.hasAttribute("data-wb-refresh")) {
      if (ctx.tab === "files") void renderFiles(ctx.dir);
      else if (ctx.tab === "diff") void renderDiff("");
      return;
    }
    if (target.dataset.wbDir !== undefined) {
      if (ctx.dirty) return ctx.keepAndLeave(() => void renderFiles(target.dataset.wbDir));
      void renderFiles(target.dataset.wbDir);
      return;
    }
    if (target.hasAttribute("data-wb-clear-search")) {
      ctx.searchQuery = "";
      void renderFiles(ctx.dir);
      return;
    }
    if (target.dataset.wbHit) {
      openFile(target.dataset.wbHit, Number(target.dataset.wbHitLine) || 0);
      return;
    }
    if (target.dataset.wbEdit) {
      void renderFiles(parentDir(target.dataset.wbEdit), target.dataset.wbEdit);
      return;
    }
    if (target.dataset.wbPage) {
      const path = target.dataset.wbPage;
      const t = ++ctx.ticket;
      body.innerHTML = `<div class="wb-subbar"><button type="button" class="square" data-wb-dir="${esc(parentDir(path))}" aria-label="返回目录">${icon("back",16)}</button><strong>${esc(path)}</strong><small>分页只读</small></div>`;
      void mountProjectPages(body, cursor => rpc("project.page",{workspace_id:workspace.id,path,...cursor}),
        () => active === ctx && ctx.ticket === t && ctx.tab === "files" && receiptScope() === scope);
      return;
    }
    if (target.dataset.wbView) {
      const p = target.dataset.wbView;
      const name = p.split("/").at(-1);
      openPreview(name, () => rpc("project.read", { workspace_id: workspace.id, path: p }), desktop ? {
        onFallbackReveal: async () => {
          await rpc("file.reveal", { workspace_id: workspace.id, path: p });
          ctx.note("已在文件夹中定位：" + name);
          return true;
        },
      } : {
        onFallbackDownload: (chunkReq) => rpc("project.download", { workspace_id: workspace.id, path: p, ...chunkReq }),
      });
      return;
    }
    if (target.hasAttribute("data-wb-diff-back")) {
      ctx.diffFile = "";
      if (ctx.diffData) paintDiffTree();
      else void renderDiff("");
      return;
    }
    if (ctx.tab === "diff" && target.dataset.path) {
      void renderDiff(target.dataset.path);
    }
  };

  dock.addEventListener("toggle", e => {
    const d = /** @type {HTMLDetailsElement} */ (e.target);
    if (d.dataset?.dir) {
      if (d.open) ctx.diffClosed.delete(d.dataset.dir);
      else ctx.diffClosed.add(d.dataset.dir);
    }
  }, true);

  dock.onkeydown = e => {
    if (ctx.editing && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void ctx.editor?.save();
    }
  };

  actions.onToggle?.();
  void rpc("project.changes", { workspace_id: workspace.id, scope: "all" })
    .then((res) => {
      if (active === ctx && receiptScope()===scope && res?.entries) {
        ctx.diffData = ctx.diffData || res;
        ctx.updateBadges();
      }
    })
    .catch(() => {});
  void renderActiveTab();
}

export function syncWorkbench(s, actions) {
  if (!(desktop || mobile || s.workbenchSupported) || s.offline) {
    if (active) closeWorkbench(false);
    return;
  }
  const ws = resolveActiveWorkspace(s);
  if (!ws || !["new", "session", "plan"].includes(s.page)) {
    if (active) closeWorkbench(false);
    return;
  }
  const wide = typeof window !== "undefined" && window.matchMedia?.(WIDE_QUERY).matches;
  if (!wide) {
    if (active) closeWorkbench(false);
    return;
  }
  if (active) {
    if (active.workspaceId !== ws.id || active.scope !== receiptScope()) {
      const layout = loadLayout();
      if (layout.openByWs[ws.id]) openWorkbench(s, ws, actions);
      else closeWorkbench(false);
      return;
    }
    if (active.checks && (!s.workbenchChecks || (!desktop && !s.testWorkspaces?.includes(ws.id)))) {
      active.checks.dispose();
      active.checks=null;
    }
    active.state = s;
    active.actions = actions;
    active.updateBadges();
    if (active.tab === "team") {
      const hostEl = /** @type {HTMLElement | null} */ (active.dock.querySelector("[data-wb-team-host]"));
      if (Boolean(s.detail?.team) !== Boolean(hostEl)) active.switchTab("team");
      else if (hostEl) actions.mountTeamPanel?.(hostEl);
    }
    if (active.tab === "diff" && !active.diffFile && active.taskScope &&
        active.taskScope !== JSON.stringify(taskChangeScope(s,ws.id))) {
      active.taskScope = "";
      active.switchTab("diff");
    }
    return;
  }
  const layout = loadLayout();
  if (layout.openByWs[ws.id] && !document.getElementById("review-panel")) {
    openWorkbench(s, ws, actions);
  }
}
