import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateModel, readCatalog, codexServerCatalog } from "../dist/agents/catalog.js";

function stub(script) {
  return {
    file: process.execPath,
    args: [
      "-e",
      'const assert = require("node:assert/strict"), args = process.argv.slice(1); ' + script,
      "--",
    ],
  };
}

test("model IDs support real CLI names and the implicit default, never options or control characters", () => {
  for (const value of [undefined, null, ""]) assert.equal(validateModel(value), undefined);
  for (const id of [
    "gpt-6.1-terra",
    "claude-fable-5-2[1m]",
    "gemini-3.1-flash-lite",
    "gemini-4-neon-high",
    "vendor_a/special-v1:2+fast",
    "m".repeat(128),
  ])
    assert.equal(validateModel(id), id);
  for (const value of [
    0,
    true,
    {},
    [],
    " ",
    "\n",
    "--model",
    "-x",
    "a\n",
    "a\tb",
    "a\0b",
    "a ${PATH}",
    "a;code",
    "a/../b",
    "a//b",
    "m".repeat(129),
    "claude[1m]oops",
    "m[other]",
  ])
    assert.throws(() => validateModel(value));
});

test("Codex reads visible cache entries and falls back to the bundled CLI on corrupted JSON", async (t) => {
  const savedHome = process.env.CODEX_HOME;
  const home = mkdtempSync(join(tmpdir(), "mate-catalog-"));
  process.env.CODEX_HOME = home;
  t.after(() => {
    if (savedHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = savedHome;
    rmSync(home, { recursive: true, force: true });
  });
  const file = join(home, "models_cache.json");
  const models = [
    { slug: "example", display_name: "Model A", visibility: "list", instructions: "secret" },
    { slug: "example", display_name: "Duplicate", visibility: "list" },
    { slug: "hidden", visibility: "hide" },
    { slug: "--model", visibility: "list" },
    null,
  ];
  writeFileSync(file, JSON.stringify({ models }));
  const actual = stub(String.raw`
    assert.deepEqual(args, ["debug","models"]);
    console.log(JSON.stringify({models:[{slug:"cli-available",visibility:"list"}]}));
  `);
  assert.deepEqual(await readCatalog("codex", actual), {
    source: "cli",
    models: [{ id: "cli-available", name: "cli-available" }],
  });
  const command = stub(String.raw`
    assert.deepEqual(args, ["debug","models","--bundled"]);
    console.log(JSON.stringify({models:[{slug:"fallback",visibility:"list"}]}));
  `);
  assert.deepEqual(await readCatalog("codex", command), {
    source: "cache",
    models: [{ id: "example", name: "Model A" }],
  });
  writeFileSync(file, "{");
  assert.deepEqual(await readCatalog("codex", command), {
    source: "cli",
    models: [{ id: "fallback", name: "fallback" }],
  });
});

test("Codex app-server discovers its actual default with metadata-only requests and no thread", async () => {
  const result = await codexServerCatalog(stub(String.raw`
    assert.deepEqual(args.slice(0,2), ["app-server","--stdio"]);
    assert.ok(args.includes('sandbox_mode="read-only"'));
    let index = 0;
    require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
      const m = JSON.parse(line), expected = ["initialize","initialized","model/list"][index++];
      assert.equal(m.method, expected);
      if (m.method === "initialize") console.log(JSON.stringify({id:m.id,result:{}}));
      if (m.method === "model/list") {
        assert.equal(m.params.includeHidden,false);
        const levels = [{ reasoningEffort: "medium" }, { reasoningEffort: "persistent", description:"PRIVATE" }];
        const data = [
          {model:"regular", displayName:"Other", id:"old-name", supportedReasoningEfforts:[]},
          {model:"hidden", hidden:true, isDefault:true},
          {model:"primary", id:"private", isDefault:true, displayName:"Primary", supportedReasoningEfforts:levels},
          null
        ];
        console.log(JSON.stringify({id:m.id,result:{data}}));
      }
    });
  `));
  assert.deepEqual(result, {
    source:"cli", defaultEfforts:["medium","persistent"],
    models:[
      {id:"regular",name:"Other",efforts:[]},
      {id:"primary",name:"Primary",efforts:["medium","persistent"]},
    ],
  });
});

test("Claude projects its real supported effort levels, including default and custom model rows", async () => {
  const result = await readCatalog("claude", stub(String.raw`
    const request = JSON.parse(require("node:fs").readFileSync(0,"utf8"));
    const models = [
      {value:"default", supportedEffortLevels:["high","low","max"], supportsEffort:true},
      {value:"custom", displayName:"Custom", supportedEffortLevels:["low","max","none","ultra","persistent","PRIVATE","xhigh"], supportsThinkingOff:true},
      {value:"haiku", supportsEffort:false, supportedEffortLevels:["low"]},
      {value:"unknown", description:"PRIVATE"}, null
    ];
    console.log("private startup warning");
    console.log(JSON.stringify({type:"control_response",response:{request_id:request.request_id,subtype:"success",response:{models}}}));
  `));
  assert.deepEqual(result,{
    source:"cli", defaultEfforts:["low","high","max"],
    models:[
      {id:"custom",name:"Custom",efforts:["low","xhigh","max"]},
      {id:"haiku",name:"haiku",efforts:[]},
      {id:"unknown",name:"unknown"},
    ],
  });
});

test("Claude sends only initialize and exposes the matching model metadata", async () => {
  const result = await readCatalog(
    "claude",
    stub(String.raw`
    assert.ok(args.includes("--setting-sources") && args.includes("--no-session-persistence"));
    const frame = JSON.parse(require("node:fs").readFileSync(0,"utf8"));
    assert.deepEqual(frame, {type:"control_request",request_id:"ade-init",request:{subtype:"initialize",hooks:{}}});
    const models = [{value:"default"}, {value:"claude-fable-5-2[1m]",displayName:"Fable",description:"private"}];
    for (const id of ["unrelated",frame.request_id]) {
      const response = {models: id === "unrelated" ? [{value:"wrong"}] : models};
      console.log(JSON.stringify({type:"control_response",response:{request_id:id,subtype:"success",response}}));
    }
  `)
  );
  assert.deepEqual(result, { source: "cli", models: [{ id: "claude-fable-5-2[1m]", name: "Fable" }] });
});

test("Gemini uses the non-interactive list flag and marks unsupported CLI fallbacks as aliases", async () => {
  const result = await readCatalog(
    "gemini",
    stub(String.raw`
    assert.deepEqual(args, ["--list-models","--output-format","json"]);
    console.log(JSON.stringify([
      {modelId:"auto",displayName:"Auto"},
      {id:"gemini-pro",name:"<bad label>"},
      {id:"--unsafe"},
      null
    ]));
  `)
  );
  assert.deepEqual(result, {
    source: "cli",
    models: [
      { id: "auto", name: "Auto" },
      { id: "gemini-pro", name: "gemini-pro" },
    ],
  });
  for (const provider of ["gemini", "claude"]) {
    const fallback = await readCatalog(provider, stub('console.error("private"); process.exitCode = 1;'));
    assert.equal(fallback.source, "aliases");
    assert.ok(fallback.models.length > 0);
    assert.ok(!JSON.stringify(fallback).includes("private"));
  }
});

test("Antigravity checks support before invoking models and parses only the two-column output", async () => {
  const command = stub(String.raw`
    if (args[0] === "--help") console.error("  models          List available models");
    else {
      assert.deepEqual(args, ["models"]);
      console.log("Fetching available models...\r\ngemini-4-neon-high\tGemini 4 Neon (High)\r\ninvalid\trow\textra");
    }
  `);
  assert.deepEqual(await readCatalog("antigravity", command), {
    source: "cli",
    models: [{ id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }],
  });
  const old = stub('if (args[0] !== "--help") console.log("wrong\\tWrong");');
  assert.deepEqual(await readCatalog("antigravity", old), { source: "none", models: [] });
});
