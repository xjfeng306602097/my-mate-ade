// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { homedir } from "node:os";
import { environment, findCommand } from "../agents/discovery.js";
import { launch, type CLI, type Frame } from "../agents/process.js";
import { isolateEnvironment } from "../agents/temporary-profile.js";
import type { QuotaWindow } from "./types.js";

const unavailable = () => new Error("暂时无法获取 Codex 账号额度。");
function record(value: unknown): value is Frame {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function projectWindow(value: unknown, label: string): QuotaWindow | undefined {
  if (!record(value)) return;
  const { usedPercent, windowDurationMins: minutes, resetsAt } = value;
  if (
    typeof usedPercent !== "number" ||
    !Number.isFinite(usedPercent) ||
    usedPercent < 0 ||
    usedPercent > 100
  )
    return;
  const window: QuotaWindow = { label, usedPercent };
  if (minutes != null) {
    if (typeof minutes !== "number" || !Number.isSafeInteger(minutes) || minutes <= 0) return;
    window.windowMinutes = minutes;
    window.label =
      minutes % 1440 === 0
        ? minutes / 1440 + " 天"
        : minutes % 60 === 0
          ? minutes / 60 + " 小时"
          : minutes + " 分钟";
  }
  if (resetsAt != null) {
    // Codex returns Unix seconds. Reject milliseconds and unrepresentable dates.
    if (
      typeof resetsAt !== "number" ||
      !Number.isSafeInteger(resetsAt) ||
      resetsAt <= 0 ||
      resetsAt > 253402300799
    )
      return;
    window.resetsAt = new Date(resetsAt * 1000).toISOString();
  }
  return window;
}

// Never forward account, plan, balance, arbitrary limit names or server errors.
// The keyed map can repeat the main limits. Prefer the canonical pair.
function project(result: Frame): QuotaWindow[] {
  const keyed = result.rateLimitsByLimitId;
  const limits = result.rateLimits ?? (record(keyed) ? keyed.codex : undefined);
  if (!record(limits)) throw unavailable();
  const windows = [
    projectWindow(limits.primary, "主要额度"),
    projectWindow(limits.secondary, "次要额度"),
  ].filter((w) => w !== undefined);
  if (!windows.length) throw unavailable();
  return windows;
}

// No model lookup, thread or turn is needed for the read-only account request.
export async function readCodexQuota(cli: CLI, signal: AbortSignal): Promise<QuotaWindow[]> {
  function send(msg: Frame) {
    signal.throwIfAborted();
    cli.input.write(JSON.stringify(msg) + "\n");
  }
  let id = 1;
  send({ id, method: "initialize", params: { clientInfo: { name: "my_mate_ade", version: "1" } } });
  for await (const msg of cli.output) {
    signal.throwIfAborted();
    if (msg.method !== undefined || msg.id !== id) continue;
    if (msg.error || !record(msg.result)) throw unavailable();
    if (id === 2) return project(msg.result);
    send({ method: "initialized" });
    send({ id: ++id, method: "account/rateLimits/read", params: {} });
  }
  throw unavailable();
}

export async function codexQuota(signal: AbortSignal, account?:string): Promise<QuotaWindow[]> {
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
  try {
    bounded.throwIfAborted();
    const command = findCommand("codex");
    if (!command) throw unavailable();
    const env=environment("codex",command);
    if (account) isolateEnvironment(env,account);
    const cli = launch(
      { file: command.file, args: [...command.args, "app-server", "--stdio"] },
      account || homedir(),
      env,
      bounded,
      false,
      { maxStreamBytes: 8 * 1024 * 1024, maxEventChars: 2 * 1024 * 1024 }
    );
    try {
      return await readCodexQuota(cli, bounded);
    } finally {
      await cli.dispose();
    }
  } catch {
    signal.throwIfAborted();
    throw unavailable();
  }
}
