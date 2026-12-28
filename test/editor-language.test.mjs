import assert from "node:assert/strict";
import test from "node:test";
import { importCandidates, offlineLanguage } from "../web/vendor/editor-language.js";

test("editor only proposes bounded project-relative JS/TS sources", () => {
  const bad = ["node:path", "/etc/file", "../../secrets", "https://example.invalid",
    "./.env.js", "../node_modules/unsafe", "./config.json", "./a?x", "./file#test"];
  const body = bad.map(name=>"import '"+name+"';").join("\n");
  assert.deepEqual(importCandidates("lib/main.ts", body), []);
  assert.deepEqual(importCandidates("lib/main.ts", "import { Widget } from '../ui/Widget.jsx'"), [["ui/Widget.tsx","ui/Widget.jsx"]]);
  assert.equal(importCandidates("lib/main.ts", Array.from({length:40},(_,i)=>"import './util"+i+"'").join("\n")).length,8);
});

test("shipped offline language bundle provides diagnostics, local and direct-import navigation, formatting and completions", t => {
  const service = offlineLanguage();
  t.after(()=>service.dispose());
  const path = "lib/main.ts";
  const imports = {"lib/math.ts":"// definition\nexport function sum(a:number,b:number){ return a+b; }"};
  const source = "import { sum } from './math.js'; const n: string = sum(1,2);";
  const request = (action, options={}) => service.request({action,path,source,imports,offset:source.lastIndexOf("sum")+2,...options});
  assert.match(request("diagnostics")[0].message,/TS2322/);
  assert.deepEqual(request("definition"),{path:"lib/math.ts",line:2,from:30,to:33});
  assert.ok(request("complete").some(item=>item.label === "sum"));
  const format = request("format");
  let formatted = source;
  for (const {from,to,insert} of format.reverse()) formatted = formatted.slice(0,from)+insert+formatted.slice(to);
  assert.match(formatted,/sum\(1, 2\);/);
  assert.deepEqual(request("diagnostics",{source:source.replace(": string",": number")}),[]);
  const local = "function value() { return 'abc'; }\nvalue().toU";
  assert.equal(request("definition",{source:local,offset:local.lastIndexOf("value")+1,imports:{}}).line,1);
  assert.ok(request("complete",{source:local,offset:local.length,imports:{}}).some(item=>item.label==="toUpperCase"));
  assert.match(request("diagnostics",{source:"const x = ;",offset:0,imports:{}})[0].message,/TS1/);
  assert.equal(request("diagnostics",{source:"x".repeat(200001)}),undefined);
});

test("editor refreshes changed import contents, never executes workspace code or keeps removed definitions", t => {
  const service = offlineLanguage();
  t.after(()=>service.dispose());
  const source = "import { x } from './dep'; const n:number = x;";
  const body = {source,path:"a.ts",offset:source.lastIndexOf("x")};
  const check = content => service.request({...body,action:"diagnostics",imports:{"dep.ts":content}});
  assert.deepEqual(check("throw Error('never run'); export const x=123;"),[]);
  assert.match(check("export const x='bad';")[0].message,/TS2322/);
  const dest = service.request({...body,action:"definition",imports:{}});
  assert.notEqual(dest?.path,"dep.ts");
});
