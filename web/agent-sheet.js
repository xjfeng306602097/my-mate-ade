// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { agents, mark, icon } from "./icons.js";
import { busy, esc, modelTarget, workspaceSelection } from "./views.js";
import { prefs, savePreferredModel } from "./settings.js";
import { modeDescription } from "./composer.js";

const modelName = ({ provider, model }) => model || (agents[provider] ? agents[provider] + " 默认" : "选择模型");
// The level ID also works with older hosts that localized the name field.
const label = item => item.level || item.id;
const glyphs = { "read-only":"file", plan:"layers", auto:"lightning", full:"shield" };

export function strengthControl(state, provider) {
  const { efforts, effort, unavailable } = state;
  const at = Math.max(0,efforts.findIndex(item => item.id === effort));
  const heading = '<div class="agent-row">' + icon("thinking",19) + '<strong>思考强度</strong>';
  if (efforts.length < 2) {
    const note = provider === "antigravity" ? "选择提供多个强度档位的模型即可调整。" :
      provider === "gemini" ? "Gemini CLI 由模型控制思考强度。" : "此型号仅提供默认强度，可更换模型查看。";
    return heading + '<span>default</span></div>' + (unavailable
      ? '<button class="sheet-retry" data-agent="retry">未读取到强度档位，点按重试</button>'
      : '<p>' + note + '</p>');
  }
  const selected = esc(label(efforts[at]));
  const stops = efforts.map((_,i) => '<i style="left:' + i*100/(efforts.length-1) + '%"></i>').join("");
  return heading + '<output for="turn-strength">' + selected + '</output></div>' +
    '<div class="strength" style="--position:' + at*100/(efforts.length-1) + '%"><div class="track"><div>' +
    stops + '</div></div><input type="range" id="turn-strength" min="0" step="1" max="' + (efforts.length-1) +
    '" value="' + at + '" aria-label="思考强度" aria-valuetext="' + selected + '"></div>' +
    '<div class="strength-ends"><span>' + esc(label(efforts[0])) + '</span><span>' +
    esc(label(efforts.at(-1))) + '</span></div>';
}
// A locked row can explain a missing device grant, but can never select the
// mode. Only the authenticated host can add an actionable Full access button.
function grantRow(state, mobile, provider, project) {
  if (!mobile || !project || state.modes.some(m => m.elevated)) return "";
  if (provider === "gemini") return '<p>Gemini CLI 在 ADE 中不提供 Full access。可切换到 Antigravity、Codex 或 Claude Code。</p>';
  if (!["antigravity","claude","codex"].includes(provider)) return "";
  if (!project.id) return '<p>请先在上方选择项目，再为这台手机授权 Full access。</p>';
  return '<details class="grant-lock"><summary class="agent-mode">' + icon("lock",19) +
    '<span><strong>Full access</strong><small>需要电脑授权 · 查看解锁方法</small></span>' + icon("drop",18) +
    '</summary><div><p>在电脑打开「项目工作台 → 手机权限」，选择「' + esc(project.name) +
    '」和这台手机，选「编辑与终端」，点「应用」并确认。</p>' +
    '<p>这会同时允许手机运行终端命令。电脑确认时可选择记住此设备，临时权限在重启后需重新授权。</p>' +
    '<button type="button" class="sheet-retry" data-agent="grant">' + icon("retry",16) +
    '检查授权</button><span role="status"></span></div></details>';
}
export function modeControl(state, mobile, provider, project) {
  const choices = state.modes.map(item => {
    const note = modeDescription(item,state,mobile);
    const selected = item.id === state.mode;
    return '<button type="button" class="agent-mode' + (item.elevated ? " elevated" : "") +
      '" data-mode="' + esc(item.id) + '" aria-pressed="' + selected + '">' +
      icon(glyphs[item.id] || "shield",19) + '<span><strong>' + esc(item.name) + '</strong><small>' + esc(note) +
      '</small></span>' + icon("check",18) + '</button>';
  }).join("");
  const source = agents[provider] ? " · " + esc(agents[provider]) : "";
  return '<h3>工作模式' + source + '</h3><div class="agent-block" role="group" aria-label="工作模式">' +
    choices + grantRow(state,mobile,provider,project) + '</div>';
}

export function sheetIssue(error) {
  return /不支持此操作|未知操作|方法不存在/.test(error?.message)
    ? "连接的电脑还没有新版智能体设置。请从托盘完全退出旧版 ADE，再启动 0.1.10 或更高版本。"
    : error?.message || "电脑未返回模型设置，请重试。";
}

export function openAgentSheet({s, controls, dialog, modelChanged, notify, chooseModel, chooseProject, mobile}) {
  if (busy(s.detail)) return;
  let target = modelTarget(s);
  const project = workspaceSelection(s);
  const id = s.id, revision = s.detail?.revision;
  const preferred = prefs().profile;
  const profileReady = preferred && s.agents.some(a => a.available && a.id === preferred.provider);
  const modelRow = '<button type="button" data-agent="model" class="agent-row"><strong>模型</strong><span>' +
    mark(target.provider,17) + '<b>' + esc(modelName(target)) + '</b></span>' + icon("right",16) + '</button>';
  const projectName = project.missing ? "授权失效" : project.id ? project.name : "仅对话";
  const locked = s.detail && !s.detail.actions.includes("workspace");
  const projectRow = '<button type="button" data-agent="project" class="agent-row"' + (locked ? " disabled" : "") +
    '><strong>项目</strong><span>' + icon(project.id ? "folder" : "chats",17) +
    '<b>' + esc(projectName) + '</b></span>' + icon("right",16) + '</button>';
  const profile = '<details class="agent-block agent-profile"><summary class="agent-row">' + icon("layers",18) +
    '<strong>配置文件</strong><span>' + (preferred ? esc(modelName(preferred)) : "未设置") + '</span>' + icon("drop",16) +
    '</summary><div><p>在此设备保存新会话首选模型，不保存项目和权限。</p>' +
    (preferred ? '<button data-agent="apply"' + (profileReady ? "" : " disabled") +
      '>' + (profileReady ? "应用首选模型" : "首选模型的来源暂不可用") + '</button>' : "") +
    '<button data-agent="save"' + (target.provider ? "" : " disabled") + '>将当前模型设为首选</button>' +
    (preferred ? '<button data-agent="clear">清除首选模型</button>' : "") + '</div></details>';
  dialog("智能体设置", '<div id="agent-sheet">' + profile + '<div class="agent-block">' + modelRow + projectRow +
    '</div><div class="agent-config"><p class="sheet-loading" role="status">正在读取可用档位与模式…</p></div></div>', "agent");
  const root = document.getElementById("agent-sheet");
  const modal = root.closest("dialog"), config = /** @type {HTMLElement} */ (root.querySelector(".agent-config"));
  const unchanged = () => root.isConnected && modal.open && s.id === id && !busy(s.detail) &&
    revision === s.detail?.revision && workspaceSelection(s).id === project.id;
  let request = 0, state;
  const model = /** @type {HTMLElement} */ (root.querySelector('[data-agent="model"]'));
  function updateModel() {
    target = modelTarget(s);
    model.querySelector("span").innerHTML = mark(target.provider,17) + '<b>' + esc(modelName(target)) + '</b>';
  }
  function problem(error) {
    state = undefined;
    config.innerHTML = '<p class="sheet-error">' + esc(sheetIssue(error)) +
      '</p><button class="sheet-retry" data-agent="retry">' + icon("retry",16) + '重新读取</button>';
  }
  function returnFromPicker(changed) {
    if (!unchanged()) { modal.close(); return notify("会话已变化，请重新打开设置。"); }
    if (changed) void refresh();
    model.focus({preventScroll:true});
  }
  root.addEventListener("agent-sync", (/** @type {any} */ e) => {
    if (!unchanged()) return;
    const next = modelTarget(s);
    const available = s.agents.some(a => a.id === next.provider && a.available);
    if (e.detail.reconnecting || e.detail.accessChanged || !state || !available ||
        target.provider !== next.provider || target.model !== next.model) void refresh();
  });
  root.onclick = async e => {
    const button = /** @type {HTMLButtonElement | null} */ (/** @type {Element} */ (e.target).closest("[data-agent]"));
    if (!button) return;
    if (!unchanged()) { modal.close(); return notify("会话状态已变化，请重新打开设置。"); }
    switch (button.dataset.agent) {
      case "model": return chooseModel(returnFromPicker);
      case "project": return chooseProject();
      case "retry": return refresh();
      case "grant": return checkGrant(button);
      case "apply":
        if (profileReady && controls.switchModel(preferred.provider,preferred.model)) {
          modelChanged();
          void refresh();
        }
        return;
      case "save":
      case "clear": {
        const next = button.dataset.agent === "clear" ? null : target;
        button.disabled = true;
        const saved = await savePreferredModel(next);
        button.disabled = false;
        if (!saved) return notify("无法在当前设备保存偏好。");
        if (!root.isConnected || !modal.open || !unchanged()) return;
        if (s.id) {
          if (next) s.models.new = { ...next };
          else delete s.models.new;
          controls.reset("");
        }
        openAgentSheet({s, controls, dialog, modelChanged, notify, chooseModel, chooseProject, mobile});
        return;
      }
    }
  };
  async function checkGrant(button) {
    const status = button.nextElementSibling;
    const ticket = ++request;
    button.disabled = true;
    status.textContent = "正在检查…";
    try {
      const next = await controls.sheetOptions();
      if (ticket !== request || !unchanged()) return;
      state = next;
      if (!next.modes.some(item => item.elevated)) {
        status.textContent = "尚未授权";
        return;
      }
      // Terminal permission alone does not grant Full access.
      if (next.remembered_full) return refresh();
      config.querySelector(".grant-lock").replaceWith(fullButton(next));
      const full = /** @type {HTMLElement | null} */ (config.querySelector('[data-mode="full"]'));
      full.focus({preventScroll:true});
      full.scrollIntoView({block:"nearest"});
    } catch {
      if (ticket === request && unchanged()) status.textContent = "检查失败，请重试";
    } finally { button.disabled = false; }
  }
  function fullButton(next) {
    const template = document.createElement("template");
    template.innerHTML = modeControl(next,mobile,target.provider,project);
    return template.content.querySelector('[data-mode="full"]');
  }
  function choose(type,value) {
    if (!unchanged() || !state?.choose(type,value)) {
      problem(Error("会话或连接已变化，请重新读取。"));
      return false;
    }
    return true;
  }
  config.onclick = async e => {
    const button = /** @type {HTMLElement | null} */ (/** @type {Element} */ (e.target).closest("[data-mode]"));
    if (!button || config.inert || !choose("mode",button.dataset.mode)) return;
    for (const el of config.querySelectorAll("[data-mode]")) el.setAttribute("aria-pressed",String(el===button));
    if (state.revoking) {
      const previous = state;
      config.inert = true;
      await previous.revoking;
      if (state === previous && unchanged()) await refresh();
    }
  };
  async function refresh() {
    const ticket = ++request;
    state = undefined;
    config.setAttribute("aria-busy","true");
    config.inert = true;
    model.setAttribute("aria-busy","true");
    try {
      if (workspaceSelection(s).missing) throw Error("当前项目授权已失效，请重新选择项目。");
      if (!modelTarget(s).provider) throw Error("请选择电脑上可用的模型。");
      const next = await controls.sheetOptions();
      if (ticket !== request || !unchanged()) return;
      // Commit the model label and its controls in one paint, so a new
      // model is never shown alongside the previous provider's modes.
      updateModel();
      state = next;
      const top = root.scrollTop;
      config.innerHTML = '<section class="agent-block strength-block">' + strengthControl(state,target.provider) +
        '</section>' + modeControl(state,mobile,target.provider,project);
      root.scrollTop = top;
      const lock = /** @type {HTMLDetailsElement | null} */ (config.querySelector(".grant-lock"));
      if (lock) lock.ontoggle = () => {
        if (lock.open && unchanged()) lock.scrollIntoView({block:"nearest"});
      };
      const slider = /** @type {HTMLInputElement | null} */ (config.querySelector("#turn-strength"));
      if (!slider) return;
      slider.oninput = () => {
        const item = state.efforts[Number(slider.value)];
        slider.parentElement.style.setProperty("--position",Number(slider.value)*100/Number(slider.max)+"%");
        slider.setAttribute("aria-valuetext",label(item));
        config.querySelector("output").textContent = label(item);
      };
      slider.onchange = () => {
        const item = state.efforts[Number(slider.value)];
        if (choose("effort",item.id) && state.variant) updateModel();
      };
    } catch (error) {
      if (ticket === request && unchanged()) {
        updateModel();
        problem(error);
      }
    } finally {
      if (ticket === request) {
        config.removeAttribute("aria-busy");
        model.removeAttribute("aria-busy");
        config.inert = false;
      }
    }
  }
  void refresh();
}
