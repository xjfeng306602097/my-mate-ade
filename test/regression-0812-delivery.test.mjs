// Run: node --experimental-sqlite --test test/regression-0812-delivery.test.mjs
// Production send/receipt modules and ADE core; simulated transport loss,
// a shared Web Storage API for two clients and a deterministic codec substitute.
// No browser or phone UI, live provider, real workspace, or network endpoint.
import assert from "node:assert/strict";
import test from "node:test";
import {randomUUID} from "node:crypto";
import {mkdirSync,mkdtempSync,realpathSync,writeFileSync} from "node:fs";
import {rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createCore} from "../dist/core.js";
import {sendDraft} from "../dist/send-draft.js";
import {createSendReceipts} from "../web/send-receipts.js";

const key="new:single", first='review @file.md\n\n[meeting.txt]\nfixture note', other="independent job", valid=()=>true;
const codec={isEncryptionAvailable:()=>true,encryptString:text=>Buffer.from(text),decryptString:bytes=>bytes.toString()};
async function fixture(t) {
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),"ade-delivery-review-")));
  const db=new Map(),runs=[];
  const storage={get length(){return db.size},key:i=>[...db.keys()][i],getItem:k=>db.get(k),setItem:(k,v)=>db.set(k,v),removeItem:k=>db.delete(k)};
  let core,projects=[];
  async function restart() {
    if(core) {
      await Promise.all(projects.map(p=>core.waitForSnapshots(p)));
      core.stop();
    }
    core=createCore(join(base,"data"),async turn=>{
      runs.push({prompt:turn.prompt.endsWith(first)?"A":"B",provider:turn.provider});
      return {text:"done",threadId:turn.threadId||randomUUID(),inputTokens:1,outputTokens:1};
    },async()=>["codex","claude"].map(id=>({id,available:true,status:"signed_in"})),
      async()=>({models:[],source:"none"}),undefined,undefined,{triggerScheduler:false});
    await core.scan();
  }
  await restart();
  t.after(async()=>{
    await Promise.all(projects.map(p=>core.waitForSnapshots(p)));
    core.stop(); await rm(base,{recursive:true,force:true,maxRetries:6});
  });
  projects=["A","B"].map(n=>{
    const dir=join(base,n); mkdirSync(dir); writeFileSync(join(dir,"file.md"),"fixture ref");
    return core.workspaces.add(dir).id;
  });
  let delayed;
  const requester=(mode="deliver",scope="desktop",confirmNew,locks)=>createSendReceipts({confirmNew,locks,scope:()=>scope,desktop:scope==="desktop",storage:()=>storage,
    rpc:async (method,body)=>{
      if(method==="draft.pending") return sendDraft(codec,body);
      if(method==="session.create"){
        if(mode==="before"){delayed=()=>core.dispatch(method,body);throw Error("disconnected");}
        const result=await core.dispatch(method,body);
        if(mode==="after")throw Error("disconnected");
        return result;
      }
      return core.dispatch(method,body);
    }});
  function create(client,workspace_id,prompt=first,provider="codex") {
    return client.send("session.create",{request_id:randomUUID(),prompt,provider,workspace_id},key,workspace_id,prompt,valid);
  }
  return {requester,restart,create,runs,projects,storage,deliver:()=>delayed()};
}
for(const scenario of ["no-other","other-project","same-project"])test("lost A acknowledgement, second send in "+scenario+", then reload and manual retry",async t=>{
  const f=await fixture(t),[p,q]=f.projects;
  await assert.rejects(f.create(f.requester("after"),p),/disconnected/);
  assert.equal(f.storage.length,1);
  if(scenario!=="no-other") await f.create(f.requester(),scenario==="same-project"?p:q,other);
  const retained=f.storage.length;
  await f.restart();
  await f.create(f.requester(),p);
  const times=f.runs.filter(r=>r.prompt==="A").length;
  console.log(JSON.stringify({scenario,retained,runs:f.runs,times}));
  assert.equal(times,1,"a second send must not erase the first request's deduplication record");
});
for(const same of [false,true])test("unsent A draft survives another client's typing, same project="+same,async t=>{
  const f=await fixture(t),[p,q]=f.projects;
  await assert.rejects(f.create(f.requester("before"),p),/disconnected/);
  f.requester().edited(key,same?p:q);
  const afterReload=f.requester();
  const prior=await afterReload.priorWorkspace(key,"");
  const result=await afterReload.reconcile(key,p,()=>"",valid);
  console.log(JSON.stringify({scenario:"second-editor",same,priorFound:prior===p,draftRestored:result?.restore===first,invocations:f.runs.length}));
  assert.equal(result?.restore===first,true,"unrelated typing must not erase an unacknowledged pending attachment");
});
for(const scope of ["desktop","mobile-1"])test("a delayed host acceptance is observed after reconnect: "+scope,async t=>{
  const f=await fixture(t),[p]=f.projects;
  const client=f.requester("before",scope);
  await assert.rejects(f.create(client,p),/disconnected/);
  const early=await client.reconcile(key,p,()=>first,valid);
  assert.equal(early.accepted,false);
  await f.deliver();
  const later=await client.reconcile(key,p,()=>first,valid);
  const reload=await f.requester("deliver",scope).reconcile(key,p,()=>first,valid);
  console.log(JSON.stringify({scenario:"delayed-ack",scope,early:early.accepted,later:later?.accepted??null,reloaded:reload?.accepted,runs:f.runs}));
  assert.equal(reload,undefined,"already consumed receipt must not be reported twice");
  assert.equal(f.runs.length,1);
  assert.equal(later?.accepted,true,"a prior negative lookup cannot permanently suppress later reconnect checks");
});
test("an explicit new model selection must not silently return a different provider's old session",async t=>{
  const f=await fixture(t),[p]=f.projects;
  await assert.rejects(f.create(f.requester("after"),p),/disconnected/);
  const r=await f.create(f.requester(),p,first,"claude");
  console.log(JSON.stringify({scenario:"different-model",requested:"claude",returned:r.session.provider,runs:f.runs}));
  assert.equal(r.session.provider,"claude","a positive response should correspond to the requested selection or explicitly signal recovery");
});


test("cancelling a model switch keeps the original receipt and consumes no new dispatch",async t=>{
  const f=await fixture(t), [p]=f.projects;
  await assert.rejects(f.create(f.requester("after"),p),/disconnected/);
  await assert.rejects(f.create(f.requester("deliver","desktop",async()=>false),p,first,"claude"),/保留原消息/);
  assert.equal(f.storage.length,1);
  await f.create(f.requester(),p);
  assert.equal(f.runs.length,1);
  assert.equal(f.storage.length,0);
});

test("negative receipts back off on render, reconnect bypasses the delay without a resend",async t=>{
  const f=await fixture(t), [p]=f.projects;
  const client=f.requester("before");
  await assert.rejects(f.create(client,p),/disconnected/);
  const result=await client.reconcile(key,p,()=>first,valid,false);
  assert.equal(result.retry,1000);
  assert.equal(await client.reconcile(key,p,()=>first,valid,false),undefined);
  await f.deliver();
  assert.equal((await client.reconcile(key,p,()=>first,valid,true)).accepted,true);
  assert.equal(f.runs.length,1);
});

test("live renderer owns pending attachment until close, then another window can recover it",async t=>{
  const held=new Set();
  const locks={
    request(name,cb){held.add(name);return cb()},
    async query(){return {held:[...held].map(name=>({name}))}},
  };
  const f=await fixture(t),[p]=f.projects;
  const a=f.requester("before","desktop",undefined,locks);
  const [owner]=held;
  const b=f.requester("deliver","desktop",async()=>false,locks);
  await assert.rejects(f.create(a,p),/disconnected/);
  assert.equal(await b.priorWorkspace(key,""),undefined);
  assert.equal(await b.reconcile(key,p,()=>"",valid),undefined);
  await assert.rejects(f.create(b,p),/保留原消息/);
  assert.equal(f.runs.length,0);
  held.delete(owner);
  assert.equal(await b.priorWorkspace(key,""),p);
  assert.equal((await b.reconcile(key,p,()=>"",valid)).restore,first);
  await f.create(b,p);
  assert.equal(f.runs.length,1);
  assert.equal(f.storage.length,0);
});

test("after A closes, only one of B or C claims the draft and manual send executes once",async t=>{
  const held=new Set();
  const locks={
    request(name,cb){held.add(name);return cb()},
    async query(){return {held:[...held].map(name=>({name}))}},
  };
  let prompts=0;
  const f=await fixture(t),[p]=f.projects;
  const a=f.requester("before","desktop",undefined,locks);
  const [ownerA]=held;
  const b=f.requester("deliver","desktop",async()=>{prompts++;return false;},locks);
  const c=f.requester("deliver","desktop",async()=>{prompts++;return false;},locks);
  await assert.rejects(f.create(a,p),/disconnected/);
  held.delete(ownerA);
  const rb=await b.reconcile(key,p,()=>"",valid);
  assert.equal(rb?.restore,first);
  assert.equal(await c.priorWorkspace(key,""),undefined);
  assert.equal(await c.reconcile(key,p,()=>"",valid),undefined);
  await assert.rejects(f.create(c,p),/保留原消息/);
  assert.equal(prompts,1);
  await f.create(b,p);
  assert.equal(f.runs.length,1);
  assert.equal(f.storage.length,0);
});
