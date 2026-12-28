// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { taskLimit } from "./limits.js";
import { agents, icon } from "./icons.js";
import { esc, busy, modelTarget, workspaceSelection, splitUserAttachmentDisplay } from "./views.js";
import { isSteer, steerText } from "./tool-view.js";
import { eventIndex } from "./history.js";

const levels = ["low","medium","high","xhigh","max","ultra"];
function variant(id) {
  const match = /^(.*?)[-_](low|medium|high|xhigh|extra[-_]?high|max|ultra)$/i.exec(id);
  if (!match) return;
  const level = match[2].toLowerCase().replace(/extra[-_]?high/, "xhigh");
  return { base: match[1], level };
}
// Some ACP catalogs publish a separate native ID per effort. Do not invent
// a level or send a shortened ID to the CLI.
export function modelVariants(provider, model, models) {
  if (provider !== "antigravity" || !model) return [];
  const current = variant(model);
  if (!current) return [];
  const rows = [];
  for (const row of models || []) {
    const part = variant(row.id);
    if (part?.base !== current.base) continue;
    rows.push({ id: row.id, name: part.level, description: row.id, base: part.base, level:part.level });
  }
  if (rows.length < 2 || !rows.some(row => row.id === model)) return [];
  return rows.sort((a,b) => levels.indexOf(a.level) - levels.indexOf(b.level));
}
export function modelFamilies(groups, selected) {
  return groups.map(group => {
    if (group.provider !== "antigravity") return group;
    const shown = new Set(), models = [];
    for (const row of group.models) {
      const base = variant(row.id)?.base;
      if (base && shown.has(base)) continue;
      const variants = modelVariants(group.provider, row.id, group.models);
      if (!variants.length) { models.push(row); continue; }
      shown.add(base);
      const pick = variants.find(v => selected.provider === group.provider && v.id === selected.model) || variants.find(v => v.level === "medium") || variants[0];
      models.push({ id:pick.id, name: row.name.replace(/\s*\((?:low|medium|high|xhigh|extra[ -]?high|max|ultra)\)$/i, "") || base });
    }
    return { ...group, models };
  });
}

export const MAX_FILE_REFERENCES = 16;

/** @param {string} path */
export function formatFileMention(path) {
  const clean = String(path || "").trim().replaceAll("\\", "/");
  if (!clean) return "";
  const simple = /^[\p{L}\p{N}_./-]+$/u.test(clean);
  return "@" + (simple ? clean : '"' + clean.replaceAll('"', "") + '"');
}

/**
 * Format and deduplicate a batch of selected project files into `@` reference tokens.
 * @param {Iterable<string | { name?: string, insert?: string }>} items
 * @param {number} [limit]
 */
export function formatFileReferences(items, limit = MAX_FILE_REFERENCES) {
  const tokens = [];
  const seen = new Set();
  for (const item of items || []) {
    const token =
      typeof item === "string"
        ? formatFileMention(item)
        : (item && typeof item.insert === "string" && item.insert.trim()) || formatFileMention(item?.name || "");
    if (!token || seen.has(token)) continue;
    seen.add(token);
    tokens.push(token);
    if (tokens.length >= limit) break;
  }
  return tokens;
}

/**
 * Insert one or more `@` file tokens into composer text at `[start, end]`.
 * @param {string} text
 * @param {number} start
 * @param {number} end
 * @param {string[]} tokens
 * @param {number} [maxLength]
 */
export function insertFileReferences(text, start, end, tokens, maxLength = taskLimit) {
  const src = String(text ?? "");
  const from = Math.max(0, Math.min(src.length, Number.isFinite(start) ? start : src.length));
  const to = Math.max(from, Math.min(src.length, Number.isFinite(end) ? end : from));
  const clean = [];
  const seen = new Set();
  for (const raw of tokens || []) {
    const token = typeof raw === "string" ? raw.trim() : "";
    if (!token || seen.has(token)) continue;
    seen.add(token);
    clean.push(token);
    if (clean.length >= MAX_FILE_REFERENCES) break;
  }
  if (!clean.length) return { ok: true, value: src, cursor: to, inserted: 0 };
  const prefix = src.slice(0, from);
  const suffix = src.slice(to);
  const lead = prefix && !/\s$/.test(prefix) ? " " : "";
  const trail = suffix && /^\s/.test(suffix) ? "" : " ";
  const snippet = lead + clean.join(" ") + trail;
  const value = prefix + snippet + suffix;
  if (value.length > maxLength) return { ok: false, reason: "overflow", value: src, cursor: to, inserted: 0 };
  return { ok: true, value, cursor: from + snippet.length, inserted: clean.length };
}

const entries = [
  ["files","引用项目文件","file"],["commands","浏览命令","lightning"],["skills","浏览技能","layers"],
  ["team","在本会话分配实现与验收任务","dag"],
  ["changes","审阅项目变更","review"],["model","选择模型","robot"],["effort","调整思考强度","thinking"],
  ["mode","更换工作模式","shield"],["new","新建会话","plus"],["settings","偏好设置","settings"],
];
export function triggerAt(value, cursor, end = cursor) {
  if (end !== cursor || cursor < 0 || cursor > value.length) return;
  const prefix = value.slice(0, cursor);
  const at = /(?:^|[\s（(，。:：])@([^\s@<>"'\\]*)$/.exec(prefix);
  if (at) return { kind: "file", query: at[1], start: cursor - at[1].length - 1, end };
  const slash = /^(\s*)\/(?:(commands|skills)(?:[ \t]+([^\s]*))?|([^\s/]*))$/i.exec(prefix);
  if (!slash) return;
  const kind = slash[2]?.toLowerCase();
  return { kind: kind === "skills" ? "skill" : kind ? "command" : "all",
    query: slash[3] ?? slash[4] ?? "", start: slash[1].length, end };
}
const title = { mode:"工作模式", effort:"思考强度", skill:"技能", command:"命令", file:"项目文件", all:"快捷操作" };
const source = { user:"本机", project:"项目", builtin:"内置" };
const $ = id => document.getElementById(id);
const byAction = key => document.querySelector('.composer [data-do="'+key+'"]');
const defaultChoice = { effort:"default", mode:"default" };

// A long draft may wrap without a newline. Measure its prefix in a one-row
// textarea without moving the real caret or disturbing the native undo stack.
function firstPromptLine(input) {
  if (!input.selectionStart) return true;
  const prefix = input.value.slice(0, input.selectionStart);
  if (prefix.includes("\n") || input.scrollTop) return false;
  const style = getComputedStyle(input);
  const probe = document.createElement("textarea");
  probe.rows = 1;
  probe.value = prefix;
  Object.assign(probe.style, {
    position:"fixed", visibility:"hidden", overflow:"hidden", padding:"0", border:"0",
    fontFamily:style.fontFamily, fontSize:style.fontSize, fontWeight:style.fontWeight,
    lineHeight:style.lineHeight, letterSpacing:style.letterSpacing,
    width:(input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)) + "px",
  });
  document.body.append(probe);
  const single = probe.scrollHeight <= probe.clientHeight + 1;
  probe.remove();
  return single;
}

function promptText(entry) {
  const text = entry?.kind === "user" ? splitUserAttachmentDisplay(entry).text :
    isSteer(entry) ? steerText(entry) : "";
  return text.replace(/\r\n?/g, "\n");
}

// Anchor to the host sequence, not the array index. Older pages prepend
// events, and a streaming turn can append messages while history is open.
export function createPromptHistory({ writePrompt, loadEarlier, notify }) {
  let cursor, pending;
  function reset() { cursor = pending = undefined; }
  function cancelPending() { pending = undefined; }
  function showing(session, value) {
    if (!cursor || cursor.id !== session?.session_id || cursor.workspace !== session.workspace_id ||
        cursor.text !== value) return false;
    const entry = session.events[eventIndex(session,cursor.sequence)];
    return entry?.sequence === cursor.sequence && promptText(entry) === value;
  }
  function fill(input, text, caret = text.length) {
    input.value = text;
    writePrompt();
    input.setSelectionRange(caret, caret);
  }
  async function navigate(event, session) {
    const input = event.target, up = event.key === "ArrowUp";
    if ((!up && event.key !== "ArrowDown") || event.defaultPrevented || event.isComposing ||
        event.shiftKey || event.ctrlKey || event.metaKey || event.altKey ||
        input.selectionStart !== input.selectionEnd || input.readOnly || input.disabled) return;
    if (!up) cancelPending();
    if (!showing(session, input.value)) cursor = undefined;
    if (!cursor && (!up || !firstPromptLine(input))) return;
    // Repeated arrows page straight through multi-line prompts. After the user
    // moves the caret, leave normal vertical editing to the textarea.
    if (cursor && input.selectionStart !== input.value.length && !(up && firstPromptLine(input))) return;
    const original = cursor?.original ?? { text:input.value, caret:input.selectionStart };
    const direction = up ? -1 : 1;
    let index = cursor ? eventIndex(session,cursor.sequence) : session.events.length;
    for (;;) {
      const events = session.events;
      for (index += direction; index >= 0 && index < events.length; index += direction) {
        const entry = events[index], text = promptText(entry);
        if (!text.trim()) continue;
        event.preventDefault();
        pending = undefined;
        cursor = { id:session.session_id, workspace:session.workspace_id, sequence:entry.sequence, text, original };
        fill(input, text);
        return;
      }
      if (cursor || session.event_offset) event.preventDefault();
      if (!up) {
        reset();
        fill(input, original.text, original.caret);
        return;
      }
      if (!session.event_offset || pending) return;
      const ticket = pending = {}, before = session.event_offset;
      const value = input.value, caret = input.selectionStart;
      try {
        if (!await loadEarlier() || pending !== ticket || session.event_offset >= before || document.activeElement !== input ||
            input.value !== value || input.selectionStart !== caret || input.selectionEnd !== caret) return;
      } catch (error) {
        if (pending === ticket) notify(error.message);
        return;
      } finally {
        if (pending === ticket) pending = undefined;
      }
      index = before - (session.event_offset || 0);
    }
  }
  return { navigate, showing, reset, cancelPending, get active() { return !!cursor; } };
}

export function modeDescription(item, options, mobile) {
  if (!item.elevated) return item.description;
  if (options.remembered_full)
    return "此设备已记住本项目中该 Agent 的完全访问权限。可执行命令、联网和修改项目外文件。切换到其他模式即可撤销。";
  if (options.can_remember_full)
    return "可执行命令、联网和修改项目外文件。发送时可选仅本轮或记住此项目。";
  return mobile ? "仅本轮，可能执行命令并修改项目外文件。发送时须确认。" : item.description;
}

// A different model must never silently upgrade a read-only turn. A switch
// to an agent without that capability needs an explicit change of mode first.
export function carryChoice(choice, previous, provider) {
  if (previous === provider) return { effort:choice.effort, mode:choice.mode === "full" ? "default" : choice.mode };
  if (choice.mode === "plan" || choice.mode === "read-only") {
    if (provider === "codex") return { effort:"default", mode:"read-only" };
    if (["claude","gemini"].includes(provider)) return { effort:"default", mode:"plan" };
    return null;
  }
  return defaultChoice;
}

export function createComposer({ s, menus, rpc, notify, invoke, dialog, preferences }) {
  let options, optionsKey, pending, request = 0, interaction = 0, searchTimer, popup, index = 0, choices = [];
  let composing = false, lastSearch, manual = false, loading = false;
  const selections = new Map();
  const context = () => {
    const { provider, model } = modelTarget(s);
    const workspace_id = workspaceSelection(s).id;
    return { provider, model, workspace_id };
  };
  const key = () => JSON.stringify([s.id, context()]);
  const enabled = () => !!byAction("mode") && !s.offline && !!context().provider;
  const rememberedFull = () => optionsKey === key() && options?.remembered_full === true &&
    !!context().workspace_id && !workspaceSelection(s).missing && options.modes.some(m => m.id === "full" && m.elevated);
  const selection = () => {
    const saved = selections.get(s.id);
    const { provider, model } = context();
    const picked = saved?.key === key() ? saved :
      s.detail && provider === s.detail.provider && model === (s.detail.model || "")
        ? { effort:s.detail.effort || "default", mode:s.detail.mode === "full" && !busy(s.detail) ? "default" : s.detail.mode || "default" }
        : defaultChoice;
    // Derive the elevated selection from this exact host response. Never save
    // it with the effort choice, where it could outlive the grant.
    return !picked.explicit && picked.mode === "default" && !busy(s.detail) && rememberedFull()
      ? { ...picked, mode:"full" } : picked;
  };
  const variants = () => {
    const { provider, model } = context();
    return modelVariants(provider, model, menus.peek(provider)?.models);
  };
  function setButton(type, text, tip, danger = false) {
    const button = /** @type {HTMLButtonElement | null} */ (byAction(type));
    if (!button) return;
    button.querySelector("span").textContent = text;
    button.title = tip;
    button.setAttribute("aria-label", title[type] + "，" + text);
    button.classList.toggle("elevated", !!danger);
    button.disabled = busy(s.detail) || !enabled();
  }
  function modeTierOf(modeId, elevated = false) {
    if (elevated || modeId === "full") return "full";
    if (modeId === "read-only" || modeId === "plan") return "read";
    return "edit";
  }
  function paint() {
    const picked = selection(), family = variants();
    const mode = options?.modes.find(item => item.id === picked.mode);
    const effort = family.find(item => item.id === context().model) || options?.efforts.find(item => item.id === picked.effort);
    const auto = options?.efforts.length === 1 && !family.length;
    const modeName = mode?.elevated && rememberedFull() ? "Full access · 已记住" : mode?.name;
    setButton("mode", modeName || "工作模式", mode ? modeDescription(mode,options,window.AdePhone) : "选择工作模式", mode?.elevated);
    const tier = modeTierOf(picked.mode, Boolean(mode?.elevated));
    const composerBox = typeof document.querySelector === "function" ? document.querySelector(".agent-input") : null;
    if (composerBox?.classList) composerBox.classList.toggle("elevated-mode", tier === "full" && Boolean(context().workspace_id));
    if (typeof document.querySelectorAll === "function") {
      const hasWs = Boolean(context().workspace_id);
      const hasRead = Boolean(options?.modes.some(m => m.id === "read-only" || m.id === "plan"));
      const hasFull = Boolean(options?.modes.some(m => m.elevated));
      for (const pill of /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll('[data-do="mode-tier"]'))) {
        const t = pill.dataset.tier;
        pill.setAttribute("aria-pressed", String(hasWs && t === tier));
        pill.disabled = busy(s.detail) || !enabled() || !hasWs || (t === "read" && !hasRead) || (t === "full" && !hasFull);
      }
    }
    const effortLabel = effort?.level || effort?.id || picked.effort;
    setButton("effort", auto ? "default" : effortLabel,
      auto ? "当前模型未提供独立思考强度" : "Thinking · " + effortLabel);
    const model = /** @type {HTMLElement | null} */ (byAction("model"));
    if (model) {
      const target = context();
      const name = family[0]?.base || target.model || agents[target.provider] || "选择模型";
      const compact = document.body.classList.contains("compact-composer");
      model.title = (agents[target.provider] || "选择模型") + " · " + (target.model || "默认模型");
      model.querySelector("span").textContent = compact || family.length ? name : target.model || (target.provider ? "默认模型" : "选择模型");
      model.classList.toggle("elevated", compact && !!mode?.elevated);
      model.setAttribute("aria-label", (compact ? "智能体设置" : "选择模型") + "，" +
        [agents[target.provider], target.model, compact && modeName, compact && effortLabel].filter(Boolean).join("，"));
    }
  }
  async function load(force = false, recheck = false) {
    if (!enabled()) return;
    const id = key();
    // Reconnecting or refreshing the agent roster can rebind the composer
    // while the sheet is open. A cache-only read must not supersede discovery.
    if (pending?.ticket === request && pending.id === id && (pending.force || !force))
      return pending.promise;
    if (!force && !recheck && options && optionsKey === id) return options;
    const ticket = ++request;
    const promise = readOptions(id, ticket, force);
    pending = { id, ticket, force, promise };
    try { return await promise; }
    finally { if (pending?.ticket === ticket) pending = undefined; }
  }
  async function readOptions(id, ticket, force) {
    const result = await rpc("harness.options", { ...context(), discover:force });
    if (request !== ticket || !enabled() || id !== key()) return;
    options = { ...result, remembered_full: result.remembered_full === true &&
      !!context().workspace_id && !workspaceSelection(s).missing && result.modes.some(m => m.id === "full" && m.elevated) };
    optionsKey = id;
    let picked = selection();
    if (picked.mode === "full" && !busy(s.detail) && !result.modes.some(m => m.id === "full" && m.elevated)) {
      picked = { key:id, effort:picked.effort, mode:"default" };
      selections.set(s.id, picked);
      notify("当前项目的 Full access 授权已失效，请重新选择工作模式。");
    }
    if (force && !busy(s.detail) && picked.effort !== "default" && !result.efforts.some(item => item.id === picked.effort)) {
      selections.set(s.id, { ...picked, key:id, mode:rememberedFull() && picked.mode === "full" ? "default" : picked.mode, effort:"default" });
      notify("当前模型不支持此前的思考强度，已恢复默认强度。");
    }
    paint();
    return options;
  }
  function bind() {
    close();
    const input = $("prompt");
    if (!input || !byAction("mode")) return;
    if (optionsKey !== key()) options = undefined;
    paint();
    if (enabled()) load().catch(() => {});
  }
  async function forgetFull() {
    const { provider, workspace_id } = context();
    const current = options;
    current.remembered_full = false;
    request++;
    try {
      await rpc("harness.forgetFull", { provider, workspace_id });
      // Another session or model for this project can be opened during the RPC.
      const active = context();
      if (options && optionsKey === key() && active.provider === provider && active.workspace_id === workspace_id) {
        options.remembered_full = false;
        paint();
      }
      notify("已撤销该 Agent 在本项目中的 Full access，下次使用时需重新确认。");
    } catch {
      current.remembered_full = true;
      notify("未能撤销已记住的 Full access，请重新打开工作模式并重试。");
    }
  }
  function setChoice(type, item, focus = true) {
    const selected = { ...selection() };
    const remembered = rememberedFull();
    if (remembered && selected.mode === "full") selected.mode = "default";
    const revoking = type === "mode" && remembered && item.id !== "full" ? forgetFull() : undefined;
    if (type === "effort" && variants().some(v => v.id === item.id)) {
      // ACP uses one ID per effort in the same model family. Its permission
      // choices are unchanged. Do not remount the chat or the open range input.
      s.models[s.id || "new"] = { provider:context().provider, model:item.id };
      selections.set(s.id, { ...selected, key:key(), effort:"default" });
      optionsKey = key();
      request++;
    } else {
      if (type === "mode") {
        selected.explicit = !remembered || item.id !== "full";
        selected.mode = selected.explicit ? item.id : "default";
      } else selected.effort = item.id;
      selections.set(s.id, { ...selected, key:key() });
    }
    paint();
    if (focus) $("prompt")?.focus({preventScroll:true});
    return revoking;
  }
  async function sheetOptions() {
    if (s.offline) throw Error("正在重连电脑，连接恢复后请重试。");
    if (!enabled() || busy(s.detail)) throw Error("请先选择一个可用的模型。");
    let id = key();
    const {provider, model} = context();
    // The exact ACP model ID encodes the level. Only request the catalog on
    // demand for a model that can have variants, including restored sessions.
    const catalog = provider === "antigravity" && variant(model) ? menus.get(provider) : null;
    const [result, menu] = await Promise.all([load(true), catalog]);
    if (id !== key() || !result || !enabled() || busy(s.detail))
      throw Error("会话状态已变化，请重试。");
    const family = variants();
    const efforts = family.length ? family : result.efforts;
    paint();
    const state = {
      modes:result.modes, efforts, mode:selection().mode, effort:family.length ? model : selection().effort,
      get remembered_full() { return options === result && rememberedFull(); },
      can_remember_full:result.can_remember_full,
      variant:!!family.length, unavailable:!!menu?.stale && !menu.models.length,
      choose(type, value) {
        if (id !== key() || !enabled() || busy(s.detail) || options !== result) return false;
        const item = (type === "mode" ? result.modes : efforts).find(option => option.id === value);
        if (!item || !["mode","effort"].includes(type)) return false;
        if (type === "effort" && family.length && !variants().some(option => option.id === value)) return false;
        state.revoking = setChoice(type,item,false);
        id = key();
        state[type] = value;
        return true;
      }
    };
    return state;
  }
  async function picker(type) {
    close();
    if (!enabled() || busy(s.detail)) return;
    const id = key(), ticket = interaction;
    let result;
    try {
      const { provider, model } = context();
      if (type === "effort" && provider === "antigravity" && variant(model) && !menus.peek(provider)) {
        await menus.get(provider);
        if (key() !== id || ticket !== interaction) return;
      }
      result = await load(type === "effort",true);
    }
    catch (error) { return notify(error.message + " 请确认已启动新版桌面服务。"); }
    if (!result || key() !== id || ticket !== interaction) return;
    const family = type === "effort" ? variants() : [];
    const items = family.length ? family : result[type + "s"];
    const current = family.length ? context().model : selection()[type];
    const hint = type === "mode" && !context().workspace_id ? "在输入框选择项目目录后可使用项目模式。" :
      type === "effort" && items.length === 1 ? "此模型未提供可独立调整的思考强度。" :
      type === "mode" && context().provider !== "gemini" && !result.modes.some(m => m.elevated) && window.AdePhone
        ? "完全访问还需在电脑上授予本项目终端权限。" : "";
    dialog(title[type] + (type === "mode" ? " · " + esc(agents[context().provider]) : ""),
      '<div class="option-choices"></div>' + (hint ? '<p class="option-hint">'+hint+'</p>' : ""));
    const host = $("modal").querySelector(".option-choices");
    for (const item of items) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "option-choice" + (item.elevated ? " elevated" : "");
      b.setAttribute("aria-pressed", String(current === item.id));
      const description = modeDescription(item,result,window.AdePhone);
      const text = type === "mode" ? "<strong>"+esc(item.name)+"</strong><small>"+esc(description)+"</small>"
        : "<strong>"+esc(item.level || item.id)+"</strong>";
      b.innerHTML = icon(type === "mode" ? "shield" : "thinking",18) +
        "<span>"+text+"</span>" + (current===item.id?icon("check",17):"");
      b.onclick = () => {
        /** @type {HTMLDialogElement} */ ($("modal")).close();
        if (key() === id && options === result && !busy(s.detail) && enabled()) setChoice(type,item);
        else notify("会话或权限已变化，请重新选择。");
      };
      host.append(b);
    }
  }
  function close() {
    interaction++;
    clearTimeout(searchTimer);
    popup?.remove();
    popup = undefined;
    lastSearch = undefined;
    manual = loading = false;
    choices = [];
    index = 0;
    const input = $("prompt");
    input?.removeAttribute("aria-activedescendant");
    input?.removeAttribute("aria-controls");
  }
  function choose(i) {
    if (!popup || !choices.length) return;
    index = (i + choices.length) % choices.length;
    for (const [n,b] of [...popup.querySelectorAll("button")].entries()) {
      b.setAttribute("aria-selected",String(n === index));
      if (n === index) {
        $("prompt")?.setAttribute("aria-activedescendant",b.id);
        b.scrollIntoView({block:"nearest"});
      }
    }
  }
  function replace(trigger, value) {
    const input = /** @type {HTMLTextAreaElement | null} */ ($("prompt"));
    if (!input) return;
    const { start, end } = trigger;
    if (input.value.length - (end-start) + value.length > (input.maxLength > 0 ? input.maxLength : taskLimit)) return notify("输入超过 24,000 字，请缩短内容。");
    close();
    input.focus({preventScroll:true});
    input.setRangeText(value,start,end,"end");
    input.dispatchEvent(new Event("input",{bubbles:true}));
  }
  function accept(n, trigger) {
    const item = choices[n];
    if (!item || !$("prompt")) return;
    if (!item.shortcut) return replace(trigger,item.insert+" ");
    const action = item.shortcut;
    if (action === "files") return replace(trigger,"@");
    if (action === "commands" || action === "skills") return replace(trigger,"/"+action+" ");
    replace(trigger,"");
    if (action === "team") return invoke("team-setup");
    if (action === "changes") {
      const review = $("review-anchor")?.querySelector("button");
      if (review) review.click();
      else notify("请在已绑定 Git 项目的会话里打开变更。");
    } else invoke(action);
  }
  function show(trigger, rows, note = "") {
    const previous = choices[index];
    popup?.remove();
    const input = $("prompt");
    if (!input) return;
    const bounds = input.getBoundingClientRect();
    const below = innerHeight - bounds.bottom > bounds.top;
    popup = document.createElement("div");
    popup.className = "input-suggest";
    popup.id = "composer-suggest";
    popup.setAttribute("role","listbox");
    popup.setAttribute("aria-label",title[trigger.kind]);
    popup.style[below ? "top" : "bottom"] = Math.max(4, (below ? bounds.bottom : innerHeight - bounds.top) + 5) + "px";
    popup.style.maxHeight = Math.max(74, Math.min(328,(below ? innerHeight - bounds.bottom : bounds.top) - 14)) + "px";
    popup.style.left = Math.max(8, Math.min(bounds.left,innerWidth - 434)) + "px";
    choices = rows;
    index = 0;
    input.setAttribute("aria-controls",popup.id);
    for (const [i, row] of rows.entries()) {
      const b = document.createElement("button");
      b.type = "button";
      b.id = "composer-result-"+i;
      b.setAttribute("role","option");
      b.tabIndex = -1;
      const label = row.shortcut ? "/"+row.shortcut : row.kind === "file" ? row.name : "/"+row.name;
      const text = row.shortcut ? row.name : row.description;
      b.innerHTML = icon(row.glyph || (row.kind === "file" ? "file" : row.kind === "skill" ? "layers" : "lightning"),16) +
        '<span><strong>'+esc(label)+'</strong>'+(text ? '<small>'+esc(text)+'</small>' : "")+'</span>' +
        '<em>'+esc([title[row.kind],source[row.source]].filter(Boolean).join(" · "))+'</em>';
      b.title = [row.insert, text].filter(Boolean).join("\n");
      b.onmousedown = e => e.preventDefault();
      b.onclick = () => accept(i,trigger);
      popup.append(b);
    }
    if (note) {
      const hint = document.createElement("p");
      hint.textContent = note;
      popup.append(hint);
    }
    document.body.append(popup);
    /** @type {any} */ (popup).pick = () => accept(index,trigger);
    if (choices.length) choose(Math.max(0,choices.indexOf(previous)));
    else input.removeAttribute("aria-activedescendant");
  }
  function suggest(explicit = false) {
    const input = /** @type {HTMLTextAreaElement | null} */ ($("prompt"));
    if (composing || !input || !enabled() || (!preferences().suggest && !explicit && !manual) || document.activeElement !== input) return close();
    const token = triggerAt(input.value,input.selectionStart,input.selectionEnd);
    if (!token) return close();
    const serial = JSON.stringify([key(),token,input.value]);
    if (lastSearch === serial) { manual ||= explicit; return; }
    const keep = explicit || manual;
    close();
    manual = keep;
    lastSearch = serial;
    const ticket = interaction;
    const shortcuts = token.kind === "all" ? entries.filter(([name,desc]) => (name+" "+desc).includes(token.query.toLowerCase()))
      .map(([shortcut,name,glyph]) => ({shortcut,name,glyph})) : [];
    if (token.kind === "file" && !context().workspace_id)
      return show(token, [],"先选择项目目录，即可用 @ 引用文件。");
    loading = true;
    show(token,shortcuts, "正在查找…");
    searchTimer = setTimeout(async () => {
      try {
        const result = await rpc("composer.list",{...context(), kind:token.kind,query:token.query});
        if (ticket !== interaction) return;
        const rows = [...shortcuts,...result.items];
        show(token,rows,!rows.length ? "没有找到匹配项" : result.truncated ? "继续输入以缩小范围" : "");
      } catch (error) {
        if (ticket === interaction) show(token,shortcuts,error.message);
      } finally {
        if (ticket === interaction) loading = false;
      }
    },120);
  }
  function insert(kind) {
    const input = /** @type {HTMLTextAreaElement | null} */ ($("prompt"));
    if (!input) return;
    if (kind === "file") {
      const pos = input.selectionStart;
      replace({start:pos,end:input.selectionEnd},(pos && !/\s$/.test(input.value.slice(0,pos)) ? " " : "")+"@");
    } else replace({start:0,end:0},"/"+kind+" ");
    suggest(true);
  }
  function pickFiles() {
    close();
    const input = /** @type {HTMLTextAreaElement | null} */ ($("prompt"));
    if (!input) return;
    if (s.offline) return notify("正在重连电脑，连接恢复后请重试。");
    if (!enabled()) return notify("请先选择一个可用的模型。");
    const ctx = context();
    if (!ctx.workspace_id) return notify("先选择项目目录，即可引用项目文件。");
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    const selected = new Map();
    let results = [];
    let queryTimer;
    let searchTicket = 0;

    dialog(
      "引用项目文件",
      `<div class="file-picker">` +
        `<div class="file-picker-search">` +
          `<input id="file-picker-query" type="search" class="field" placeholder="搜索项目文件，支持跨搜索多选…" aria-label="搜索项目文件" autocomplete="off" spellcheck="false">` +
        `</div>` +
        `<div class="file-picker-bar">` +
          `<span class="file-picker-count" aria-live="polite">已选 0 / ${MAX_FILE_REFERENCES} 个文件</span>` +
          `<button type="button" class="quiet" data-fp="clear" disabled>清空</button>` +
        `</div>` +
        `<div class="file-picker-selected" hidden></div>` +
        `<div class="file-picker-list" role="listbox" aria-multiselectable="true" aria-label="项目文件列表"></div>` +
        `<p class="file-picker-note" hidden></p>` +
        `<div class="actions file-picker-actions">` +
          `<button type="button" class="soft" data-do="close">取消</button>` +
          `<button type="button" class="primary" data-fp="confirm" disabled>插入所选</button>` +
        `</div>` +
      `</div>`
    );

    const host = /** @type {HTMLDialogElement | null} */ ($("modal"));
    const queryInput = /** @type {HTMLInputElement | null} */ (host?.querySelector("#file-picker-query"));
    const countEl = /** @type {HTMLElement | null} */ (host?.querySelector(".file-picker-count"));
    const clearBtn = /** @type {HTMLButtonElement | null} */ (host?.querySelector('[data-fp="clear"]'));
    const confirmBtn = /** @type {HTMLButtonElement | null} */ (host?.querySelector('[data-fp="confirm"]'));
    const selectedEl = /** @type {HTMLElement | null} */ (host?.querySelector(".file-picker-selected"));
    const listEl = /** @type {HTMLElement | null} */ (host?.querySelector(".file-picker-list"));
    const noteEl = /** @type {HTMLElement | null} */ (host?.querySelector(".file-picker-note"));
    if (!host || !queryInput || !countEl || !clearBtn || !confirmBtn || !selectedEl || !listEl || !noteEl) return;

    function splitPath(path) {
      const idx = path.lastIndexOf("/");
      return idx >= 0 ? { leaf: path.slice(idx + 1), dir: path.slice(0, idx) } : { leaf: path, dir: "" };
    }

    function paintSelection() {
      const n = selected.size;
      countEl.textContent = `已选 ${n} / ${MAX_FILE_REFERENCES} 个文件`;
      clearBtn.disabled = n === 0;
      confirmBtn.disabled = n === 0;
      confirmBtn.textContent = n > 0 ? `插入所选 (${n})` : "插入所选";
      selectedEl.hidden = n === 0;
      selectedEl.innerHTML = [...selected.values()]
        .map((item) => {
          const { leaf } = splitPath(item.name);
          return (
            `<span class="fp-chip" title="${esc(item.name)}">` +
              `<span>${esc(leaf)}</span>` +
              `<button type="button" data-fp-remove="${esc(item.name)}" aria-label="取消选择 ${esc(item.name)}">×</button>` +
            `</span>`
          );
        })
        .join("");
      for (const row of /** @type {NodeListOf<HTMLElement>} */ (listEl.querySelectorAll("[data-fp-path]"))) {
        const picked = selected.has(row.dataset.fpPath);
        row.setAttribute("aria-selected", String(picked));
      }
    }

    function paintRows(rows, note = "") {
      results = rows;
      listEl.innerHTML = rows
        .map((row) => {
          const { leaf, dir } = splitPath(row.name);
          const picked = selected.has(row.name);
          return (
            `<button type="button" class="file-picker-item" role="option" aria-selected="${picked}" data-fp-path="${esc(row.name)}">` +
              `<span class="fp-check" aria-hidden="true">${icon("check", 14)}</span>` +
              `<span class="fp-meta"><strong>${esc(leaf)}</strong>${dir ? `<small>${esc(dir)}</small>` : ""}</span>` +
            `</button>`
          );
        })
        .join("");
      noteEl.textContent = note;
      noteEl.hidden = !note;
      paintSelection();
    }

    async function loadFiles(query = "") {
      const ticket = ++searchTicket;
      noteEl.textContent = "正在查找项目文件…";
      noteEl.hidden = false;
      try {
        const res = await rpc("composer.list", { ...context(), kind: "file", query });
        if (ticket !== searchTicket || !listEl.isConnected) return;
        const items = Array.isArray(res?.items) ? res.items : [];
        paintRows(
          items,
          !items.length ? "没有找到匹配的项目文件" : res?.truncated ? "仅显示前 60 项，可继续输入缩小范围" : ""
        );
      } catch (err) {
        if (ticket !== searchTicket || !listEl.isConnected) return;
        paintRows([], err?.message || "无法读取项目文件列表。");
      }
    }

    function togglePath(path) {
      if (!path) return;
      if (selected.has(path)) {
        selected.delete(path);
        paintSelection();
        return;
      }
      if (selected.size >= MAX_FILE_REFERENCES) {
        notify(`每条消息最多引用 ${MAX_FILE_REFERENCES} 个项目文件。`);
        return;
      }
      const found = results.find((r) => r.name === path);
      selected.set(path, { name: path, insert: found?.insert || formatFileMention(path) });
      paintSelection();
    }

    function confirm() {
      if (!selected.size) return;
      const target = /** @type {HTMLTextAreaElement | null} */ ($("prompt"));
      if (!target) {
        host.close();
        return;
      }
      const tokens = formatFileReferences(selected.values(), MAX_FILE_REFERENCES);
      const outcome = insertFileReferences(target.value, start, end, tokens, target.maxLength > 0 ? target.maxLength : taskLimit);
      if (!outcome.ok) return notify("输入超过 24,000 字，请减少引用文件或缩短内容。");
      host.close();
      target.value = outcome.value;
      target.focus({ preventScroll: true });
      target.setSelectionRange?.(outcome.cursor, outcome.cursor);
      target.dispatchEvent(new Event("input", { bubbles: true }));
    }

    queryInput.oninput = () => {
      clearTimeout(queryTimer);
      const q = queryInput.value;
      queryTimer = setTimeout(() => void loadFiles(q), 120);
    };
    queryInput.onkeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        clearTimeout(queryTimer);
        void loadFiles(queryInput.value);
      }
    };
    host.onclick = (e) => {
      const el = /** @type {HTMLElement | null} */ (/** @type {Element} */ (e.target).closest("[data-fp-path], [data-fp-remove], [data-fp]"));
      if (!el) return;
      if (el.dataset.fpPath) {
        togglePath(el.dataset.fpPath);
      } else if (el.dataset.fpRemove) {
        selected.delete(el.dataset.fpRemove);
        paintSelection();
      } else if (el.dataset.fp === "clear") {
        selected.clear();
        paintSelection();
      } else if (el.dataset.fp === "confirm") {
        confirm();
      }
    };
    host.addEventListener("close", () => clearTimeout(queryTimer), { once: true });
    void loadFiles("");
  }
  document.addEventListener("compositionstart", e => { if (/** @type {HTMLElement} */ (e.target).id === "prompt") { composing = true; close(); } });
  document.addEventListener("compositionend", e => { if (/** @type {HTMLElement} */ (e.target).id === "prompt") { composing = false; suggest(); } });
  document.addEventListener("input", e => { if (/** @type {HTMLElement} */ (e.target).id === "prompt") suggest(); });
  document.addEventListener("selectionchange", () => { if (popup && document.activeElement === $("prompt")) suggest(); });
  document.addEventListener("pointerdown", e => { if (popup && !popup.contains(/** @type {Node} */ (e.target)) && e.target !== $("prompt")) close(); },true);
  document.addEventListener("focusin", e => { if (popup && !popup.contains(/** @type {Node} */ (e.target)) && e.target !== $("prompt")) close(); });
  window.addEventListener("resize", () => { if (popup) { lastSearch = undefined; suggest(); } });
  async function selectModeTier(tier) {
    if (!enabled() || busy(s.detail)) return;
    if (!context().workspace_id) return notify("请先选择项目目录后再切换读写权限。");
    const id = key(), ticket = interaction;
    let result;
    try {
      result = await load(false, true);
    } catch (error) {
      return notify(error.message + " 请确认已启动新版桌面服务。");
    }
    if (!result || key() !== id || ticket !== interaction) return;
    const targetItem =
      tier === "full"
        ? result.modes.find((m) => m.elevated)
        : tier === "read"
          ? result.modes.find((m) => m.id === "read-only" || m.id === "plan")
          : result.modes.find((m) => ["default", "accept-edits", "auto", "manual"].includes(m.id) && !m.elevated);
    if (!targetItem) return notify("当前 Agent 在此项目下不支持该权限档位。");
    setChoice("mode", targetItem);
  }
  return {
    bind, close, picker, selectModeTier, insert, pickFiles, sheetOptions, paint, rememberedFull,
    canRememberFull: () => optionsKey === key() && options?.can_remember_full === true,
    async ensureReady() {
      if (!enabled() || (options && optionsKey === key())) return;
      try { await load(); } catch { /* keep current selection */ }
    },
    back() { if (!popup) return false; close(); return true; },
    clear() { close(); request++; options = optionsKey = undefined; selections.clear(); },
    invalidate() { options = optionsKey = undefined; request++; },
    switchModel(provider, model) {
      const previous = context();
      if (provider === previous.provider && model === previous.model) {
        options = optionsKey = undefined;
        request++;
        return true;
      }
      const picked = selection();
      const next = carryChoice(picked, previous.provider, provider);
      if (!next) {
        notify("这个 Agent 不支持只读模式。请先明确更换工作模式，再切换模型。");
        return false;
      }
      s.models[s.id || "new"] = { provider, model };
      const explicit = previous.provider === provider && picked.explicit && picked.mode !== "full";
      selections.set(s.id, { ...next, explicit, key:key() });
      options = optionsKey = undefined;
      request++;
      return true;
    },
    snapshot() {
      const id = s.id, saved = selections.get(id), scope = key();
      return () => {
        if (selections.get(id) === saved) selections.delete(id);
        // The native confirmation can remember a grant during this send.
        if (scope === key()) { options = optionsKey = undefined; request++; }
      };
    },
    reset(id) { selections.delete(id); },
    values() {
      const picked = selection();
      return { mode:picked.mode, effort:picked.effort };
    },
    keydown(e) {
      if (!popup || e.target !== $("prompt") || e.isComposing) return false;
      if (e.key === "Escape") close();
      else if (e.key === "ArrowDown" || e.key === "ArrowUp") choose(index+(e.key === "ArrowDown" ? 1 : -1));
      else if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey && !e.ctrlKey && !e.metaKey && choices.length) popup.pick();
      else if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey && loading) { /* awaiting suggestions */ }
      else return false;
      e.preventDefault();
      return true;
    },
  };
}
