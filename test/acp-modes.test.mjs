import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execute } from "../dist/agents/native.js";

// Simulate ACP over stdio. Only the local fixture sees the dummy prompt.
const stub = String.raw`
const [scenario, record, ...args] = process.argv.slice(2);
const send = frame => console.log(JSON.stringify(frame));
const sessionId = "isolated-thread";
const model = currentValue => ({ id:"engine", category:"model", currentValue, options:[{value:"new"}] });
const values = ["default","accept-edits","auto","plan"];
const config = (currentValue, options=values) => ({
  id:"policy", category:"mode", type:"select", currentValue,
  options:[{group:"Actions", options:options.map(value=>({value}))}]
});
const update = data => send({ method:"session/update", params:{sessionId,update:data} });
let prompt;
function finish() {
  update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"OK"}});
  send({id:prompt,result:{stopReason:"end_turn"}});
}
require("node:readline").createInterface({input:process.stdin}).on("line", line => {
  const m = JSON.parse(line), reply = result => send({id:m.id,result});
  require("node:fs").appendFileSync(record, JSON.stringify(m)+"\n");
  if (m.method === "initialize") {
    const policy = scenario === "full-permissions" ? "--dangerously-skip-permissions" : "--sandbox";
    if (!args.includes("acp") || args.includes("--mode") || !args.includes(policy)) process.exit(3);
    return reply({agentCapabilities:{loadSession:true}});
  }
  if (m.method === "session/new" || m.method === "session/load") {
    if (scenario === "no-modes") return reply({sessionId});
    if (scenario === "legacy") return reply({sessionId,modes:{
      currentModeId:"default",availableModes:values.map(id=>({id}))
    }});
    const previous = m.method === "session/load" ? "auto" : "default";
    return reply({sessionId, configOptions:[model("old"),config(previous)],
      models:{currentModelId:"old",availableModels:[{modelId:"new-high"}]}});
  }
  if (m.method === "session/set_model") return reply({});
  if (m.method === "session/set_mode") {
    reply({});
    return update({sessionUpdate:"current_mode_update",currentModeId:m.params.modeId});
  }
  if (m.method === "session/set_config_option") {
    if (m.params.configId === "engine")
      return reply({configOptions:[model(m.params.value),config("default",scenario === "restricted" ? ["default"] : values)]});
    if (scenario === "refused") return send({id:m.id,error:{code:-32602,message:"PRIVATE"}});
    const value = scenario === "ignored" ? "default" : m.params.value;
    reply({configOptions:[config(value)]});
    return update({sessionUpdate:"config_option_update",configOptions:[config(value)]});
  }
  if (m.method === "session/prompt") {
    prompt=m.id;
    if (scenario === "drift") update({sessionUpdate:"current_mode_update",currentModeId:"auto"});
    if (scenario !== "permissions" && scenario !== "full-permissions") return finish();
    update({sessionUpdate:"tool_call",toolCallId:"tool-4",kind:"execute",title:"test",status:"pending"});
    for (const [i,kind] of ["edit","execute","other","read","read"].entries())
      send({id:100+i,method:"session/request_permission",params:{sessionId,
        toolCall:{toolCallId:"tool-"+i,kind,title:"test"},
        options:[{kind:"allow_always",optionId:"always"},{kind:"allow_once",optionId:"once"},{kind:"reject_once",optionId:"deny"}]
      }});
    return;
  }
  if (m.id === 104) finish();
});
`;

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),"ade-acp-mode-"));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const cli = join(dir,"mock.cjs"), record = join(dir,"requests.jsonl");
  writeFileSync(cli,stub);
  const requests = () => readFileSync(record,"utf8").trim().split("\n").map(line=>JSON.parse(line));
  async function run(mode, scenario, extra = {}) {
    writeFileSync(record,"");
    await execute({
      provider:"antigravity", mode, directory:dir, workspacePath:dir, workspaceId:"a",
      ownerId:"owner", threadId:null, signal:AbortSignal.timeout(20000), onEvent(){},
      prompt:"test", ...extra,
    },{file:process.execPath,args:[cli,scenario,record]});
    return requests();
  }
  return { run, requests };
}

test("Antigravity sets a native policy after model selection, also on returning to Default",async t=>{
  const {run}=fixture(t);
  const fresh=await run("accept-edits","modern",{model:"new"});
  assert.deepEqual(fresh.map(m=>m.method),[
    "initialize","session/new","session/set_config_option","session/set_config_option","session/prompt"
  ]);
  assert.deepEqual(fresh[3].params,{sessionId:"isolated-thread",configId:"policy",value:"accept-edits"});
  const resume=await run("default","modern",{threadId:"isolated-thread"});
  assert.equal(resume[1].method,"session/load");
  assert.deepEqual(resume[2].params,{sessionId:"isolated-thread",configId:"policy",value:"default"});
  const variant=await run("auto","modern",{model:"new-high",threadId:"isolated-thread"});
  assert.equal(variant[2].method,"session/set_model");
  assert.equal(variant[3].params.value,"auto");
});

test("Antigravity supports legacy ACP mode IDs and keeps mode-less servers on Default",async t=>{
  const {run,requests}=fixture(t);
  const rows=await run("plan","legacy");
  assert.equal(rows[2].method,"session/set_mode");
  assert.deepEqual(rows[2].params,{sessionId:"isolated-thread",modeId:"plan"});
  assert.match(rows[3].params.prompt[0].text,/read-only mode/);
  assert.equal((await run("default","no-modes")).at(-1).method,"session/prompt");
  await assert.rejects(run("auto","no-modes"),/未启用所选工作模式/);
  assert.ok(!requests().some(m=>m.method==="session/prompt"));
});

test("a missing, refused or ignored mode stops before the prompt, live policy drift aborts",async t=>{
  const {run,requests}=fixture(t);
  for (const scenario of ["restricted","refused","ignored"]) {
    await assert.rejects(run("auto",scenario,{model:"new"}),/未启用所选工作模式/);
    assert.ok(!requests().some(m=>m.method==="session/prompt"));
  }
  await assert.rejects(run("plan","drift"),/工作模式已变化/);
});

test("Plan denies unsafe and conflicting requests, Auto still needs explicit one-time grants",async t=>{
  const {run}=fixture(t);
  const asked=[];
  const results=rows=>rows.filter(m=>m.id>=100).map(m=>m.result.outcome.optionId);
  const plan=await run("plan","permissions",{askPermission:async info=>{asked.push(info.kind); return true;}});
  assert.deepEqual(asked,["read"]);
  assert.deepEqual(results(plan),["deny","deny","deny","once","deny"]);
  const auto=await run("auto","permissions",{askPermission:async ()=>false});
  assert.deepEqual(results(auto),["deny","deny","deny","deny","deny"]);
});

test("Full access uses one-shot ACP decisions and rejects a conflicting tool kind",async t=>{
  const {run}=fixture(t);
  const asked=[];
  const rows=await run("full","full-permissions",{allowElevated:true,askPermission:async ({kind})=>{
    asked.push(kind);
    return kind !== "other";
  }});
  assert.deepEqual(asked,["edit","execute","other","read"]);
  assert.deepEqual(rows.filter(m=>m.id>=100).map(m=>m.result.outcome.optionId),["once","once","deny","once","deny"]);
});
