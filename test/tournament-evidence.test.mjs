import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createCore } from "../dist/core.js";
import { publishSelection } from "../dist/dag/isolated-writes.js";
import { publicNode, writeBatch } from "../dist/dag/runtime.js";

globalThis.window = {mate:{}};
const { candidateEvidence, compareFilesMarkup, tournamentAdvice } = await import("../web/dag-tools.js");

function temporary(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ade-race-evidence-")));
  t.after(() => rmSync(root, {recursive:true, force:true, maxRetries:5}));
  return root;
}

test("selection restores adds, edits and deletions if committing the winner record fails", t => {
  const root = temporary(t);
  const read = path => readFileSync(join(root,path), "utf8");
  writeFileSync(join(root, "edit.js"), "original");
  writeFileSync(join(root, "remove.js"), "keep");
  const items = new Map([
    ["nested/new.js", {after:Buffer.from("new")}],
    ["remove.js", {before:Buffer.from("keep")}],
    ["edit.js", {before:Buffer.from("original"), after:Buffer.from("edited")}],
  ]);
  const failure = new Error("session write fault");
  assert.throws(() => publishSelection(root, items, () => {
    assert.equal(read("edit.js"), "edited");
    assert.equal(read("nested/new.js"), "new");
    assert.equal(existsSync(join(root,"remove.js")), false);
    throw failure;
  }), error => error === failure);
  assert.equal(read("edit.js"), "original");
  assert.equal(read("remove.js"), "keep");
  assert.deepEqual(readdirSync(root).sort(), ["edit.js","remove.js"]);
  let commits = 0;
  publishSelection(root, new Map(), () => { commits++; });
  assert.equal(commits, 1);
  writeFileSync(join(root, "edit.js"), "external");
  assert.throws(() => publishSelection(root, items, () => { commits++; }));
  for (const path of ["../outside.js", ".git/config", "a\0b", "a/../b", "/abc", "C:/a"]) {
    assert.throws(() => publishSelection(root, new Map([[path, {after:Buffer.from("x")}]]), () => { commits++; }));
  }
  assert.equal(commits, 1);
  assert.equal(read("edit.js"), "external");
  assert.equal(read("remove.js"), "keep");
});

test("a concurrent edit preventing rollback is preserved with an explicitly reported backup", t => {
  const root = temporary(t);
  const file = join(root, "app.js");
  writeFileSync(file, "base");
  const items = new Map([["app.js", {before:Buffer.from("base"), after:Buffer.from("winner")}]]);
  let message;
  assert.throws(() => publishSelection(root, items, () => {
    writeFileSync(file, "external");
    throw Error("record failed");
  }), error => { message = error.message; return /未能完整回滚/.test(message); });
  const stage = join(root, readdirSync(root).find(s => s.startsWith(".ade-merge-")));
  assert.ok(message.includes(stage));
  assert.equal(readFileSync(file, "utf8"), "external");
  assert.equal(readFileSync(join(stage, "old-0"), "utf8"), "base");
  assert.deepEqual(JSON.parse(readFileSync(join(stage, "recovery.json"), "utf8")), [{path:"app.js", backup:"old-0"}]);
});

test("host verifies captured candidates with individual consent, excludes test artifacts and compares actual results", async t => {
  const base = temporary(t);
  const root = join(base, "project");
  mkdirSync(root);
  writeFileSync(join(root,"package.json"), JSON.stringify({scripts:{test:"node check.cjs"}}));
  writeFileSync(join(root,"app.txt"), "base");
  writeFileSync(join(root,"check.cjs"), `
    const fs = require("node:fs");
    const candidate = fs.readFileSync("app.txt","utf8");
    fs.writeFileSync("artifact.txt", "generated");
    fs.writeFileSync("app.txt", "test must not modify snapshot");
    console.log("checked " + candidate);
    if (candidate !== "codex") process.exitCode = 1;
  `);
  const agents = ["codex", "claude"].map(provider => ({provider}));
  const core = createCore(join(base,"store"), async turn => {
    assert.notEqual(turn.workspacePath, root);
    writeFileSync(join(turn.workspacePath,"app.txt"), turn.provider);
    turn.onEvent({kind:"text", text:"All checks passed"});
    return {text:"All checks passed", threadId:randomUUID(), inputTokens:16, outputTokens:4};
  }, async () => agents.map(a => ({id:a.provider,name:a.provider,available:true,status:"signed_in"})),
  async () => ({models:[],source:"none"}), undefined, undefined, {triggerScheduler:false});
  t.after(() => core.stop());
  await core.scan();
  const ws = core.workspaces.add(root);
  const prompts = [];
  const access = {clientId:"desktop", canElevate:()=>true, projectLevel:()=>({level:"shell", remembered:true}),
    confirmTeamTest:async (key,command) => { prompts.push({key,command}); return true; }};
  const {session} = await core.dispatch("session.create", {
    request_id:randomUUID(), workspace_id:ws.id, provider:"codex", prompt:"fix app",
    team:{orchestration:"dag", tournament:true, auto:false, agents, test:true, testRunner:"auto"},
  }, access);
  const id = session.session_id;
  let state;
  for (let i=0;i<300;i++) {
    state = (await core.dispatch("session.get",{id},access)).session;
    if (["ready","blocked","paused","accepted"].includes(state.team?.phase)) break;
    await delay(50);
  }
  assert.equal(state.team.phase, "ready", state.team.error);
  assert.equal(state.team.steps.some(s => s.kind === "test"), false, "no extra main checkout test");
  assert.equal(prompts.length, 2);
  assert.ok(prompts.every(p => p.key === ws.id && p.command.startsWith("npm test") && p.command.includes("竞速隔离副本")));
  const [a,b] = state.team.steps.filter(s => s.kind === "write");
  assert.equal(a.candidateTest.status,"passed",a.candidateTest.output);
  assert.equal(b.candidateTest.status,"failed",b.candidateTest.output);
  assert.equal(a.candidateTest.batch,b.candidateTest.batch);
  assert.equal(a.candidateTest.runner,"npm");
  assert.match(a.candidateTest.output,/checked codex/);
  assert.match(b.candidateTest.output,/checked claude/);
  assert.match(candidateEvidence(a),/Token 输入 16 .*输出 4/);
  assert.match(tournamentAdvice(state.team),/唯一通过/);
  assert.equal(readFileSync(join(root,"app.txt"),"utf8"),"base");
  assert.equal(existsSync(join(root,"artifact.txt")),false);
  await core.dispatch("session.command", {id,request_id:randomUUID(),action:"team",operation:"select_winner",node_id:a.id,revision:state.revision},access);
  assert.equal(readFileSync(join(root,"app.txt"),"utf8"),"codex");
  assert.equal(existsSync(join(root,"artifact.txt")),false);
});

test("modified suite, denial and empty suite are unverified and never recommended; retest clears prior evidence", async t => {
  const root = temporary(t);
  writeFileSync(join(root,"app.js"), "base");
  writeFileSync(join(root,"check.cjs"), "run test");
  writeFileSync(join(root,"package.json"), JSON.stringify({scripts:{test:"node check.cjs"}}));
  const nodes = [0,1,2,3].map(index => ({index,kind:"write",round:1,status:"completed",candidateTest:{status:"passed"}}));
  const calls = [];
  const options = {workspaceId:"ws", resolve:()=>root, signal:new AbortController().signal, proof:{files:new Map()},
    holdPublish:true, allowPlain:true, isolate:true,
    execute:async (node,folder) => {
      assert.equal(node.candidateTest,undefined);
      writeFileSync(join(folder,["check.cjs","new.test.js","app.js","app.js"][node.index]), "candidate");
    },
    verifyCandidate:async (_signal, folder, index) => {
      calls.push(index);
      assert.notEqual(folder,root);
      if (index === 2) throw Object.assign(new Error("sensitive auth detail"),{status:403});
      return {passed:false, executed:false, output:"empty",runner:"npm"};
    }};
  await writeBatch(nodes,options);
  assert.deepEqual(calls,[2,3]);
  assert.ok(nodes.every(node => node.candidateTest.status === "unverified"));
  assert.match(nodes[0].candidateTest.output,/测试文件/);
  assert.match(nodes[2].candidateTest.output,/未获桌面确认/);
  assert.equal(publicNode({...nodes[1],status:"pending"}).candidateTest,undefined);
  assert.match(tournamentAdvice({steps:nodes,round:1,tournament:true,test:true}),/暂不推荐/);
  await writeBatch(nodes,{...options,verifyCandidate:undefined});
  assert.ok(nodes.every(node => !node.candidateTest));
});

test("comparison escapes candidate output, marks incomplete receipts and refuses recommendations across waves", () => {
  const race = {test:true,tournament:true,round:1,steps:["passed","failed"].map((status,i) => ({
    kind:"write",round:1,title:"<winner>",status:"completed",changes:{count:1},
    candidateTest:{status,runner:"npm",batch:String(i),duration_ms:1,output:"<script>"},
  }))};
  assert.match(tournamentAdvice(race),/暂不推荐/);
  race.steps[0].candidateTest.batch = "1";
  assert.match(tournamentAdvice(race),/唯一通过/);
  assert.doesNotMatch(tournamentAdvice(race),/<winner>/);
  assert.doesNotMatch(candidateEvidence(race.steps[0]),/<script>/);
  const html = compareFilesMarkup([
    {title:"A",changes:{entries:[{path:"<a>.js",status:"M",diff:"@@ -1 +1 @@\n-before\n+<script>"}]}},
    {title:"B",changes:{entries:[],truncated:true}},
  ]);
  assert.match(html,/记录不完整，无法判断/);
  assert.match(html,/tm-diff-add/);
  assert.match(html,/tm-diff-del/);
  assert.doesNotMatch(html,/<script>|<a>\.js/);
});
