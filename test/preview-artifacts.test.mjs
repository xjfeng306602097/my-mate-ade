import assert from "node:assert/strict";
import test from "node:test";
import { artifactRequest, thumbnailSource } from "../web/preview.js";
import { markdownCites, renderMarkdown } from "../web/rich.js";

test("native path separators before Markdown punctuation survive in citations and preview actions", () => {
  const paths = [
    String.raw`C:\Users\名字\.codex\generated_images\job-123\final.png`,
    String.raw`C:\Users\Name With Spaces\.gemini\antigravity\brain\job-123\最终 图.png`,
    String.raw`D:\work\_drafts\(1).jpg`,
  ];
  for (const path of paths) {
    for (const source of ["![插图](<"+path+">)", "![插图]("+path+")", "结果："+path+"。", "`"+path+"`"]) {
      const html = renderMarkdown(source);
      assert.ok(html.includes('data-path="' + path + '"'), source);
      assert.match(html, /md-image-thumb.*预览图片/s);
      assert.equal(markdownCites(source,path),true);
      assert.equal(markdownCites(source,path.replace(/\\([._(])/, "$1")),false);
    }
    const example = "~~~txt\n" + path + "\n~~~";
    assert.ok(renderMarkdown(example).includes(path));
    assert.equal(markdownCites(example,path),false);
  }
});

test("only the exact displayed path is eligible for preview, with one round of URI decoding", () => {
  for (const [source,path] of [
    ["保存到 outputs/render one.png。","outputs/render one.png"],
    ["[打开图片](outputs/render (2).png)","outputs/render (2).png"],
    ["图片：file:///C:/My%20Project/final.png","C:/My Project/final.png"],
    ["![生成图](sandbox:/mnt/data/输出%20A.jpg)","sandbox:/mnt/data/输出 A.jpg"],
    ["[原图](attachment:exports/final%2520file.webp)","attachment:exports/final%20file.webp"],
    ["查看 /mnt/c/work/my image.jfif。","/mnt/c/work/my image.jfif"],
    ["附件：结果.apng","结果.apng"],
    ["[图标](icons/app.ico)","icons/app.ico"],
    ["已导出：reports/summary 2.pdf。","reports/summary 2.pdf"],
  ]) {
    const html = renderMarkdown(source);
    assert.ok(html.includes('data-do="preview-file" data-path="' + path + '"'), source);
    assert.equal(markdownCites(source,path),true);
    assert.equal(markdownCites(source,"different/"+path),false);
    assert.doesNotMatch(html, /<img\b|\bsrc=/);
    if (path.endsWith(".pdf")) assert.doesNotMatch(html,/md-image/);
  }
});

test("prose parsing never promotes unrelated filenames, network locations or escaping aliases", () => {
  for (const source of [
    "File report.pdf is interesting", "[output/a.png](https://example.com/a.png)",
    "![remote](https://example.com/file.png)", "![图](sandbox:/mnt/data/../out.png)",
    "![图](attachment:C:/secret.png)", "[图](attachment:/image.png)", "[图](attachment:../image.png)",
    "![图](sandbox:/mnt/data/%2e%2e/x.jpg)", "图片：../outside.png", "file://server/path/image.png",
    "![图](//server/path/image.png)", "[虚假](javascript:image.png)", "blob:https://example.org/id.png",
  ]) {
    assert.doesNotMatch(renderMarkdown(source),/preview-file|md-image-thumb|<img\b/,source);
    assert.equal(markdownCites(source,"output/a.png"),false);
  }
});

test("a preview request identifies exactly one assistant reply, workflow node or team step", () => {
  const make = (teamStep,node,seq) => artifactRequest({
    dataset:{ path:"a.png" },
    closest: selector => selector === "[data-team-step]" ? {dataset:{teamStep}} :
      selector === ".output[data-node]" ? {dataset:{node}} : {dataset:{seq}},
  },"chat");
  const base = {id:"chat",path:"a.png"};
  assert.deepEqual(make(undefined,undefined,"13"),{...base,sequence:13});
  assert.deepEqual(make(undefined,"writer","13"),{...base,node_id:"writer"});
  assert.deepEqual(make("review","writer","13"),{...base,team_step:"review"});
});

test("automatic previews only accept bounded raster thumbnail responses from the host", () => {
  const file = { mime:"image/png", encoding:"base64", content:"aGVsbG8=" };
  assert.equal(thumbnailSource(file),"data:image/png;base64,aGVsbG8=");
  for (const patch of [
    {mime:"image/svg+xml"}, {mime:"text/html"}, {encoding:"utf8"}, {content:"a".repeat(204804)},
    {content:"https://example.org/image.png"}, {content:""}, {content:null},
  ]) assert.equal(thumbnailSource({...file,...patch}),undefined);
});
