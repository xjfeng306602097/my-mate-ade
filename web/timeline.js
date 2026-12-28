// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { agents, icon, mark } from "./icons.js";
import { isTool, isSteer, steerText, renderTool, stepLabel } from "./tool-view.js";

const escape = (value) => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const status = { running: "运行中", completed: "已完成", failed: "失败", interrupted: "已中断", unknown: "结果未知" };
const types = { new: "新建原生会话", resume: "续接原生会话", handoff: "交接上下文", review: "独立复核", unknown: "旧版记录" };
const reasons = { restart: "桌面重启后检测到中断", interrupt: "手动中断", timeout: "执行超时", shutdown: "桌面端停止运行", error: "执行失败" };
const filters = { all: "全部", tools: "工具", grants: "授权", issues: "异常" };
const number = (value) => Number.isSafeInteger(value) && value >= 0;
const known = (options, key) => Object.hasOwn(options, key) ? options[key] : "";
const state = (life) => known(status, life?.status) ? life.status : "unknown";
const caption = (life) => life.mode === "review" ? "独立复核" : number(life.turn) ? "第 " + life.turn + " 轮" : "会话记录";
const age = (ms) => !number(ms) ? "" : ms < 1000 ? ms + " ms" : ms < 60000 ?
  (ms / 1000).toFixed(1) + " 秒" : Math.floor(ms / 60000) + " 分 " + Math.floor(ms % 60000 / 1000) + " 秒";
function clock(at, full = false) {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return "";
  return (full ? date.toLocaleDateString("zh-CN") + " " : "") + date.toTimeString().slice(0, 8);
}
function provider(entry) {
  return known(agents, entry.provider) || "Agent";
}

export function runStamp(entry) {
  const life = entry.lifecycle;
  if (!life || !number(entry.sequence)) return "";
  const browser = number(life.browser_calls) ? (life.browser_calls ? "浏览器 " + life.browser_calls + " 次" : "未使用浏览器") : "";
  const details = [caption(life), known(types, life.native), browser, status[state(life)], age(life.duration_ms)].filter(Boolean);
  return '<button class="run-stamp" type="button" data-do="log" data-seq="' + entry.sequence +
    '" data-state="' + state(life) + '" aria-label="查看运行记录 · ' + details.join(" · ") + '">' +
    '<span></span>' + details.join(" · ") + icon("right", 13) + "</button>";
}

// The start receipt follows its prompt. Keep one group per native call, even
// when a review or a project switch occurs without another user message.
export function groupRuns(entries) {
  const groups = [];
  /** @type {any} */
  let group;
  let turn = 0, prefix = [];
  function begin(entry) {
    group = { first: entry, items: prefix, turn };
    prefix = [];
    groups.push(group);
  }
  for (const e of entries) {
    if (["archive", "restore"].includes(e.session_action)) {
      begin(e);
      group.management = true;
      group.items.push(e);
      continue;
    }
    if (e.kind === "supervisor" && !e.review && !e.lifecycle &&
        (e.workspace_changed || /^已从 .+ 切换到 |^已切换到/.test(e.text))) {
      prefix.push(e);
      continue;
    }
    if (e.kind === "user") {
      turn++;
      begin(e);
    } else if (e.lifecycle) {
      if (!group || group.start || e.lifecycle.mode === "review") begin(e);
      group.start = e;
    } else if (!group) begin(e);
    group.items.push(e);
  }
  if (prefix.length) begin(prefix[0]);
  return groups;
}

function summaryLine(e, life) {
  const notes = [];
  if (life.provider_changed) notes.push("已更换 Agent");
  if (life.model_changed) notes.push("已切换模型");
  if (life.workspace !== undefined) notes.push(life.workspace ? "Agent 模式" : "仅对话");
  if (life.native_bound && life.mode !== "review") notes.push("已绑定原生会话");
  if (life.first_response_at) {
    const delay = age(Date.parse(life.first_response_at) - Date.parse(e.created_at));
    if (delay) notes.push("首段回复 " + delay);
  }
  if (life.legacy) notes.push("根据历史记录还原");
  const head = [provider(e), e.model, ...notes].filter(Boolean);
  return '<div class="run-context">' + head.map(escape).join(" · ") + "</div>";
}
const hasProblem = (e) => e.kind === "error" || ["denied", "failed", "cancelled", "unknown"].includes(e.tool?.status);
const isGrant = (e) => isTool(e) && (e.tool?.permission || e.tool_times?.requested_at || ["pending", "denied"].includes(e.tool?.status) || /授权|已允许/.test(e.text));
function point(time, label, body, kind = "") {
  return '<li class="run-point ' + kind + '"><div><b>' + label + "</b><time>" + clock(time) +
    "</time></div>" + body + "</li>";
}
function eventRow(e, session) {
  if (isTool(e)) return point(e.created_at, "工具调用", renderTool(e, session), "run-tool");
  if (e.kind === "activity" && e.public_summary) return point(e.created_at, stepLabel(e), '<div class="run-context">' + escape(e.text) + "</div>");
  if (e.lifecycle) {
    const head = known(types, e.lifecycle.native) || "启动";
    const receipt = point(e.created_at, head, summaryLine(e, e.lifecycle));
    return receipt + (e.lifecycle.bound_at ? point(e.lifecycle.bound_at, "原生会话已就绪", "") : "");
  }
  if (e.kind === "user" || e.kind === "assistant" || e.review || e.kind === "error" || isSteer(e)) {
    const steer = isSteer(e);
    const name = steer ? "本轮纠偏" : e.kind === "user" ? "输入" : e.kind === "error" ? "执行异常" : e.review ? "复核结果" : "回复";
    const body = steer ? steerText(e) : e.text;
    const excerpt = body.length > 160 ? body.slice(0, 160) + "…" : body;
    const link = '<button type="button" data-do="jump-entry" data-seq="' + Number(e.sequence) +
      '" title="定位到对话原文"><span>' + escape(excerpt || "正在接收…") + "</span>" + icon("right", 16) + "</button>";
    return point(e.created_at, name, link, e.kind === "error" ? "run-alert" : "");
  }
  return point(e.created_at, e.kind === "activity" ? "进度" : "会话记录", '<div class="run-context">' + escape(e.text) + "</div>");
}
function renderGroup(group, session, filter) {
  const first = group.start || group.first;
  if (group.management || (!group.start && first.workspace_changed)) {
    return filter === "all" ? '<div class="run-note">' + group.items.map((e) =>
      '<time>' + clock(e.created_at, true) + "</time>" + escape(e.text)).join("<br>") + "</div>" : "";
  }
  const life = first.lifecycle || { turn: group.turn || undefined };
  const tools = group.items.filter(isTool);
  const problem = ["failed", "interrupted"].includes(life.status) || group.items.some(hasProblem);
  const items = filter === "tools" ? tools : filter === "grants" ? tools.filter(isGrant) : group.items;
  if (!items.length || (filter === "issues" && !problem)) return "";
  const usage = items.find((e) => e.usage)?.usage;
  const tokens = usage ? [number(usage.input) && "输入 " + usage.input.toLocaleString("zh-CN"),
    number(usage.output) && "输出 " + usage.output.toLocaleString("zh-CN")].filter(Boolean).join(" / ") : "";
  const stamp = [clock(first.created_at, true), age(life.duration_ms), tools.length && tools.length + " 次工具调用"].filter(Boolean);
  const label = life.mode === "review" && number(life.turn) ? "第 " + life.turn + " 轮 · 复核" : caption(life);
  const title = '<summary>' + (known(agents, first.provider) ? mark(first.provider, 21) : icon("chats", 18)) +
    '<div><strong>' + label + " · " + provider(first) + '</strong><small>' + stamp.join(" · ") +
    '</small></div><span class="run-state" data-state="' + state(life) + '">' + status[state(life)] + "</span>" + icon("drop", 16) + "</summary>";
  const end = life.finished_at || life.recovered_at ? point(life.finished_at || life.recovered_at, known(reasons, life.reason) || status[state(life)],
    tokens ? '<div class="run-context">' + tokens + " tokens</div>" : "", problem ? "run-alert" : "") : "";
  return '<details class="run-group" data-run="' + Number(first.sequence) + '">' + title +
    '<ol>' + items.map((entry) => eventRow(entry, session)).join("") +
    (filter === "tools" || filter === "grants" ? "" : end) + "</ol></details>";
}

export function timeline(session, filter = "all", pending = 0) {
  const groups = groupRuns(session.events);
  const results = groups.reverse().map((item) => renderGroup(item, session, filter)).join("");
  const tools = session.events.filter(isTool).length;
  const overview = [Number(session.turns) + " 轮", (session.event_offset ? "已加载 " : "") + tools + " 次工具调用",
    session.archived ? "已归档" : session.native_bound ? "可续接原生会话" : "未绑定原生会话"];
  return '<div class="run-stats">' + overview.join(" · ") + '</div>' +
    (pending ? '<button class="run-permission" data-do="jump-permission">' + icon("shield", 16) +
      "有 " + pending + " 项授权待处理" + icon("right", 16) + "</button>" : "") +
    '<div class="run-filters" role="group" aria-label="筛选运行记录">' +
    Object.entries(filters).map(([key, name]) => '<button type="button" aria-pressed="' + (key === filter) +
      '" data-do="filter-log" data-value="' + key + '">' + name + "</button>").join("") +
    '</div><div class="run-list">' + (results || '<p>没有符合条件的记录。</p>') +
    (session.event_offset ? '<button class="earlier" data-do="earlier">加载更早记录</button>' : "") + "</div>";
}
