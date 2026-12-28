import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {createHash, randomUUID} from "node:crypto";
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, utimesSync, writeFileSync} from "node:fs";
import {rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {TurnCheckpoints} from "../dist/turn-checkpoints.js";
import {WorkspaceSnapshots, prepareWatchedCheckpoint} from "../dist/workspace-snapshots.js";

function fixture(t, git) {
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),"ade-clock-0810-")));
  const root=join(base,"project"), dataDir=join(base,"store");
  mkdirSync(root);
  if(git) execFileSync("git",["init","-q"],{cwd:root,windowsHide:true});
  const store=new TurnCheckpoints(dataDir);
  const queue=new WorkspaceSnapshots(dataDir,store,()=>root);
  t.after(async()=>{
    await queue.drain("test");
    queue.stop();
    await rm(base,{recursive:true,force:true,maxRetries:5});
  });
  const file=join(root,"notes.txt");
  writeFileSync(file,"first");
  // Advance mtime only. A future access time can itself trigger a watch event
  // when Windows reads the file and adjusts the access timestamp.
  const ahead=new Date(Date.now()+600000);
  utimesSync(file,new Date(),ahead);
  const session="ade_"+"8".repeat(64), turnId=randomUUID();
  const job={dataDir,root,workspace:"test",sequence:1,session,turnId,boundary:Date.now(),monitored:true};
  const capture=async afterEnqueue=>{
    queue.enqueue(session,1,job.workspace,turnId);
    afterEnqueue?.();
    await queue.drain(job.workspace);
    return store.list(session).at(-1);
  };
  return {file,root,store,job,capture,ahead};
}

for(const git of [false,true]){
  test("monitored "+(git?"Git worker":"inline")+" validates stable content despite a future timestamp", async t=>{
    const {store,job,capture}=fixture(t,git);
    const raw=store.prepare(job.session,1,job.workspace,job.root,false,job.boundary,job.turnId);
    assert.equal(raw.complete,false);
    assert.match(raw.degrade_reason,/回合结束后/);
    assert.equal(prepareWatchedCheckpoint(store,{...job,monitored:false}).complete,false);
    const cp=await capture();
    assert.equal(cp.complete,true,cp.degrade_reason);
    assert.equal(cp.turn_id,job.turnId);
    assert.equal(cp.files["notes.txt"].sha256,createHash("sha256").update("first").digest("hex"));
  });
}

test("the watcher overrides two stable reads if an editor wrote before the worker started", async t=>{
  const {capture,file,ahead}=fixture(t,true);
  const cp=await capture(()=>{
    writeFileSync(file,"later");
    utimesSync(file,new Date(),ahead);
  });
  assert.equal(cp.complete,false);
  assert.match(cp.degrade_reason,/采集期间/);
  assert.equal(readFileSync(file,"utf8"),"later");
});

for(const change of ["bytes","rename","ignored-rename","unreadable"]){
  test("clock recheck rejects different "+change+" even without a watch notification",t=>{
    const {store,job,root,file,ahead}=fixture(t,change==="ignored-rename");
    if(change==="ignored-rename"){
      writeFileSync(join(root,".gitignore"),"*.tmp\n");
      writeFileSync(join(root,"first.tmp"),"ignored");
    }
    const prepare=store.prepare.bind(store);
    let reads=0;
    store.prepare=(...args)=>{
      if(++reads===2){
        assert.equal(args[8],false,"the verification pass must not persist new blobs");
        if(change==="unreadable")return null;
        if(change==="bytes"){
          writeFileSync(file,"other");
          utimesSync(file,new Date(),ahead);
        }else if(change==="rename")renameSync(file,join(root,"new.txt"));
        else renameSync(join(root,"first.tmp"),join(root,"second.tmp"));
      }
      return prepare(...args);
    };
    const cp=prepareWatchedCheckpoint(store,job);
    assert.equal(reads,2);
    assert.equal(cp.complete,false);
    assert.ok(cp.skipped_count>0);
    assert.match(cp.degrade_reason,/清单与内容/);
  });
}
