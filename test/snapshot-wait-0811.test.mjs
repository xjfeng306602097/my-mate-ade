import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCore } from "../dist/core.js";
import { TurnCheckpoints } from "../dist/turn-checkpoints.js";
globalThis.window = {mate:{}};
const {turnProgress} = await import("../web/views.js");

test("interrupt while saving a checkpoint never starts the waiting model or discards the preceding capture", {timeout:30000}, async t=>{
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),"ade-cancel-capture-")));
  const data=join(base,"data"),root=join(base,"repo");
  mkdirSync(root);
  execFileSync("git",["init","-q"],{cwd:root,windowsHide:true});
  const calls=[];
  const core=createCore(data,async turn=>{
    calls.push(turn.prompt);
    writeFileSync(join(root,"current.txt"), turn.prompt);
    return {text:"done",threadId:turn.threadId||randomUUID(),inputTokens:1,outputTokens:1};
  },async()=>[{id:"codex",available:true,status:"signed_in"}],async()=>({models:[],source:"none"}),undefined,undefined,{triggerScheduler:false});
  const workspace_id=core.workspaces.add(root).id;
  t.after(async()=>{await core.waitForSnapshots(workspace_id);core.stop();await rm(base,{recursive:true,force:true,maxRetries:5})});
  await core.scan();
  const received=Promise.withResolvers(), stopped=Promise.withResolvers();
  let first=true;
  core.subscribe(e=>{
    if(first && e.replyCompleted){first=false;received.resolve(e)}
    else if(!first && e.done) stopped.resolve();
  });
  await core.dispatch("session.create",{prompt:"first",provider:"codex",workspace_id,request_id:randomUUID()});
  const {id,revision}=await received.promise;
  const command=body=>core.dispatch("session.command",{id,request_id:randomUUID(),...body});
  const {session}=await command({action:"send",revision,prompt:"second"});
  assert.equal(turnProgress({detail:session}).phase,"正在保存上轮快照");
  await command({action:"interrupt",revision:session.revision});
  await stopped.promise;
  await core.waitForSnapshots(workspace_id);
  const detail=(await core.dispatch("session.get",{id})).session;
  assert.equal(detail.status,"interrupted");
  assert.equal(turnProgress({detail}),undefined);
  const life=detail.events.findLast(e=>e.lifecycle).lifecycle;
  assert.ok(life.snapshot_wait_ms>=0);
  assert.equal(life.snapshot_wait,false);
  assert.deepEqual(calls,["first"]);
  const all=new TurnCheckpoints(data).list(id);
  assert.equal(all.length,1);
  assert.equal(all[0].complete,true);
  assert.equal(all[0].files["current.txt"].sha256,createHash("sha256").update("first").digest("hex"));
});
