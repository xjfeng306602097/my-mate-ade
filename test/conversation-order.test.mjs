import assert from "node:assert/strict";
import { test } from "node:test";
globalThis.window = { mate: {} };
const { conversationRows, conversationMarkup } = await import("../web/views.js");
const { timeline } = await import("../web/timeline.js");
const { applyEntry } = await import("../web/client.js");
const { renderMarkdown } = await import("../web/rich.js");
const status = { provider: "codex", status: "idle" };
const command = (sequence, offset, state = "completed") => ({
  kind: "activity", sequence, text: "项目命令", tool: { kind: "execute", status: state },
  ...(offset === undefined ? {} : { reply_sequence: 2, reply_offset: offset }),
});
const user = { kind: "user", sequence: 1, text: "天气" };
const answer = { kind: "assistant", sequence: 2, text: "开始检查\n\n**最后总结**" };
const build = (events) => conversationRows(events).map((item) => conversationMarkup(status, item)).join("");

test("one compact command batch in the right place, even for legacy records without offsets", () => {
  for (const offset of [4, undefined]) {
    const commands = Array.from({ length: 8 }, (_, i) => command(i + 3, offset, i ? "completed" : "failed"));
    const html = build([user, answer, ...commands]);
    assert.equal((html.match(/class="tool-group"/g) || []).length, 1);
    assert.equal((html.match(/class="tool-entry"/g) || []).length, 8);
    assert.match(html, /运行 8 条命令.*1 项失败/s);
    assert.doesNotMatch(html, /<details[^>]* open/);
    assert.equal(html.indexOf("开始检查") < html.indexOf("运行 8 条命令"), offset !== undefined);
    assert.ok(html.indexOf("运行 8 条命令") < html.indexOf("<strong>最后总结</strong>"));
    assert.equal((html.match(/最后总结/g) || []).length, 1);
  }
});

test("suppressed activities and repeated tool updates stay grouped, separate prose and turns do not", () => {
  const events = [user, { ...answer, text: "一二三" }, command(3, 1), { kind: "activity", sequence: 4, text: "检查" },
    command(5, 1), command(6, 2), { ...user, sequence: 7 }, command(8), { ...answer, sequence: 9, text: "四" }];
  const shape = () => conversationRows(events).map((row) => row.tools?.length || row.event.text);
  assert.deepEqual(shape(), ["天气", "一", 2, "二", 1, "三", "天气", 1, "四"]);
  const s = { session_id: "id", status: "running", revision: 1, events };
  assert.equal(applyEntry(s, { id: "id", revision: 1, entry: command(6, 1) }), "paint");
  assert.deepEqual(shape(), ["天气", "一", 3, "二三", "天气", 1, "四"]);
});

test("HTML in a reply can open in a browser or an isolated mobile view only via explicit actions", () => {
  const raw = "<html><script>document.title='demo'</script></html>";
  for (const source of [raw, "~~~html\n" + raw + "\n~~~"]) {
    const html = renderMarkdown(source);
    assert.match(html, /data-do="run-html"/);
    assert.match(html, /浏览器打开/);
    assert.match(html, /data-do="preview-code"/);
    assert.doesNotMatch(html, /<script>|<html>/);
  }
  const web = renderMarkdown("[页面](https://example.org/a.html)");
  assert.match(web, /data-do="open-web"/);
  assert.match(web, /data-do="copy-link"/);
  assert.doesNotMatch(renderMarkdown("[页面](file:\/\/\/demo.html)"), /data-do="open-web"/);
  assert.doesNotMatch(renderMarkdown("[页面](javascript:alert)"), /data-do="open-web"/);
  globalThis.window = { AdePhone: {} };
  assert.match(renderMarkdown(raw), /交互/);
});

test("live steer messages render inside the conversation at the reply split boundary and link from timeline", () => {
  const steer = {
    kind: "activity",
    sequence: 3,
    steering: true,
    text: "本轮已接收纠偏指令 · 改用 TypeScript 实现",
    reply_sequence: 2,
    reply_offset: 4,
    created_at: "2026-12-17T03:00:00.000Z",
  };
  const legacySteer = {
    kind: "activity",
    sequence: 4,
    text: "本轮已接收纠偏指令 · 记得补单元测试",
    created_at: "2026-12-17T03:00:05.000Z",
  };
  const events = [user, answer, steer, legacySteer];
  const html = build(events);
  assert.match(html, /class="message user steer" data-seq="3"/);
  assert.match(html, /class="message user steer" data-seq="4"/);
  assert.match(html, /本轮纠偏/);
  assert.match(html, /改用 TypeScript 实现/);
  assert.match(html, /记得补单元测试/);
  assert.doesNotMatch(html, /本轮已接收纠偏指令 · /);
  assert.ok(html.indexOf("开始检查") < html.indexOf("改用 TypeScript 实现"));
  assert.ok(html.indexOf("改用 TypeScript 实现") < html.indexOf("<strong>最后总结</strong>"));

  const logHtml = timeline({ events, turns: 1, provider: "codex", status: "idle" });
  assert.match(logHtml, /<b>本轮纠偏<\/b>/);
  assert.match(logHtml, /data-do="jump-entry" data-seq="3"/);
});
