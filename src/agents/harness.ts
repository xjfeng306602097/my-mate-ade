// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { isExtensionProvider, type Provider } from "./discovery.js";
import type { Turn } from "./native.js";

type Option = { id: string; name: string; description: string; elevated?: boolean };
const levels = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
const basic = ["low", "medium", "high"];
const extended = [...basic, "xhigh"];

// Project both CLI and disk data onto the same finite set of native level IDs.
// An empty list explicitly disables the family fallback. Missing metadata does not.
export function modelEfforts(provider: Provider, rows: unknown) {
  if (!Array.isArray(rows) || (provider !== "codex" && provider !== "claude")) return;
  const supported = new Set(rows.map(row => typeof row === "string" ? row : row?.effort ?? row?.reasoningEffort));
  // Claude's --effort accepts these five values. supportsThinkingOff
  // describes another CLI capability, not an additional effort value.
  const ids = provider === "claude" ? [...extended, "max"] : levels;
  return ids.filter(level => supported.has(level));
}

function effortIds(provider: Provider, model?: string, supported?: readonly string[]) {
  if (supported) return modelEfforts(provider, supported) ?? [];
  const id = model?.toLowerCase().replace(/\[1m\]$/, "");
  if (provider === "codex") {
    if (!id) return extended;
    if (/^gpt-(?:6(?:\.\d+)?|5\.6)-(?:sol|astra|terra)$/.test(id)) return [...extended, "max", "ultra"];
    if (/^gpt-(?:6|5\.6)-luna$/.test(id)) return [...extended, "max"];
    if (/^gpt-5\.[2-5](?:-codex)?$|^gpt-5\.1-codex-max$/.test(id)) return extended;
    if (/^gpt-5(?:\.1)?(?:-codex)?$/.test(id)) return basic;
  }
  if (provider === "claude") {
    if (!id || id === "sonnet" || id === "opus") return basic;
    if (/^claude-(?:opus|sonnet)-4-6$/.test(id)) return [...basic, "max"];
    if (/^claude-(?:opus-4-[78]|(?:opus|sonnet|mythos|fable)-5(?:-[125])?|haiku-5-5)$/.test(id))
      return [...extended, "max"];
  }
  // Gemini has no CLI effort flag. Antigravity ACP publishes complete
  // model/effort variants, selected as exact model IDs in the model picker.
  return [];
}

const full: Option = {
  id: "full", name: "Full access", elevated: true,
  description: "仅本轮。可执行命令、访问网络及项目外文件，需在电脑上单独确认。",
};
const planning = { id: "plan", name: "Plan", description: "只读检查项目并制定计划，禁止修改项目文件。" };
// Older ADE project sessions store "default" for Claude/Gemini auto-edit.
// Keep that meaning on resume and use a distinct ID for manual approval.
const edits = { id: "default", name: "Accept edits", description: "自动接受项目文件编辑，不开放终端命令。" };
function modes(provider: Provider, project: boolean): Option[] {
  if (isExtensionProvider(provider)) {
    return [
      {
        id: "default",
        name: project ? "扩展默认（受限）" : "仅对话",
        description: "HTTP 兼容接口可对话、规划与只读复核。ACP 扩展客户端绑定项目后默认放行浏览器能力。",
      },
      ...(project ? [planning] : []),
    ];
  }
  if (!project) return [{ id: "default", name: "仅对话", description: "未选择项目，不开放项目工具。" }];
  switch (provider) {
    case "codex":
      return [
        { id: "default", name: "Auto", description: "在项目沙箱内编辑文件和执行命令，不允许联网或提权。" },
        { id: "read-only", name: "Plan", description: "在只读沙箱中检查项目并制定计划，不允许写入或联网。" },
        full,
      ];
    case "claude":
      return [
        { id: "manual", name: "Default", description: "按 Claude Code 的设置询问项目文件操作权限，不开放终端命令。" },
        edits,
        { id: "auto", name: "Auto", description: "由 Claude Code 判断项目文件操作是否可执行，不开放终端命令。" },
        planning,
        full,
      ];
    case "gemini":
      return [edits, planning];
    case "antigravity":
      return [
        { id: "default", name: "Default", description: "按 Antigravity 的设置，在需要时逐次确认工具请求。" },
        { id: "accept-edits", name: "Accept edits", description: "自动接受工作区文件编辑，其他操作按需询问。" },
        { id: "auto", name: "Auto", description: "自动接受编辑和安全命令，不可逆操作需要确认。" },
        { id: "plan", name: "Plan", description: "先制定计划。此模式不保证文件系统只读。" },
        full,
      ];
  }
}

export function harnessOptions(provider: Provider, model: string | undefined, project: boolean, supported?: readonly string[]) {
  const efforts: Option[] = [{
    id: "default", name: "default",
    description: provider === "claude" && !model && (!supported || supported.includes("low"))
      ? "low" : "default",
  }];
  for (const id of effortIds(provider, model, supported))
    efforts.push({ id, name: id, description: id });
  return { modes: modes(provider, project).map(item => ({ ...item })), efforts };
}

export function codexSandbox(project: boolean, mode?: string) {
  if (!project || mode === "read-only") return "read-only";
  return mode === "full" ? "danger-full-access" : "workspace-write";
}

// An RPC object cannot set this process-local property. Only the session
// supervisor attaches it after checking the active project and device grant.
export const delegatedWrite = Symbol("authorized team write");
export function checkTurnOptions(input: Turn) {
  const { modes, efforts } = harnessOptions(input.provider, input.model, Boolean(input.workspacePath), input.supportedEfforts);
  const mode = modes.find(item => item.id === (input.mode ?? "default"));
  if (!mode || !efforts.some(item => item.id === (input.effort ?? "default")))
    throw new Error("不支持当前工作模式或思考强度。");
  // Recheck at the CLI boundary after the registered project has been resolved.
  if (mode.elevated && (input.allowElevated !== true || !input.workspaceId || !input.ownerId ||
    (input.nodeId !== undefined && input[delegatedWrite] !== (input.isolated ? "working-copy" : true)) || input.threadId !== null))
    throw new Error("完全访问仅可用于单独确认的项目会话。");
}
