import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { TurnCheckpoints } from "../dist/turn-checkpoints.js";
import { createCore } from "../dist/core.js";
import { MobileHost } from "../dist/phone/mobile.js";
import { ProjectAccess } from "../dist/project-access.js";
import { MobileClient } from "../web/remote.js";

const sid="ade_"+"7".repeat(64);
function fixture(t) {
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),"ade-visibility-0811-")));
  t.after(()=>rm(base,{recursive:true,force:true,maxRetries:6}));
  const root=join(base,"project"), data=join(base,"data");
  mkdirSync(root);
  const git=(...args)=>execFileSync("git",args,{cwd:root,windowsHide:true,encoding:"utf8"});
  git("init","-q");
  const store=new TurnCheckpoints(data);
  const capture=()=>store.capture(sid,1,"ws",root);
  const preview=()=>store.previewRewind(sid,1,"ws",root);
  const apply=token=>store.restoreToCheckpoint(sid,1,"ws",root,token);
  const checkpoint=join(data,"turn-checkpoints",sid,"1.json");
  const file=name=>join(root,name);
  const put=(name,value)=>writeFileSync(file(name),value);
  return {root,data,git,capture,preview,apply,checkpoint,file,put};
}

function declined(result,expected) {
  assert.equal(result.checkpoint_complete,false);
  assert.equal(result.preview_token,null);
  assert.deepEqual(result.file_diffs,[]);
  assert.match(result.degrade_reason,expected);
}

for (const mode of ["move","rename","replace-source","replace-visible","old-collapsed","new","limited"]) {
  test("ignored inventory with an unchanged sibling: "+mode,{timeout:30000},t=>{
    const f=fixture(t);
    const name=mode==="limited"?"node_modules":"draft";
    const source=name+"/notes.bin";
    f.put(".gitignore",name+"/\n");
    mkdirSync(f.file(name));
    f.put(name+"/stay.bin","untouched");
    f.put(source,"old-ignored-bytes");
    if(mode==="replace-visible")f.put("visible.bin","previously visible");
    assert.equal(f.git("check-ignore",source).trim(),source);
    const cp=f.capture();
    assert.ok(cp.complete,cp.degrade_reason);
    assert.equal(cp.ignored_inventory,mode==="limited"?"limited-v1":"leaf-v1");
    assert.doesNotMatch(JSON.stringify(cp),/old-ignored-bytes|notes\.bin|stay\.bin/);
    if(mode==="old-collapsed"){
      delete cp.ignored_inventory;
      // A legacy checkpoint may only know that the directory once existed.
      cp.ignored_paths=cp.ignored_paths.slice(0,1);
      writeFileSync(f.checkpoint,JSON.stringify(cp));
    }
    if(mode==="new")f.put("visible.bin","genuinely new");
    else {
      if(mode==="rename")renameSync(f.file(name),f.file("archive"));
      else renameSync(f.file(source),f.file("visible.bin"));
      if(mode==="replace-source")f.put(source,"new contents at old path");
    }
    const beforeIndex=f.git("ls-files","--stage","-z");
    const p=f.preview();
    if(mode==="new") {
      assert.ok(p.preview_token,p.degrade_reason);
      f.apply(p.preview_token);
      assert.equal(existsSync(f.file("visible.bin")),false);
      assert.equal(readFileSync(f.file(source),"utf8"),"old-ignored-bytes");
    } else {
      declined(p,/忽略/);
      assert.throws(()=>f.apply("obsolete"),{status:409});
      assert.equal(readFileSync(f.file(mode==="rename"?"archive/notes.bin":"visible.bin"),"utf8"),"old-ignored-bytes");
    }
    assert.equal(readFileSync(f.file((mode==="rename"?"archive":name)+"/stay.bin"),"utf8"),"untouched");
    assert.equal(f.git("ls-files","--stage","-z"),beforeIndex);
  });
}

for (const change of ["file","directory","indexed"]) {
  test("rewind respects actual filesystem spelling: "+change,{timeout:30000},t=>{
    const f=fixture(t);
    mkdirSync(f.file("docs"));
    f.put("docs/name.txt","one");
    if(change==="indexed")f.git("add","docs/name.txt");
    const caseSensitive=!existsSync(f.file("docs/Name.txt"));
    const cp=f.capture();
    assert.ok(cp.complete,cp.degrade_reason);
    if(change==="directory")renameSync(f.file("docs"),f.file("Docs"));
    else renameSync(f.file("docs/name.txt"),f.file("docs/Name.txt"));
    const p=f.preview();
    if(caseSensitive) {
      assert.ok(p.preview_token,p.degrade_reason);
      f.apply(p.preview_token);
      assert.equal(readFileSync(f.file("docs/name.txt"),"utf8"),"one");
      assert.equal(existsSync(f.file(change==="directory"?"Docs/name.txt":"docs/Name.txt")),false);
    }else{
      declined(p,/大小写/);
      assert.throws(()=>f.apply("invalid"),{status:409});
      assert.ok(readdirSync(f.root).includes(change==="directory"?"Docs":"docs"));
      assert.ok(readdirSync(f.file("docs")).includes(change==="directory"?"name.txt":"Name.txt"));
    }
  });
}

test("encrypted mobile preview and apply both preserve a file moved out of an ignored directory",{timeout:30000},async t=>{
  const f=fixture(t);
  f.put(".gitignore","draft/\n");
  mkdirSync(f.file("draft"));
  f.put("draft/stay.txt","keep");
  f.put("draft/notes.txt","original");
  const core=createCore(f.data,async turn=>{
    if(turn.prompt==="second")renameSync(f.file("draft/notes.txt"),f.file("public.txt"));
    return {text:"done",threadId:turn.threadId||randomUUID(),inputTokens:1,outputTokens:1};
  },async()=>[{id:"codex",available:true,status:"signed_in"}],async()=>({models:[],source:"none"}),undefined,undefined,{triggerScheduler:false});
  const workspace_id=core.workspaces.add(f.root).id;
  const access=new ProjectAccess();
  let registry={devices:[]}, grant, completion;
  const host=new MobileHost({
    port:0,addresses:()=>[],
    store:{load:()=>structuredClone(registry),save:next=>{registry=structuredClone(next)}},
    checkRead:(device,key)=>access.check(device,key,"project.list"),
    dispatch:(method,body,device)=>core.dispatch(method,body,{
      clientId:"mobile:"+device,checkRead:key=>access.check(device,key,"project.list"),
      projectLevel:key=>({level:access.level(device,key),remembered:false}),
    }),
  });
  const phone=new MobileClient({
    opening:()=>JSON.stringify({invite:host.issue().link}),
    save:encoded=>{grant=JSON.parse(encoded);return true;},
  },()=>{},url=>new WebSocket(url,{origin:"http://127.0.0.1"}));
  try {
    core.subscribe(e=>host.publish(e));
    await core.scan();
    await host.start("lan");
    phone.subscribe(e=>{if(e.replyCompleted)completion.resolve(e);},()=>{});
    await phone.start();
    assert.equal(new URL(phone.connection.socket.url).hostname,"127.0.0.1");
    access.set(grant.id,workspace_id,"edit");
    completion=Promise.withResolvers();
    const id=(await phone.rpc("session.create",{workspace_id,provider:"codex",prompt:"first",request_id:randomUUID()})).session.session_id;
    const first=await completion.promise;
    await core.waitForSnapshots(workspace_id);
    const command=body=>phone.rpc("session.command",{id,request_id:randomUUID(),...body});
    completion=Promise.withResolvers();
    await command({action:"send",revision:first.revision,prompt:"second"});
    const {revision}=await completion.promise;
    const detail=async()=>(await phone.rpc("session.get",{id})).session;
    const to_sequence=(await detail()).events.find(e=>e.kind==="assistant").sequence;
    const p=await command({action:"rewind_preview",revision,to_sequence});
    declined(p,/忽略/);
    assert.deepEqual(p.available_modes,["fork_only","session_only"]);
    await assert.rejects(command({action:"rewind",revision,to_sequence,preview_token:"outdated",rewind_mode:"session_and_files"}),/忽略/);
    assert.equal((await detail()).revision,revision);
    assert.equal(readFileSync(f.file("public.txt"),"utf8"),"original");
  }finally{
    phone.stop();
    await host.close();
    await core.waitForSnapshots(workspace_id);
    core.stop();
  }
});
