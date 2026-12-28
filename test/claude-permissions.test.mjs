import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { execute } from "../dist/agents/native.js";
import { createCore } from "../dist/core.js";

// Only this mock CLI receives the prompt. It will not finish until it sees the
// expected SDK control responses and EOF after the result.
const mock = String.raw`
const assert = require("node:assert/strict");
const fs = require("node:fs");
const [scenario,filename,session_id,...args] = process.argv.slice(2);
const value = k => args[args.indexOf(k)+1];
assert.equal(value("--permission-mode"),"manual");
assert.equal(value("--permission-prompt-tool"),"stdio");
assert.equal(value("--permission-prompts"),"host");
assert.equal(value("--input-format"),"stream-json");
assert.ok(args.includes("--restricted"));
assert.doesNotMatch(value("--tools"),/Bash/);
const send = frame => console.log(JSON.stringify(frame));
const ask = (request_id,req={},extra={}) => send({type:"control_request",request_id,request:{
  subtype:"can_use_tool",tool_name:"Write",tool_use_id:"tool-"+request_id,
  input:{file_path:"demo.md",content:"PRIVATE_FILE_CONTENT"},
  description:"UNTRUSTED_INSTRUCTION", permission_suggestions:[{type:"setMode",mode:"bypassPermissions"}],...req
},...extra});
const finish = () => send({type:"result",session_id,result:"ok",is_error:false,usage:{}});
let replies=0;
require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
  const msg=JSON.parse(line);
  if(msg.type==="control_request"){
    assert.equal(msg.request.subtype,"initialize");
    if(scenario==="browser" || scenario==="unsafe")
      send({type:"system",subtype:"ui_invalidate"});
    if(scenario==="unexpected") send({type:"system",subtype:"unrecognized"});
    if(scenario==="flood") for(let i=0;i<18;i++)send({type:"system",subtype:"ui_invalidate"});
    send({type:"control_response",response:{subtype:"success",request_id:msg.request_id,
      response:{current_permission_mode: scenario==="unsafe"?"acceptEdits":"default"}}});
  }else if(msg.type==="user"){
    fs.writeFileSync(filename,"submitted");
    assert.match(msg.message.content,/Inspect/);
    if(scenario==="browser"){
      assert.ok(!args.includes("--allowedTools"));
      send({type:"system",subtype:"init",permissionMode:"default",session_id,
        tools:["mcp__edge__navigate"],mcp_servers:[{name:"edge",status:"connected"}]});
      ask("foreign",{tool_name:"mcp__other__navigate",input:{}});
      ask("navigate",{tool_name:"mcp__edge__navigate",input:{url:"PRIVATE"}});
      ask("click",{tool_name:"mcp__edge__click",input:{target:"PRIVATE"}});
      return;
    }
    send({type:"system",subtype:"init",permissionMode:"default",session_id});
    if(scenario==="invalid"){
      ask("a",{tool_name:"Bash",input:{command:"UNTRUSTED_INSTRUCTION"}});
      ask("b",{input:{file_path:"../outside",content:"a"}});
      ask("c",{input:{file_path:".env",content:"a"}});
      ask("d",{}, {session_id:"foreign"});
      ask("e",{input:{file_path:"linked.md",content:"a"}});
      ask("f",{input:{file_path:"demo.md",command:"a",content:"a"}});
    }else if(scenario==="cancel"){
      ask("a");
      send({type:"control_cancel_request",request_id:"a"});
      setTimeout(finish,30);
    }else ask("a");
  }else {
    assert.equal(msg.type,"control_response");
    assert.equal(msg.response.subtype,"success");
    const id=msg.response.request_id, response=msg.response.response;
    if(scenario==="browser"){
      assert.equal(response.behavior,id==="navigate"?"allow":"deny");
      if(++replies===3) finish();
      return;
    }
    assert.notEqual(scenario,"cancel");
    if(scenario==="interactive" && id==="a"){
      assert.deepEqual(response,{behavior:"allow",updatedInput:{file_path:"demo.md",content:"PRIVATE_FILE_CONTENT"}});
      ask("b",{tool_name:"Edit",input:{file_path:"demo.md",old_string:"PRIVATE",new_string:"NEW"}});
      return;
    }
    assert.equal(response.behavior,"deny");
    assert.equal(response.updatedInput,undefined);
    if(++replies===(scenario==="invalid"?6:1)) finish();
  }
});
`;

function fixture(t,scenario) {
  const directory = mkdtempSync(join(tmpdir(),"ade-claude-modes-"));
  const cli = join(directory,"cli.cjs"), marker = join(directory,"submitted");
  const project = join(directory,"project");
  mkdirSync(project);
  writeFileSync(cli,mock);
  writeFileSync(join(project,"demo.md"),"test");
  writeFileSync(join(directory,"outside.md"),"outside");
  linkSync(join(directory,"outside.md"),join(project,"linked.md"));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const command = {file:process.execPath,args:[cli,scenario,marker,randomUUID()]};
  return {directory,project,marker,command,run:(extra={})=>execute({
    provider:"claude",mode:"manual",ownerId:"owner",workspaceId:"project",workspacePath:project,
    threadId:null,directory,prompt:"Inspect",signal:AbortSignal.timeout(20000),onEvent(){},...extra,
  },command)};
}

test("Claude Default uses the paired ADE permission queue and grants one specific edit only", async t=>{
  const {directory,project,command}=fixture(t,"interactive");
  const core=createCore(join(directory,"state"), turn=>execute(turn,command),
    async()=>[{id:"claude",available:true,status:"signed_in"}]);
  try {
    await core.scan();
    const {id}=core.workspaces.add(project);
    const created=await core.dispatch("session.create",{
      provider:"claude",mode:"manual",workspace_id:id,request_id:randomUUID(),prompt:"Inspect"
    });
    const owner=created.session.session_id;
    const received=[];
    const end=Date.now()+20000;
    let session;
    while(Date.now()<end){
      const [request]=(await core.dispatch("overview")).permissions;
      if(request){
        assert.equal(request.owner_id,owner);
        assert.equal(request.provider,"claude");
        assert.doesNotMatch(JSON.stringify(request),/PRIVATE|UNTRUSTED|bypassPermissions/);
        received.push(request.title);
        await core.dispatch("permission.respond",{id:request.id,allow:received.length===1});
        await assert.rejects(core.dispatch("permission.respond",{id:request.id,allow:true}),{status:409});
      }
      session=(await core.dispatch("session.get",{id:owner})).session;
      if(session.status!=="running") break;
      await wait(25);
    }
    assert.deepEqual(received,["覆盖文件 · demo.md","编辑文件 · demo.md"]);
    assert.equal(session.status,"idle");
    const stored=readFileSync(join(directory,"state","sessions",owner+".json"),"utf8");
    assert.match(stored,/"permission":"approved"/);
    assert.match(stored,/"permission":"denied"/);
    assert.doesNotMatch(stored,/PRIVATE|UNTRUSTED|bypassPermissions/);
  } finally {core.stop();}
});

test("Claude manual mode refuses a mismatched initialization before sending the user message", async t=>{
  for(const kind of ["unsafe","unexpected","flood"]){
    const {run,marker}=fixture(t,kind);
    await assert.rejects(run(),/未启用逐次授权/);
    assert.equal(existsSync(marker),false);
  }
});

test("Claude manual browser approvals tolerate UI notifications and stay bound to the selected service and action",async t=>{
  const {run}=fixture(t,"browser");
  const server={browser:true,id:"edge",transport:"stdio",command:"not-executed",read_only:false};
  const labels=[];
  const response=await run({assertLaunchAccess(){},allowedMcpServers:[server],
    askPermission:async info=>{labels.push(info.title);return info.title.endsWith("navigate");}});
  assert.equal(response.text,"ok");
  assert.deepEqual(labels,["浏览器 · edge · navigate","浏览器 · edge · click"]);
});

test("unsafe, unknown and foreign Claude requests never reach the permission prompt",async t=>{
  const {run}=fixture(t,"invalid");
  let count=0;
  assert.equal((await run({askPermission:async()=>{count++;return true;}})).text,"ok");
  assert.equal(count,0);
});

test("Claude never silently approves a missing host or a file that changed during confirmation",async t=>{
  const {run,project}=fixture(t,"changed");
  assert.equal((await run()).text,"ok");
  assert.equal((await run({askPermission:async()=>{
    writeFileSync(join(project,"demo.md"),"changed");
    return true;
  }})).text,"ok");
});

test("SDK cancellation retires a pending permission while stdin remains open",async t=>{
  const {run}=fixture(t,"cancel");
  let cancelled=false;
  const result = await run({askPermission:(_,signal)=>new Promise(resolve=>{
    signal.addEventListener("abort",()=>{cancelled=true;resolve(false);},{once:true});
  })});
  assert.equal(result.text,"ok");
  assert.equal(cancelled,true);
});
