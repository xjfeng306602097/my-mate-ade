import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdtempSync,writeFileSync,rmSync,realpathSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setImmediate as tick} from "node:timers/promises";
import {createCore} from "../dist/core.js";
import {ProjectAccess} from "../dist/project-access.js";
import {patchLines,reviewMessage,correction,nodeDelivery} from "../web/delivery.js";

async function fixture(t) {
  const base=realpathSync(mkdtempSync(join(tmpdir(),"ade-delivery-")));
  let core;
  const start=async()=>{
    core?.stop();
    core=createCore(join(base,"store"),async turn=>({text:"[预览](index.html) [配色](style.css) [禁止](secret.txt) [其他](../private.txt)",threadId:turn.threadId??randomUUID()}),
      async()=>[{id:"codex",available:true}],async()=>({models:[],source:"none"}));
    await core.scan();
  };
  t.after(()=>{core.stop();rmSync(base,{recursive:true,force:true,maxRetries:3});});
  await start();
  const project=core.workspaces.add(base,"demo");
  const another=core.workspaces.add(base,"another");
  const save=(v)=>writeFileSync(join(project.path,"index.html"),'<link rel="stylesheet" href="style.css"><p>'+v+"</p>");
  save("one");
  writeFileSync(join(base,"private.txt"),"external");
  writeFileSync(join(project.path,"secret.txt"),"sensitive");
  writeFileSync(join(project.path,"style.css"),"p{color:olive}");
  const create=async()=>{
    const {session}=await core.dispatch("session.create",{provider:"codex",workspace_id:project.id,prompt:"做一个网页",request_id:randomUUID()});
    await tick();
    return session.session_id;
  };
  const id=await create();
  const read=(body)=>core.dispatch("artifact.preview",{id,...body});
  const list=async(refresh=false)=>(await core.dispatch("artifact.list",{id,refresh})).items;
  const update=async(action,fields={})=>{
    const {session}=await core.dispatch("session.get",{id});
    return core.dispatch("session.command",{action,id,revision:session.revision,request_id:randomUUID(),...fields});
  };
  return {start,save,read,list,id,project,another,create,update,host:()=>core};
}
test("cited snapshots preserve immutable HTML and companions, survive restart, and stop on project revocation",async t=>{
  const a=await fixture(t);
  const items=await a.list();
  assert.deepEqual(items.map(i=>i.name).sort(),["index.html","style.css"]);
  const first=items.find(x=>x.name==="index.html");
  assert.ok(first.version);
  a.save("two");
  assert.equal((await a.list()).length,2);
  const refreshed=await a.list(true);
  assert.equal(refreshed.length,3);
  assert.ok((await a.read({version:refreshed[0].version})).content.includes("two"));
  assert.equal((await a.list(true)).length,3);
  rmSync(join(a.project.path,"index.html"));
  rmSync(join(a.project.path,"style.css"));
  await a.start();
  const old=await a.read({version:first.version});
  assert.match(old.content,/one/);
  assert.equal(old.assets[0].content,"p{color:olive}");
  const guard=a.host().previewGuard({id:a.id,version:first.version});
  a.host().workspaces.remove(a.project.id);
  assert.throws(guard.check);
  await assert.rejects(a.read({version:first.version}));
  await assert.rejects(a.list());
});
test("opening after restart never reattributes local edits, and A-B-A keeps the revert",async t=>{
  const a=await fixture(t);
  const original=(await a.list()).find(x=>x.name==="index.html");
  assert.match(original.title,/会话回复/);
  a.save("two");
  await a.start();
  assert.equal((await a.list()).length,2);
  await a.update("send",{prompt:"检查最新效果"});
  await tick();
  const second=await a.list();
  assert.equal(second.length,3);
  assert.match(second[0].title,/会话回复/);
  a.save("one");
  const reverted=await a.list(true);
  assert.equal(reverted.length,4);
  assert.notEqual(reverted[0].version,original.version);
  assert.equal(reverted[0].digest,original.digest);
  assert.equal((await a.list(true)).length,4);
});
test("version cannot cross owners, switched project boundaries or session deletion",async t=>{
  const a=await fixture(t);
  const {version}=(await a.list())[0];
  const other=await a.create();
  await assert.rejects(a.read({version,id:other}),{status:403});
  await a.update("workspace",{workspace_id:a.another.id});
  await a.update("workspace",{workspace_id:a.project.id});
  await assert.rejects(a.read({version}),{status:403});
  assert.equal((await a.list()).length,0);
  await a.update("send",{prompt:"再做一次"});
  await tick();
  const last=(await a.list())[0];
  assert.ok(last);
  await a.update("delete");
  await assert.rejects(a.read({version:last.version}));
});
test("permission summary is bound to device, project and provider, live access requires shell",async t=>{
  const a=await fixture(t), host=a.host(), key=a.project.id, client="mobile:one";
  const find=(id,w,level)=>host.accessSummary(id,w,level).find(r=>r.provider==="codex");
  host.trust.set(client,key,"codex",true);
  assert.equal(find(client,key,true).remembered,true);
  assert.equal(find(client,key,false).canElevate,false);
  assert.equal(find("mobile:two",key,true).remembered,false);
  assert.equal(find(client,a.another.id,true).remembered,false);
  await host.dispatch("harness.forgetFull",{provider:"codex",workspace_id:key},{clientId:client});
  assert.equal(find(client,key,true).remembered,false);
  const grants=new ProjectAccess();
  for (const level of ["none","read","edit","shell"]){
    grants.set(client,key,level);
    for(const kind of ["open","frame","click","scroll","close"]) {
      const action=()=>grants.check(client,key,"live."+kind);
      if(level==="shell")assert.doesNotThrow(action);
      else assert.throws(action,{status:403});
    }
  }
});
test("review anchors retain old and new line numbers, isolate feedback and honor review gates",()=>{
  const rows=patchLines("--- a/test\n+++ b/test\n@@ -3,2 +7,2 @@\n-old\n+new\n next\n@@ -12 +50 @@\n+extra");
  assert.deepEqual(rows.filter(r=>r.number).map(r=>r.number),[3,7,8,50]);
  const notes=[{...rows[3],path:"a.ts",note:"保留旧行为"},{...rows[4],path:"b.ts",note:"检查新值"}];
  const text=reviewMessage(notes);
  assert.match(text,/a\.ts（原文件 第 3 行） 保留旧行为/);
  assert.match(text,/b\.ts（新文件 第 7 行） 检查新值/);
  assert.doesNotMatch(text,/old|new/);
  const node={id:"ui",round:1,status:"completed"};
  const detail={session_id:"ade_1",team:{round:1,phase:"awaiting_review",reviewId:"ui"}};
  assert.equal(correction(detail,node),"return_step");
  assert.equal(correction(detail,{...node,id:"api"}),"");
  for(const phase of ["paused","blocked","implementing","accepted","cancelled"]) {
    detail.team.phase=phase;
    assert.equal(correction(detail,node),"");
  }
  detail.team.phase="needs_fix";
  assert.equal(correction(detail,node),"followup");
  assert.equal(correction({actions:["followup"]},node),"followup");
  assert.doesNotMatch(nodeDelivery({...node,id:'foo"><script>',changes:{count:1,added:1}}),/<script>/);
});
