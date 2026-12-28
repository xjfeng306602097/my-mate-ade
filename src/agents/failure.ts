// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import type { ErrorCategory } from "../diagnostics.js";
import type { Provider } from "./discovery.js";
import { CliStreamError } from "./process.js";

export const MAX_REPLY_CHARS = 100_000;

export class AgentFailure extends Error {
  constructor(
    message: string,
    readonly category: ErrorCategory = "execution",
    readonly nextAction?: string,
    /** The OS failed to start the child. No prompt could have been accepted. */
    readonly beforeLaunch = false,
    readonly retryAfterMs?: number
  ) {
    super(message);
  }
}

export function explainFailure(error: unknown, fallback: string) {
  return error instanceof AgentFailure ? error.message : fallback;
}

export function providerLabel(provider: Provider | string): string {
  return (
    ({
      codex: "Codex",
      claude: "Claude Code",
      gemini: "Gemini CLI",
      antigravity: "Antigravity",
    } as Record<string, string>)[provider] ?? provider
  );
}

function formatLimit(bytes: number | undefined, fallbackMb: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return `${fallbackMb} MB`;
  if (bytes >= 1024 * 1024) return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
  if (bytes >= 1024) return `${Math.round((bytes / 1024) * 10) / 10} KB`;
  return `${bytes} B`;
}

export function cliStreamFailure(error: unknown, label = "本机 Agent"): AgentFailure | undefined {
  if (!(error instanceof CliStreamError)) return undefined;
  if (error.code === "stream_too_large") {
    const limit = formatLimit(error.limitBytes, 512);
    return new AgentFailure(
      `${label} 单轮输出流超过 ${limit} 安全限制，本轮已中止。通常是命令产生了巨量或循环输出，请缩小范围或拆分任务后重试。`,
      "execution",
      "请减少单条命令的输出规模（如避免全盘递归打印）或拆分成多轮执行后重试。"
    );
  }
  if (error.code === "event_too_large") {
    const limit = formatLimit(error.limitBytes, 32);
    return new AgentFailure(
      `${label} 返回的单条协议事件超过 ${limit} 限制，本轮已中止。请缩小单步改动或命令输出规模后重试。`,
      "execution",
      "请避免单步输出超大完整内容，缩小操作范围或分步执行后重试。"
    );
  }
  return new AgentFailure(
    `${label} 输出了无法解析的协议事件，本轮已中止。请检查本机 CLI 版本后重试。`,
    "execution",
    "请检查本机 CLI 是否输出了非协议内容或存在版本不兼容，确认后重试。"
  );
}

export function replyLimitFailure(label = "本机 Agent"): AgentFailure {
  return new AgentFailure(
    `${label} 本轮回复文本超过 ${MAX_REPLY_CHARS.toLocaleString("en-US")} 字符限制，未能继续接收。请缩小任务范围或分步执行。`,
    "execution",
    "请将长报告或大范围任务拆分成多轮，或让 Agent 把详细内容写入项目文件后再做简要总结。"
  );
}
