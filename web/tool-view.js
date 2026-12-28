// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { agents, icon } from "./icons.js";

const kinds = {
  execute: ["运行命令", "lightning"],
  read: ["读取文件", "file"],
  write: ["写入文件", "file"],
  edit: ["文件变更", "file"],
  search: ["搜索", "search"],
  list: ["查看目录", "folder"],
  delete: ["删除", "trash"],
  move: ["移动", "folder"],
  fetch: ["读取网页", "upRight"],
  other: ["项目工具", "robot"],
};
const states = {
  pending: "等待授权",
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  denied: "未获授权",
  cancelled: "已取消",
  returned: "已返回",
  unknown: "结果未知",
  started: "已发起",
  approved: "已允许",
};
// Old logs carry no call ID. Keep their individual events, without guessing
// which concurrent call finished or leaving an old start spinning forever.
const history = new Map([
  ["项目命令已开始", ["execute", "started"]],
  ["项目命令已完成", ["execute", "completed"]],
  ["项目命令失败", ["execute", "failed"]],
  ["文件变更已开始", ["edit", "started"]],
  ["文件变更已完成", ["edit", "completed"]],
  ["文件变更失败", ["edit", "failed"]],
  ["正在使用项目工具", ["other", "started"]],
  ["项目工具已返回", ["other", "returned"]],
  ["项目工具已完成", ["other", "completed"]],
  ["项目工具未完成", ["other", "failed"]],
  ["等待工具授权", ["other", "started"]],
  ["已允许本次项目操作。", ["other", "approved"]],
  ["本次工具操作未获授权。", ["other", "denied"]],
]);
const known = (table, key) => typeof key === "string" && Object.hasOwn(table, key);
const programs = new Set([
  "git", "node", "npm", "npx", "pnpm", "yarn", "bun", "deno", "python", "python3", "pip", "go", "cargo",
  "dotnet", "java", "gradle", "make", "docker", "rg", "grep", "ls", "cat", "sh", "bash", "zsh",
  "powershell", "pwsh", "cmd",
]);
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const escape = (value) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const operations = new Set([
  "git status", "git log", "git diff", "git show", "git branch", "git rev-parse",
  "npm test", "npm run build", "npm run test", "npm run lint", "npm run check", "npm run dev",
  "pnpm test", "pnpm run build", "yarn test", "yarn build", "node --test", "cargo test", "go test", "dotnet test",
]);
function targets(tool) {
  if (!Array.isArray(tool.targets)) return [];
  return tool.targets.slice(0,3).filter(v => typeof v === "string" && v.length > 0 && v.length <= 160 &&
    !/[<>:\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(v) && v.split("/").every(part => part && !part.startsWith(".")));
}
function subject(tool) {
  if (operations.has(tool.operation)) return tool.operation;
  if (programs.has(tool.program)) return tool.program;
  const names = targets(tool);
  if (names.length) return names[0] + (names.length > 1 ? " 等" : "");
  if (tool.document === "SKILL.md") return typeof tool.builtinSkill === "string" && /^[\w-]{1,64}$/.test(tool.builtinSkill)
    ? tool.builtinSkill + "/SKILL.md" : "SKILL.md";
  return count(tool.files) && tool.files ? tool.files + " 个文件" : "";
}
const duration = (ms) => (ms < 1000 ? ms + " 毫秒" : Number((ms / 1000).toFixed(2)) + " 秒");

export function isTool(entry) {
  return entry?.kind === "activity" && !entry.public_summary && (known(kinds, entry.tool?.kind) || history.has(entry.text));
}

const STEER_PREFIX = "本轮已接收纠偏指令 · ";
const isSummary = e => e?.kind === "activity" && (e.public_summary === true || e.public_summary === "plan") && !e.tool && typeof e.text === "string";
export const isSteer = e => e?.kind === "activity" && !e.tool && !e.public_summary &&
  (e.steering === true || (typeof e.text === "string" && e.text.startsWith(STEER_PREFIX)));
export const steerText = e => typeof e?.text === "string" && e.text.startsWith(STEER_PREFIX)
  ? e.text.slice(STEER_PREFIX.length) : String(e?.text ?? "");
export const stepLabel = entry => entry.public_summary === "plan" ? "任务计划" : "思考摘要";
export const isStep = e => isSummary(e) || isTool(e);
function renderStep(entry, session) {
  if (!isSummary(entry)) return renderTool(entry,session);
  return '<details class="step-summary" data-seq="' + entry.sequence + '"><summary>' +
    icon("drop", 15) + stepLabel(entry) + '</summary><div dir="auto">' + escape(entry.text) + '</div></details>';
}

function describe(entry, session) {
  const [kind, legacyState] = history.get(entry.text) || [];
  const tool = known(kinds, entry.tool?.kind) ? entry.tool : { kind, status: legacyState };
  const [title, glyph] = kinds[tool.kind];
  let state = known(states, tool.status) ? tool.status : "unknown";
  if (["running", "pending"].includes(state) && ["idle", "interrupted", "failed"].includes(session?.status))
    state = "unknown";
  const lines = [];
  const time = typeof entry.created_at === "string" && new Date(entry.created_at);
  const source = known(agents, entry.provider) ? agents[entry.provider] : "";
  const stamp = time && Number.isFinite(time.getTime()) ? time.toTimeString().slice(0, 8) : "";
  if (source || stamp) lines.push([source, stamp].filter(Boolean).join("  ·  "));
  for (const path of targets(tool)) lines.push("项目    " + path);
  if (tool.permission === "approved") lines.push("授权    仅允许本次操作");
  if (tool.permission === "denied") lines.push("授权    未获允许");
  for (const [field, label] of [["requested_at", "申请授权"], ["decided_at", "授权结果"], ["finished_at", "执行结束"]]) {
    const at = entry.tool_times?.[field];
    if (typeof at === "string" && Number.isFinite(Date.parse(at))) {
      lines.push(label + "    " + new Date(at).toTimeString().slice(0, 8));
    }
  }
  if (count(tool.fields) && tool.fields > 0) lines.push("输入    " + tool.fields + " 个参数");
  if (count(tool.files)) lines.push("涉及文件    " + tool.files + " 个");
  if (Number.isSafeInteger(tool.exitCode)) lines.push("退出码    " + tool.exitCode);
  if (count(tool.outputBytes)) lines.push("文本输出    " + tool.outputBytes.toLocaleString("zh-CN") + " 字节");
  if (count(tool.durationMs)) lines.push("耗时    " + duration(tool.durationMs));
  if (state === "unknown") lines.push("本轮结束时未收到工具的最终状态。");
  if (state === "returned") lines.push("工具已返回，未报告成功或失败。");
  if (!entry.tool) lines.push("历史记录    " + entry.text);
  const target = subject(tool);
  const filePaths = targets(tool);
  const label = title + (target ? " · " + escape(target) : "");
  const summary = icon(glyph, 16) + '<span class="tool-title">' + label + '</span>' +
    '<span class="tool-status">' + states[state] + "</span>" + icon("drop", 15);
  const fileChips = filePaths.map((p) =>
    '<button type="button" class="tool-file-chip" data-do="open-tool-file" data-path="' + escape(p) +
    '" data-tool-kind="' + escape(tool.kind || "") + '">' + icon("file", 13) + escape(p) + "</button>"
  ).join("");
  return { state, summary, info: lines.join("\n"), fileChips };
}

export function renderTool(entry, session) {
  if (!isTool(entry) || !count(entry.sequence)) return "";
  const { state, summary, info, fileChips } = describe(entry, session);
  return '<details class="tool-entry" data-seq="' + entry.sequence + '" data-state="' + state + '">' +
    "<summary>" + summary + "</summary>" +
    '<div class="tool-body"><pre class="tool-info">' + escape(info) + "</pre>" +
    '<div class="tool-actions">' + fileChips +
    '<button type="button" class="tool-copy" data-do="copy-tool">' + icon("copy", 14) + "复制摘要</button></div></div></details>";
}

export function updateTool(row, entry, session) {
  if (!isTool(entry)) return;
  const { state, summary, info } = describe(entry, session);
  // Retain native details.open, the focused control and the scroll container.
  row.dataset.state = state;
  row.querySelector("summary").innerHTML = summary;
  const body = row.querySelector(".tool-info");
  if (body.textContent !== info) body.textContent = info;
}

export function toolCopyText(button) {
  const row = button.closest(".tool-entry");
  if (!row) return "";
  return [".tool-title", ".tool-status", ".tool-info"]
    .map((part) => row.querySelector(part)?.textContent)
    .filter(Boolean)
    .join("\n");
}

function groupDescription(entries, session) {
  const valid = entries.filter((entry) => isStep(entry) && count(entry.sequence));
  if (!valid.length) return null;
  const calls = valid.filter(e => !isSummary(e));
  if (!calls.length) return { valid, calls, state:"completed", status:"" };
  const described = calls.map((entry) => describe(entry, session));
  const priorities = ['pending', 'failed', 'denied', 'running', 'unknown', 'cancelled', 'started', 'returned', 'completed', 'approved'];
  const state = priorities.find((name) => described.some((item) => item.state === name)) || described.at(-1).state;
  const quantities = (names, label) => {
    const n = described.filter((item) => names.includes(item.state)).length;
    return n ? n + ' 项' + label : '';
  };
  const flags = [quantities(['pending'], '待授权'), quantities(['failed'], '失败'),
    quantities(['denied'], '被拒绝'), quantities(['running'], '进行中')].filter(Boolean);
  const status = flags.length ? flags.join(' · ') : states[state];
  const current = calls.find((_,i) => described[i].state === "pending") ||
    calls.findLast((_,i) => described[i].state === "running");
  return { valid, calls, state, status, current };
}

const captions = {
  execute:["运行","条命令"], read:["读取","个文件"], edit:["编辑","次"], write:["写入","次"],
  search:["搜索","次"], list:["浏览","次目录"], delete:["删除","次"], move:["移动","次"],
  fetch:["访问","次网页"], other:["调用工具","次"],
};
function batchTitle(calls) {
  const counts = new Map(), files = new Set();
  for (const e of calls) {
    const kind = e.tool?.kind || history.get(e.text)?.[0] || "other";
    let amount = 1;
    if (kind === "read") {
      const list = targets(e.tool);
      const prior = files.size;
      for (const name of list) files.add(name);
      const total = count(e.tool.files) ? e.tool.files : 0;
      amount = files.size - prior + Math.max(0, Math.max(total, list.length, 1) - list.length);
    }
    counts.set(kind,(counts.get(kind) || 0) + amount);
  }
  return [...counts].map(([kind,n]) => {
    const [verb,unit] = captions[kind];
    return verb + " " + n + " " + unit;
  }).join("、");
}
function groupSummary(info) {
  const current = info.current?.tool;
  const hint = current && subject(current);
  const label = info.calls.length ? batchTitle(info.calls) : stepLabel(info.valid.at(-1));
  const title = escape(label + (hint ? " · " + hint : ""));
  return icon('drop', 15) + '<span class="tool-group-title" title="' + title + '">' + title +
    '</span><span class="tool-group-status">' + info.status + '</span>';
}

export function renderToolGroup(entries, session) {
  const info = groupDescription(entries, session);
  if (!info) return '';
  return '<details class="tool-group" data-group="' + info.valid[0].sequence + '" data-state="' + info.state +
    '"><summary>' + groupSummary(info) + '</summary><div class="tool-group-items">' +
    info.valid.map((entry) => renderStep(entry, session)).join('') + '</div></details>';
}

export function updateToolGroup(group, entries, session) {
  const info = groupDescription(entries, session);
  if (!info) return;
  group.dataset.state = info.state;
  group.dataset.group = String(info.valid[0].sequence);
  const summary = group.querySelector(':scope > summary');
  const html = groupSummary(info);
  if (summary.innerHTML !== html) summary.innerHTML = html;
  const container = group.querySelector(':scope > .tool-group-items');
  const existing = new Map([...container.children].map((row) => [row.dataset.seq, row]));
  for (const entry of info.valid) {
    let row = existing.get(String(entry.sequence));
    if (row) {
      if (!isSummary(entry)) updateTool(row, entry, session);
      existing.delete(String(entry.sequence));
    } else {
      const template = document.createElement('template');
      template.innerHTML = renderStep(entry, session);
      row = template.content.firstElementChild;
      container.append(row);
    }
  }
  for (const row of existing.values()) row.remove();
}
