import test from "node:test";
import assert from "node:assert/strict";
import { Terminals } from "../dist/terminal.js";
import { readFileSync } from "node:fs";
globalThis.window = { mate: {} };
const views = await import("../web/views.js");

test("the composer retains the whole request or reports overflow, including queue and team inputs", () => {
  const raw = "只做分析，禁止修改文件，不要重启隧道。";
  const refs = [{prompt:"甲".repeat(12000)}, {prompt:"乙".repeat(12000)}];
  const message = views.composeMessageWithAttachments(raw, [], refs);
  assert.equal(message, refs.map(r=>r.prompt).join("\n\n")+"\n\n"+raw);
  assert.match(views.messageLimitWarning(message), new RegExp(String(message.length-24000)));
  assert.match(views.messageLimitWarning(message), /移除.*引用/);
  for (const size of [7999,8000,8001,10000,12000,23999,24000,24001]) {
    const text = "x".repeat(size-2)+"🔒";
    const result = views.composeMessageWithAttachments(text, [{name:"image.png",size:20}]);
    const caption="\n\n📎 image.png (20 B)";
    assert.equal(result,size+caption.length<=24000 ? text+caption : text);
    assert.equal(Boolean(views.messageLimitWarning(result)), size>24000);
  }
  assert.match(views.composeMessageWithAttachments("",[{name:"demo.txt",size:2}]), /^📎 demo\.txt/);
  const app = readFileSync(new URL("../web/app.js",import.meta.url),"utf8");
  assert.match(app,/messageLimitWarning\(queuedPrompt\)/);
  assert.match(app,/messageLimitWarning\(message\)/);
  assert.doesNotMatch(app,/String\(chip.prompt\).slice|body = body.slice\(0, 8000\)/);
});

test("reopened project or node tabs cannot evade the live shell limit", async () => {
  let children=0;
  const exits=[];
  const tabs=new Terminals(()=> {
    children++;
    return {onData(){},onExit(callback){exits.push(callback)},kill(){},write(){},resize(){}};
  },{perWorkspace:4});
  const nw="nw_"+"a".repeat(20);
  const call=(method,tab,other={})=>tabs.request("terminal."+method,{workspace_id:"project",tab,...other},()=>process.cwd(),{resolve:()=>process.cwd()});
  const initial=await call("open","");
  for(const tab of ["b","c","d"]) await call("open",tab);
  await call("stop","",{id:initial.id});
  await call("open","e");
  await assert.rejects(call("open",""),{status:409});
  assert.equal(children,5);
  exits[1]({exitCode:0});
  const node=await call("open","",{node_workspace_id:nw});
  assert.equal((await call("open","",{node_workspace_id:nw})).id,node.id);
  await assert.rejects(call("open","b"),{status:409});
  await call("stop","",{id:node.id,node_workspace_id:nw});
  const replacement=await call("open","b");
  assert.equal(children,7);
  assert.notEqual(replacement.id,initial.id);
  tabs.stopAll();
});
