// Launch with the Electron binary after building. This fixture never opens
// a user's ADE store, external site, CLI provider or real project.
import { app } from "electron";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { WebSocketServer } from "ws";
import { LivePreview } from "../dist/live-preview.js";

const tmp = mkdtempSync(join(tmpdir(),"ade-050-preview-"));
app.setPath("userData",tmp);
app.setPath("sessionData",tmp);
app.on("window-all-closed",()=>{});
let rejectedOriginRequests=0, formWrites=[], socketCount=0;
const other=createServer((_,res)=>{ rejectedOriginRequests++; res.end("wrong port"); });
const server=createServer((req,res)=>{
  res.setHeader("Content-Type","text/html; charset=utf-8");
  if (req.url==="/favicon.ico") { res.writeHead(204).end(); return; }
  if (req.url==="/submit" && req.method==="POST") {
    let payload="";
    req.on("data",data=>{payload+=data;});
    req.on("end",()=>{
      formWrites.push(Object.fromEntries(new URLSearchParams(payload)));
      res.end("<!doctype html><h1>订单已创建</h1>");
    });
    return;
  }
  if (req.url==="/denied") {
    res.end('<!doctype html><h1>Testing origin</h1><img src="http://127.0.0.1:'+other.address().port+'/private">');
    return;
  }
  res.end('<!doctype html><style>body{margin:0}input,select,button{display:block;box-sizing:border-box;width:200px;height:48px}</style>'+
    '<form method=post action=/submit><input name=name placeholder=名称><select name=color><option>红</option><option>蓝</option></select>'+
    '<button type=submit>提交</button></form><p id=status>连接中</p>'+
    '<script>const ws=new WebSocket("ws://"+location.host+"/events");ws.onmessage=e=>document.getElementById("status").textContent=e.data</script>');
});
const sockets=new WebSocketServer({server,path:"/events"});
sockets.on("connection",socket=>{socketCount++;socket.send("Socket 已连接");});
const host=new LivePreview();
const ctx={workspace_id:"isolated-test"};
let screen, access=true;
const prompts=[];
const verify=()=>assert.ok(access);
const approve=async (port,detail)=>{assert.equal(port,server.address().port);prompts.push(detail);return true;};
const operation=(method,args,device="desktop")=>host.request("live."+method,{...ctx,...args},device,verify,approve);
async function open(interactive,viewport="phone"){
  screen=await operation("open",{port:server.address().port,viewport,interactive});
  assert.ok(screen.jpeg.length>300);
}
async function act(method,body){
  screen=await operation(method,{id:screen.id,frame:screen.frame,...body});
  return screen;
}
const input=fields=>act("interact",{input:fields});
const run=steps=>act("accept",{steps});
async function main() {
  await app.whenReady();
  other.listen(0,"127.0.0.1"); await once(other,"listening");
  server.listen(0,"127.0.0.1"); await once(server,"listening");
  await open(false);
  await act("click",{x:100,y:150});
  await assert.rejects(input({action:"type",value:"blocked"}),{status:403});
  await assert.rejects(run([{action:"clean"}]),{status:403});
  assert.equal(formWrites.length,0);
  assert.equal(socketCount,0);
  await open(true);
  assert.equal(socketCount,1);
  const oldFrame=screen.frame;
  await act("click",{x:120,y:25});
  assert.equal(screen.field?.kind,"text");
  await assert.rejects(operation("interact",{frame:oldFrame,id:screen.id,input:{action:"enter"}}),{status:409});
  await assert.rejects(operation("frame",{id:screen.id},"other"),{status:409});
  await input({action:"type",value:"本机输入"});
  await act("click",{x:120,y:95});
  assert.equal(screen.field?.kind,"select");
  await input({action:"select",index:1});
  await act("click",{x:120,y:150});
  assert.deepEqual(formWrites,[{name:"本机输入",color:"蓝"}]);
  await open(true,"desktop");
  const result=await run([
    {action:"expect",text:"Socket 已连接"},{action:"fill",target:"名称",value:"受控步骤"},
    {action:"choose",target:"color",value:"蓝"},{action:"click",target:"提交"},{action:"expect",text:"订单已创建"},
  ]);
  assert.deepEqual(formWrites.at(-1),{name:"受控步骤",color:"蓝"});
  assert.equal(result.outcome.completed,5);
  assert.equal(result.outcome.passed,true);
  assert.match(prompts.at(-1),/受控步骤/);
  const failed=await run([{action:"expect",text:"订单已取消"}]);
  assert.equal(failed.outcome.passed,false);
  assert.equal(failed.outcome.failedAt,1);
  assert.ok(failed.jpeg.length>300);
  await input({action:"go",path:"/denied"});
  assert.equal(rejectedOriginRequests,0);
  const denied=await run([{action:"clean"}]);
  assert.equal(denied.outcome.passed,false);
  assert.ok(denied.metrics.consoleErrors+denied.metrics.blocked>0);
  const rejectedSteps=[{action:"go",path:"/"},{action:"expect",text:"名称"}];
  await assert.rejects(host.request("live.accept",{...ctx,id:screen.id,frame:screen.frame,steps:rejectedSteps},
    "desktop",verify,async()=>false),{status:403});
  assert.equal(formWrites.length,2);
  console.log("PASS: isolated preview, same-port WebSocket, manual input/select/POST, agent approval, pass/fail evidence, stale actions and cross-port denial.");
}
const timeout=setTimeout(()=>app.exit(2),45000);
// Electron emits ready after the ESM entrypoint finishes evaluating.
async function runFixture() {
let result=0;
try { await main(); }
catch(error){console.error(error);result=1;}
finally {
  clearTimeout(timeout);
  host.close();
  for (const socket of sockets.clients) socket.terminate();
  sockets.close();
  server.close();
  other.close();
  await delay(250);
  try {rmSync(tmp,{recursive:true,force:true});} catch { /* Chromium may hold files until app exit. */ }
  app.exit(result);
}
}
void runFixture();
