import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execute } from "../dist/agents/native.js";

const stub = String.raw`
const [scenario, log] = process.argv.slice(2);
const send = value => console.log(JSON.stringify(value));
let family = "gemini-4-neon", level = "high", loads = 0;
const sessionId = "test-acy";
const option = (id, currentValue, choices) => ({id, category:id, currentValue, options:choices.map(value=>({value}))});
const snapshot = () => ({sessionId, configOptions:[
  ...(scenario==="mode-drift" ? [option("mode","default",["default"])] : []),
  option("model", family, ["gemini-4-neon","gemini-4-carbon"]),
  option("thought_level", level, scenario === "restricted" && family === "gemini-4-carbon" ? ["low"] : ["low","medium","high"]),
]});
require("node:readline").createInterface({input:process.stdin}).on("line", line=>{
  const {method,id,params} = JSON.parse(line), ok = result => send({id,result});
  require("node:fs").appendFileSync(log, JSON.stringify({method,params})+"\n");
  if (method==="initialize") return ok({agentCapabilities:{loadSession:true}});
  if (method==="session/new" || method==="session/load") {
    if (scenario==="empty-then-split" && loads++ < 2) return ok({sessionId, configOptions: []});
    if (scenario==="family-id") return ok({...snapshot(), models:{currentModelId:family}});
    if (scenario==="dual-mode") return ok({...snapshot(),
      configOptions:[...snapshot().configOptions,option("mode","auto",["auto","default"])],
      models:{currentModelId:family+"-"+level}});
    if (scenario==="reload" || scenario==="unavailable" || scenario==="mismatch") {
      const availableModels = scenario==="mismatch" || (scenario==="reload" && method==="session/load") ? [{modelId:"gemini-4-neon-medium"}] : [];
      return ok({sessionId,models:{currentModelId:"gemini-4-neon-high",availableModels}});
    }
    if (scenario==="contradiction") return ok({...snapshot(),models:{currentModelId:"gemini-4-neon-medium"}});
    return ok(snapshot());
  }
  if (method==="session/set_model") return ok(scenario==="mismatch" ? {models:{currentModelId:"gemini-4-neon-high"}} : {});
  if (method==="session/set_config_option") {
    if (scenario==="dual-mode" && params.configId==="mode")
      return ok({configOptions:[...snapshot().configOptions,option("mode","default",["default"])]});
    if (params.configId==="mode") level="high";
    else if (params.configId==="model") {family=params.value; level="low";}
    else if (scenario!=="ignored") level=params.value;
    return ok(snapshot());
  }
  if (method==="session/prompt") {
    send({method:"session/update",params:{sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"OK"}}}});
    return ok({stopReason:"end_turn"});
  }
});
`;

function run(t, scenario, model = "gemini-4-neon-medium") {
  const directory = mkdtempSync(join(tmpdir(), "ade-agy-model-"));
  t.after(() => rmSync(directory, {recursive:true,force:true,maxRetries:3}));
  const cli = join(directory,"stub.cjs"), log = join(directory,"requests.jsonl");
  writeFileSync(cli, stub);
  const reported = [];
  const done = execute({
    provider:"antigravity", directory, model, threadId:null, prompt:"fixture",
    signal:AbortSignal.timeout(15000), onEvent() {}, onModel: value=>reported.push(value)
  }, {file:process.execPath,args:[cli,scenario,log]}, "app-server");
  return {done,reported,requests:()=>readFileSync(log,"utf8").trim().split("\n").map(line=>JSON.parse(line))};
}

test("Antigravity ACP selects the exact separate effort, using the new family's menu after switching", async t => {
  const {done,reported,requests} = run(t, "split", "gemini-4-carbon-high");
  assert.equal((await done).text, "OK");
  assert.deepEqual(reported, ["gemini-4-carbon-high"]);
  assert.deepEqual(requests().filter(x=>x.method==="session/set_config_option").map(x=>x.params.value), ["gemini-4-carbon","high"]);
});
test("Antigravity ACP changes only thought_level when the family already matches", async t => {
  const {done,reported,requests} = run(t, "split");
  await done;
  assert.deepEqual(reported, ["gemini-4-neon-medium"]);
  assert.deepEqual(requests().filter(x=>x.method==="session/set_config_option").map(x=>x.params.configId), ["thought_level"]);
});
test("Antigravity ACP refreshes incomplete metadata once on the same thread before one prompt", async t => {
  const {done,requests} = run(t, "reload");
  await done;
  assert.deepEqual(requests().map(x=>x.method), ["initialize","session/new","session/load","session/set_model","session/prompt"]);
  assert.equal(requests()[2].params.sessionId, "test-acy");
});
for (const name of ["unavailable","restricted","ignored","mismatch","contradiction","mode-drift"]) {
  test("Antigravity ACP sends no prompt on " + name + " model or effort", async t => {
    const model = name==="restricted" ? "gemini-4-carbon-high" : "gemini-4-neon-medium";
    const {done,reported,requests} = run(t, name, model);
    await assert.rejects(done, err=>err.category==="model_route");
    assert.deepEqual(reported, []);
    assert.ok(!requests().some(x=>x.method==="session/prompt"));
    assert.ok(requests().filter(x=>x.method==="session/load").length<=1);
  });
}

for (const scenario of ["dual-mode","family-id","empty-then-split"]) {
  test("Antigravity ACP confirms exact level and sends once on "+scenario, async t => {
    const {done,reported,requests}=run(t,scenario,"gemini-4-neon-high");
    assert.equal((await done).text,"OK");
    assert.deepEqual(reported,["gemini-4-neon-high"]);
    assert.equal(requests().filter(x=>x.method==="session/prompt").length,1);
    assert.equal(requests().filter(x=>x.method==="session/new").length,1);
    assert.equal(requests().filter(x=>x.method==="session/load").length,scenario==="empty-then-split"?2:0);
  });
}
