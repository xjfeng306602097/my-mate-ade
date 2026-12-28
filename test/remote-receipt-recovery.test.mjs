import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createCore } from "../dist/core.js";
import { PhoneHost } from "../dist/phone/index.js";
import { createRemoteSender } from "../web/send-receipts.js";

function store() {
  const rows=new Map();
  return {get length(){return rows.size},key:i=>[...rows.keys()][i],getItem:key=>rows.get(key),
    setItem:(key,v)=>rows.set(key,v),removeItem:key=>rows.delete(key),raw:()=>JSON.stringify([...rows])};
}

test("100 lost replies from a paired host recover without replay after each renderer reload", {timeout:90000},async t=>{
  const root=mkdtempSync(join(tmpdir(),"ade-remote-receipt-"));
  const calls=[],writes=[];
  const core=name=>createCore(join(root,name),async turn=>{
    calls.push(turn.prompt);
    return {threadId:turn.threadId || "demo-thread",text:"ok",inputTokens:2,outputTokens:2};
  },async()=>[{id:"codex",available:true}],async()=>({models:[],source:"none"}),undefined,undefined,{triggerScheduler:false});
  const target=core("target"),hub=core("hub");
  const desktop={clientId:"desktop"};
  const host=new PhoneHost({assets:join(process.cwd(),"web"),port:0,allowSameHostOrigin:true,
    dispatch:(method,body,deviceId)=>target.dispatch(method,body,{clientId:"mobile:"+deviceId})});
  t.after(async()=>{await host.stop();target.stop();hub.stop();await rm(root,{force:true,recursive:true,maxRetries:5})});
  await target.scan(); await hub.scan();
  const {origin}=await host.start("");
  const {code}=host.issue();
  const id="remote-a";
  const paired=await hub.dispatch("host.connect",{id,name:"A",code,origin},desktop);
  assert.equal(paired.host.online,true);
  const db=store();
  let offline=false;
  const rpc=async (name,request)=>{
    if (offline) throw Error("offline");
    if (request.body?.prompt?.length>8000)
      assert.equal(request.body.prompt_sha256,createHash("sha256").update(request.body.prompt).digest("hex"));
    const response=await hub.dispatch(name,request,desktop);
    if (["session.command","session.create"].includes(request.method)) {
      writes.push(request.body.request_id);
      offline=true;
      throw Object.assign(Error("reply lost"),{hostRejected:true,status:503});
    }
    return response;
  };
  const binding=(await hub.dispatch("host.list",{},desktop)).hosts.find(h=>h.id===id).host_binding;
  assert.match(binding,/^[a-f0-9]{64}$/);
  const client=()=> (target,body) => createRemoteSender({scope:()=>"desktop",storage:()=>db,rpc})(target,body,undefined,binding);
  const lose=async body=>{
    const done=Promise.withResolvers();
    const unsub=target.subscribe(ev=>{if(ev.replyCompleted)done.resolve()});
    await assert.rejects(client()(id,body),/待确认/);
    await done.promise;
    unsub();
    assert.equal(db.length,1);
    assert.doesNotMatch(db.raw(),/private-prompt/);
    offline=false;
    const result=await client()(id,body);
    assert.equal(db.length,0);
    assert.equal(result.recovered,true);
    return (await target.dispatch("session.get",{id:result.session.session_id},desktop)).session;
  };
  const ids=new Set();
  for(let i=0;i<50;i++){
    const start=i ? "private-prompt "+i : "多".repeat(11997)+"END";
    const follow=i ? "private-prompt follow "+i : "续".repeat(23994)+"行终😀OK";
    const created=await lose({provider:"codex",prompt:start});
    if (!i) assert.equal(calls.at(-1),start);
    ids.add(created.session_id);
    const next=await lose({id:created.session_id,action:"send",revision:created.revision,prompt:follow});
    if (!i) assert.equal(calls.at(-1),follow);
    assert.equal(next.session_id,created.session_id);
  }
  assert.equal(ids.size,50);
  assert.equal(writes.length,100);
  assert.equal(new Set(writes).size,100);
  assert.equal(calls.length,100);
  assert.equal(new Set(calls).size,100);
  const sid=[...ids][0];
  const viewed=await hub.dispatch("host.dispatch",{host_id:id,method:"session.get",body:{id:sid}},desktop);
  assert.equal(viewed.host_binding,binding);
  await hub.dispatch("host.connect",{id,origin,code:host.issue().code},desktop);
  await assert.rejects(hub.dispatch("host.dispatch",{host_id:id,host_binding:binding,method:"session.create",
    body:{request_id:crypto.randomUUID(),provider:"codex",prompt:"never dispatch"}},desktop),{status:409});
  assert.equal(calls.length,100);
  await assert.rejects(hub.dispatch("host.draft",{host_id:id,session_id:[...ids][0]},{clientId:"mobile:reader"}),{status:403});
});

test("uncertain writes use the same ID on an explicit retry only, and stay isolated by route",async()=>{
  const storage=store(), writes=[];
  let connected=false;
  const scope=()=>"hub";
  const rpc=async(_name,{host_id,method,body})=>{
    if (method==="session.receipt") {
      if (!connected) throw Error("offline");
      return {accepted:false};
    }
    writes.push([host_id,body.request_id]);
    if (!connected) throw Error("offline");
    return {session:{session_id:"s"}};
  };
  const client=()=> (target,body,valid) => createRemoteSender({scope,storage:()=>storage,rpc})(target,body,valid,"b".repeat(64));
  const body={prompt:"private-prompt",provider:"codex",workspace_id:"a"};
  await assert.rejects(client()("remote-a",body),/待确认/);
  await assert.rejects(client()("remote-a",body),/offline/);
  assert.equal(writes.length,1);
  connected=true;
  const swapped=createRemoteSender({scope,storage:()=>storage,rpc});
  await assert.rejects(swapped("remote-a",body,undefined,"c".repeat(64)),/其他配对/);
  await assert.rejects(swapped("remote-a",body),/核对当前配对/);
  assert.equal(writes.length,1);
  await client()("remote-b",body);
  await client()("remote-a",{...body,workspace_id:"b"});
  await client()("remote-a",body);
  assert.deepEqual(writes[3],writes[0]);
  assert.notEqual(writes[1][1],writes[0][1]);
  assert.notEqual(writes[2][1],writes[0][1]);
  assert.equal(storage.length,0);
  await assert.rejects(client()("remote-a",body,()=>false),/变化/);
  await assert.rejects(client()("remote-a",{...body,prompt:"x".repeat(24001)}),/24,000/);
  assert.equal(writes.length,4);
});

test("a remote write requires a recoverable receipt even if storage is full or silently discards it",async()=>{
  for(const storage of [
    ()=>{ throw Error("disabled"); },
    ()=>({length:0,setItem(){throw Error("full");},getItem(){ return null; }}),
    ()=>({length:0,setItem(){},getItem(){ return null; }}),
  ]) {
    const calls=[];
    const send=createRemoteSender({scope:()=>"hub",storage,rpc:(...args)=>{calls.push(args);}});
    await assert.rejects(send("remote-a",{provider:"codex",prompt:"one"},undefined,"a".repeat(64)),/无法保存远端回执编号/);
    assert.equal(calls.length,0);
  }
});
