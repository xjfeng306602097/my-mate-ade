import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {randomUUID} from "node:crypto";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {setImmediate as tick} from "node:timers/promises";
import {Sessions} from "../dist/agents/index.js";
import {createCore} from "../dist/core.js";
import {MobileHost} from "../dist/phone/mobile.js";
import {MobileClient} from "../web/remote.js";
import {WebSocket} from "ws";
import {category,inbox,queueMarkup} from "../web/attention.js";

function setup(t) {
  const dir=mkdtempSync(join(tmpdir(),"ade-queue-"));
  const calls=[],updates=[],threadId=randomUUID();
  const run=input=>new Promise((resolve,reject)=>calls.push({input,reject,
    done:()=>resolve({threadId,text:"ok",inputTokens:1,outputTokens:1})}));
  const store=new Sessions(dir,run,msg=>updates.push(msg));
  const {session:{session_id:id}}=store.create({provider:"codex",request_id:"create",prompt:"first"});
  const get=()=>store.get(id).session;
  const act=(operation,prompt,item,body={})=>store.queueCommand(id,{
    operation,prompt,item,revision:get().revision,request_id:randomUUID(),...body
  },false).session;
  t.after(()=>{store.stop();rmSync(dir,{recursive:true,force:true,maxRetries:3});});
  return {get,act,calls,dir,id,run,threadId,updates,store};
}
test("queue receipts, stale edits, withdraw, reorder and sequential native resume",async t=>{
  const {get,act,calls,threadId}=setup(t);
  const fixed={revision:get().revision,request_id:"same"};
  const a=act("add","a",undefined,fixed).queue[0].id;
  assert.equal(act("add","a",undefined,fixed).queued,1);
  assert.throws(()=>act("add","different",undefined,fixed),{status:409});
  assert.throws(()=>act("remove",undefined,a,{revision:fixed.revision}),{status:409});
  act("edit","updated",a);
  const b=act("add","b").queue[1].id;
  act("up",undefined,b);
  const c=act("add","c").queue[2].id;
  act("remove",undefined,c);
  assert.equal(calls.length,1);
  calls[0].done(); await tick();
  assert.equal(calls[1].input.threadId,threadId);
  assert.equal(calls[1].input.prompt,"b");
  calls[1].done(); await tick();
  assert.equal(calls[2].input.prompt,"updated");
  calls[2].done(); await tick();
  assert.equal(get().turns,3);
  assert.equal(get().status,"idle");
  assert.equal(get().queue?.length||0,0);
});
test("steer readiness does not invalidate interrupt, acknowledged steer never auto-sends again",async t=>{
  const {calls,act,get,updates}=setup(t);
  const before=get().revision;
  const done=updates.filter(m=>m.done).length;
  let ack;
  calls[0].input.onSteerReady((text,fn)=>{assert.equal(text,"steer");ack=fn;});
  assert.equal(get().live_steer,true);
  assert.equal(get().revision,before);
  assert.equal(updates.filter(m=>m.done).length,done);
  const q=act("steer","steer").queue[0];
  assert.throws(()=>act("remove",undefined,q.id),{status:409});
  ack(true);
  calls[0].done();await tick();
  assert.equal(calls.length,1);
  assert.ok(get().events.some(e=>e.text.includes("steer")));
});
for (const failure of ["error","no ack","negative ack"]) test("pause queue until explicit resume after "+failure,async t=>{
  const {act,get,calls}=setup(t);
  if (failure==="error") {
    act("add","later"); calls[0].reject(new Error("no response"));
  } else {
    calls[0].input.onSteerReady((text,ack)=>{if(failure==="negative ack") ack(false);});
    act("steer","later");calls[0].done();
  }
  await tick();
  assert.equal(get().queue_paused,true);
  assert.equal(calls.length,1);
  act("resume");
  assert.equal(calls[1].input.prompt,"later");
  calls[1].done();await tick();
  assert.equal(get().status,"idle");
});
test("restart never replays queued prompts and queue is bounded",async t=>{
  const {act,calls,dir,run,id}=setup(t);
  for(let i=0;i<12;i++) act("add","q"+i);
  assert.throws(()=>act("add","too many"),{status:409});
  const replacement=new Sessions(dir,run);
  const s=replacement.get(id).session;
  assert.equal(s.status,"interrupted");
  assert.equal(s.queue_paused,true);
  assert.equal(s.queue.length,12);
  assert.equal(calls.length,1);
  replacement.stop();
});
test("attention groups preserve actionable work and exclude archives and other projects",()=>{
  assert.equal(category({approval:true,status:"failed"}),"permission");
  assert.equal(category({queue_paused:true}),"resume");
  assert.equal(category({team_phase:"needs_fix"}),"issue");
  const row={status:"idle",team_phase:"awaiting_review",workspace_id:"one"};
  const text=inbox({rows:[row,{...row,archived:true},{...row,workspace_id:"two"}],
    inboxGroup:"review",inboxProject:"one"},s=>"rows="+s.rows.length,"",String);
  assert.match(text,/rows=1$/);
  const html=queueMarkup({status:"running",queue:[{text:"<img>",id:"a"}]},v=>v.replaceAll("<","&lt;"));
  assert.ok(!html.includes("<img>")&&!html.includes("继续发送"));
});

test("paired mobile and desktop share one queue, competing edits fail without replay",async t=>{
  const home=mkdtempSync(join(tmpdir(),"ade-queue-pair-"));
  const calls=[],threadId=randomUUID();
  const core=createCore(home,input=>new Promise(resolve=>{
    input.onSteerReady?.((text,ack)=>ack(true));
    calls.push({input,done:()=>resolve({text:"ok",threadId,inputTokens:2,outputTokens:1})});
  }),async()=>[{id:"codex",status:"signed_in",available:true}],async()=>({source:"cli",models:[]}));
  let registry={devices:[]};
  const host=new MobileHost({port:0,addresses:()=>[],
    store:{load:()=>structuredClone(registry),save:value=>{registry=structuredClone(value);}},
    dispatch:(method,body,device)=>core.dispatch(method,body,{clientId:"mobile:"+device})});
  let client;
  t.after(async()=>{
    client?.stop(); await host.close(); core.stop();
    rmSync(home,{recursive:true,force:true,maxRetries:5});
  });
  await core.scan();
  await host.start("lan");
  const invite=host.issue().link;
  client=new MobileClient({opening:()=>JSON.stringify({invite}),save:()=>true,forget(){}},
    ()=>{},url=>new WebSocket(url,{origin:"http://127.0.0.1"}));
  await client.start();
  const {session}=await core.dispatch("session.create",{prompt:"start",provider:"codex",request_id:randomUUID()});
  const id=session.session_id;
  const body=(revision,operation,prompt,item)=>({id,action:"queue",revision,operation,prompt,item,request_id:randomUUID()});
  const {session:pending}=await client.rpc("session.command",body(session.revision,"add","queued"));
  const item=pending.queue[0].id;
  const {session:edited}=await core.dispatch("session.command",body(pending.revision,"edit","updated",item));
  await assert.rejects(client.rpc("session.command",body(pending.revision,"remove",undefined,item)),/会话已变化/);
  const {session:live}=await client.rpc("session.command",body(edited.revision,"steer","fix"));
  assert.equal(live.queued,1);
  calls[0].done(); await tick();
  assert.equal(calls[1].input.prompt,"updated");
  calls[1].done(); await tick();
  const {session:last}=await client.rpc("session.get",{id});
  assert.equal(last.status,"idle");
  assert.equal(last.turns,2);
  assert.equal(calls.length,2);
});

test("acknowledged live steer marks reply split offset, remains searchable, and survives handoff without inflating turns",async t=>{
  const {calls,act,get,store,id}=setup(t);
  let ack;
  calls[0].input.onSteerReady((text,fn)=>{assert.equal(text,"改成 TS 实现");ack=fn;});
  calls[0].input.onEvent({kind:"text",text:"先看下目录"});
  const q=act("steer","改成 TS 实现").queue[0];
  assert.equal(q.steering,true);
  ack(true);
  const afterSteer=get();
  const replyEvent=afterSteer.events.find(e=>e.kind==="assistant");
  const steerEvent=afterSteer.events.find(e=>e.steering===true);
  assert.ok(steerEvent);
  assert.equal(steerEvent.reply_sequence,replyEvent.sequence);
  assert.equal(steerEvent.reply_offset,"先看下目录".length);
  assert.equal(afterSteer.turns,1);
  calls[0].done(); await tick();
  const found=await store.search("改成 TS 实现");
  assert.equal(found.items.some(item=>item.session_id===id),true);
  store.command(id,{action:"send",provider:"claude",prompt:"继续",revision:get().revision,request_id:randomUUID()});
  assert.match(calls[1].input.prompt,/改成 TS 实现/);
});
