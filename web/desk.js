// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { desktop, receiptScope, rpc } from "./client.js";
import { icon, agents, mark } from "./icons.js";
import { mountProjectPages } from "./project-pages.js";
import { openPreview } from "./preview.js";
import { editorContext, issueLocations, mountChecks, servicePort } from "./workbench-checks.js";
import { openTerminal, closeTerminal } from "./terminal.js";
import { openLivePreview, closeLivePreview } from "./live-preview.js";
import { openGitDesk } from "./git-desk.js";
import { formatFileReferences, MAX_FILE_REFERENCES } from "./composer.js";
import { fileDrafts, mountFileEditor, showFileRecovery } from "./code-editor.js";
import { readTaskInventory, taskChangeScope, taskInventoryMarkup } from "./workbench.js";

const levels = { none: "仅会话和产物", read: "浏览与对比", edit: "浏览和编辑", shell: "编辑与终端" };
const levelPills = [
  ["none", "仅对话"],
  ["read", "看文件"],
  ["edit", "改文件"],
  ["shell", "终端"],
];
const escape = (value) => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const bytes = (size) => size > 1048576 ? (size / 1048576).toFixed(1) + " MB" :
  size > 1024 ? Math.ceil(size / 1024) + " KB" : size + " B";
const parent = (path) => path.split("/").slice(0, -1).join("/");
const button = (action, title, glyph = "", value = "", cls = "") =>
  '<button type="button" data-act="' + action + '" class="' + cls + '" data-key="' + escape(value) + '" title="' +
  escape(title) + '" aria-label="' + escape(title) + '">' + (glyph ? icon(glyph, 17) : "") +
  (cls.includes("square") ? "" : escape(title)) + "</button>";
const modes = { sessions: "会话", files: "文件", git: "变更", deliver: "Git 交付", live:"运行预览", terminal: "终端", devices:desktop?"手机权限":"权限中心" };
const status = { M: "修改", A: "新增", D: "删除", U: "冲突", "?": "未跟踪" };
let openDesk;
export function deskBack(force = false) {
  if (closeLivePreview()&&!force) return true;
  if (closeTerminal()) {
    if (!force) return true;
  }
  return openDesk?.back(force) || false;
}

export function diffHtml({ diff, truncated, fingerprint = "", offset = 0 }) {
  if (!diff) return '<p class="desk-hint">当前内容与 HEAD 相同，暂时没有可显示的文本差异。</p>';
  let plus = 0, minus = 0;
  const rows = diff.split("\n").map((line) => {
    const kind = /^(?:diff --git|index |@@|--- |\+\+\+ )/.test(line) ? "hunk" :
      line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "";
    if (kind === "add") plus++;
    if (kind === "del") minus++;
    return '<span class="' + kind + '">' + escape(line || " ") + "</span>";
  }).join("");
  return '<div class="diff-stat"><b>+' + plus + '</b><b>−' + minus + '</b>' +
    (fingerprint && (truncated || offset) ? "本页可见行" : truncated ? "已截断，仅统计可见内容" : "相对于 HEAD") + '</div><pre class="desk-diff" tabindex="0">' + rows + "</pre>";
}

export async function showDesk(state, actions) {
  if (openDesk) return;
  const dialog = document.createElement("dialog");
  dialog.className = "desk";
  dialog.setAttribute("aria-label", "项目工作台");
  let board, workspace, /** @type {any} */ access, mode = "sessions", path = "", editing, dirty = false, saving = false, generation = 0;
  let selecting = false, /** @type {any} */ lastDirResult = null;
  const pickedFiles = new Set();
  let taskScope = null;
  // A compact workbench passes an explicit project even when it is the
  // open session's own workspace. Retain live session/revision checks.
  let here = actions.initialWorkspace || state.detail?.workspace_id || state.workspaceId;
  let editor, checks;
  const preferredPorts=new Map();
  const scope = receiptScope();
  let files=editorContext(scope,"");
  const current = () => openDesk?.dialog === dialog && dialog.open && scope === receiptScope();
  const query = (selector) => dialog.querySelector(selector);
  dialog.innerHTML = '<div class="desk-head"><h2>项目工作台</h2><select aria-label="切换项目"></select>' +
    button("refresh", "刷新", "retry", "", "square") + button("close", "关闭工作台", "close", "", "square") +
    '</div><div class="desk-nav"><div class="desk-tabs" id="desk-tabs" role="group" aria-label="工作台页面"></div>' +
    '<button type="button" class="desk-expand" data-act="expand" aria-controls="desk-tabs" aria-expanded="false" aria-label="展开全部工作台页面">'+
    icon("drop",18)+'</button></div>' +
    '<section class="wb-checks" aria-label="工作树测试" hidden></section>' +
    '<div class="desk-note" role="status" hidden></div><section class="desk-content" tabindex="-1"></section>';
  const content = query(".desk-content");
  const select = query("select");
  const strip = query(".desk-tabs");
  const expand = query(".desk-expand");
  function revealTab() {
    const selected = strip.querySelector('[aria-pressed="true"]');
    if (!selected || strip.scrollWidth <= strip.clientWidth) return;
    const active = selected.getBoundingClientRect(), view = strip.getBoundingClientRect();
    if (active.left < view.left + 8 || active.right > view.right - 8)
      strip.scrollLeft += (active.left + active.right - view.left - view.right) / 2;
  }
  function expandTabs(open) {
    expand.setAttribute("aria-expanded",String(open));
    expand.setAttribute("aria-label",open ? "收起工作台页面" : "展开全部工作台页面");
    strip.classList.toggle("expanded",open);
    if (!open) revealTab();
  }
  const tabSizer = new ResizeObserver(revealTab);
  tabSizer.observe(strip);
  function note(value = "") {
    const note = query(".desk-note");
    note.textContent = value;
    note.hidden = !value;
  }
  function close() {
    checks?.dispose();
    tabSizer.disconnect();
    window.removeEventListener("ade-unpaired", close);
    editor?.dispose();
    generation++;
    openDesk = undefined;
    dialog.close();
    dialog.remove();
  }
  function guard(fn) {
    if (saving) return note("正在保存，请稍候。");
    if (dirty) {
      note("有未保存的修改。草稿只保留在当前页面。");
      const box = query(".desk-note");
      const keep = document.createElement("button");
      keep.textContent = "保留草稿并继续";
      keep.className = "soft";
      keep.onclick = () => { note(); fn(); };
      const discard = document.createElement("button");
      discard.textContent = "放弃修改并继续";
      discard.className = "danger";
      discard.onclick = () => { editor?.discard(); note(); fn(); };
      box.append(keep, discard);
      return;
    }
    fn();
  }
  function back(force) {
    if (force) close();
    else if (strip.classList.contains("expanded")) expandTabs(false);
    else guard(() => {
      const gitBack = mode === "deliver" && (query('[data-git="cancel"]') || query('[data-git="back"]'));
      if (gitBack) gitBack.click();
      else if (taskScope || editing || query(".desk-diff")) void navigate(mode, path);
      else if (mode === "files" && path) void navigate(mode, parent(path));
      else if (mode === "files" && selecting) {
        selecting = false;
        pickedFiles.clear();
        if (lastDirResult) content.innerHTML = directory(lastDirResult);
      }
      else close();
    });
    return true;
  }
  openDesk = { dialog, back };
  window.addEventListener("ade-unpaired", close);
  dialog.oncancel = (e) => { e.preventDefault(); back(false); };
  document.body.append(dialog);
  dialog.showModal();
  const call = (method, body = {}) => rpc("project." + method, { ...body, workspace_id: workspace.id });
  function tabs() {
    strip.innerHTML = Object.entries(modes)
      .filter(([key]) => key !== "deliver" || board?.git_supported)
      .filter(([key]) => (desktop || board?.delivery_supported || key !== "devices") && (key!=="live"||board?.delivery_supported))
      .map(([key, name]) => '<button type="button" data-act="tab" data-key="' + key +
        '" aria-pressed="' + (mode === key) + '">' + name + "</button>").join("");
    revealTab();
  }
  function sessions() {
    const rows = [...board.sessions, ...board.workflows].filter((s) => s.workspace_id === workspace.id && !s.archived)
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    return '<div class="desk-bar">' + button("new", "新建会话", "plus", "", "soft") +
      button("team", "创建工作流", "dag", "", "soft") + "</div>" + (rows.map((row) => {
        const id = row.session_id || row.id;
        const approval = board.permissions?.some((p) => p.owner_id === id);
        const type = row.session_id ? agents[row.provider] : "DAG";
        return '<button type="button" data-act="open" data-key="' + escape(id) + '" class="desk-item">' +
          (row.session_id ? mark(row.provider, 19) : icon("dag", 19)) + "<span>" + escape(row.title) +
          '</span><small>' + escape(type) + " · " + (approval ? "待授权" : escape(actions.names[row.status] || row.status)) +
          "</small>" + icon("right", 16) + "</button>";
      }).join("") || '<p class="desk-hint">在这个项目中创建会话，或让模型拆分任务并分配给多个 Agent。</p>');
  }
  function deviceSummary(item,deviceId="") {
    const rights=[["引用产物",true],["文件与差异",item.level!=="none"],["编辑",["edit","shell"].includes(item.level)],["终端与运行预览",item.level==="shell"]];
    return '<section class="desk-rights"><div class="rights-list">'+rights.map(([name,ok])=>
      '<span class="'+(ok?"allowed":"limited")+'">'+(ok?"✓ ":"− ")+name+'</span>').join("")+'</div>'+
      (item.agents||[]).map(a=>{
        const info=!a.supported?"不支持 Full access":!a.available?"本机未检测到此 Agent":!a.canElevate?"需编辑与终端":
          a.remembered?"已记住 Full access":a.temporary?"协作临时授权":"使用时确认";
        return '<div class="rights-agent">'+mark(a.provider,16)+'<span>'+escape(agents[a.provider]||a.provider)+'</span><small>'+info+'</small>'+
          (a.remembered||a.temporary?'<button class="soft" data-act="forget" data-key="'+escape(a.provider)+'" data-device="'+escape(deviceId)+'">撤销</button>':"")+'</div>';
      }).join("")+'</section>';
  }
  function devices() {
    const self='<h3 class="rights-title">权限中心 · '+(desktop?"这台电脑":escape(levels[access.level])+
      (access.remembered?" · 已记住":access.level==="none"?"":" · 仅本次"))+
      ' <button type="button" class="soft" data-do="diagnose-perm">权限诊断</button></h3>'+deviceSummary(access);
    if(!desktop) return self;
    return self+'<h3 class="rights-title">配对设备 · ' + escape(workspace.name) + '</h3>' +
      (access.devices.map((device) => '<div class="desk-device"><div class="desk-device-meta"><strong>' + escape(device.name) +
        '</strong><small>' + (device.online ? "● 在线" : "○ 离线") + (device.remembered ? " · 已记住" : device.level !== "none" ? " · 仅本次" : "") + '</small></div>' +
        '<div class="desk-seg" role="radiogroup" aria-label="手机权限">' +
        levelPills.map(([level, title]) =>
          '<button type="button" role="radio" data-act="grant-level" data-key="' + escape(device.id) + '" data-level="' + level +
          '" aria-checked="' + (level === device.level) + '" aria-pressed="' + (level === device.level) + '" title="' + escape(levels[level]) + '">' +
          escape(title) + '</button>'
        ).join("") +
        "</div></div>"+deviceSummary(device,device.id)).join("") || '<p class="desk-hint">尚无配对手机，打开「手机连接」扫码即可接入。</p>');
  }
  function directory(result) {
    lastDirResult = result;
    const canPick = typeof actions.previewDraft === "function";
    const toggleBtn = canPick
      ? button("toggle-select", selecting ? "取消多选" : "多选", "", "", selecting ? "soft" : "quiet")
      : "";
    const heading = '<div class="desk-bar">' + (path ? button("dir", "上一级", "back", parent(path), "square") : "") +
      '<strong>' + escape(path || workspace.name) + '</strong><small>' + (result.truncated ? "仅显示部分条目" : result.entries.length + " 项") + "</small>" +
      toggleBtn + "</div>";
    const rows = result.entries.map((e) => {
      const dir = e.kind === "directory";
      const edit = !selecting && e.editable && ["edit", "shell"].includes(access.level);
      const checked = !dir && pickedFiles.has(e.path);
      return '<div class="desk-line"><button type="button" class="desk-item' + (checked ? " picked" : "") + '" data-act="' +
        (dir ? "dir" : selecting ? "pick-file" : "preview") +
        '" data-key="' + escape(e.path) + '"' + (selecting && !dir ? ' role="checkbox" aria-checked="' + checked + '"' : "") + '>' +
        (selecting && !dir ? '<span class="desk-check" aria-hidden="true">' + icon("check", 14) + "</span>" : icon(dir ? "folder" : "file")) +
        '<span>' + escape(e.name) +
        "</span>" + (dir ? icon("right", 16) : "<small>" + bytes(e.size) + "</small>") + "</button>" +
        (!selecting && e.pageable ? button("page", "分页查看", "", e.path, "quiet") : "") +
        (edit ? button("edit", "编辑", "", e.path, "quiet") : "") + "</div>";
    });
    const pickBar = selecting
      ? '<div class="desk-pick-bar"><span>已选 ' + pickedFiles.size + " / " + MAX_FILE_REFERENCES + " 个文件</span>" +
        '<button type="button" class="quiet" data-act="clear-picks"' + (pickedFiles.size ? "" : " disabled") + '>清空</button>' +
        '<button type="button" class="primary" data-act="quote-picks"' + (pickedFiles.size ? "" : " disabled") + '>' +
        (pickedFiles.size ? "引用到会话 (" + pickedFiles.size + ")" : "引用到会话") + "</button></div>"
      : "";
    const drafts = !selecting && ["edit", "shell"].includes(access.level) ? fileDrafts.paths(files.scope, workspace.id) : [];
    return heading + drafts.map(p => button("edit", "继续草稿 · " + p, "", p, "ce-resume")).join("") +
      (rows.join("") || '<p class="desk-hint">没有可浏览的条目。隐藏文件、密钥、链接及不支持的格式不会显示。</p>') + pickBar;
  }
  function taskChangesButton() {
    return workspace && actions.reviewBaseline && taskChangeScope(state,workspace.id)
      ? '<button type="button" class="soft desk-task-changes" data-act="task-changes" data-wb-task-changes>自首轮开始</button>' : "";
  }
  function currentTask() {
    return current() && mode === "git" && taskScope &&
      JSON.stringify(taskScope) === JSON.stringify(taskChangeScope(state,workspace.id));
  }
  function changes(result) {
    return '<div class="desk-bar">' + icon("dag", 18) + "<strong>" + escape(result.branch) + "</strong><small>" +
      (result.truncated ? "仅显示部分文件" : result.entries.length + " 项变更") + "</small></div>" +
      taskChangesButton() +
      (result.entries.map((e) => '<button type="button" class="desk-item" data-act="diff" data-key="' +
      escape(e.path) + '"><b>' + (status[e.status] || "变更") + "</b><span>" + escape(e.path) +
      "</span><small>" + (e.staged ? e.unstaged ? "部分暂存" : "已暂存" : "") + "</small>" +
      icon("right", 16) + "</button>").join("") || '<p class="desk-hint">没有可显示的文件变更。</p>');
  }
  function openFile(file,line=0) {
    if (!current()) return;
    guard(()=>void navigate("files",parent(file),"edit",file,line));
  }
  function terminalLocation(output) {
    const target=issueLocations(output,workspace.path).at(-1);
    if (!current() || !target) return false;
    closeTerminal();
    openFile(target.path,target.line);
    return true;
  }
  async function navigate(next = mode, dir = "", action, filePath, line = 0) {
    checks?.dispose();
    checks=null;
    editor?.dispose();
    editor = null;
    note();
    mode = next;
    taskScope = null;
    path = dir;
    editing = null;
    dirty = false;
    const version = ++generation;
    const valid = () => current() && version === generation;
    let canRecover = false;
    content.innerHTML = '<p class="desk-hint">正在读取…</p>';
    content.scrollTop = 0;
    tabs();
    try {
      if (!board || mode === "sessions") {
        const latestBoard = await rpc("overview");
        if (!valid()) return;
        board = latestBoard;
        tabs();
        workspace = board.workspaces.find((ws) => ws.id === here) || board.workspaces[0];
        select.innerHTML = board.workspaces.map((ws) => '<option value="' + escape(ws.id) + '">' + escape(ws.name) + "</option>").join("");
        if (!workspace) {
          select.hidden = true;
          content.innerHTML = '<p class="desk-hint">请先在电脑上授权项目目录。</p>' +
            (desktop ? button("choose", "选择或新建目录", "folder", "", "primary") : "");
          return;
        }
        here = select.value = workspace.id;
        select.hidden = false;
      }
      if (mode === "sessions") { content.innerHTML = sessions(); return; }
      const latestAccess = await call("access",{with_checkout:true});
      if (!valid()) return;
      access = latestAccess;
      files=editorContext(scope,access.checkout);
      if (board.workbench_checks && mode!=="devices" && access.level==="shell" && (desktop || board.team_test_workspaces?.includes(workspace.id))) {
        checks=mountChecks(query(".wb-checks"),{request:rpc,workspace,valid,openFile,
          hasDrafts:()=>fileDrafts.paths(files.scope,workspace.id).length>0});
      }
      if (mode === "devices") { content.innerHTML = devices(); return; }
      if (mode === "deliver" && board.git_supported) return await openGitDesk(content, workspace, access, valid, id => {
        if (!valid()) return;
        if (id) here = id;
        board = null;
        void navigate("deliver");
      }, {
        sessions: board.sessions,
        onEdit:file=>openFile(file),
        onDiff:file=>void navigate("git","","diff",file),
        onChanged:()=>checks?.saved(),
        onPreview:url=>{
          const port=servicePort(url);
          if (!valid() || !port) return;
          preferredPorts.set(JSON.stringify([files.scope,workspace.id]),port);
          void navigate("live");
        },
        onCiRework: actions.ciRework,
        onDraft: text => { if (current()) { close(); actions.previewDraft(workspace, text); } },
      });
      if (mode==="live") {
        content.innerHTML='<p class="desk-hint">先在项目终端启动开发服务器。输入本机服务端口，经电脑确认后，在当前设备查看和操作运行中的页面。</p>'+
          (access.level==="shell"?button("live","打开运行预览","monitor","","primary"):
          '<p class="desk-hint">此功能需要「编辑与终端」权限。</p>'+button("tab","查看权限","shield","devices","soft"));
        return;
      }
      if (access.level === "none" || (mode === "terminal" && access.level !== "shell")) {
        content.innerHTML = '<p class="desk-hint">此手机尚未获得' + (mode === "terminal" ? "终端" : "文件") +
          '权限。在电脑端打开「项目工作台 → 手机权限」，选择此项目和设备完成授权，再点刷新。</p>'+
          button("tab","查看权限","shield","devices","soft");
        return;
      }
      if (mode === "terminal") {
        content.innerHTML = '<p class="desk-hint">从当前项目目录打开系统终端。电脑和授权手机共享同一个终端，关闭面板后命令会继续运行。终端拥有电脑用户的系统权限。</p>' +
          button("shell", "打开终端", "monitor", "", "primary");
        return;
      }
      if (mode === "git" && action === "task-changes") {
        taskScope = taskChangeScope(state,workspace.id);
        if (!taskScope) throw Error("当前会话或项目已变化，请重新核对。");
        const {inventory,git} = await readTaskInventory(taskScope);
        if (!valid()) return;
        if (!currentTask()) throw Error("会话已更新，请刷新后核对。");
        content.innerHTML = taskInventoryMarkup(inventory,git,true);
        return;
      }
      if (action === "page") {
        content.innerHTML = '<div class="desk-bar">' + button("dir","返回文件列表","back",path,"square") +
          "<strong>" + escape(filePath) + "</strong><small>分页只读</small></div>";
        await mountProjectPages(content, data => call("page",{path:filePath,...data}),valid);
        return;
      }
      if (action === "edit") {
        canRecover = ["edit", "shell"].includes(access.level);
        const {guard,scope:editorScope}=files;
        const file = await call("read", { path: filePath, ...guard });
        if (!valid()) return;
        if (!file.editable || file.encoding !== "utf8" || !canRecover) {
          const draft = canRecover && fileDrafts.recover(files.scope, workspace.id, filePath, 415);
          if (draft) return showFileRecovery(content, draft, () => void navigate("files"));
          throw Error("此文件只能预览。");
        }
        editing = file;
        content.innerHTML = '<div class="desk-bar">' + button("dir", "返回文件列表", "back", path, "square") +
          "<strong>" + escape(file.name) + "</strong>" +
          '<input type="search" class="wb-find-input" data-desk-find placeholder="查找 / :行号 ↵" aria-label="文件内查找或跳行">' +
          button("render", "预览", "", "", "soft") +
          button("save", "保存", "", "", "primary") +
          '</div><div class="desk-editor-box"><pre class="wb-gutter" aria-hidden="true"></pre>' +
          '<div class="ce-stage"><pre class="ce-backdrop" aria-hidden="true"><code data-desk-hl></code></pre>' +
          '<textarea aria-label="文件内容" class="desk-editor ce-input" spellcheck="false" autocapitalize="off"></textarea></div></div>' +
          '<div class="wb-editor-status"><span data-desk-pos></span></div>';
        editor = mountFileEditor({
          root: content, scope:editorScope, workspace: workspace.id, file, note,
          write: data => valid() ? call("save", {...data,...guard}) : Promise.reject(Error("连接已切换，请重新打开工作台。")),
          read: () => valid() ? call("read", { path: file.path, ...guard }) : Promise.resolve(null),
          readImport:path => valid() ? call("read",{path,...guard}) : Promise.resolve(null),
          openDefinition:(path,line) => { if (valid()) openFile(path,line); },
          onState: model => {
            if (dirty && !model.dirty && valid()) checks?.saved();
            dirty = model.dirty; saving = model.saving;
          },
        });
        if (line) editor.goToLine(line);
        return;
      }
      if (action === "diff") {
        content.innerHTML = '<div class="desk-bar">' + button("tab", "返回变更", "back", "git", "square") +
          "<strong>" + escape(filePath) + "</strong>" +
          (["edit","shell"].includes(access.level)?button("edit","编辑文件","",filePath,"soft"):"")+"</div>";
        await mountProjectPages(content, data => call("diff",{path:filePath,...data}),valid,
          (view,page) => { view.innerHTML = diffHtml(page); });
        return;
      }
      const result = mode === "files" ? await call("list", { path }) : await call("changes");
      if (valid()) content.innerHTML = mode === "files" ? directory(result) : changes(result);
    } catch (e) {
      if (valid()) {
        const draft = canRecover && fileDrafts.recover(files.scope, workspace.id, filePath, e.status);
        if (draft) return showFileRecovery(content, draft, () => void navigate("files"));
        content.innerHTML = button("refresh", "重试", "retry", "", "soft") +
          (mode === "git" && !action ? taskChangesButton() : "") +
          (taskScope ? button("tab","返回变更","back","git","quiet") : "");
        note(e.message);
      }
    }
  }
  select.onchange = () => {
    const id = select.value;
    select.value = here;
    guard(() => { here = id; board = null; selecting = false; pickedFiles.clear(); lastDirResult = null; void navigate(mode); });
  };
  dialog.onkeydown = (e) => {
    if (editing && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void editor?.save();
    }
  };
  dialog.onclick = async (event) => {
    const b = /** @type {HTMLButtonElement | null} */ (/** @type {Element} */ (event.target).closest("[data-act]"));
    if (!b) return;
    const { act, key } = b.dataset;
    if (act === "expand") return expandTabs(!strip.classList.contains("expanded"));
    if (strip.classList.contains("expanded")) expandTabs(false);
    if (act === "save") return;
    if (act === "render") return openPreview(editing.name, () => ({ ...editing, content: editor.value() }));
    guard(async () => {
      try {
        if (act === "close") return close();
        if (act === "refresh") { board = null; return navigate(mode, path, taskScope ? "task-changes" : undefined); }
        if (act === "tab") return navigate(key);
        if (act === "task-changes") return navigate("git","","task-changes");
        if (act === "task-rewind") {
          if (!currentTask()) return note("会话或项目已变化，请刷新后核对。");
          const {id,revision} = taskScope;
          close();
          return actions.reviewBaseline(id,revision);
        }
        if (taskScope && (act === "diff" || act === "preview") && !currentTask())
          return note("会话或项目已变化，请刷新后核对。");
        if (act === "dir") return navigate("files", key);
        if (act === "toggle-select") {
          selecting = !selecting;
          if (!selecting) pickedFiles.clear();
          note();
          if (lastDirResult) content.innerHTML = directory(lastDirResult);
          return;
        }
        if (act === "pick-file") {
          if (pickedFiles.has(key)) pickedFiles.delete(key);
          else if (pickedFiles.size >= MAX_FILE_REFERENCES) return note(`每条消息最多引用 ${MAX_FILE_REFERENCES} 个项目文件。`);
          else pickedFiles.add(key);
          note();
          if (lastDirResult) content.innerHTML = directory(lastDirResult);
          return;
        }
        if (act === "clear-picks") {
          pickedFiles.clear();
          note();
          if (lastDirResult) content.innerHTML = directory(lastDirResult);
          return;
        }
        if (act === "quote-picks") {
          if (!pickedFiles.size) return;
          const tokens = formatFileReferences(pickedFiles, MAX_FILE_REFERENCES);
          if (!tokens.length) return;
          const ws = workspace;
          close();
          actions.previewDraft?.(ws, tokens.join(" "));
          return;
        }
        if (act === "page") return navigate("files",parent(key),act,key);
        if (act === "edit" || act === "diff") return navigate(act === "edit" ? "files" : "git", act === "edit" ? parent(key) : path, act, key);
        if (act === "preview") {
          const name = key.split("/").at(-1);
          return openPreview(name, () => call("read", { path: key }), desktop ? {
            onFallbackReveal: async () => {
              await rpc("file.reveal", { workspace_id: workspace.id, path: key });
              note("已在文件夹中定位：" + name);
              return true;
            },
          } : {
            onFallbackDownload: (chunkReq) => call("download", { path: key, ...chunkReq }),
          });
        }
        if (act === "shell") return await openTerminal(workspace, rpc, {
          onLocation: terminalLocation,
          onDraft: text => { if (current()) { close(); actions.previewDraft(workspace, text); } },
        });
        if (act === "live") {
          const project = workspace;
          const portKey=JSON.stringify([files.scope,project.id]);
          return await openLivePreview(project, {
            initialPort:preferredPorts.get(portKey) || 0,
            onPortChange:port=>{ if (port && current()) preferredPorts.set(portKey,port); },
            messages: state.detail?.workspace_id === project.id ? state.detail.events : [],
            onDraft: text => { if (current()) { close(); actions.previewDraft(project,text); } },
            onRecordCheck: actions.recordPreviewCheck && state.detail?.workspace_id === project.id &&
              state.detail?.team?.orchestration === "dag" && !["accepted","cancelled"].includes(state.detail.team.phase)
              ? payload => actions.recordPreviewCheck(payload) : undefined,
          });
        }
        if (act === "forget") {
          b.disabled=true;
          try {
            await rpc(b.dataset.device?"project.forgetDeviceFull":"harness.forgetFull",
              {workspace_id:workspace.id,provider:key,device_id:b.dataset.device});
            if(current()&&b.isConnected) { await navigate("devices");note("已撤销该 Agent 的 Full access 授权。");actions.invalidate?.(); }
          } finally {b.disabled=false;}
          return;
        }
        if (act === "grant-level" || act === "grant") {
          b.disabled = true;
          const level = act === "grant-level" ? b.dataset.level : b.parentElement.querySelector("select")?.value;
          if (!level) return;
          const answer = await call("grant", { device_id: key, level });
          if (current() && b.isConnected) {
            await navigate("devices");
            note(answer.cancelled ? "未更改权限。" : level === "none" ? "已切为仅对话与产物。" :
              answer.remembered ? "已记住「" + levels[level] + "」权限。" :
                "已授权「" + levels[level] + "」（本次运行有效）。");
          }
          return;
        }
        close();
        if (act === "open") await actions.open(key);
        else if (act === "choose") actions.choose();
        else actions.create(workspace, act === "team");
      } catch (e) { if (current()) note(e.message); else actions.notify(e.message); }
      finally { b.disabled = false; }
    });
  };
  await navigate(Object.hasOwn(modes, actions.tab) ? actions.tab : "sessions");
  if (actions.openTerminal && workspace && access?.level === "shell") {
    void openTerminal(workspace, rpc, {
      tab: actions.terminalTab || "",
      label: actions.terminalLabel || "",
      nodeWorkspaceId: actions.nodeWorkspaceId || "",
      onLocation:actions.nodeWorkspaceId?undefined:terminalLocation,
      onDraft: text => { if (current()) { close(); actions.previewDraft(workspace, text); } },
    });
  }
}
