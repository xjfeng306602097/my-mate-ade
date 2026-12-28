import { syntaxTree, indentRange } from "@codemirror/language";
import { autocompletion, startCompletion } from "@codemirror/autocomplete";
import { linter, openLintPanel, lintGutter } from "@codemirror/lint";
import { undo, redo } from "@codemirror/commands";

// Electron can deny module workers for a local file origin. Fall back to
// the same local bundle for small buffers, never to a network service.
function transport() {
  const pending = new Map();
  let sequence = 0, worker, local, disposed = false;
  function fallback() {
    worker?.terminate();
    worker = null;
    for (const item of pending.values()) void item.fallback();
    pending.clear();
  }
  try {
    worker = new Worker(new URL("./editor-language.js", import.meta.url), {type:"module"});
    worker.onmessage = ({data}) => {
      const item = pending.get(data.id);
      pending.delete(data.id);
      if (item) data.error ? item.reject(Error("无法分析此文件。")) : item.resolve(data.result);
    };
    worker.onerror = event => { event.preventDefault(); fallback(); };
  } catch { worker = null; }
  function request(data) {
    if (disposed) return Promise.resolve();
    if (!worker && data.source.length > 60000) return Promise.reject(Error("后台分析不可用，当前文件较大。"));
    if (!worker) {
      local ??= import("./editor-language.js").then(module=>module.offlineLanguage());
      return local.then(service=>disposed ? undefined : service.request(data));
    }
    return new Promise((resolve,reject) => {
      const id = ++sequence;
      pending.set(id,{resolve,reject,fallback:()=>request(data).then(resolve,reject)});
      worker.postMessage({id,...data});
    });
  }
  return {request, destroy(){
    disposed = true;
    worker?.terminate();
    for (const item of pending.values()) item.resolve();
    pending.clear();
    local?.then(service=>service.dispose(),()=>{});
  }};
}

export function intelligence({path,readImport,openDefinition,note}) {
  const typed = /\.[cm]?[jt]sx?$/i.test(path);
  const engine = typed ? transport() : null;
  let alive = true, revision = 0, cacheKey = "", loading;
  const problem = message => { if (alive) note?.(message); };
  async function load(groups) {
    const imports = Object.create(null);
    let count = 0, size = 0;
    if (readImport) for (const group of groups) {
      for (const candidate of group) {
        if (!alive || count >= 16 || size >= 400000) return imports;
        if (candidate === path || Object.hasOwn(imports,candidate)) break;
        count++;
        try {
          const result = await readImport(candidate);
          if (!result || result.path !== candidate || result.encoding !== "utf8") continue;
          if (result.content.length <= 200000 && result.content.length + size <= 400000) {
            imports[candidate] = result.content.replace(/\r\n?/g,"\n");
            size += result.content.length;
          }
          break;
        } catch { /* A missing or inaccessible import is never read through a fallback path outside the project. */ }
      }
    }
    return imports;
  }
  async function query(action,doc,offset=0) {
    if (!alive || !engine || doc.length > 200000) return;
    const source = doc.toString();
    const groups = await engine.request({action:"imports",source,path});
    if (!alive || !groups) return;
    const key = JSON.stringify(groups);
    if (cacheKey !== key || action === "definition") {
      cacheKey = key;
      loading = load(groups);
    }
    const imports = await loading;
    if (alive) return engine.request({action,path,source,offset,imports});
  }
  async function complete(context) {
    const word = context.matchBefore(/[\w$]*/);
    if (!alive || (!word?.text && !context.explicit && !context.matchBefore(/\.$/))) return null;
    try {
      const entries = await query("complete",context.state.doc,context.pos);
      if (context.aborted || !entries?.length) return null;
      return {from:word?.from ?? context.pos, options:entries, validFor:/^[\w$]*$/};
    } catch { return null; }
  }
  const lint = linter(async view => {
    const {doc} = view.state;
    if (doc.length > 200000) return [];
    if (typed) {
      try {
        const list = await query("diagnostics",doc);
        return alive && view.state.doc === doc ? list || [] : [];
      } catch { problem("语言服务不可用，可继续编辑和保存。"); return []; }
    }
    const errors = [];
    syntaxTree(view.state).iterate({enter(node){
      if (node.type.isError && errors.length < 40)
        errors.push({from:node.from,to:node.to,severity:"error",message:"此处语法不完整，请检查相邻内容。"});
    }});
    return errors;
  },{delay:550});
  async function navigate(view) {
    const doc = view.state.doc;
    const offset = view.state.selection.main.head;
    const ticket = ++revision;
    try {
      const result = await query("definition",doc,offset);
      if (!alive || ticket !== revision || view.state.doc !== doc || offset !== view.state.selection.main.head) return;
      if (!result) return problem("未在当前文件和直接导入中找到定义。");
      if (result.path !== path) return openDefinition?.(result.path,result.line);
      view.dispatch({selection:{anchor:result.from,head:result.to},scrollIntoView:true});
      view.focus();
    } catch { problem("无法定位定义，请检查文件和项目权限。"); }
  }
  async function format(view) {
    const {doc} = view.state;
    if (view.state.readOnly) return;
    if (doc.length > 200000) return problem("文件超过 20 万字符，已停用自动格式化。");
    try {
      const changes = typed ? await query("format",doc) : indentRange(view.state,0,doc.length);
      if (!alive || view.state.readOnly || view.state.doc !== doc) return;
      if (!changes || changes.empty) return;
      if (typed && !changes.length) return problem("格式已经整齐。");
      view.dispatch({changes,userEvent:"input.format"});
      view.focus();
    } catch { problem("当前文件无法格式化，已保留原稿。"); }
  }
  return {
    extensions:[lint,lintGutter(),...(typed ? [autocompletion({override:[complete]})] : [])],
    keys:[{key:"Alt-Shift-f",run:view=>{ void format(view); return true; }},
      ...(typed ? [{key:"F12",run:view=>{ void navigate(view); return true; }}] : [])],
    commands:{format,navigate,complete:startCompletion,problems:openLintPanel,undo,redo}, typed,
    destroy(){ alive=false; engine?.destroy(); },
  };
}
