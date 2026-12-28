// Explicit, opt-in live binary test. Use the official catalog and a private
// loopback model so the agent can resume without a real account or paid API.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { createReadStream, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { parseArgs } from "node:util";
import { AdapterStore } from "../dist/adapters.js";
import { isolateEnvironment, withTemporaryDirectory } from "../dist/agents/temporary-profile.js";

const { values } = parseArgs({options:{download:{type:"boolean"},archive:{type:"string"}}});
if (process.platform !== "win32" || process.arch !== "x64" || !!values.download === !!values.archive)
  throw Error("Windows x64 only. Use --download or --archive <OpenCode Windows ZIP>. Both require the official registry.");
const archive = values.archive ? resolve(values.archive) : undefined;

function loopbackModel(history) {
  return createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") return res.writeHead(404).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const messages = JSON.stringify(body.messages);
    const first = messages.includes("FIRST_ADE_CALL"), second = messages.includes("SECOND_ADE_CALL");
    history.push({first,second,answer:messages.includes("FIRST_OK")});
    const content = second ? "SECOND_OK" : first ? "FIRST_OK" : "TITLE";
    const meta = {id:"chatcmpl-ade", model:body.model, created:Math.floor(Date.now()/1000)};
    if (!body.stream) {
      res.writeHead(200,{"Content-Type":"application/json"});
      return res.end(JSON.stringify({...meta,object:"chat.completion",
        choices:[{index:0,message:{role:"assistant",content},finish_reason:"stop"}]}));
    }
    res.writeHead(200,{"Content-Type":"text/event-stream"});
    for (const [delta,finish_reason] of [[{role:"assistant",content},null],[{},"stop"]]) {
      const payload = {...meta,object:"chat.completion.chunk",choices:[{index:0,delta,finish_reason}]};
      res.write("data: " + JSON.stringify(payload) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  });
}

await withTemporaryDirectory(async root => {
  isolateEnvironment(process.env,root);
  const project = join(root,"sample"), dir = join(root,"ade");
  mkdirSync(project);
  const initial = new AdapterStore(dir);
  const sync = await initial.syncOfficialRegistry();
  assert.ok(sync.ok,sync.message);
  const preset = initial.listPresets().find(p => p.id === "opencode");
  assert.match(preset?.archive_sha256 || "",/^[a-f0-9]{64}$/);
  console.log("PASS official catalog",preset.version,preset.archive_sha256);
  const installer = new AdapterStore(dir);
  const installed = await installer.installPreset("opencode", archive ? {
    fetchBinary:async () => ({ok:true,status:200,body:Readable.toWeb(createReadStream(archive))}),
  } : {});
  assert.equal(installed.mode,"binary");
  console.log("PASS verified",archive ? "local ZIP" : "official download","and managed installation");
  const history = [];
  const server = loopbackModel(history);
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  try {
    const env = {
      OPENCODE_DISABLE_AUTOUPDATE:"true",OPENCODE_DISABLE_MODELS_FETCH:"true",OPENCODE_DISABLE_DEFAULT_PLUGINS:"true",
      OPENCODE_DISABLE_EXTERNAL_SKILLS:"true",OPENCODE_DISABLE_LSP_DOWNLOAD:"true",OPENCODE_DISABLE_CLAUDE_CODE:"true",
      OPENCODE_DISABLE_CLAUDE_CODE_SKILLS:"true",OPENCODE_TEST_HOME:process.env.HOME,DO_NOT_TRACK:"1",
      OPENCODE_CONFIG:join(root,"opencode.json"),OPENCODE_CONFIG_DIR:join(root,"config","opencode"),
    };
    mkdirSync(env.OPENCODE_CONFIG_DIR,{recursive:true});
    const model="ade-loopback/ade-test";
    writeFileSync(env.OPENCODE_CONFIG,JSON.stringify({
      enabled_providers:["ade-loopback"], autoupdate:false, share:"disabled", model, small_model:model,
      provider:{"ade-loopback":{npm:"@ai-sdk/openai-compatible",name:"ADE loopback",
        options:{baseURL:"http://127.0.0.1:"+server.address().port+"/v1",apiKey:"test-only"},models:{"ade-test":{name:"Test"}}}},
    }));
    installer.saveAdapter({...installed.adapter,env});
    const store = new AdapterStore(dir);
    const probe = await store.probeAdapter("opencode",{cwd:project,timeoutMs:30000});
    assert.equal(probe.status,"verified",probe.summary);
    assert.equal(probe.version,preset.version);
    console.log("PASS genuine OpenCode ACP handshake",probe.version);
    let threadId=null;
    for(const [prompt,answer] of [["FIRST_ADE_CALL","FIRST_OK"],["SECOND_ADE_CALL","SECOND_OK"]]) {
      const current = new AdapterStore(dir);
      const result = await current.runTurn(current.dispatchable("opencode"), {
        signal:AbortSignal.timeout(45000), prompt, threadId, directory:project, workspacePath:project,
        mode:"read-only", provider:"ext:opencode", onEvent() {},
      });
      assert.ok(result.threadId);
      if(threadId) assert.equal(result.threadId,threadId);
      assert.equal(result.text,answer);
      assert.equal(result.modelEvidence?.confirmed,model);
      threadId=result.threadId;
    }
    assert.ok(history.some(h=>h.first && h.answer && h.second),"second prompt must include the first exchange");
    assert.equal(new AdapterStore(dir).enabledReadiness("opencode")[0].readiness_state,"task_verified");
    console.log("PASS first answer, session/load after process restart, prior context, confirmed model and persisted readiness");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
