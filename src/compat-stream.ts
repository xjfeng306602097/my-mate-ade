// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { AgentFailure, MAX_REPLY_CHARS, replyLimitFailure } from "./agents/failure.js";

type Protocol = "openai_compat" | "anthropic_compat";
type Reply = { text: string; inputTokens: number | null; outputTokens: number | null; reportedModel?: string };
type ResponseLike = {
  body?: ReadableStream<Uint8Array> | null;
  headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
};

function invalid(): never {
  // Never include a raw SSE frame, provider error body or echoed prompt in a diagnostic.
  throw new AgentFailure("兼容接口返回了无效或不完整的响应。", "connection", "请核对服务端协议与连接，再决定是否重试。");
}

function decode(raw: string) {
  try { return JSON.parse(raw); } catch { return invalid(); }
}

// A single request can yield either SSE or a normal JSON completion. Do not
// retry a POST on a parse error, especially after a partial reply was shown.
export async function readCompatReply(
  response: ResponseLike, protocol: Protocol, signal: AbortSignal, onText?: (delta: string) => void,
): Promise<Reply> {
  const anthropic = protocol === "anthropic_compat";
  const reply: Reply = { text: "", inputTokens: null, outputTokens: null };
  let stopped = false;
  let finishReason = "";

  const add = (text: unknown) => {
    if (text == null || text === "") return;
    if (typeof text !== "string") invalid();
    if (reply.text.length + text.length > MAX_REPLY_CHARS) throw replyLimitFailure("兼容接口");
    signal.throwIfAborted();
    reply.text += text;
    onText?.(text);
  };
  const metadata = (data: any) => {
    if (typeof data?.model === "string" && data.model.trim()) reply.reportedModel = data.model.trim().slice(0, 256);
    const input = data?.usage?.[anthropic ? "input_tokens" : "prompt_tokens"];
    const output = data?.usage?.[anthropic ? "output_tokens" : "completion_tokens"];
    if (Number.isSafeInteger(input) && input >= 0) reply.inputTokens = input;
    if (Number.isSafeInteger(output) && output >= 0) reply.outputTokens = output;
  };
  const finish = (reason: unknown) => {
    if (reason == null) return;
    if (typeof reason !== "string") invalid();
    if (["length", "max_tokens", "model_context_window_exceeded"].includes(reason))
      throw new AgentFailure("兼容接口已达到生成长度上限，回复不完整。", "execution", "请缩小任务或提高服务端输出上限。");
    if (["content_filter", "refusal", "safety"].includes(reason))
      throw new AgentFailure("服务端已中止回复，未获得完整内容。");
    // A proxy may emit an explicit failure reason followed by a valid
    // transport terminator. Only a completed generation can finish a DAG step.
    if (finishReason && finishReason !== reason) invalid();
    if (anthropic ? !["end_turn", "stop_sequence"].includes(reason) : reason !== "stop") invalid();
    finishReason = reason;
  };
  const openAIText = (message: any) => {
    if (message?.refusal) finish("refusal");
    if (message?.function_call || (message?.tool_calls != null &&
        (!Array.isArray(message.tool_calls) || message.tool_calls.length))) invalid();
    add(message?.content);
  };
  const accept = (data: any, stream: boolean, event = "") => {
    if (!data || typeof data !== "object" || data.error || data.type === "error" || event === "error") invalid();
    metadata(data);
    if (!stream) {
      finish(anthropic ? data.stop_reason : data.choices?.[0]?.finish_reason);
      if (anthropic) {
        if (!Array.isArray(data.content)) invalid();
        if (data.content.some((block: any) => block?.type === "tool_use" || block?.type === "refusal")) invalid();
        add(data.content.filter((block: any) => block?.type === "text" && typeof block.text === "string")
          .map((block: any) => block.text).join(""));
      } else openAIText(data.choices?.[0]?.message);
      stopped = true;
    } else if (anthropic) {
      switch (data.type || event) {
        case "message_start": metadata(data.message); break;
        case "content_block_start":
          if (data.content_block?.type === "tool_use" || data.content_block?.type === "refusal") invalid();
          if (data.content_block?.type === "text") add(data.content_block.text);
          break;
        case "content_block_delta":
          if (data.delta?.type === "input_json_delta") invalid();
          if (data.delta?.type === "text_delta") add(data.delta.text);
          break;
        case "message_delta": finish(data.delta?.stop_reason); break;
        case "message_stop": stopped = true; break;
      }
    } else {
      if (data.choices != null && !Array.isArray(data.choices)) invalid();
      const choice = data.choices?.find((item: any) => item && (item.index ?? 0) === 0);
      if (choice) {
        if (choice.error || (finishReason && choice.delta?.content)) invalid();
        openAIText(choice.delta);
        finish(choice.finish_reason);
      }
    }
  };

  signal.throwIfAborted();
  if (!response.body) {
    accept(await response.json(), false);
  } else {
    const reader = response.body.getReader();
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let buffer = "", event = "", frame = "", bytes = 0, scanned = 0;
      let mode = /^text\/event-stream\b/i.test(response.headers?.get("content-type") || "") ? "sse" : "";
      function dispatch() {
        if (frame) {
          if (frame.trim() === "[DONE]" && !anthropic && event !== "error") stopped = true;
          else accept(decode(frame), true, event);
        } else if (event === "error") invalid();
        event = frame = "";
      }
      function line(value: string) {
        if (!value) return dispatch();
        const i = value.indexOf(":");
        const field = i < 0 ? value : value.slice(0, i);
        const content = i < 0 ? "" : value.slice(i + 1).replace(/^ /, "");
        if (field === "event") event = content;
        if (field === "data") frame += content + "\n";
        if (frame.length > 1024 * 1024) invalid();
      }
      while (!stopped) {
        const { done, value } = await reader.read();
        signal.throwIfAborted();
        bytes += value?.byteLength ?? 0;
        if (bytes > 16 * 1024 * 1024) invalid();
        const chunk = decoder.decode(value, { stream: !done });
        if (!mode && chunk.trimStart()) mode = chunk.trimStart().startsWith("{") ? "json" : "sse";
        if (!mode && !done) continue;
        buffer += chunk;
        if (mode === "sse") {
          // A CRLF may straddle two transport chunks. Retain a trailing CR
          // until the next chunk so it cannot dispatch a frame twice.
          let start = 0, i = scanned;
          for (; i < buffer.length && !stopped; i++) {
            if (buffer[i] !== "\r" && buffer[i] !== "\n") continue;
            if (buffer[i] === "\r" && i === buffer.length - 1 && !done) break;
            line(buffer.slice(start, i));
            if (buffer[i] === "\r" && buffer[i + 1] === "\n") i++;
            start = i + 1;
          }
          scanned = i - start;
          buffer = buffer.slice(start);
          if (buffer.length > 1024 * 1024) invalid();
          if (done && !stopped) {
            if (buffer) line(buffer);
            if (!stopped) dispatch();
          }
        } else if (done) accept(decode(buffer), false);
        if (done) break;
      }
    } catch (err) {
      signal.throwIfAborted();
      if (err instanceof AgentFailure) throw err;
      invalid();
    } finally {
      signal.removeEventListener("abort", cancel);
      cancel();
      reader.releaseLock();
    }
  }
  signal.throwIfAborted();
  if (!stopped && (anthropic || !finishReason)) invalid();
  if (!reply.text.trim()) throw new AgentFailure("兼容接口未返回有效文本内容。");
  return reply;
}
