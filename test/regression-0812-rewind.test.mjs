// node --experimental-sqlite test/regression-0812-rewind.test.mjs
// Temporary Git working trees only. Real local session host, mock model and in-memory device registry.
// Failing assertions indicate either lost pre-existing content or misleading preview.
import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { createCore } from "../dist/core.js";
import { MobileHost } from "../dist/phone/mobile.js";
import { ProjectAccess } from "../dist/project-access.js";

const srcBytes="draft from before the requested checkpoint", previous="previously tracked report";
const matrix=[
  ["visible-move","desktop","restored"],
  ["ignored-move","desktop","protected"],
  ["ignored-move-with-deps","desktop","protected"],
  ["ignored-move-inplace-save","desktop","protected"],
  ["ignored-move-atomic-save","desktop","protected"],
  ["ignored-copy-delete","desktop","protected"],
  ["ignored-copy-keep","desktop","restored"],
  ["deps-edit","desktop","restored"],
  ["deps-add-new","desktop","bounded"],
  ["deps-move-overwrite","desktop","protected"],
  ["deps-replace-source","desktop","protected"],
  ["ignored-move","mobile","protected"],
  ["ignored-move-with-deps","mobile","protected"],
  ["ignored-move-atomic-save","mobile","protected"],
  ["ignored-copy-delete","mobile","protected"],
  ["deps-move-overwrite","mobile","protected"],
  ["deps-add-new","mobile","bounded"],
];
for (const [action,client,expected] of matrix) test(action+" / "+client,{timeout:30000}, async t=>{
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),"ade-rewind-0811-")));
  const root=join(base,"repo"), data=join(base,"data");
  const srcFolder=action.startsWith("deps-")?"node_modules":"draft";
  const source=join(root,srcFolder,"report.txt"), dest=join(root,"report.txt"), added=join(root,"new.js");
  mkdirSync(join(root,srcFolder),{recursive:true});
  const git=(...args)=>execFileSync("git",args,{cwd:root,windowsHide:true,encoding:"utf8"});
  git("init","-q");
  writeFileSync(join(root,".gitignore"),action==="visible-move"?"# sample\n":srcFolder+"/\n");
  if(action==="ignored-move-with-deps"){
    mkdirSync(join(root,"node_modules","sample"),{recursive:true});
    writeFileSync(join(root,"node_modules","sample","index.js"),"export default 42");
    writeFileSync(join(root,".gitignore"),"draft/\nnode_modules/\n");
  }
  writeFileSync(source,srcBytes);
  writeFileSync(join(root,srcFolder,"sibling.txt"),"stays in the original folder");
  writeFileSync(dest,previous);
  git("add","report.txt",".gitignore");
  if(action!=="visible-move")assert.equal(git("check-ignore",srcFolder+"/report.txt").trim(),srcFolder+"/report.txt");
  const indexBefore=git("ls-files","--stage","-z");
  const edit=()=>{
    switch(action){
      case "deps-replace-source":renameSync(source,dest);writeFileSync(source,"replacement");break;
      case "ignored-copy-delete":copyFileSync(source,dest);unlinkSync(source);break;
      case "ignored-copy-keep":copyFileSync(source,dest);break;
      case "deps-edit":writeFileSync(dest,"ordinary changes");break;
      case "deps-add-new":writeFileSync(added,"export default 42");break;
      case "ignored-move-atomic-save":{
        renameSync(source,dest);
        const tmp=join(root,"save.tmp");
        writeFileSync(tmp,readFileSync(dest,"utf8")+"\nformatted");renameSync(tmp,dest);break;
      }
      case "ignored-move-inplace-save":renameSync(source,dest);writeFileSync(dest,srcBytes+"\nformatted");break;
      default:renameSync(source,dest);
    }
  };
  const core=createCore(data,async turn=>{
    if (turn.prompt==="publish") edit();
    return {text:"complete",threadId:turn.threadId||randomUUID(),inputTokens:1,outputTokens:1};
  },async()=>[{id:"codex",available:true,status:"signed_in"}],async()=>({models:[],source:"none"}),undefined,undefined,{triggerScheduler:false});
  let host,phone,grant,completion;
  const workspace_id=core.workspaces.add(root).id;
  t.after(async()=>{
    phone?.stop();await host?.close();await core.waitForSnapshots(workspace_id);core.stop();
    await rm(base,{recursive:true,force:true,maxRetries:6});
  });
  await core.scan();
  if(client==="desktop")core.subscribe(e=>{if(e.replyCompleted)completion.resolve(e)});
  else{
    const { MobileClient }=await import("../web/remote.js");
    const access=new ProjectAccess();
    let registry={devices:[]};
    host=new MobileHost({port:0,addresses:()=>[],
      store:{load:()=>structuredClone(registry),save:v=>registry=structuredClone(v)},
      checkRead:(device,key)=>access.check(device,key,"project.list"),
      dispatch:(method,body,device)=>core.dispatch(method,body,{
        clientId:"mobile:"+device,checkRead:key=>access.check(device,key,"project.list"),
        projectLevel:key=>({level:access.level(device,key),remembered:false})
      })
    });
    core.subscribe(e=>host.publish(e));
    await host.start("lan");
    phone=new MobileClient({opening:()=>JSON.stringify({invite:host.issue().link}),save:v=>{grant=JSON.parse(v);return true}},
      ()=>{},url=>new WebSocket(url,{origin:"http://127.0.0.1"}));
    phone.subscribe(e=>{if(e.replyCompleted)completion.resolve(e)},()=>{});
    await phone.start();
    assert.equal(new URL(phone.connection.socket.url).hostname,"127.0.0.1");
    access.set(grant.id,workspace_id,"edit");
  }
  const rpc=(op,body)=>phone?phone.rpc(op,body):core.dispatch(op,body);
  completion=Promise.withResolvers();
  const {session}=await rpc("session.create",{provider:"codex",workspace_id,prompt:"inspect",request_id:randomUUID()});
  const id=session.session_id;
  let {revision}=await completion.promise;
  await core.waitForSnapshots(workspace_id);
  const detail=async()=>(await rpc("session.get",{id})).session;
  const to_sequence=(await detail()).events.find(e=>e.kind==="assistant").sequence;
  const cmd=body=>rpc("session.command",{id,revision,request_id:randomUUID(),...body});
  const contents=path=>existsSync(path)?readFileSync(path,"utf8"):null;
  const state=()=>({source:contents(source),dest:contents(dest),added:contents(added)});
  const initial=state();
  completion=Promise.withResolvers();
  await cmd({action:"send",prompt:"publish"});
  ({revision}=await completion.promise);
  await core.waitForSnapshots(workspace_id);
  const before=state();
  if(expected==="protected"||action==="visible-move") {
    assert.equal(before.source,action==="deps-replace-source"?"replacement":null);
    assert.ok(before.dest?.includes(srcBytes));
  }
  const p=await cmd({action:"rewind_preview",to_sequence});
  const offered=!!(p.checkpoint_complete&&p.preview_token);
  let applied=false,reason=p.degrade_reason;
  if(offered) {
    try{await cmd({action:"rewind",to_sequence,rewind_mode:"session_and_files",preview_token:p.preview_token});applied=true}
    catch(e){if(e.status!==409)throw e;reason=e.message}
  }
  const after=state(),turns=(await detail()).events.filter(e=>e.kind==="user").length;
  console.log(JSON.stringify({action,client,expected,offered,applied,turns,initial,before,after,
    manual:p.manual_edits,diffs:p.file_diffs.map(e=>[e.path,e.status]),reason}));
  assert.equal(git("ls-files","--stage","-z"),indexBefore);
  assert.equal(turns,applied?1:2);
  assert.equal(offered,applied);
  if(expected==="restored"){assert.ok(applied);assert.deepEqual(after,initial)}
  if(expected==="bounded")assert.ok(applied && !after.added && after.source===initial.source);
  if(expected==="protected")assert.ok([after.dest,after.source].some(v=>v?.includes(srcBytes)),"No working copy contains the original ignored note");
  if(!applied)assert.deepEqual(after,before);
});

for (const count of [513, 4097]) test("deps-replace-source never loses draft with "+count+" ignored files",{timeout:45000},async t=>{
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),"ade-rewind-scale-")));
  const root=join(base,"repo"), data=join(base,"data");
  const source=join(root,"node_modules","report.txt"), dest=join(root,"report.txt");
  mkdirSync(join(root,"node_modules","pkg"),{recursive:true});
  const git=(...args)=>execFileSync("git",args,{cwd:root,windowsHide:true,encoding:"utf8"});
  git("init","-q");
  writeFileSync(join(root,".gitignore"),"node_modules/\n");
  writeFileSync(source,srcBytes);
  for(let i=1;i<count;i++) writeFileSync(join(root,"node_modules","pkg",`f${i}.js`),"0");
  writeFileSync(dest,previous);
  git("add","report.txt",".gitignore");
  const core=createCore(data,async turn=>{
    if(turn.prompt==="publish"){renameSync(source,dest);writeFileSync(source,"replacement");}
    return {text:"complete",threadId:turn.threadId||randomUUID(),inputTokens:1,outputTokens:1};
  },async()=>[{id:"codex",available:true,status:"signed_in"}],async()=>({models:[],source:"none"}),undefined,undefined,{triggerScheduler:false});
  const workspace_id=core.workspaces.add(root).id;
  t.after(async()=>{
    await core.waitForSnapshots(workspace_id);core.stop();
    await rm(base,{recursive:true,force:true,maxRetries:6});
  });
  await core.scan();
  let completion=Promise.withResolvers();
  core.subscribe(e=>{if(e.replyCompleted)completion.resolve(e);});
  const {session}=await core.dispatch("session.create",{provider:"codex",workspace_id,prompt:"inspect",request_id:randomUUID()});
  const id=session.session_id;
  let {revision}=await completion.promise;
  await core.waitForSnapshots(workspace_id);
  const to_sequence=(await core.dispatch("session.get",{id})).session.events.find(e=>e.kind==="assistant").sequence;
  completion=Promise.withResolvers();
  await core.dispatch("session.command",{id,revision,request_id:randomUUID(),action:"send",prompt:"publish"});
  ({revision}=await completion.promise);
  await core.waitForSnapshots(workspace_id);
  const p=await core.dispatch("session.command",{id,revision,request_id:randomUUID(),action:"rewind_preview",to_sequence});
  assert.equal(p.checkpoint_complete,false);
  assert.equal(p.preview_token,null);
  assert.equal(readFileSync(dest,"utf8"),srcBytes,"original moved draft must survive in workspace");
});

