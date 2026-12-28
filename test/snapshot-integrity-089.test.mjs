import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync,spawn,spawnSync} from "node:child_process";
import {once} from "node:events";
import {randomUUID} from "node:crypto";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createCore} from "../dist/core.js";
import {TurnCheckpoints} from "../dist/turn-checkpoints.js";

async function setup(t, run, isGit=true) {
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),"ade-089-checkpoints-")));
  const root=join(base,"project"), data=join(base,"data"), file=join(root,"report.txt");
  mkdirSync(root);
  if(isGit) execFileSync("git",["init","-q"],{cwd:root,windowsHide:true});
  const store=new TurnCheckpoints(data);
  const busy=Promise.withResolvers(), release=Promise.withResolvers();
  let core, id, ws, waiter, other;
  const boot=async()=>{
    core=createCore(data,async turn=>{
      if(turn.prompt==="sibling") {
        other=turn.ownerId; busy.resolve();
        await release.promise;
      } else {
        // ADE can prepend context on the first send after a rewind.
        if(waiter.prompt==="old") turn.onEvent({kind:"activity",text:"extra action",publicSummary:true});
        writeFileSync(file,waiter.prompt);
      }
      return {text:"done "+(turn.prompt==="sibling"?"sibling":waiter.prompt),threadId:turn.threadId||randomUUID(),inputTokens:1,outputTokens:1};
    },async()=>[{id:"codex",available:true,status:"signed_in"}],async()=>({models:[],source:"none"}),undefined,undefined,{triggerScheduler:false});
    await core.scan();
    ws=core.workspaces.add(root).id;
    core.subscribe(e=>{
      if(!e.replyCompleted || e.id===other) return;
      id=e.id;
      try { run?.({core,root,file,stage:waiter.prompt}); waiter.resolve(e); }
      catch(error){waiter.reject(error);}
    });
  };
  t.after(async()=>{
    release.resolve();
    if (core) { await core.waitForSnapshots(ws); core.stop(); }
    rmSync(base,{recursive:true,force:true,maxRetries:8});
  });
  await boot();
  const cmd=(action,fields={})=>core.dispatch("session.command",{id,action,request_id:randomUUID(),...fields});
  const send=async(prompt,revision)=>{
    waiter={...Promise.withResolvers(),prompt};
    if(id) await cmd("send",{prompt,revision});
    else await core.dispatch("session.create",{workspace_id:ws,prompt,request_id:randomUUID(),provider:"codex"});
    const event=await waiter.promise;
    await core.waitForSnapshots(ws);
    return event.revision;
  };
  const sibling=async()=>{
    await core.dispatch("session.create",{workspace_id:ws,prompt:"sibling",provider:"codex",request_id:randomUUID()});
    await busy.promise;
  };
  const detail=async()=>(await core.dispatch("session.get",{id})).session;
  const target=async prompt=>(await detail()).events.find(e=>e.text==="done "+prompt).sequence;
  const preview=async prompt=>cmd("rewind_preview",{to_sequence:await target(prompt)});
  return {boot,cmd,send,sibling,preview,target,detail,file,root,data,release,stop:()=>core.stop(),id:()=>id,
    list:()=>store.list(id), cpFile:seq=>join(data,"turn-checkpoints",id,seq+".json")};
}

for(const op of ["delete","rename-folder","edit"]) {
  test("background capture refuses external "+op+" after reply delivery", {timeout:30000},async t=>{
    const s=await setup(t,({root,file,stage})=>{
      if(stage!=="first")return;
      if(op==="delete")rmSync(file);
      if(op==="rename-folder")renameSync(join(root,"nested"),join(root,"new-name"));
      if(op==="edit") writeFileSync(file,"external");
    });
    mkdirSync(join(s.root,"nested"));
    writeFileSync(join(s.root,"nested","file.txt"),"hello");
    const rev=await s.send("second",await s.send("first"));
    const p=await s.preview("first");
    assert.equal(p.checkpoint_complete,false);
    assert.equal(p.preview_token,null);
    assert.deepEqual(p.file_diffs,[]);
    assert.equal(s.list()[1].complete,true);
    await assert.rejects(s.cmd("rewind",{to_sequence:await s.target("first"),revision:rev,rewind_mode:"session_and_files",preview_token:"invalid"}),{status:409});
    assert.equal(readFileSync(s.file,"utf8"),"second");
  });
}

test("a writer in another session blocks previous valid token, preview and force recovery", {timeout:30000}, async t=>{
  const s=await setup(t);
  const revision=await s.send("two",await s.send("one"));
  const p=await s.preview("one");
  assert.ok(p.preview_token);
  await s.sibling();
  const blocked=await s.preview("one");
  assert.equal(blocked.checkpoint_complete,false);
  assert.equal(blocked.matched_turn_checkpoint.complete,false);
  assert.deepEqual(blocked.file_diffs,[]);
  assert.equal(blocked.preview_token,null);
  await assert.rejects(s.cmd("rewind",{to_sequence:await s.target("one"),revision,rewind_mode:"session_and_files",preview_token:p.preview_token}),{status:409});
  await assert.rejects(s.cmd("rewind_recover",{force:true}),{status:409});
  assert.equal(readFileSync(s.file,"utf8"),"two");
  s.release.resolve();
});

test("reused sequence after session-only rewind cannot recover a retired checkpoint across stop", {timeout:30000},async t=>{
  const s=await setup(t,({stage,core})=>{ if(stage==="new") core.stop(); });
  const revision=await s.send("old",await s.send("one"));
  const old=s.list().at(-1);
  const reset=await s.cmd("rewind",{revision,rewind_mode:"session_only",to_sequence:await s.target("one")});
  const fresh=await s.send("new",reset.session.revision);
  await s.boot();
  const last=await s.send("third",fresh);
  const p=await s.preview("new");
  assert.equal(p.to_sequence,old.sequence);
  assert.equal(p.checkpoint_complete,false);
  assert.equal(p.matched_turn_checkpoint,null);
  await assert.rejects(s.cmd("rewind",{to_sequence:await s.target("new"),revision:last,rewind_mode:"session_and_files",preview_token:"obsolete"}),{status:409});
  assert.equal(readFileSync(s.file,"utf8"),"third");
  assert.ok((await s.preview("one")).checkpoint_complete,"surviving history retains its checkpoint");
  assert.ok(existsSync(s.file));
});

test("a checkpoint with no verifiable turn identity cannot be selected even with a pre-existing token", async t=>{
  const s=await setup(t,undefined,false);
  const revision=await s.send("two",await s.send("one"));
  const p=await s.preview("one");
  assert.ok(p.preview_token);
  const cp=s.list()[0];
  delete cp.turn_id;
  writeFileSync(s.cpFile(cp.sequence),JSON.stringify(cp));
  const again=await s.preview("one");
  assert.equal(again.checkpoint_complete,false);
  assert.equal(again.preview_token,null);
  assert.match(again.degrade_reason,/轮次/);
  await assert.rejects(s.cmd("rewind",{to_sequence:await s.target("one"),revision,rewind_mode:"session_and_files",preview_token:p.preview_token}),{status:409});
  assert.equal(readFileSync(s.file,"utf8"),"two");
});

test("a command started before the reply cannot silently delete a file during capture", {timeout:30000}, async t=>{
  let task;
  const s=await setup(t,({stage,file})=>{
    if(stage!=="first") return;
    task.stdin.end("continue");
    // The command runs in a separate process. Delay the in-process worker
    // until the third-party deletion has actually happened on disk.
    const limit=Date.now()+5000;
    while (existsSync(file) && Date.now()<limit) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5);
    assert.equal(existsSync(file),false);
  });
  task=spawn(process.execPath,["-e",`
    process.stdin.once("data",()=>{
      require("node:fs").unlinkSync("report.txt");
      process.exit(0);
    });
    process.stdout.write("ready");
  `],{cwd:s.root,windowsHide:true,stdio:["pipe","pipe","inherit"]});
  t.after(()=>{if(task.exitCode===null)task.kill();});
  const closed=once(task,"close");
  await once(task.stdout,"data");
  const rev=await s.send("first");
  assert.equal((await closed)[0],0);
  await s.send("two",rev);
  const p=await s.preview("first");
  assert.equal(p.checkpoint_complete,false);
  assert.deepEqual(p.available_modes,["fork_only","session_only"]);
  assert.deepEqual(readdirSync(s.root).sort(),[".git","report.txt"]);
  assert.equal(readFileSync(s.file,"utf8"),"two");
});

test("process exit without core.stop after a replacement reply cannot revive an older timeline", {timeout:30000},async t=>{
  const s=await setup(t);
  const rev=await s.send("old",await s.send("first"));
  const old=s.list().at(-1);
  const reset=await s.cmd("rewind",{revision:rev,rewind_mode:"session_only",to_sequence:await s.target("first")});
  s.stop();
  const entry=new URL("../dist/core.js",import.meta.url).href;
  const result=spawnSync(process.execPath,["--experimental-sqlite","--input-type=module","-e",`
    import {createCore} from ${JSON.stringify(entry)};
    import {writeFileSync} from "node:fs";
    const [root,data,file,id,revision]=process.argv.slice(1);
    const core=createCore(data,async turn=>{
      writeFileSync(file,"replacement");
      return {text:"done replacement",threadId:crypto.randomUUID(),inputTokens:1,outputTokens:1};
    },async()=>[{id:"codex",available:true,status:"signed_in"}],async()=>({models:[],source:"none"}),undefined,undefined,{triggerScheduler:false});
    await core.scan();
    core.workspaces.add(root);
    core.subscribe(event=>{ if(event.replyCompleted) process.exit(27); });
    await core.dispatch("session.command",{id,action:"send",prompt:"replacement",revision:Number(revision),request_id:crypto.randomUUID()});
  `,s.root,s.data,s.file,s.id(),String(reset.session.revision)],{encoding:"utf8",windowsHide:true,timeout:15000});
  assert.equal(result.status,27,result.stderr);
  await s.boot();
  assert.equal(readFileSync(s.file,"utf8"),"replacement");
  await s.send("third",(await s.detail()).revision);
  const p=await s.preview("replacement");
  assert.equal(p.to_sequence,old.sequence);
  assert.equal(p.matched_turn_checkpoint,null);
  assert.equal(p.preview_token,null);
  assert.equal(p.checkpoint_complete,false);
  assert.deepEqual(readdirSync(s.root).sort(),[".git","report.txt"]);
  assert.equal(readFileSync(s.file,"utf8"),"third");
});
