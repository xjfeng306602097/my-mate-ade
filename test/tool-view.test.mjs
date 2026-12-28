import assert from "node:assert/strict";
import { test } from "node:test";
import { isTool, renderTool, updateTool, toolCopyText } from "../web/tool-view.js";

const event = {
  sequence: 12,
  kind: "activity",
  created_at: "2026-12-12T00:00:00Z",
  text: "项目命令已开始",
  provider: "codex",
  tool: { kind: "execute", status: "running", program: "git" },
};

test("only recognized tool activities become expandable timeline rows, including previous log labels", () => {
  assert.ok(isTool(event));
  const html = renderTool(event);
  assert.match(html, /^<details class="tool-entry" data-seq="12" data-state="running">/);
  assert.match(html, /运行命令 · git.*运行中.*Codex/s);
  assert.match(html, /data-do="copy-tool"/);
  for (const text of ["文件变更已完成", "正在使用项目工具", "本次工具操作未获授权。", "项目命令失败"]) {
    const legacy = renderTool({ ...event, tool: undefined, text });
    assert.ok(legacy.includes(text));
    assert.doesNotMatch(legacy, /data-state="running"/);
  }
  for (const text of ["Codex 已开始处理", "Codex 正在重新连接服务…", "项目命令失败<script>"]) {
    assert.equal(renderTool({ ...event, tool: undefined, text }), "");
  }
  for (const kind of ["user", "assistant", "supervisor", "error"]) {
    assert.equal(isTool({ ...event, kind }), false);
  }
});

test("cards never trust arbitrary native strings or embedded HTML", () => {
  const unsafe = '</pre><img src=x onerror=alert(1)>';
  const html = renderTool({
    ...event, text: unsafe, provider: "__proto__", created_at: unsafe,
    tool: {
      kind: "read", status: unsafe, program: "private", rawOutput: unsafe, command: unsafe,
      fields: unsafe, files: unsafe, exitCode: unsafe, durationMs: unsafe, outputBytes: unsafe,
    },
  });
  assert.match(html, /读取文件.*结果未知/s);
  assert.doesNotMatch(html, /onerror|private|__proto__|<img/);
  assert.equal(renderTool({ ...event, sequence: unsafe }), "");
  assert.equal(renderTool({ ...event, text: unsafe, tool: { kind: "constructor" } }), "");
});

test("terminal updates preserve the expanded row, copy focus and scrolling and expose only the safe summary", () => {
  const summary = {};
  const body = { textContent: "", scrollTop: 8 };
  const button = { closest: () => row };
  const parts = {
    summary, ".tool-info": body, ".tool-title": { textContent: "运行命令 · git" },
    ".tool-status": { textContent: "失败" },
  };
  const row = { open: true, dataset: {}, querySelector: (selector) => parts[selector] };
  const tool = { ...event.tool, status: "failed", exitCode: 2, durationMs: 1020, outputBytes: 123, fields: 1 };
  updateTool(row, { ...event, tool, text: "PRIVATE" });
  assert.equal(row.open, true);
  assert.equal(body.scrollTop, 8);
  assert.equal(row.dataset.state, "failed");
  assert.match(summary.innerHTML, /失败/);
  const copy = toolCopyText(button);
  assert.match(copy, /运行命令 · git\n失败\nCodex.*1 个参数.*退出码 +2.*123 字节.*1.02 秒/s);
  assert.doesNotMatch(copy, /PRIVATE|复制摘要/);
  assert.match(renderTool(event, { status: "idle" }), /结果未知/);
  assert.match(renderTool({ ...event, tool: { ...tool, permission: "approved" } }), /仅允许本次操作/);
});
