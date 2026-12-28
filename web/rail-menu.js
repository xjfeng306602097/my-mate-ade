// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { agents, icon, mark } from "./icons.js";
import { busy, esc, railPin, workspaceMoveState } from "./views.js";

const glyphs = {
  branch: "M6 3v11m0 0a3 3 0 1 0 0 6 3 3 0 1 0 0-6Zm3 2q9 0 9-7m0 0a3 3 0 1 0 0-6 3 3 0 1 0 0 6Z",
  edit: "M4 16 16 4a2 2 0 0 1 3 0l1 1a2 2 0 0 1 0 3L8 20l-5 1ZM14 6l4 4",
  tag: "M3 3h9l9 9-9 9-9-9ZM8 7a1 1 0 1 0 0 2 1 1 0 1 0 0-2Z",
  select: "M3 3h18v18H3zM7 12l3 3 7-7",
  window: "M10 4H4v16h16v-6m-9-1L21 3m-7 0h7v7",
  unread: "M17 3a4 4 0 1 0 4 4A4 4 0 0 0 17 3ZM9 5H3v14h18v-5M3 8l9 6 2-1",
};
const symbol = key => key === "pin" ? railPin : glyphs[key] ?
  `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" fill="none" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${glyphs[key]}"/></svg>` : icon(key, 16);
const command = (op, title, glyph, disabled = false) =>
  `<button type="button" role="menuitem" data-rail-op="${op}" ${disabled ? "disabled" : ""}>${symbol(glyph)}${esc(title)}</button>`;
const separator = '<hr role="separator">';
const closeButton = '<button type="button" data-rail-op="close" class="square" aria-label="关闭">' + icon("close") + '</button>';
const cancel = '<button type="button" data-rail-op="close" class="quiet">取消</button>';
const status = '<div class="rm-alert" role="alert"></div>';
const archiveable = row => row.session_id && !row.archived && !busy(row) &&
  (!row.team_phase || ["cancelled", "accepted"].includes(row.team_phase)) && (!row.actions || row.actions.includes("archive"));
const matches = (row, q) => [row.title, row.project, row.model, agents[row.provider], ...(row.tags || [])]
  .join(" ").toLowerCase().includes(q.toLowerCase());

export function railCommands(row, desktop, hasFolder, wsNav = undefined) {
  const folder = command("folder", "在文件管理器中打开", "folder");
  if (!row.session_id) {
    const pinItem = command("ws-pin", row.pinned ? "取消置顶" : "置顶项目", "pin");
    const moveUp = command("ws-up", "上移", "arrowUp", wsNav ? !wsNav.canUp : false);
    const moveDown = command("ws-down", "下移", "arrowDown", wsNav ? !wsNav.canDown : false);
    return (
      pinItem +
      moveUp +
      moveDown +
      separator +
      command("settings", "打开项目设置", "settings") +
      (desktop ? command("window", "在新窗口中打开", "window") + folder + separator + command("remove", "移除项目", "trash") : "")
    );
  }
  const local = desktop && hasFolder;
  const canDelete = !busy(row) || Boolean(row.team_phase);
  return (local ? command("path", "复制路径", "copy") + command("branch", "复制分支名称", "branch") + separator : "") +
    command("rename", "重命名工作区", "edit") + command("read", row.unread ? "标记为已读" : "标记为未读", row.unread ? "check" : "unread") +
    command("pin", row.pinned ? "取消置顶" : "置顶", "pin") + command("tags", "标签", "tag") +
    (local ? folder : "") + separator +
    (row.archived ? command("restore", "恢复会话", "restore") :
      command("select", "选择", "select", !archiveable(row)) + command("archive", "归档", "archive", !archiveable(row))) +
    command("delete", "删除会话", "trash", !canDelete);
}

export function parseTags(value) {
  return [...new Set(value.split(/[,，、\n]/).map(t => t.trim()).filter(Boolean))];
}

function highlight(value, query) {
  const text = String(value ?? "");
  const at = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
  if (at < 0) return esc(text);
  const end = at + query.length;
  return esc(text.slice(0, at)) + "<mark>" + esc(text.slice(at, end)) + "</mark>" + esc(text.slice(end));
}
export function railResults(items, query = "", startIndex = 0) {
  return items.map((row, index) => {
    const idx = startIndex + index;
    const info = [row.project || "未分组", agents[row.provider], row.archived && "已归档", ...(row.tags || []).map(t => "#" + t)];
    return `<button type="button" id="rm-match-${idx}" role="option" aria-selected="${!idx}" tabindex="-1" data-match="${esc(row.session_id)}">
      ${mark(row.provider, 19)}<span><strong>${highlight(row.title, query)}</strong><small>${highlight(info.filter(Boolean).join(" · "), query)}</small>
      ${row.snippet ? `<span class="rm-snippet">${highlight(row.snippet, query)}</span>` : ""}</span>
      ${row.pinned ? railPin : ""}${row.unread ? '<b class="rail-unread" aria-label="未读"></b>' : ""}</button>`;
  }).join("");
}

export function paletteCommands(state, query = "", isDesktop = true) {
  const raw = String(query ?? "").trim();
  const cmdOnly = raw.startsWith(">");
  const term = (cmdOnly ? raw.slice(1) : raw).trim().toLowerCase();
  const hasWs = Boolean((state?.detail?.session_id ? state.detail.workspace_id : state?.detail?.workspace_id || state?.workspaceId));
  const catalog = [
    ...(hasWs ? [
      { id: "workbench", title: "分屏工作台（文件 / 变更 / 终端 / 预览）", sub: "并排查看与操作当前项目 · Ctrl+\\", glyph: "layers", words: "split workbench 分屏 工作台 并排" },
      { id: "workbench:terminal", title: "分屏打开项目终端（支持双终端并排）", sub: "无需离开会话直接运行服务或测试", glyph: "monitor", words: "terminal shell 终端 命令行 双终端" },
      { id: "workbench:live", title: "分屏打开运行预览与网页元素点选", sub: "点选页面元素生成选择器上下文发给 Agent", glyph: "monitor", words: "preview live inspect 预览 元素 点选 浏览器" },
      { id: "workbench:diff", title: "分屏查看 Git 变更与代码行批注", sub: "针对具体差异行一键发起修改", glyph: "dag", words: "diff git review 变更 差异 批注" },
    ] : []),
    { id: "new", title: "新建会话", sub: "开始一段新的 Agent 对话 · Ctrl+N", glyph: "plus", words: "new chat session 新建 会话" },
    { id: "new-team", title: "新建独立 DAG 工作流", sub: "多 Agent 并行拆解、审核与独立验收", glyph: "dag", words: "dag team workflow 工作流 编排 协作" },
    { id: "playbooks", title: "套用 DAG 协作蓝图", sub: "一键启用预设或项目多 Agent 协作模板", glyph: "dag", words: "playbook template 蓝图 模板" },
    { id: "adapters", title: "扩展 Agent / ACP 预设与连通诊断", sub: "接入 OpenCode、Copilot、Goose、Qwen、DeepSeek、Ollama", glyph: "robot", words: "acp adapter agent 扩展 预设 模型 opencode copilot ollama" },
    { id: "agents", title: "本机 Agent 状态、安装指引与额度", sub: "查看已安装 CLI、登录命令与 Token 统计", glyph: "monitor", words: "quota usage login install 额度 用量 登录 安装" },
    ...(isDesktop ? [{ id: "phone", title: "手机扫码远程连接", sub: "配对 Android 客户端或查看中继状态", glyph: "phone", words: "phone qr mobile 手机 扫码 远程 中继" }] : []),
    { id: "diagnose-perm", title: "统一权限诊断", sub: "排查项目读写、终端或 Full access 限制原因", glyph: "shield", words: "permission diagnose 权限 诊断" },
    { id: "settings", title: "打开设置", sub: "主题外观、快捷键、通知与默认模型 · Ctrl+,", glyph: "settings", words: "settings preferences 设置 主题" },
    ...((state?.workspaces || []).map(ws => ({
      id: "project:" + ws.id,
      title: "切换项目 · " + ws.name,
      sub: ws.path || "切换到该授权项目新建任务",
      glyph: "folder",
      words: ("project workspace 项目 切换 " + ws.name + " " + (ws.path || "")).toLowerCase(),
    }))),
  ];
  if (!term) return cmdOnly ? catalog.slice(0, 10) : catalog.slice(0, 4);
  const parts = term.split(/\s+/).filter(Boolean);
  return catalog.filter(item => {
    const hay = (item.title + " " + item.sub + " " + item.words).toLowerCase();
    return parts.every(p => hay.includes(p));
  }).slice(0, cmdOnly ? 16 : 6);
}

export function paletteCommandsMarkup(cmds, query = "") {
  const term = String(query ?? "").replace(/^>\s*/, "").trim();
  return cmds.map((cmd, idx) =>
    `<button type="button" id="rm-match-${idx}" role="option" aria-selected="${!idx}" tabindex="-1" data-cmd-action="${esc(cmd.id)}">` +
      `${icon(cmd.glyph, 18)}<span><strong>${highlight(cmd.title, term)}</strong><small>${highlight(cmd.sub, term)}</small></span>` +
      `<kbd class="rm-badge">命令</kbd></button>`
  ).join("");
}

export function createRailMenu({ get, rpc, notify, open, settings, remove, deleteSession = undefined, refresh, copy, desktop, runCommand, pinWorkspace, moveWorkspace }) {
  const box = document.createElement("dialog");
  box.id = "rail-menu";
  document.body.append(box);
  const find = query => box.querySelector(query);
  const matchesTarget = "[data-rail-session], [data-rail-workspace]";
  const current = id => get().rows.find(row => row.session_id === id);
  const workspace = id => get().workspaces?.find(p => p.id === id);
  let target, anchor, timer, serial = 0, locked = false, stopped = false, press, longPress = false;
  function close() {
    ++serial;
    clearTimeout(timer);
    clearTimeout(press?.timer);
    press = target = undefined;
    if (box.open) box.close();
    box.replaceChildren();
    box.onclick = box.onkeydown = null;
    anchor?.setAttribute("aria-expanded", "false");
    anchor = null;
    locked = false;
    stopped = true;
  }
  function back() {
    if (!box.open) return false;
    if (!locked) close();
    else if (box.dataset.view === "select") stopped = true;
    return true;
  }
  function show(view, label, html) {
    box.dataset.view = view;
    box.setAttribute("aria-label", label);
    box.style.removeProperty("left");
    box.style.removeProperty("top");
    box.innerHTML = html;
    box.onclick = event => {
      if (/** @type {Element} */ (event.target).closest('[data-rail-op="close"]')) return back();
      if (event.target !== box) return;
      const { left, right, top, bottom } = box.getBoundingClientRect();
      if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) back();
    };
    box.onkeydown = null;
    if (!box.open) box.showModal();
    box.scrollTop = 0;
    return ++serial;
  }
  box.oncancel = e => { e.preventDefault(); back(); };
  box.oncontextmenu = event => {
    if (box.dataset.view !== "menu") return;
    event.preventDefault();
    if (event.target === box && !longPress) back();
  };
  function sync() {
    if (!box.open) return;
    if (box.dataset.view === "menu" && target &&
      !(target.session_id ? current(target.session_id) : workspace(target.id))) close();
    if (box.dataset.view === "search" && !find("input").value.trim()) showRecent();
  }

  function menu(el, x, y) {
    if (box.open) return;
    const { railSession, railWorkspace } = el.dataset;
    target = railSession ? current(railSession) : workspace(railWorkspace);
    if (!target) return;
    const title = target.title || target.name;
    anchor = el.querySelector("[data-rail-more]");
    anchor?.setAttribute("aria-expanded", "true");
    const wsNav = target.session_id ? undefined : workspaceMoveState(get().workspaces, target.id);
    const rows = railCommands(target, desktop, !!workspace(target.workspace_id), wsNav);
    show("menu", title, `<header><strong>${esc(title)}</strong>${closeButton}</header><div role="menu" aria-label="${esc(title)}">${rows}</div>`);
    const rect = (anchor || el).getBoundingClientRect();
    const position = (axis, start, size, edge) => box.style.setProperty(axis, Math.max(8, Math.min(start, edge - size - 8)) + "px");
    position("left", x ?? rect.left, box.offsetWidth, document.documentElement.clientWidth);
    position("top", y ?? rect.bottom, box.offsetHeight, document.documentElement.clientHeight);
    const list = find('[role="menu"]');
    const buttons = [...list.querySelectorAll("button:enabled")];
    buttons[0]?.focus({ preventScroll: true });
    box.onkeydown = event => {
      const index = buttons.indexOf(document.activeElement);
      const next = { Home: 0, End: buttons.length - 1, ArrowDown: index + 1, ArrowUp: index - 1 }[event.key];
      if (typeof next !== "number") return;
      event.preventDefault();
      buttons[(next + buttons.length) % buttons.length].focus();
    };
    list.onclick = event => {
      const button = event.target.closest("[data-rail-op]");
      if (button && !button.disabled) void choose(button.dataset.railOp, target).catch(error => notify(error.message));
    };
  }
  function eligible(event) {
    if (event.target.closest('[data-do="delete-session"],[data-do="new-project"]')) return null;
    return event.target.closest(matchesTarget);
  }
  document.addEventListener("contextmenu", event => {
    const row = eligible(event);
    if (!row) return;
    event.preventDefault();
    if (press) longPress = true;
    menu(row, event.clientX || undefined, event.clientY || undefined);
  });
  // Some WebViews emit a normal click when the finger lifts after a long
  // press. It must not open the row or activate the action below the finger.
  document.addEventListener("click", event => {
    if (!longPress || !event.detail) return;
    longPress = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  document.addEventListener("click", event => {
    const more = /** @type {Element} */ (event.target).closest("[data-rail-more]");
    if (!more) return;
    event.preventDefault();
    menu(more.closest(matchesTarget));
  });
  document.addEventListener("keydown", event => {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
    const row = eligible(event);
    if (row) { event.preventDefault(); menu(row); }
  });
  function release() { clearTimeout(press?.timer); press = undefined; }
  document.addEventListener("pointerdown", event => {
    release();
    longPress = false;
    if (event.pointerType !== "touch" || !event.isPrimary) return;
    const row = eligible(event);
    if (!row) return;
    press = { x: event.clientX, y: event.clientY, timer: setTimeout(() => {
      if (row.isConnected) {
        longPress = true;
        menu(row, event.clientX, event.clientY);
      }
    }, 520) };
  });
  document.addEventListener("pointermove", event => {
    if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) release();
  }, { passive: true });
  for (const event of ["pointerup", "pointercancel"]) document.addEventListener(event, release);
  window.addEventListener("resize", () => {
    if (box.open && box.dataset.view === "menu" && !matchMedia("(max-width: 820px), (pointer: coarse)").matches) close();
  });

  function send(row, action, fields) {
    return rpc("session.command", { id: row.session_id, revision: row.revision, request_id: crypto.randomUUID(),
      tail_turns: 1, action, ...fields });
  }
  async function choose(op, row) {
    if (op === "tags" || op === "rename") return edit(row, op);
    if (op === "select") return select(row);
    close();
    if (op === "ws-pin" && pinWorkspace) return pinWorkspace(row.id, !row.pinned);
    if (op === "ws-up" && moveWorkspace) return moveWorkspace(row.id, "up");
    if (op === "ws-down" && moveWorkspace) return moveWorkspace(row.id, "down");
    if (op === "settings") return settings(row.id);
    if (op === "remove") return remove(row.id);
    if (op === "delete" && deleteSession && row.session_id) return deleteSession(row.session_id);
    if (["window", "path", "branch", "folder"].includes(op)) {
      const workspace_id = row.workspace_id || row.id;
      if (!desktop || !workspace(workspace_id)) throw Error("当前项目不可用。");
      const { value } = await rpc("workspace.open", { workspace_id, target: op });
      if (op === "path" || op === "branch") {
        if (!value) throw Error(op === "branch" ? "没有可复制的 Git 分支名称。" : "未找到项目路径。");
        await copy(value);
        notify(op === "path" ? "已复制路径" : "已复制分支名称");
      }
      return;
    }
    const fields = op === "pin" ? { pinned: !row.pinned } : op === "read" ? { unread: !row.unread } : undefined;
    try {
      await send(row, fields ? "organize" : op, fields);
      if (!fields) notify(op === "restore" ? "会话已恢复" : "会话已归档");
    } finally { await refresh(); }
  }

  function edit(row, op) {
    const tags = op === "tags", title = tags ? "会话标签" : "重命名工作区";
    const value = tags ? (row.tags || []).join("，") : row.title;
    const choices = tags ? [...new Set(get().rows.flatMap(t => t.tags || []))].slice(0, 24) : [];
    const ticket = show("edit", title, `<header><h2>${title}</h2>${closeButton}</header>
      <form><label>${tags ? "用逗号分隔，最多 8 个标签，每个不超过 24 字" : "会话标题"}
      <input class="field" autocomplete="off" value="${esc(value)}" ${tags ? "" : 'required maxlength="100"'}></label>
      ${tags ? '<div class="rm-tags"></div>' : '<small>只更改会话标题，项目文件夹名称保持不变。</small>'}
      ${status}<footer>${cancel}<button type="submit" class="primary">保存</button></footer></form>`);
    const input = find("input");
    const suggest = find(".rm-tags");
    function update() {
      const labels = parseTags(input.value);
      const error = tags ? (labels.length > 8 || labels.some(t => t.length > 24) ? "最多 8 个标签，每个不超过 24 字。" : "") :
        (!input.value.trim() || input.value.trim().length > 100 ? "会话标题应为 1 到 100 字。" : "");
      find(".rm-alert").textContent = error;
      find('[type="submit"]').disabled = !!error || locked;
      if (suggest) suggest.innerHTML = choices.map(tag => `<button type="button" data-tag="${esc(tag)}" aria-pressed="${labels.includes(tag)}">${esc(tag)}</button>`).join("");
      return !error;
    }
    if (suggest) suggest.onclick = e => {
      const tag = e.target.closest("[data-tag]")?.dataset.tag;
      if (!tag || locked) return;
      const labels = new Set(parseTags(input.value));
      if (!labels.delete(tag)) labels.add(tag);
      input.value = [...labels].join("，");
      update();
    };
    input.oninput = update;
    update();
    input.focus();
    if (!tags) input.select();
    find("form").onsubmit = async e => {
      e.preventDefault();
      if (locked || !update()) return;
      locked = true;
      input.readOnly = true;
      find('[type="submit"]').disabled = true;
      try {
        await send(row, "organize", tags ? { tags: parseTags(input.value) } : { title: input.value.trim() });
        if (ticket === serial) close();
      } catch (error) {
        if (ticket === serial) {
          locked = false;
          input.readOnly = false;
          find('[type="submit"]').disabled = false;
          find(".rm-alert").textContent = error.message;
        }
      }
      try { await refresh(); } catch (error) { notify(error.message); }
    };
  }


  function select(row) {
    const rows = get().rows.filter(archiveable);
    const ticket = show("select", "选择会话", `<header><h2>选择会话</h2>${closeButton}</header>
      <div class="rm-query">${icon("search",17)}<input type="search" aria-label="筛选可归档会话" placeholder="筛选可归档的会话"></div>
      <label class="rm-all"><input type="checkbox">全选筛选结果</label>
      <div class="rm-list">${rows.map(t => `<label><input type="checkbox" value="${esc(t.session_id)}" ${t.session_id === row.session_id ? "checked" : ""}>
        ${mark(t.provider,17)}<span><strong>${esc(t.title)}</strong><small>${esc(t.project || "未分组")}</small></span></label>`).join("")}</div>
      ${status}<footer>${cancel}<button type="button" class="primary" data-rail-op="archive"></button></footer>`);
    const area = find(".rm-list"), all = find(".rm-all input"), filter = find("input[type=search]");
    const boxes = [...area.querySelectorAll("input")], submit = find(".primary");
    function count() {
      const visible = boxes.filter(el => el.isConnected && !el.parentElement.hidden);
      const checked = visible.filter(el => el.checked).length;
      all.checked = visible.length > 0 && visible.length === checked;
      all.indeterminate = !!checked && !all.checked;
      all.disabled = !visible.length;
      const total = boxes.filter(el => el.checked).length;
      submit.textContent = `归档所选会话（${total}）`;
      submit.disabled = !total;
    }
    area.onchange = count;
    all.onchange = () => {
      for (const el of boxes) if (el.isConnected && !el.parentElement.hidden) el.checked = all.checked;
      count();
    };
    filter.oninput = () => {
      boxes.forEach((el, i) => { el.parentElement.hidden = !matches(rows[i], filter.value.trim()); });
      count();
    };
    count();
    area.querySelector(":checked")?.scrollIntoView({ block: "nearest" });
    submit.onclick = async () => {
      if (locked) return;
      const pending = boxes.flatMap((el, i) => el.checked ? [{ el, row: rows[i] }] : []);
      if (!pending.length) return;
      locked = true;
      stopped = false;
      submit.disabled = all.disabled = filter.disabled = area.inert = true;
      const cancelAction = find("footer .quiet");
      cancelAction.textContent = "停止";
      let done = 0, error = "";
      // Use each revision as it was shown when the selection was made.
      // Don't silently apply a bulk action to a newer, changed conversation.
      for (const [i, entry] of pending.entries()) {
        if (serial !== ticket || stopped || get().offline) break;
        submit.textContent = `正在归档 ${i + 1} / ${pending.length}`;
        try {
          await send(entry.row, "archive");
          done++;
          entry.el.checked = false;
          entry.el.parentElement.remove();
        } catch (e) {
          error = e.message;
          if (get().offline) break;
        }
      }
      if (ticket === serial) {
        const remaining = pending.length - done;
        if (done === pending.length) {
          close();
          notify(`已归档 ${done} 条会话`);
        } else {
          locked = false;
          filter.disabled = area.inert = false;
          cancelAction.textContent = "关闭";
          find(".rm-alert").textContent = `已归档 ${done} 条，还有 ${remaining} 条未归档。${error || (get().offline ? "电脑已离线。" : "")}`;
          count();
        }
      }
      try { await refresh(); } catch (error) { notify(error.message); }
    };
  }

  function results(items, query, hint, cmds = []) {
    const list = find(".rm-list");
    list.innerHTML = paletteCommandsMarkup(cmds, query) + railResults(items, query, cmds.length);
    list.scrollTop = 0;
    const input = find("input");
    const label = find(".rm-hint");
    const total = cmds.length + items.length;
    label.textContent = hint || (total ? (cmds.length && items.length ? `${cmds.length} 项快捷操作 · ${items.length} 条会话` : cmds.length ? `${cmds.length} 项快捷操作（输入 > 仅筛命令）` : `找到 ${items.length} 条会话`) : "没有匹配的命令或会话");
    if (total) input.setAttribute("aria-activedescendant", "rm-match-0");
    else input.removeAttribute("aria-activedescendant");
  }
  function showRecent() {
    const s = get();
    const rows = s.rows.filter(r => r.session_id && !r.archived).slice(0, 20);
    const cmds = runCommand ? paletteCommands(s, "", desktop) : [];
    const key = JSON.stringify([cmds.map(c => c.id), rows.map(r => [r.session_id, r.revision])]);
    if (find(".rm-list").dataset.recent === key) return;
    find(".rm-list").dataset.recent = key;
    results(rows, "", rows.length ? "快捷操作与最近会话（输入 > 可搜索全部命令与项目）" : "输入关键词搜索会话，或输入 > 执行快捷命令", cmds);
  }
  function search() {
    if (locked) return;
    close();
    show("search", "搜索与快捷命令", `<header class="rm-query">${icon("search",19)}
      <input type="search" role="combobox" aria-label="搜索会话或命令" aria-controls="rm-results" aria-autocomplete="list"
        aria-expanded="true" maxlength="200" autocomplete="off" placeholder="搜索会话、项目，或输入 > 执行快捷命令…">${closeButton}</header>
      <div class="rm-hint" role="status"></div><div class="rm-list" id="rm-results" role="listbox" aria-label="搜索结果"></div>`);
    const input = find("input"), list = find(".rm-list");
    input.focus();
    showRecent();
    function submit() {
      const query = input.value.trim(), ticket = ++serial;
      clearTimeout(timer);
      if (!query) return showRecent();
      delete list.dataset.recent;
      const s = get();
      const cmds = runCommand ? paletteCommands(s, query, desktop) : [];
      if (query.startsWith(">")) return results([], query, "", cmds);
      if (s.offline) return results(s.rows.filter(r => r.session_id && matches(r, query)), query, "离线时仅搜索已加载的会话与本地命令", cmds);
      results([], query, "正在搜索…", cmds);
      timer = setTimeout(async () => {
        try {
          const { items, truncated } = await rpc("session.search", { query });
          if (ticket === serial) results(items, query, truncated ? `仅显示前 ${items.length} 条会话，请输入更具体的关键词` : "", cmds);
        } catch (error) {
          if (ticket === serial) results([], query, error.message, cmds);
        }
      }, 180);
    }
    input.oninput = event => { if (!event.isComposing) submit(); };
    input.oncompositionend = submit;
    function activate(row) {
      if (!row || row.getAttribute("aria-selected") === "true") return;
      find('[aria-selected=true]')?.setAttribute("aria-selected", "false");
      row.setAttribute("aria-selected", "true");
      input.setAttribute("aria-activedescendant", row.id);
      row.scrollIntoView({ block: "nearest" });
    }
    function enter(row) {
      if (!row) return;
      const cmdId = row.dataset.cmdAction;
      const matchId = row.dataset.match;
      close();
      if (cmdId && runCommand) {
        Promise.resolve(runCommand(cmdId)).catch(error => notify(error.message));
        return;
      }
      if (matchId) Promise.resolve(open(matchId)).catch(error => notify(error.message));
    }
    list.onclick = e => enter(e.target.closest("[data-match],[data-cmd-action]"));
    list.onpointermove = e => {
      if (e.pointerType === "mouse") activate(e.target.closest("[data-match],[data-cmd-action]"));
    };
    input.onkeydown = e => {
      if (e.isComposing || !["ArrowDown", "ArrowUp", "Enter"].includes(e.key)) return;
      e.preventDefault();
      const active = find('[aria-selected=true]');
      if (e.key === "Enter") return enter(active);
      activate(e.key === "ArrowDown" ? active?.nextElementSibling || list.firstElementChild :
        active?.previousElementSibling || list.lastElementChild);
    };
  }
  return { search, back, sync, close };
}

