// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { environment, findCommand, type Command } from "../agents/discovery.js";
import { isolateEnvironment } from "../agents/temporary-profile.js";
import type { QuotaWindow } from "./types.js";

const run = promisify(execFile);
const unavailable = () => new Error("暂时无法获取 Antigravity 账号额度。");

// Never expose free-form group names, account descriptions or raw CLI replies.
// Antigravity's top-level usage counts this command's tokens, not the account limits.
function project(raw: string): QuotaWindow[] {
  const result = JSON.parse(raw);
  const groups = result?.command?.data?.groups;
  if (result?.status !== "SUCCESS" || result?.command?.name !== "usage" || !Array.isArray(groups))
    throw unavailable();
  const windows: QuotaWindow[] = [];
  for (const [index, group] of groups.slice(0, 16).entries()) {
    if (!Array.isArray(group?.buckets)) continue;
    const family =
      group.name === "Gemini Models"
        ? "Gemini"
        : group.name === "Claude and GPT models"
          ? "Claude 和 GPT"
          : "分组 " + (index + 1);
    for (const bucket of group.buckets) {
      const remaining = bucket?.remaining_fraction;
      if (!Number.isFinite(remaining) || remaining < 0 || remaining > 1) continue;
      const minutes = bucket.window === "weekly" ? 10080 : bucket.window === "5h" ? 300 : undefined;
      if (!minutes) continue;
      const window: QuotaWindow = {
        label: family + (minutes === 300 ? " · 5 小时" : " · 7 天"),
        windowMinutes: minutes,
        usedPercent: Math.round((1 - remaining) * 10000) / 100,
      };
      const reset = bucket.reset_time;
      if (typeof reset === "string" && /^\d{4}-\d\d-\d\dT/.test(reset) && Number.isFinite(Date.parse(reset)))
        window.resetsAt = new Date(reset).toISOString();
      windows.push(window);
      if (windows.length === 32) return windows;
    }
  }
  return windows;
}

export async function readAntigravityQuota(command: Command, signal: AbortSignal, account?: string): Promise<QuotaWindow[]> {
  try {
    signal.throwIfAborted();
    const env = environment("antigravity", command);
    if (account) isolateEnvironment(env, account);
    const request = run(command.file, [...command.args, "usage", "--json"], {
      cwd: account || homedir(),
      env,
      windowsHide: true,
      timeout: 15_000,
      signal,
      killSignal: "SIGKILL",
      maxBuffer: 256 * 1024,
    });
    request.child.stdin?.on("error", () => {}).end();
    const { stdout } = await request;
    signal.throwIfAborted();
    return project(stdout);
  } catch {
    signal.throwIfAborted();
    throw unavailable();
  }
}

export async function antigravityQuota(signal: AbortSignal, account?: string): Promise<QuotaWindow[]> {
  const command = findCommand("antigravity");
  if (!command) throw unavailable();
  return readAntigravityQuota(command, signal, account);
}
