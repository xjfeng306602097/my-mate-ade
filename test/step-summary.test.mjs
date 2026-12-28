import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { createCore } from "../dist/core.js";
import { visibleUpdate } from "../dist/agents/visible-tools.js";
import { renderToolGroup } from "../web/tool-view.js";

globalThis.window = { mate:{} };
const { conversationRows, conversationMarkup } = await import("../web/views.js");
const read = (sequence, name) => ({ sequence, kind:"activity", text:"", tool:{ kind:"read", status:"completed", targets:[name] } });

test("activity groups report file and command totals separately and highlight only a safe active operation", () => {
  const plan = renderToolGroup([{sequence:1,kind:"activity",public_summary:"plan",text:"进行中 · 检查"}],{});
  assert.match(plan,/任务计划.*进行中 · 检查/s);
  assert.doesNotMatch(plan,/思考摘要|运行 0 条命令/);
  const skill = {entry:{ sequence:1, kind:"activity", text:"", tool_workspace:"x",
    tool:{kind:"read",document:"SKILL.md",builtinSkill:"native_swarm",status:"completed"} }};
  assert.doesNotMatch(JSON.stringify(visibleUpdate(skill)),/native_swarm/);
  assert.match(renderToolGroup([visibleUpdate(skill,()=>{}).entry],{}),/native_swarm\/SKILL.md/);
  const entries = [
    read(1, "src/file.ts"), read(2,"src/file.ts"), read(3, "test/a.ts"),
    { sequence:4, kind:"activity", text:"", tool:{kind:"execute", status:"running", operation:"git status", command:"PRIVATE"} },
  ];
  const html = renderToolGroup(entries, {status:"running"});
  assert.match(html, /读取 2 个文件、运行 1 条命令.*git status.*进行中/s);
  assert.ok(html.includes("读取文件 · src/file.ts"));
  assert.doesNotMatch(html, /PRIVATE|<details[^>]+ open/);
  entries[3].tool.operation = "git status --token PRIVATE";
  assert.doesNotMatch(renderToolGroup([...entries,read(5, "src/<img>.txt")],{}), /PRIVATE|<img>/);
});

test("public summary and tools keep reply positions, with per-project read checks on snapshots and live packets", async t => {
  const dir = mkdtempSync(join(tmpdir(),"ade-activity-"));
  const root = join(dir,"repo");
  mkdirSync(root);
  const packets = [];
  const core = createCore(join(dir,"data"), async input => {
    input.onEvent({kind:"text", text:"开始检查。"});
    input.onEvent({kind:"activity", publicSummary:true, text:"正在核对 <b> 文档。token=SECRET_VALUE"});
    input.onEvent({kind:"activity", text:"", toolCall:1, tool:read(0,"src/example.ts").tool});
    input.onEvent({kind:"activity", text:"", toolCall:2, tool:{kind:"execute", status:"completed", operation:"git log"}});
    return {text:"开始检查。最终答案。", threadId:randomUUID(), inputTokens:1, outputTokens:1};
  },async () => [{id:"codex",available:true,status:"signed_in"}]);
  t.after(() => { core.stop(); rmSync(dir,{recursive:true,force:true}); });
  core.subscribe(p => packets.push(p));
  await core.scan();
  const {id:workspace_id} = core.workspaces.add(root);
  const body = {workspace_id, provider:"codex", request_id:randomUUID(), prompt:"检查"};
  const deny = () => {throw Error("denied")};
  const granted = key => { if (key !== workspace_id) throw Error("wrong project"); };
  const {session:{session_id:id}} = await core.dispatch("session.create",body,{checkRead:deny});
  await tick();
  const snapshot = async checkRead => (await core.dispatch("session.get",{id},{checkRead})).session;
  const phone = await snapshot(granted);
  const render = session => conversationRows(session.events).map(row => conversationMarkup(session,row)).join("");
  const html = render(phone);
  assert.match(html, /开始检查。.*思考摘要.*正在核对 &lt;b&gt; 文档。.*读取文件 · src\/example.ts.*git log.*最终答案。/s);
  assert.equal((html.match(/class="tool-group"/g)||[]).length,1);
  assert.doesNotMatch(html, /SECRET_VALUE/);
  assert.equal(phone.events.some(e => e.tool_workspace), false);
  const live = packets.find(p => p.entry?.tool?.targets);
  assert.deepEqual(visibleUpdate(live,granted).entry.tool.targets,["src/example.ts"]);
  assert.equal(visibleUpdate(live).entry.tool.targets,undefined);
  assert.equal(visibleUpdate(live,deny).entry.tool.targets,undefined);
  assert.deepEqual(live.entry.tool.targets,["src/example.ts"]);
  const hidden = await snapshot(deny);
  assert.doesNotMatch(JSON.stringify(hidden), /example.ts|tool_workspace/);
  assert.match(render(hidden), /读取 1 个文件、运行 1 条命令/);
  const copy = await core.dispatch("session.create",body,{checkRead:deny});
  assert.doesNotMatch(JSON.stringify(copy), /example.ts/);
  const other = join(dir,"other");
  mkdirSync(other);
  const next = core.workspaces.add(other);
  const moved = await core.dispatch("session.command", {action:"workspace", id, revision:phone.revision,
    workspace_id:next.id, request_id:randomUUID()}, {checkRead:key => { if (key !== next.id) deny(); }});
  assert.doesNotMatch(JSON.stringify(moved), /example.ts/);
  assert.match(render(await snapshot(granted)), /src\/example.ts/);
});
