// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { AdeError } from "./agents/index.js";

export const projectMethods = new Set([
  "project.access", "project.list", "project.search", "project.read", "project.page", "project.download", "project.save", "project.changes", "project.diff",
  "terminal.list", "terminal.open", "terminal.read", "terminal.write", "terminal.resize", "terminal.stop", "terminal.rename",
  "live.open", "live.frame", "live.click", "live.inspect", "live.scroll", "live.close",
  "live.interact", "live.accept", "live.ports", "live.renew", "git.request",
]);
export type Level = "none" | "read" | "edit" | "shell";
const levels: Level[] = ["none", "read", "edit", "shell"];

// A pairing is not a shell grant. Only the desktop IPC handler can grant
// additional access, never a device-supplied identity or a browser cookie.
// The desktop restores only explicit, saved grants for known device/project pairs.
export class ProjectAccess {
  private grants = new Map<string, Map<string, Level>>();
  level(device: string, workspace: string): Level {
    return this.grants.get(device)?.get(workspace) ?? "none";
  }
  set(device: string, workspace: string, level: unknown) {
    if (!device || !workspace || !levels.includes(level as Level)) throw new AdeError(400, "权限设置无效。");
    const projects = this.grants.get(device) ?? new Map<string, Level>();
    if (level === "none") projects.delete(workspace);
    else projects.set(workspace, level as Level);
    if (projects.size) this.grants.set(device, projects);
    else this.grants.delete(device);
  }
  check(device: string, workspace: string, method: string) {
    if (!projectMethods.has(method)) throw new AdeError(403, "不支持此操作。");
    const required = method.startsWith("terminal.") || method.startsWith("live.") || method === "git.request" ? 3 : method === "project.save" ? 2 : 1;
    if (levels.indexOf(this.level(device, workspace)) < required)
      throw new AdeError(403, "此操作需要「" + ["","浏览与对比","浏览和编辑","编辑与终端"][required] +
        "」。请在桌面「项目工作台 → 手机权限」为这台手机授权，再刷新重试。");
  }
  removeWorkspace(id: string) {
    for (const device of this.grants.keys()) this.set(device, id, "none");
  }
  removeDevice(device: string) { this.grants.delete(device); }
  clear() { this.grants.clear(); }
}
