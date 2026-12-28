import assert from "node:assert/strict";
import { test } from "node:test";
import { markdownCites, renderMarkdown as render } from "../web/rich.js";

test("headings, nested lists, tasks, block quotes and hard breaks fit the chat document", () => {
  const html = render([
    "# 报告", "## 计划", "**粗体** *斜体* ~~旧版~~ `x < y`", "第二行", "", "---", "",
    "> 引用", "", "3. 一", "   - 子项", "", "- [x] 完成", "- [ ] 待办",
  ].join("\n"));
  assert.match(html, /^<div class="md"><h1>报告<\/h1><h2>计划<\/h2>/);
  assert.match(html, /<strong>粗体<\/strong> <em>斜体<\/em> <del>旧版<\/del> <code>x &lt; y<\/code><br>第二行/);
  assert.match(html, /<hr><blockquote><p>引用<\/p><\/blockquote>/);
  assert.match(html, /<ol start="3"><li>一<ul><li>子项<\/li><\/ul>/);
  assert.match(html, /class="md-check" role="img" aria-label="已完成"/);
  assert.match(html, /aria-label="未完成"/);
});

test("GFM tables scroll as a region, preserve cell alignment and accept inline markup", () => {
  const html = render("| 列 | 结果 | 数值 |\n|---|:--:|---:|\n| a\\|b | **OK** | `1` |");
  assert.match(html, /class="md-table" tabindex="0" role="region"/);
  assert.match(html, /<th>列<\/th><th class="md-center">结果<\/th><th class="md-right">数值<\/th>/);
  assert.match(html, /<td>a\|b<\/td><td class="md-center"><strong>OK<\/strong><\/td><td class="md-right"><code>1<\/code><\/td>/);
});

test("copying the highlighted code preserves every character of the source", () => {
  const source = 'const a = "<img src=a onerror=alert(1)> &amp;";\n  if (a) return 12; // 示例';
  const html = render("```ts\n" + source + "\n```");
  assert.match(html, /data-do="copy-code"/);
  assert.match(html, /data-do="preview-code" data-lang="ts"/);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /<span class="md-keyword">const<\/span>/);
  const code = html.match(/<pre [^>]*><code>([\s\S]*?)<\/code><\/pre>/)[1];
  assert.equal(code.replace(/<\/?span[^>]*>/g, "").replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"), source);
});

test("partial and finished code fences expose the same supported preview actions", () => {
  for (const [alias, target] of [
    ["htm", "html"], ["html", "html"], ["svg", "svg"], ["md", "markdown"], ["markdown", "markdown"],
    ["text", "txt"], ["txt", "txt"], ["json", "json"], ["csv", "csv"], ["tsv", "tsv"],
  ]) {
    for (const end of ["", "\n~~~"]) {
      const html = render("~~~" + alias + ' title="demo"\nx' + end);
      assert.ok(html.includes('data-do="preview-code" data-lang="' + target + '"'));
      assert.match(html, /data-do="copy-code"/);
    }
  }
  assert.doesNotMatch(render('~~~html"onclick="prompt()\na\n~~~'), /onclick|prompt\(/i);
});

test("HTML, SVG and arbitrary inline elements never become live tags or trigger network requests", () => {
  for (const [source, lang] of [
    ['<!DOCTYPE html><html><script>alert(1)</script><iframe src="https://example.net"></iframe></html>', "html"],
    ['<svg onload="alert(1)"><image href="https://example.net"></image></svg>', "svg"],
    ['<?xml version="1.0"?>\n<svg/>', "svg"],
  ]) {
    const html = render(source);
    assert.ok(html.includes('data-do="preview-code" data-lang="' + lang + '"'));
    assert.doesNotMatch(html, /<script|<image|<iframe|<svg onload|<html|<\?xml/i);
    assert.match(html, /&lt;/);
  }
  const html = render('A <br/> <img src=x onerror="alert(1)"> <button data-do="delete-session">点击</button>');
  assert.match(html, /<br> &lt;img/);
  assert.doesNotMatch(html, /<img|<button/);
});

test("remote links and images are explicit copy-only actions with escaped URL and caption", () => {
  const html = render('[文档](https://example.com?a=1&b=2) !["<evil>"](https://example.org/map.png)');
  assert.match(html, /data-do="copy-link" data-url="https:\/\/example.com\/\?a=1&amp;b=2"/);
  assert.equal(html.match(/data-do="copy-link"/g).length, 2);
  assert.doesNotMatch(html, /<img|<a |<evil>| href=| src=|preview-file/);
});

test("relative, absolute and file URI references match the same decoded data-path as the desktop", () => {
  for (const [markdown, file] of [
    ["[报告](docs/report.pdf)", "docs/report.pdf"],
    ["![示意图](assets/a.png)", "assets/a.png"],
    ["[链接](<C:\\My Documents\\sample.svg>)", "C:\\My Documents\\sample.svg"],
    ["[图](file:///C:/folder%20name/a.pdf)", "C:/folder name/a.pdf"],
    ["[报告](file:///var/report.pdf#L8)", "/var/report.pdf"],
    ["[空格](<docs/test (2).md> \"标题\")", "docs/test (2).md"],
    ["[特殊](docs/a%2520b.pdf)", "docs/a%20b.pdf"],
    ["[数据][report]\n\n[report]: data.csv", "data.csv"],
    ["- [项目](src/app.ts)", "src/app.ts"],
    ["| file |\n| --- |\n| [doc](a.md) |", "a.md"],
    ["`docs/测试 文件.pdf`", "docs/测试 文件.pdf"],
    ["docs/other.html", "docs/other.html"],
  ]) {
    const html = render(markdown);
    assert.ok(html.includes('data-do="preview-file" data-path="' + file + '"'), markdown);
    assert.match(html, /aria-label="预览(?:图片|文件) · [^"]+"/);
    assert.equal(markdownCites(markdown, file), true, markdown);
    assert.equal(markdownCites(markdown, "elsewhere/" + file), false);
  }
});

test("invalid schemes, traversal and network paths never become actionable file links", () => {
  for (const target of [
    "javascript:alert(1)", "jav&#x61;script:foo", "javascript&colon;foo", "%6A%61vascript%253Afoo",
    "data:text/html,foo", "mailto:user@example.com", "https://user@host/test", "//host/test",
    "\\\\server\\data.txt", "file://server/data.csv", "../a.txt", "%2e%2e/hidden.txt",
    "a/../../b.txt", "a%00.txt", "a%ZZ.txt", "a.txt:stream", "a%5C..%5Cb.txt",
  ]) {
    const markdown = "[点击](" + target + ")";
    assert.doesNotMatch(render(markdown), /data-do=| href=| src=/, target);
    assert.equal(markdownCites(markdown, target), false, target);
  }
});

test("code examples, raw documents, hidden references and misleading labels do not authorize other files", () => {
  for (const source of [
    "~~~md\n[private](report.pdf)\n~~~", "<html>[private](report.pdf)</html>", "[report.pdf](other.txt)",
    "[report.pdf](https://example.com)", "[report]: report.pdf", "report.pdf.backup", "File report.pdf is interesting",
  ]) assert.equal(markdownCites(source, "report.pdf"), false, source);
});

test("extremely long replies and oversized ragged tables fall back to escaped selectable text", () => {
  assert.equal(render(""), "");
  for (const text of ["x".repeat(110001), "x|".repeat(300) + "\n" + "-|".repeat(300) + "\n" + "x\n".repeat(200)]) {
    const html = render(text + "<script>");
    assert.match(html, /^<div class="md-plain">/);
    assert.doesNotMatch(html, /<script>/);
  }
});
