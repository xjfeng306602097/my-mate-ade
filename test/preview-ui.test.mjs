import { test } from "node:test";
import assert from "node:assert/strict";
import { openPreview, snippet, tableRows, previewRequest, syncArtifactPreviews, streamFileDownload } from "../web/preview.js";

function streaming() {
  const body={id:"demo",path:"demo/index.html",sequence:24};
  const latest={kind:"assistant",sequence:24,text:"[page](demo/index.html)",incomplete:true};
  const earlier={kind:"assistant",sequence:22,text:"[old](demo/index.html)"};
  const detail={status:"running",workspace_id:"A",event_offset:21,
    events:[earlier,{kind:"user",sequence:23,text:latest.text},latest]};
  const s={id:body.id,detail};
  const controller=new AbortController();
  const hints=[];
  const ask=()=>previewRequest(s,body,{signal:controller.signal,waiting:hint=>hints.push(hint)});
  const sync=()=>syncArtifactPreviews(null,s,()=>assert.fail("No background network polling"));
  return {body,earlier,latest,detail,s,controller,hints,ask,sync};
}

test("while streaming reuse only an exact, already completed citation in this project",async()=>{
  const {ask,body,detail,hints,latest,sync}=streaming();
  assert.deepEqual(await ask(),{...body,sequence:22});
  assert.equal(hints.length,0);
  detail.events[1]={kind:"supervisor",sequence:23,text:"切换项目",workspace_changed:true};
  const pending=ask();
  assert.match(hints[0],/自动打开/);
  delete latest.incomplete;
  detail.status="idle";
  sync();
  assert.deepEqual(await pending,body);
});

test("closing a pending preview, changing projects, and a withdrawn citation cancel delayed access",async()=>{
  for (const result of ["closed","changed","removed","interrupted"]) {
    const {ask,earlier,latest,detail,sync,controller,hints}=streaming();
    earlier.incomplete=true;
    const pending=ask();
    assert.equal(hints.length,1);
    if (result==="closed") controller.abort();
    if (result==="changed") detail.workspace_id="B";
    if (result==="removed") { delete latest.incomplete; latest.text="no longer linked"; }
    detail.status="interrupted";
    sync();
    await assert.rejects(pending,result==="closed"?{name:"AbortError"}:/切换|变化|未完成/);
  }
});

test("a user mention is not a grant, and a delayed preview waits for reconnection",async()=>{
  const {ask,earlier,latest,detail,sync,body,hints,s}=streaming();
  earlier.text="[same name](other/index.html)";
  const pending=ask();
  assert.match(hints.at(-1),/自动打开/);
  s.offline=true;
  delete latest.incomplete;
  detail.status="idle";
  sync();
  assert.match(hints.at(-1),/恢复连接/);
  s.offline=false;
  sync();
  assert.deepEqual(await pending,body);
});

test("preview snippets have a strict MIME mapping and retain the original source", () => {
  for (const [lang, mime] of [
    ["html", "text/html"], ["svg", "image/svg+xml"], ["markdown", "text/markdown"],
    ["csv", "text/csv"], ["tsv", "text/tab-separated-values"], ["json", "application/json"],
    ["js", "text/plain"], ["text/html", "text/plain"], ["__proto__", "text/plain"],
  ]) {
    const source = '  <b class="title">中文</b>\n';
    const file = snippet(lang, source);
    assert.equal(file.mime, mime);
    assert.equal(file.content, source);
    assert.equal(file.encoding, "utf8");
  }
});

test("table preview preserves embedded quotes, line endings, tabs, blank and trailing cells", () => {
  assert.deepEqual(tableRows('\uFEFF城市,说明,数值\r\n上海,"多行\n含""引号""和,号",\r\n,,', ","), {
    rows: [["城市", "说明", "数值"], ["上海", '多行\n含"引号"和,号', ""], ["", "", ""]],
    clipped: false,
  });
  assert.deepEqual(tableRows('a\tb\n1\t"2\t3"\n', "\t").rows, [["a","b"], ["1","2\t3"]]);
  assert.deepEqual(tableRows('x\n<img src=x onerror=alert(1)>', ",").rows[1], ["<img src=x onerror=alert(1)>"]);
});

test("the table preview caps both dimensions and indicates clipping without changing raw data", () => {
  const full = tableRows("a,b,c\n".repeat(500), ",");
  assert.equal(full.clipped, false);
  assert.equal(full.rows.length, 500);
  const truncated = tableRows(("a,".repeat(80) + "b\n").repeat(900), ",");
  assert.equal(truncated.rows.length, 500);
  assert.equal(truncated.rows[0].length, 40);
  assert.equal(truncated.clipped, true);
});

test("openPreview invokes desktop reveal fallback on 415/413/403 and skips it on 404/AbortError", async (t) => {
  const prevDoc = globalThis.document;
  function makeNode(tag) {
    const node = {
      tagName: tag.toUpperCase(),
      className: "",
      textContent: "",
      innerHTML: "",
      title: "",
      open: false,
      attrs: {},
      children: [],
      style: {},
      classList: { add(...cls) { node.className = [node.className, ...cls].filter(Boolean).join(" "); } },
      setAttribute(k, v) { node.attrs[k] = String(v); },
      append(...items) { node.children.push(...items); },
      insertBefore(item, ref) {
        const at = node.children.indexOf(ref);
        if (at >= 0) node.children.splice(at, 0, item);
        else node.children.push(item);
      },
      replaceChildren(...items) { node.children = [...items]; },
      showModal() { node.open = true; },
      close() { node.open = false; },
      remove() { node.removed = true; },
      scrollTo() {},
    };
    return node;
  }
  const dialogs = [];
  globalThis.document = {
    createElement: makeNode,
    body: { append(el) { dialogs.push(el); } },
  };
  t.after(() => {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  });

  // 415 unsupported format -> reveal succeeds -> dialog closes cleanly without error stage
  let revealed = 0;
  await openPreview("app.apk", async () => {
    throw Object.assign(new Error("暂不支持此文件格式，请在电脑上查看。"), { status: 415 });
  }, {
    onFallbackReveal: async () => { revealed++; return true; },
  });
  assert.equal(revealed, 1);
  assert.equal(dialogs.at(-1).open, false);
  assert.equal(dialogs.at(-1).removed, true);

  // 415 when file does not exist -> reveal throws 404 -> dialog stays open with accurate 404 error
  await openPreview("gone.apk", async () => {
    throw Object.assign(new Error("暂不支持此文件格式，请在电脑上查看。"), { status: 415 });
  }, {
    onFallbackReveal: async () => { throw Object.assign(new Error("文件不存在或已被移除。"), { status: 404 }); },
  });
  assert.equal(dialogs.at(-1).open, true);
  assert.equal(dialogs.at(-1).children[1].children[0].textContent, "文件不存在或已被移除。");

  // 404 -> should NOT call reveal fallback
  let calledOn404 = 0;
  await openPreview("missing.md", async () => {
    throw Object.assign(new Error("文件不存在。"), { status: 404 });
  }, {
    onFallbackReveal: async () => { calledOn404++; return true; },
  });
  assert.equal(calledOn404, 0);

  // Mobile fallback download: 415 probes metadata and shows download view; 403/404 never offer download
  let probed = 0;
  await openPreview("My-Mate-ADE.apk", async () => {
    throw Object.assign(new Error("暂不支持此文件格式，请在电脑上查看。"), { status: 415 });
  }, {
    onFallbackDownload: async (req) => {
      probed++;
      assert.deepEqual(req, { offset: 0, length: 0 });
      return { name: "My-Mate-ADE.apk", mime: "application/vnd.android.package-archive", size: 1024, fingerprint: "fp1" };
    },
  });
  assert.equal(probed, 1);
  assert.equal(dialogs.at(-1).open, true);
  assert.match(dialogs.at(-1).children[2].children[0].textContent, /下载/);

  let probedOn403 = 0;
  await openPreview("secret.txt", async () => {
    throw Object.assign(new Error("文件可能包含访问密钥，请在电脑上查看。"), { status: 403 });
  }, {
    onFallbackDownload: async () => { probedOn403++; return {}; },
  });
  assert.equal(probedOn403, 0);
});

test("streamFileDownload streams chunks via Android AdePhone native bridge and cleans up on abort", async (t) => {
  const prevWindow = globalThis.window;
  const chunksWritten = [];
  let finished = false;
  let cancelled = false;
  globalThis.window = {
    AdePhone: {
      async downloadStart(name, mime, size) {
        assert.equal(name, "app.apk");
        assert.equal(size, 10);
        return { token: "tok-1" };
      },
      async downloadChunk(token, data) {
        assert.equal(token, "tok-1");
        chunksWritten.push(Buffer.from(data, "base64"));
        return { ok: true };
      },
      async downloadFinish(token) {
        assert.equal(token, "tok-1");
        finished = true;
        return { path: "Download/My Mate ADE/app.apk", canOpen: true };
      },
      async downloadCancel() {
        cancelled = true;
        return { ok: true };
      },
    },
  };
  t.after(() => {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  });

  const payload = Buffer.from("0123456789");
  const progress = [];
  const res = await streamFileDownload({
    meta: { name: "app.apk", mime: "application/vnd.android.package-archive", size: payload.length, fingerprint: "f1" },
    signal: new AbortController().signal,
    onProgress: (loaded, total) => progress.push([loaded, total]),
    fetchChunk: async ({ offset }) => {
      const slice = payload.subarray(offset, offset + 4);
      return { bytes: slice.length, chunk: slice.toString("base64"), eof: offset + slice.length >= payload.length };
    },
  });
  assert.equal(res.native, true);
  assert.equal(finished, true);
  assert.equal(cancelled, false);
  assert.deepEqual(Buffer.concat(chunksWritten), payload);
  assert.deepEqual(progress, [[4, 10], [8, 10], [10, 10]]);

  // Abort mid-stream triggers downloadCancel cleanup
  const ctrl = new AbortController();
  await assert.rejects(streamFileDownload({
    meta: { name: "app.apk", mime: "application/vnd.android.package-archive", size: 10 },
    signal: ctrl.signal,
    fetchChunk: async () => {
      ctrl.abort();
      return { bytes: 4, chunk: Buffer.from("0123").toString("base64"), eof: false };
    },
  }), { name: "AbortError" });
  assert.equal(cancelled, true);
});
