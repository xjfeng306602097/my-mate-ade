// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import type { ToolActivity } from "./tool-activity.js";

const chatIdleMinutes = 15;
const toolIdleMinutes = 60;

// A single deadline for this chat turn, including the native process. Tool
// calls can overlap, so finishing one must not shorten another's idle window.
export function watchChatIdle(parent: AbortSignal) {
  const timeout = new AbortController();
  const signal = AbortSignal.any([parent, timeout.signal]);
  const running = new Set<number>();
  let timer: ReturnType<typeof setTimeout>;
  let closed = false;

  function progress(event?: { toolCall?: number; tool?: Pick<ToolActivity, "status"> }) {
    if (closed || signal.aborted) return;
    if (event?.tool && event.toolCall !== undefined) {
      if (event.tool.status === "running") running.add(event.toolCall);
      else running.delete(event.toolCall);
    }
    clearTimeout(timer);
    const minutes = running.size ? toolIdleMinutes : chatIdleMinutes;
    timer = setTimeout(() => timeout.abort(new DOMException("Chat idle", "TimeoutError")), minutes * 60_000);
    timer.unref?.();
  }

  function close() {
    closed = true;
    clearTimeout(timer);
  }

  progress();
  return {
    signal, progress, close,
    queued(waiting:boolean) {
      if (waiting) clearTimeout(timer);
      else progress();
    },
    message: () => running.size
      ? `工具运行期间连续 ${toolIdleMinutes} 分钟没有新进度，本轮已超时。请先检查工具执行结果。`
      : `连续 ${chatIdleMinutes} 分钟未收到 Agent 的新进度，本轮已超时。请先检查已有改动。`,
  };
}
