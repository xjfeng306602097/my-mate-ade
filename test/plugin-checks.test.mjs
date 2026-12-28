import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCore } from "../dist/core.js";
import { PluginManager } from "../dist/plugins.js";
import { phoneMethods } from "../dist/phone/index.js";

const check = { id:"welcome", name:"加载首页", steps:[{action:"go",path:"/home"},{action:"expect",text:"欢迎"}] };
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "ade-checks-"));
  const src=join(root,"source"), store=join(root,"data");
  mkdirSync(src);
  writeFileSync(join(src,"plugin.json"),JSON.stringify({id:"sample",name:"验收插件",version:"1.0.0",permissions:[]}));
  function write(templates) { writeFileSync(join(src,"checks.json"),JSON.stringify(templates)); }
  write([check]);
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:4}));
  return {src,store,write,manager:new PluginManager(store)};
}

test("declarative checks require preview, match every installed byte and keep a disabled plugin disabled across upgrades", t=>{
  const {src,store,write,manager}=fixture(t);
  const preview=manager.preview(src);
  assert.deepEqual(preview.checks,[check]);
  assert.deepEqual(preview.manifest.permissions,["preview_checks"]);
  assert.match(preview.digest,/^[a-f0-9]{64}$/);
  assert.throws(()=>manager.install(src),{status:409});
  manager.install(src,preview.digest);
  assert.deepEqual(manager.enabledChecks().templates,[{...check,plugin_id:"sample",plugin:"验收插件"}]);
  manager.toggle("sample",false);
  const changed={...check,name:"新首页"};
  write([changed]);
  assert.throws(()=>manager.install(src,preview.digest),{status:409});
  assert.deepEqual(JSON.parse(readFileSync(join(store,"plugins","sample","checks.json"))),[check]);
  assert.equal(manager.install(src,manager.preview(src).digest).enabled,false);
  const reloaded=new PluginManager(store);
  assert.deepEqual(reloaded.enabledChecks().templates,[]);
  reloaded.toggle("sample",true);
  assert.equal(reloaded.enabledChecks().templates[0].name,changed.name);
  writeFileSync(join(store,"plugins","sample","checks.json"),JSON.stringify([check]));
  assert.deepEqual(reloaded.enabledChecks(),{templates:[],skipped:["sample"]});
  reloaded.uninstall("sample");
  assert.deepEqual(reloaded.enabledChecks(),{templates:[],skipped:[]});
});

test("plugin templates reject unknown fields, executable steps, unsafe routes, secrets, invalid or excessive checks",t=>{
  const {src,manager,write}=fixture(t);
  for (const bad of [[],[check,check],[{...check,run:"script"}],
    Array.from({length:13},(_,i)=>({...check,id:"item"+i})),
    ...[
      [{action:"go",path:"/home"}],
      [{action:"go",path:"//example.org"},{action:"clean"}],
      [{action:"go",path:"/home?tracking=1"},{action:"clean"}],
      [{action:"go",path:"/home#x"},{action:"clean"}],
      [{action:"execute",value:"alert(0)"},{action:"clean"}],
      [{action:"expect",text:["-----BEGIN","PRIVATE","KEY-----"].join(" ")}],
      [{action:"clean",script:"x"}],Array(11).fill({action:"clean"})
    ].map(steps=>[{...check,steps}])]){
    write(bad);
    assert.throws(()=>manager.preview(src),undefined,JSON.stringify(bad).slice(0,180));
  }
  write([check]);
  mkdirSync(join(src,"skills"));
  writeFileSync(join(src,"skills","ok.md"),"ok");
  const captured=manager.preview(src);
  writeFileSync(join(src,"skills","ok.md"),"updated");
  assert.throws(()=>manager.install(src,captured.digest),{status:409});
  assert.equal(manager.list().items.length,0);
});

test("desktop can load reviewed catalog and local templates without executing steps or exposing local paths to a handset",async t=>{
  const {src,store}=fixture(t);
  let runs=0;
  const core=createCore(store,async()=>{runs++;throw Error();},async()=>[],async()=>({models:[],source:"none"}));
  t.after(()=>core.stop());
  const run=(method,body={})=>core.dispatch(method,body,{clientId:"desktop"});
  assert.equal(phoneMethods.has("plugin.checks"),false);
  await assert.rejects(core.dispatch("plugin.checks",{},{clientId:"mobile:dev1"}),{status:403});
  const {digest}=await run("plugin.preview",{source_dir:src});
  await assert.rejects(run("plugin.install",{source_dir:src,digest:"outdated"}),{status:409});
  await run("plugin.install",{source_dir:src,digest});
  await run("plugin.install_catalog",{catalog_id:"frontend-qa-kit"});
  const {templates,skipped}=await run("plugin.checks");
  assert.deepEqual(skipped,[]);
  assert.equal(templates.length,2);
  assert.equal(templates[1].steps.at(-1).action,"clean");
  assert.equal(JSON.stringify(templates).includes("checks.json"),false);
  await run("plugin.toggle",{id:"frontend-qa-kit",enabled:false});
  assert.deepEqual((await run("plugin.checks")).templates.map(t=>t.id),["welcome"]);
  assert.equal(runs,0);
});
