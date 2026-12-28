import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCore } from "../dist/core.js";
import { TurnCheckpoints } from "../dist/turn-checkpoints.js";

test("reply delivery precedes background capture and next turn waits for the same project's checkpoint", {timeout:120000}, async t => {
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),"ade-capture-order-")));
  const data=join(base,"data"), root=join(base,"project");
  mkdirSync(root);
  execFileSync("git",["init","-q"],{cwd:root});
  const bench=process.env.ADE_BENCH_SNAPSHOTS==="1";
  const count=bench?4000:40;
  for(let i=0;i<count;i++) writeFileSync(join(root,"m"+i+".ts"),"export const id="+i+";");
  const store=new TurnCheckpoints(data), samples=[], receipts=[], waiting=[];
  let n=0, end;
  const core=createCore(data,async turn=>{
    const last=store.list(turn.ownerId).at(-1);
    if(n) receipts.push(last?.files["current.txt"]?.sha256);
    writeFileSync(join(root,"current.txt"),String(++n));
    end=performance.now();
    return {text:"done "+n, threadId:turn.threadId||randomUUID(),inputTokens:1,outputTokens:1};
  },async()=>[{id:"codex",available:true,status:"signed_in"}],async()=>({models:[],source:"none"}),
  undefined,undefined,{triggerScheduler:false});
  t.after(()=>{core.stop();rmSync(base,{recursive:true,force:true,maxRetries:5});});
  await core.scan();
  const workspace_id=core.workspaces.add(root).id;
  core.subscribe(msg=>{
    if(!msg.replyCompleted) return;
    samples.push(Math.round((performance.now()-end)*10)/10);
    waiting.shift()?.resolve(msg);
  });
  let prev;
  const rounds=bench?6:2;
  const start=performance.now();
  for(let i=0;i<rounds;i++){
    const event=Promise.withResolvers();
    waiting.push(event);
    const input={prompt:"update "+i,request_id:randomUUID()};
    if(!prev) await core.dispatch("session.create",{...input,provider:"codex",workspace_id});
    else await core.dispatch("session.command",{...input,action:"send",id:prev.id,revision:prev.revision});
    prev=await event.promise;
    assert.equal(store.list(prev.id).length,i,"snapshot cannot delay completed event");
    const refresh=await core.dispatch("session.get",{id:prev.id});
    assert.equal(refresh.session.status,"idle");
  }
  await core.waitForSnapshots(workspace_id);
  assert.deepEqual(receipts,Array.from({length:rounds-1},(_,i)=>createHash("sha256").update(String(i+1)).digest("hex")));
  const all=store.list(prev.id);
  assert.equal(all.length,rounds);
  for(const cp of all){
    assert.equal(cp.complete,true,cp.degrade_reason);
    assert.equal(Object.keys(cp.files).length,count+1);
  }
  if (!bench) {
    // The timeline's rewind button sends the assistant bubble's own sequence.
    const {session}=await core.dispatch("session.get",{id:prev.id});
    const to_sequence=session.events.find(e=>e.kind==="assistant").sequence;
    assert.ok(to_sequence < all[0].sequence);
    const preview=await core.dispatch("session.command",{id:prev.id,action:"rewind_preview",to_sequence});
    assert.equal(preview.to_sequence,all[0].sequence);
    assert.equal(preview.checkpoint_complete,true);
    assert.equal(preview.removed_turns,1);
    assert.ok(preview.available_modes.includes("session_and_files"));
    await core.dispatch("session.command",{id:prev.id,action:"rewind",to_sequence,revision:session.revision,
      request_id:randomUUID(),preview_token:preview.preview_token,rewind_mode:"session_and_files"});
    assert.equal(readFileSync(join(root,"current.txt"),"utf8"),"1");
    const after=(await core.dispatch("session.get",{id:prev.id})).session;
    assert.equal(after.events.filter(e=>e.kind==="user").length,1);
  }
  const sorted=[...samples].sort((a,b)=>a-b);
  const percentile=p=>sorted[Math.ceil(p*sorted.length)-1];
  console.log("SNAPSHOT_ORDER",JSON.stringify({files:count+1,rounds,samples,p50:percentile(.5),p95:percentile(.95),totalMs:Math.round(performance.now()-start)}));
});
