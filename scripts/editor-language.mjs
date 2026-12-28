// Offline TypeScript language service. Only the open buffer and explicitly
// supplied, authorized direct imports exist here. No project plugin, tsconfig,
// compiler binary or script from the user's workspace is loaded or executed.
import ts from "typescript";

export function importCandidates(path, source) {
  const groups = [];
  for (const {fileName} of ts.preProcessFile(source,true,true).importedFiles) {
    if (!/^\.{1,2}\//.test(fileName) || /[\\?#:\x00-\x1f]/.test(fileName)) continue;
    const parts = path.split("/").slice(0,-1);
    let safe = true;
    for (const part of fileName.split("/")) {
      if (part === "..") {
        if (!parts.length) { safe = false; break; }
        parts.pop();
      } else if (part && part !== ".") {
        if (part.startsWith(".") || part === "node_modules") { safe = false; break; }
        parts.push(part);
      }
    }
    if (!safe || !parts.length) continue;
    const name = parts.join("/");
    const tsPath = name.replace(/\.([cm]?)js(x?)$/, ".$1ts$2");
    if (/\.[cm]?[jt]sx?$/.test(name)) groups.push([...new Set([tsPath,name])]);
    else if (!/\.[^/]+$/.test(name)) groups.push([".ts",".tsx",".js",".jsx","/index.ts","/index.js"].map(ext=>name+ext));
    if (groups.length >= 8) break;
  }
  return groups;
}

export function languageService(standard = {}) {
  const root = "/workspace/";
  const scripts = new Map();
  let generation = 0;
  function put(name, text) {
    if (scripts.get(name)?.text !== text)
      scripts.set(name, {text, version:String(++generation), snapshot:ts.ScriptSnapshot.fromString(text)});
  }
  for (const [name,content] of Object.entries(standard)) put("/" + name,content);
  const host = {
    getCompilationSettings: () => ({
      allowJs:true, checkJs:true, noEmit:true, noLib:true, strict:true, skipLibCheck:true,
      target:ts.ScriptTarget.ESNext, module:ts.ModuleKind.ESNext, moduleResolution:ts.ModuleResolutionKind.Bundler,
      jsx:ts.JsxEmit.Preserve, allowImportingTsExtensions:true, types:[],
    }),
    getScriptFileNames: () => [...scripts.keys()],
    getScriptVersion: file => scripts.get(file)?.version || "0",
    getScriptSnapshot: file => scripts.get(file)?.snapshot,
    readFile: file => scripts.get(file)?.text,
    fileExists: file => scripts.has(file),
    getDefaultLibFileName: () => "/lib.es5.d.ts",
    getCurrentDirectory: () => root,
    getProjectVersion: () => String(generation),
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
  };
  const service = ts.createLanguageService(host);
  function request({action,path,source,offset=0,imports}) {
    const file = root + path;
    if (source.length > 200000 || offset < 0 || offset > source.length) return;
    if (action === "imports") return importCandidates(path,source);
    if (imports) {
      for (const name of scripts.keys()) if (name.startsWith(root) && name !== file && !Object.hasOwn(imports,name.slice(root.length))) {
        scripts.delete(name); generation++;
      }
      for (const [name,content] of Object.entries(imports)) put(root + name,content);
    }
    put(file,source);
    if (action === "complete") {
      const items = service.getCompletionsAtPosition(file,offset,{includeCompletionsForModuleExports:false});
      const prefix = /[\w$]*$/.exec(source.slice(0,offset))[0].toLowerCase();
      return (items?.entries || []).filter(item=>item.name.toLowerCase().startsWith(prefix)).slice(0,120)
        .map(item=>({label:item.name,detail:item.kind}));
    }
    if (action === "definition") {
      const dest = service.getDefinitionAtPosition(file,offset)?.find(d=>d.fileName.startsWith(root) && scripts.has(d.fileName));
      if (!dest) return;
      const at = dest.textSpan.start;
      const line = scripts.get(dest.fileName).text.slice(0,at).split("\n").length;
      return {path:dest.fileName.slice(root.length),line,from:at,to:at+dest.textSpan.length};
    }
    if (action === "format") {
      const size = /^ {4}\S/m.test(source) && !/^ {2}\S/m.test(source) ? 4 : 2;
      const edits = service.getFormattingEditsForDocument(file,{
        ...ts.getDefaultFormatCodeSettings("\n"),tabSize:size,indentSize:size,convertTabsToSpaces:!/^ *\t/m.test(source),
        semicolons:ts.SemicolonPreference.Ignore,
      });
      return edits.map(e=>({from:e.span.start,to:e.span.start+e.span.length,insert:e.newText}));
    }
    if (action === "diagnostics") {
      const syntax = service.getSyntacticDiagnostics(file);
      // Only direct relative imports are in scope. Don't report missing
      // global, package, Node or JSX ambient declarations as project errors.
      const context = new Set([2304,2307,2503,2580,2591,2688,2792,2875,7016,7026]);
      const errors = syntax.length ? syntax : service.getSemanticDiagnostics(file).filter(d=>!context.has(d.code));
      return errors.slice(0,75).map(d=>({
        from:d.start || 0, to:(d.start || 0)+(d.length || 0),
        severity:d.category === ts.DiagnosticCategory.Error ? "error" : "warning",
        message:"TS" + d.code + " " + ts.flattenDiagnosticMessageText(d.messageText,"\n").replaceAll(root,""),
      }));
    }
  }
  return { request, dispose:()=>service.dispose() };
}

export function offlineLanguage() {
  return languageService(typeof __ADE_LIBS__ === "undefined" ? {} : __ADE_LIBS__);
}

if (typeof WorkerGlobalScope !== "undefined" && globalThis instanceof WorkerGlobalScope) {
  const service = offlineLanguage();
  globalThis.onmessage = ({data}) => {
    try { globalThis.postMessage({id:data.id,result:service.request(data)}); }
    catch { globalThis.postMessage({id:data.id,error:true}); }
  };
}
