// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import type { Provider } from "./agents/discovery.js";
import { harnessOptions } from "./agents/harness.js";
import type { Level } from "./project-access.js";

export type EntryPermission = {
  entry: "execute" | "reassign" | "review" | "preview" | "terminal";
  label: string;
  allowed: boolean;
  scope: string;
  source: "desktop_local" | "remembered" | "temporary" | "inherited" | "read_only_recheck" | "paired_artifact" | "none";
  expires: "persistent" | "service_exit" | "turn_end" | "none";
  denial_reason?: string;
  remediation?: string;
};

export type ProviderAccess = {
  provider: Provider;
  supported: boolean;
  available: boolean;
  remembered: boolean;
  temporary: boolean;
  effective: boolean;
  source: "remembered" | "temporary" | "none";
  expires: "persistent" | "service_exit" | "none";
};

export type PermissionReport = {
  device: {
    id: string;
    kind: "desktop" | "mobile" | "browser";
    label: string;
  };
  workspace?: {
    id: string;
    name: string;
    authorized: boolean;
  };
  project_level: Level;
  project_persistence: "local_host" | "remembered" | "temporary" | "none";
  full_access: ProviderAccess[];
  team_inheritance?: {
    inherited_full_access: boolean;
    allowed_kinds: string[];
    blocked_kinds: string[];
    read_only_continuation: boolean;
    note: string;
  };
  entries: EntryPermission[];
};

const levelOrder: Record<Level, number> = { none: 0, read: 1, edit: 2, shell: 3 };
const levelNames: Record<Level, string> = {
  none: "仅会话与已引用产物",
  read: "浏览与对比",
  edit: "浏览和编辑",
  shell: "编辑与终端",
};

export function diagnosePermissions(input: {
  clientId?: string;
  workspace?: { id: string; name: string; authorized: boolean };
  projectLevel: Level;
  projectRemembered?: boolean;
  providers: Array<{
    provider: Provider;
    available: boolean;
    remembered: boolean;
    temporary: boolean;
    canElevate: boolean;
  }>;
  team?: {
    fullAccess?: boolean;
    reviewOnlyAction?: string;
  };
}): PermissionReport {
  const id = input.clientId || "desktop";
  const kind: PermissionReport["device"]["kind"] = id.startsWith("mobile:")
    ? "mobile"
    : id === "desktop"
      ? "desktop"
      : "browser";
  const label = kind === "desktop" ? "当前桌面端" : kind === "mobile" ? "已配对手机 (" + id.slice(7, 15) + ")" : "兼容浏览器";
  const level = kind === "desktop" ? "shell" : input.projectLevel;
  const project_persistence: PermissionReport["project_persistence"] =
    kind === "desktop" ? "local_host" : level === "none" ? "none" : input.projectRemembered ? "remembered" : "temporary";
  const wsAuthorized = Boolean(input.workspace?.authorized);

  const full_access: ProviderAccess[] = input.providers.map(p => {
    const supported = harnessOptions(p.provider, undefined, true).modes.some(m => m.elevated);
    const effective = supported && p.available && p.canElevate && (p.remembered || p.temporary);
    return {
      provider: p.provider,
      supported,
      available: p.available,
      remembered: p.remembered,
      temporary: p.temporary,
      effective,
      source: p.remembered ? "remembered" : p.temporary ? "temporary" : "none",
      expires: p.remembered ? "persistent" : p.temporary ? "service_exit" : "none",
    };
  });

  const canShell = wsAuthorized && levelOrder[level] >= 3;
  const canRead = wsAuthorized && levelOrder[level] >= 1;
  const hasFull = full_access.some(p => p.effective);
  const readOnlyRecheck = Boolean(input.team?.reviewOnlyAction);
  const teamFull = Boolean(input.team?.fullAccess);

  const entries: EntryPermission[] = [
    {
      entry: "execute",
      label: "执行任务",
      allowed: wsAuthorized && (!teamFull || canShell),
      scope: teamFull ? "实施节点继承 Full access" : wsAuthorized ? "项目目录标准权限" : "未绑定项目",
      source: kind === "desktop" ? "desktop_local" : teamFull ? (hasFull ? (full_access.some(p => p.remembered) ? "remembered" : "temporary") : "inherited") : "paired_artifact",
      expires: kind === "desktop" ? "persistent" : project_persistence === "remembered" ? "persistent" : "service_exit",
      ...(!wsAuthorized ? {
        denial_reason: "当前会话未绑定授权项目目录。",
        remediation: "请在桌面端打开或授权项目目录后再执行。",
      } : teamFull && !canShell ? {
        denial_reason: "该协作启用了 Full access，此设备缺少项目「编辑与终端」权限。",
        remediation: "请在桌面「项目工作台 → 手机权限」授予该设备「编辑与终端」。",
      } : {}),
    },
    {
      entry: "reassign",
      label: "改派与返工",
      allowed: wsAuthorized && (!teamFull || canShell || readOnlyRecheck),
      scope: readOnlyRecheck ? "仅只读复验改派" : teamFull ? "实施节点改派（含 Full access 校验）" : "协作分工调整",
      source: readOnlyRecheck ? "read_only_recheck" : kind === "desktop" ? "desktop_local" : project_persistence === "remembered" ? "remembered" : "temporary",
      expires: readOnlyRecheck ? "turn_end" : project_persistence === "remembered" || kind === "desktop" ? "persistent" : "service_exit",
      ...(!wsAuthorized ? {
        denial_reason: "缺少已授权项目目录。",
        remediation: "请先绑定有效项目目录。",
      } : teamFull && !canShell && !readOnlyRecheck ? {
        denial_reason: "改派实施节点需要该项目的「编辑与终端」权限。",
        remediation: "请在桌面授予「编辑与终端」，或取消继承 Full access 后再改派。",
      } : {}),
    },
    {
      entry: "review",
      label: "独立验收与复验",
      allowed: wsAuthorized || !input.workspace,
      scope: readOnlyRecheck ? "纯只读复验（免终端/写入权限）" : "独立只读核验",
      source: readOnlyRecheck ? "read_only_recheck" : kind === "desktop" ? "desktop_local" : "paired_artifact",
      expires: "turn_end",
      ...(input.workspace && !wsAuthorized ? {
        denial_reason: "项目目录授权已撤销。",
        remediation: "请在桌面端重新授权该项目。",
      } : {}),
    },
    {
      entry: "preview",
      label: "产物与文件预览",
      allowed: wsAuthorized,
      scope: canRead ? "项目文件浏览、差异对比与会话产物预览" : "仅已引用会话产物预览（直接浏览项目文件受限）",
      source: canRead ? (kind === "desktop" ? "desktop_local" : project_persistence === "remembered" ? "remembered" : "temporary") : "paired_artifact",
      expires: kind === "desktop" || project_persistence === "remembered" ? "persistent" : "service_exit",
      ...(!wsAuthorized ? {
        denial_reason: "项目目录未授权或已移除。",
        remediation: "请在桌面端重新授权项目目录。",
      } : !canRead ? {
        denial_reason: "未获「浏览与对比」权限，无法直接浏览任意项目文件或 Git 差异（已完成回复明确引用的产物仍可预览）。",
        remediation: "如需查看代码差异，请在桌面「项目工作台 → 手机权限」授予「浏览与对比」。",
      } : {}),
    },
    {
      entry: "terminal",
      label: "共享终端与本机命令",
      allowed: canShell,
      scope: canShell ? levelNames[level] : "未授权",
      source: canShell ? (kind === "desktop" ? "desktop_local" : project_persistence === "remembered" ? "remembered" : "temporary") : "none",
      expires: canShell ? (kind === "desktop" || project_persistence === "remembered" ? "persistent" : "service_exit") : "none",
      ...(!canShell ? {
        denial_reason: !wsAuthorized ? "项目目录未授权。" : "当前设备在该项目的权限等级为「" + levelNames[level] + "」，不足以使用终端或执行本机命令。",
        remediation: "请在桌面「项目工作台 → 手机权限」为该设备选择「编辑与终端」并应用。",
      } : {}),
    },
  ];

  return {
    device: { id, kind, label },
    ...(input.workspace ? { workspace: input.workspace } : {}),
    project_level: level,
    project_persistence,
    full_access,
    ...(input.team ? {
      team_inheritance: {
        inherited_full_access: teamFull,
        allowed_kinds: teamFull ? ["write"] : [],
        blocked_kinds: ["plan", "inspect", "review", "test"],
        read_only_continuation: readOnlyRecheck,
        note: readOnlyRecheck
          ? "当前仅剩只读独立验收，不会触发自动返工，手机端无需额外申请终端或写入权限。"
          : teamFull
            ? "主会话授权的 Full access 仅由允许的实施节点继承，规划、排查、独立验收与项目测试不得借此提权。"
            : "当前协作使用标准项目权限，所有节点均受项目目录边界约束。",
      },
    } : {}),
    entries,
  };
}
