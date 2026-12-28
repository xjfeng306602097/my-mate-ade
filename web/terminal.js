// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { icon } from "./icons.js";

// Serialize input across slow links. Never retry an ambiguous write, since
// replaying even one Enter could execute a command twice.
export function terminalInput(send, failed) {
  let buffer = "", sending = false, stopped = false;
  function flush() {
    if (sending || stopped || !buffer) return;
    const data = buffer;
    buffer = "";
    sending = true;
    send(data).then(() => {
      setTimeout(() => {
        sending = false;
        flush();
      }, 70);
    }, (error) => {
      stopped = true;
      buffer = "";
      failed(error);
    });
  }
  return {
    push(data) {
      if (stopped || data.length + buffer.length > 8192) return false;
      buffer += data;
      flush();
      return true;
    },
    stop() { stopped = true; buffer = ""; },
  };
}

/**
 * Extracts the last N non-empty visible lines from an xterm Terminal buffer
 * so users can send recent build/test errors directly to an Agent for fixing.
 */
export function extractTerminalExcerpt(term, maxLines = 36) {
  const buf = term?.buffer?.active;
  if (!buf) return "";
  const lines = [];
  for (let i = Math.max(0, buf.length - 120); i < buf.length; i++) {
    const line = buf.getLine(i)?.translateToString(true) ?? "";
    lines.push(line);
  }
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.slice(-maxLines).join("\n").trim();
}

// Never restore a dead terminal or let both panes resize the same shell.
export function terminalPlacement(tabs, saved = []) {
  const live = [...new Set(tabs.filter(t => t.alive && typeof t.tab === "string" && /^[a-z0-9_-]{0,32}$/i.test(t.tab)).map(t=>t.tab))];
  const first = live.includes(saved?.[0]) ? saved[0] : live.includes("") ? "" : live[0] ?? "";
  const other = live.filter(tab=>tab!==first);
  const second = other.includes(saved?.[1]) ? saved[1] : other.includes("t2") ? "t2" : other[0] ?? (first==="t2" ? "" : "t2");
  return [first,second];
}

let active;
export function closeTerminal() {
  if (!active) return false;
  active();
  return true;
}

export async function openTerminal(workspace, rpc, options = {}) {
  const mount = options.mount instanceof HTMLElement ? options.mount : null;
  const docked = Boolean(mount);
  if (!docked) closeTerminal();
  let activeTab = typeof options.tab === "string" ? options.tab : "";
  let activeLabel = typeof options.label === "string" ? options.label : "";
  const nodeWorkspaceId = typeof options.nodeWorkspaceId === "string" ? options.nodeWorkspaceId.trim() : "";
  let pendingPrefill = typeof options.prefillCommand === "string" ? options.prefillCommand.trim() : "";
  const prefillNote = typeof options.prefillNote === "string" ? options.prefillNote : "";
  const nextOptions = { ...options, existingId: undefined, prefillCommand: "", prefillNote: "" };
  const slot = options.slot;
  if (slot) { slot.close = close; slot.tab = activeTab; slot.refresh = renderTabs; }
  const onDraft = typeof options.onDraft === "function" ? options.onDraft : null;
  const dialog = /** @type {HTMLDialogElement | HTMLElement} */ (document.createElement(docked ? "section" : "dialog"));
  if (!docked) dialog.id = "terminal-dialog";
  dialog.className = docked ? "term-surface term-docked" : "term-surface";
  dialog.setAttribute("aria-label", "终端 · " + workspace.name);
  dialog.innerHTML =
    '<div class="term-head"><div class="term-info"><strong class="term-title"></strong>' +
    '<span role="status">连接终端…</span></div>' +
    (options.onLocation ? '<button type="button" class="term-location" title="从最近输出中定位文件行">定位报错</button>' : "") +
    (onDraft ? '<button type="button" class="term-send-agent" title="提取最近终端输出发送给 Agent 排查修复">发给 Agent 修复</button>' : "") +
    '<button type="button" class="term-stop" disabled>' + icon("stop", 16) + '结束</button>' +
    '<button type="button" class="term-reopen" hidden>重新打开</button>' +
    (docked ? "" : '<button type="button" class="term-close" title="收起并在后台继续运行">收起</button>') + '</div>' +
    '<div class="term-tabs" role="tablist" aria-label="终端标签"></div>' +
    '<form class="term-rename" hidden><input type="text" aria-label="终端名称" maxlength="48" autocomplete="off" required>' +
    '<button type="submit">确认</button><button type="button">取消</button></form>' +
    '<div class="term-confirm" hidden><span>结束会中断所有设备上的当前终端。</span>' +
    '<button type="button">取消</button><button type="button" class="term-end">确认结束</button></div>' +
    '<div class="term-note" role="alert" hidden></div>' +
    '<div class="term-stage"><div class="term-host"></div></div>' +
    '<div class="term-keys" role="group" aria-label="终端快捷键"></div>' +
    '<form class="term-line" hidden><input type="text" placeholder="输入命令，按回车执行" aria-label="输入一行命令" ' +
    'autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="send">' +
    '<button type="submit">执行</button></form>';
  const el = (selector) => /** @type {any} */ (dialog.querySelector(selector));
  const host = el(".term-host"), status = el("[role=status]"), notice = el(".term-note"), tabsBar = el(".term-tabs");
  const stop = el(".term-stop"), reopen = el(".term-reopen"), confirm = el(".term-confirm");
  const keys = el(".term-keys"), line = el(".term-line"), command = el(".term-line input");
  const title = el(".term-title");
  function setLabel(value) {
    activeLabel = value;
    title.textContent = docked ? (activeLabel || (activeTab ? "终端 " + activeTab : "主终端")) :
      "终端 · " + workspace.name + (activeLabel ? " · " + activeLabel : "");
  }
  setLabel(activeLabel);

  let term, fit, observer, input, id, offset = 0, timer, resizeTimer, ready = false;
  let finished = false, stopping = false, closed = false, failures = 0, remoteSize, replay = true;
  const current = () => !closed && (docked ? dialog.isConnected : active === close && /** @type {HTMLDialogElement} */ (dialog).open) && !finished;
  const call = (verb, fields = {}) => rpc("terminal." + verb, {
    workspace_id: workspace.id,
    ...(nodeWorkspaceId ? { node_workspace_id: nodeWorkspaceId } : {}),
    ...(activeTab ? { tab: activeTab } : {}),
    ...(id && verb !== "list" && verb !== "open" ? { id } : {}),
    ...fields,
  });

  async function renderTabs() {
    if (!tabsBar) return;
    let tabs = [], limit = 4;
    try {
      const res = await rpc("terminal.list", {
        workspace_id: workspace.id,
        ...(nodeWorkspaceId ? { node_workspace_id: nodeWorkspaceId } : {}),
      });
      tabs = Array.isArray(res?.tabs) ? res.tabs : [];
      // Older hosts omit the limit and enforce 4.
      if (Number.isInteger(res?.limit) && res.limit >= 1 && res.limit <= 12) limit = res.limit;
    } catch {
      tabs = [];
    }
    if (closed) return;
    if (!tabs.some(t => (t.tab || "") === activeTab)) {
      tabs.push({ tab: activeTab, label: activeLabel || (activeTab ? "终端 " + activeTab : "主终端"), alive: !finished });
    }
    tabsBar.innerHTML = "";
    const rename = document.createElement("button");
    rename.type = "button";
    rename.className = "term-rename-toggle";
    rename.textContent = "重命名";
    rename.disabled = !current() || !id;
    rename.onclick = () => {
      if (!current()) return;
      const form = el(".term-rename"), field = el(".term-rename input");
      form.hidden = false;
      field.value = activeLabel;
      field.select();
    };
    tabsBar.append(rename);
    for (const item of tabs) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "term-tab";
      btn.setAttribute("role", "tab");
      if (slot?.drag && item.alive && item.id) {
        btn.draggable = true;
        btn.title = "拖至另一栏交换或移动终端";
        btn.ondragstart = event => {
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("application/x-ade-terminal","tab");
          slot.drag(item);
        };
        btn.ondragend = () => slot.drag(null);
      }
      btn.setAttribute("aria-selected", String((item.tab || "") === activeTab));
      const dot = document.createElement("span");
      dot.className = "term-tab-dot" + (item.alive ? " live" : "");
      btn.append(dot, document.createTextNode(item.label || (item.tab ? "终端 " + item.tab : "主终端")));
      btn.onclick = () => {
        if ((item.tab || "") === activeTab) return;
        const nextTab = item.tab || "", nextLabel = item.label || "";
        if (slot?.other?.tab === nextTab) return note("该终端已在另一栏打开。");
        if (docked) {
          close();
          void openTerminal(workspace, rpc, { ...nextOptions, tab: nextTab, label: nextLabel });
        } else {
          void openTerminal(workspace, rpc, { ...nextOptions, tab: nextTab, label: nextLabel });
        }
      };
      tabsBar.append(btn);
    }
    if (tabs.length < limit) {
      const add = document.createElement("button");
      add.type = "button";
      add.className = "term-add-tab";
      add.textContent = "+ 新建终端";
      add.onclick = () => {
        const used = new Set(tabs.map(t => t.tab || ""));
        if (slot?.other) used.add(slot.other.tab);
        let next = "t2";
        for (let i = 2; i <= 13; i++) {
          if (!used.has("t" + i)) { next = "t" + i; break; }
        }
        if (docked) close();
        void openTerminal(workspace, rpc, { ...nextOptions, tab: next, label: "终端 " + next.slice(1) });
      };
      tabsBar.append(add);
    }
  }

  function close() {
    if (closed) return;
    if (!docked && active !== close) return;
    closed = true;
    if (!docked) active = undefined;
    if (slot?.close === close) { slot.close = undefined; slot.tab = undefined; slot.refresh = undefined; }
    input?.stop();
    clearTimeout(timer);
    clearTimeout(resizeTimer);
    observer?.disconnect();
    window.visualViewport?.removeEventListener("resize", viewport);
    term?.dispose();
    if (!docked && "close" in dialog && dialog.open) dialog.close();
    dialog.remove();
  }
  function viewport() {
    if (window.visualViewport)
      dialog.style.setProperty("--term-height", Math.floor(window.visualViewport.height) + "px");
  }
  function note(message) {
    notice.hidden = !message;
    notice.textContent = message;
  }
  function enable(enabled) {
    ready = enabled;
    if (term) term.options.disableStdin = !enabled;
    stop.disabled = !enabled;
    for (const control of /** @type {NodeListOf<HTMLButtonElement | HTMLInputElement>} */ (dialog.querySelectorAll(".term-keys button, .term-line button, .term-line input")))
      control.disabled = !enabled;
    status.classList.toggle("live", enabled);
  }
  function finish(text, error) {
    if (!current()) return;
    finished = true;
    input?.stop();
    enable(false);
    status.textContent = text;
    confirm.hidden = stop.hidden = true;
    reopen.hidden = false;
    if (error) note(error.message || "连接中断，请重新打开终端。");
  }
  function type(data) {
    if (!ready || !current()) return false;
    if (!input.push(data)) {
      note("输入过长，未发送。请分段输入，每次最多 8192 个字符。");
      return false;
    }
    note("");
    return true;
  }
  function size() {
    const dims = fit.proposeDimensions();
    return {
      cols: Math.max(20, Math.min(320, dims?.cols || 80)),
      rows: Math.max(4, Math.min(150, dims?.rows || 24)),
    };
  }
  function fitHere() {
    if (!current() || !ready || document.hidden) return;
    const dims = size();
    term.resize(dims.cols, dims.rows);
    if (remoteSize?.cols === dims.cols && remoteSize?.rows === dims.rows) return;
    remoteSize = dims;
    call("resize", dims).catch((e) => finish("调整终端尺寸失败", e));
  }
  function changeSize() {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(fitHere, 150);
  }
  async function display(frame) {
    if (!current() || stopping) return;
    if (frame.label && frame.label !== activeLabel) { setLabel(frame.label); void renderTabs(); }
    remoteSize = { cols: frame.cols, rows: frame.rows };
    if (frame.truncated) {
      replay = true;
      enable(false);
      term.reset();
      note("较早的终端输出已清除，正在显示最近的记录。");
    }
    // Ignore protocol replies generated by replaying an existing terminal.
    if (frame.data) await new Promise((done) => term.write(frame.data, done));
    if (!current() || stopping) return;
    offset = frame.offset;
    if (frame.more) return;
    if (frame.exitCode !== null)
      return finish(frame.exitCode === -1 ? "终端已结束" : "终端已退出 · 退出码 " + frame.exitCode);
    if (!ready) {
      enable(true);
      fitHere();
      if (pendingPrefill) {
        const cmd = pendingPrefill;
        pendingPrefill = "";
        line.hidden = false;
        toggle.setAttribute("aria-expanded", "true");
        command.value = cmd;
        note(prefillNote || "已填入命令，请核对后按回车或点击「执行」。");
        command.focus();
        command.select();
      } else if (replay && !matchMedia("(pointer: coarse)").matches) {
        term.focus();
      }
      replay = false;
    }
    status.textContent = frame.shell + " · " + frame.cols + " × " + frame.rows + " · 运行中";
  }
  async function read() {
    if (!current() || stopping) return;
    if (document.hidden) {
      timer = setTimeout(read, 700);
      return;
    }
    try {
      const frame = await call("read", { offset, wait: true });
      await display(frame);
      failures = 0;
      if (current() && !stopping) timer = setTimeout(read, 75);
    } catch (error) {
      if (!current()) return;
      if (++failures > 5 || !/连接|超时|网络/.test(error.message)) return finish("连接已断开", error);
      enable(false);
      status.textContent = "正在重新连接…";
      timer = setTimeout(read, Math.min(5000, failures * 900));
    }
  }

  const renameForm = el(".term-rename");
  el('.term-rename button[type="button"]').onclick = () => { renameForm.hidden = true; term?.focus(); };
  renameForm.onsubmit = async event => {
    event.preventDefault();
    const submit = el('.term-rename button[type="submit"]');
    if (!current() || submit.disabled) return;
    submit.disabled = true;
    try {
      const result = await call("rename", { label: el(".term-rename input").value });
      if (!current()) return;
      setLabel(result.label);
      renameForm.hidden = true;
      void renderTabs();
      term.focus();
    } catch (error) {
      if (current()) note(error.message || "重命名结果待确认，请核对终端名称。");
    } finally {
      submit.disabled = false;
    }
  };
  if (el(".term-close")) el(".term-close").onclick = close;
  const locate = el(".term-location");
  if (locate && options.onLocation) locate.onclick = () => {
    if (current() && !options.onLocation(extractTerminalExcerpt(term,60))) note("最近输出中没有可定位的项目文件和行号。");
  };
  const sendBtn = el(".term-send-agent");
  if (sendBtn && onDraft) {
    sendBtn.onclick = () => {
      const excerpt = extractTerminalExcerpt(term, 36);
      if (!excerpt) return note("终端暂无输出可发送。");
      const text = "以下是项目「" + workspace.name + "」终端（" + (activeLabel || (activeTab ? "终端 " + activeTab : "主终端")) +
        "）最近输出，请帮我分析原因并修复：\n\n```\n" + excerpt.slice(-3600) + "\n```";
      if (!docked) close();
      onDraft(text);
      if (docked) note("已填入左侧会话输入框。");
    };
  }
  reopen.onclick = () => {
    if (docked) close();
    void openTerminal(workspace, rpc, { ...nextOptions, tab: activeTab, label: activeLabel });
  };
  stop.onclick = () => { confirm.hidden = false; el(".term-confirm button").focus(); };
  el(".term-confirm button").onclick = () => { confirm.hidden = true; term.focus(); };
  el(".term-end").onclick = async () => {
    if (!ready) return;
    stopping = true;
    confirm.hidden = true;
    input.stop();
    enable(false);
    try {
      await call("stop");
      finish("终端已结束");
    } catch (e) {
      finish("未能确认终端状态", e);
    }
  };
  if (!docked) {
    /** @type {HTMLDialogElement} */ (dialog).oncancel = (e) => { e.preventDefault(); close(); };
    /** @type {HTMLDialogElement} */ (dialog).onclose = close;
  }
  // Keep app-wide shortcuts such as Ctrl+K inside the terminal.
  dialog.onkeydown = (e) => e.stopPropagation();
  for (const [label, data] of [
    ["Ctrl+C", "\x03"], ["Tab", "\t"], ["Esc", "\x1b"], ["↑", "\x1b[A"], ["↓", "\x1b[B"],
    ["←", "\x1b[D"], ["→", "\x1b[C"], ["Enter", "\r"], ["Ctrl+D", "\x04"], ["Ctrl+L", "\x0c"],
  ]) {
    const button = document.createElement("button");
    button.textContent = label;
    button.onpointerdown = (e) => e.preventDefault();
    button.onclick = () => { if (type(data) && line.hidden) term.focus(); };
    keys.append(button);
  }
  const toggle = document.createElement("button");
  toggle.textContent = "输入框";
  toggle.setAttribute("aria-expanded", "false");
  toggle.onclick = () => {
    line.hidden = !line.hidden;
    toggle.setAttribute("aria-expanded", String(!line.hidden));
    if (line.hidden) term.focus();
    else command.focus();
  };
  keys.prepend(toggle);
  line.onsubmit = (e) => {
    e.preventDefault();
    if (type(command.value + "\r")) command.value = "";
    command.focus();
  };

  enable(false);
  if (docked) {
    mount.append(dialog);
  } else {
    active = close;
    document.body.append(dialog);
    viewport();
    window.visualViewport?.addEventListener("resize", viewport);
    /** @type {HTMLDialogElement} */ (dialog).showModal();
  }
  try {
    const [{ Terminal }, { FitAddon }] = await Promise.all([
      import("./vendor/xterm.js"), import("./vendor/addon-fit.js"),
    ]);
    if (!current()) return;
    term = new Terminal({
      disableStdin: true, cursorBlink: true, scrollback: 4000, fontSize: matchMedia("(max-width:680px)").matches ? 12 : 14,
      lineHeight: 1.15, fontFamily: 'Consolas, "Cascadia Mono", "SFMono-Regular", monospace',
      theme: { background: "#171923", foreground: "#e8ebf4", cursor: "#c8c2ff", selectionBackground: "#45416a" },
      linkHandler: { activate() {} },
    });
    fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    const dims = size();
    term.resize(dims.cols, dims.rows);
    const frame = await call("open", { ...dims, ...(options.existingId ? {id:options.existingId} : {}), ...(activeLabel ? { label: activeLabel } : {}) });
    if (!current()) return;
    id = frame.id;
    if (frame.label) setLabel(frame.label);
    slot?.remember?.(activeTab);
    void renderTabs();
    input = terminalInput((data) => call("write", { data }), (error) => finish("输入未确认，请核对后再继续", error));
    term.onData(type);
    term.attachCustomKeyEventHandler((event) => {
      const key = event.key.toLowerCase();
      if (event.ctrlKey || event.metaKey) {
        if (key === "c" && term.hasSelection()) return false;
        if (key === "v") return false;
      }
      return true;
    });
    observer = new ResizeObserver(changeSize);
    observer.observe(host);
    host.addEventListener("pointerdown", changeSize);
    await display(frame);
    void read();
  } catch (e) {
    finish("无法打开终端", e);
  }
  return close;
}
