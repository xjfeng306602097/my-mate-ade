import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { createCore } from "../dist/core.js";
import { NodeWorkspaces } from "../dist/node-workspaces.js";
import { assetFor, candidateOrigin, classifyFrame, previewEntry } from "../dist/tournament-visual.js";
globalThis.window={mate:{}};
const { adoptWithRetest, visualAdvice, visualMarkup } = await import("../web/tournament-visual.js");
import { digest, selectionLimit } from "../dist/tournament-selection.js";

const mb = 1024 * 1024;
const desktop = { clientId: "desktop", canElevate: () => true };
const readOnly = { clientId: "mobile:readonly", projectLevel: () => ({ level: "read" }) };
const put = (root, file, bytes) => writeFileSync(join(root, file), bytes);
const get = (root, file) => readFileSync(join(root, file), "utf8");

async function race(t, files, edit, access = desktop, judge = undefined, providers = ["claude", "codex"]) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ade-contest-")));
  const root = join(base, "repo"), store = join(base, "store");
  mkdirSync(root);
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "core.autocrlf=false", "-c", "core.hooksPath=" + join(base, "no-hooks"), ...args],
    { cwd: root, windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(base, "absent") } });
  git("init", "-q", "--template=");
  for (const [name, value] of Object.entries(files)) put(root, name, value);
  git("add", "-A");
  git("commit", "--quiet", "--no-gpg-sign", "-m", "base");
  const agents = providers.map(provider => ({ provider }));
  const make = () => createCore(store, async turn => {
    if (turn.consultation) return judge(turn);
    assert.notEqual(turn.workspacePath, root);
    edit(turn.workspacePath, turn.provider);
    return { text: "done", threadId: randomUUID() };
  }, async () => agents.map(({ provider }) => ({ id: provider, available: true, status: "signed_in" })),
  async () => ({ models: [], source: "none" }), undefined, undefined, { triggerScheduler: false });
  let core = make();
  t.after(() => {
    core.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });
  await core.scan();
  const workspace_id = core.workspaces.add(root).id;
  const { session: { session_id: id } } = await core.dispatch("session.create", {
    request_id: randomUUID(), provider: "codex", workspace_id, prompt: "implement",
    team: { orchestration: "dag", tournament: true, agents, auto: false,
      ...(judge && { blindReview: true }), ...(access.confirmTeamTest && { test: true, testRunner: "auto" }) }
  }, access);
  const detail = async () => (await core.dispatch("session.get", { id }, access)).session;
  let session = await detail();
  const limit = Date.now() + 30000;
  while (!["ready", "blocked"].includes(session.team.phase) && Date.now() < limit) {
    await wait(40);
    session = await detail();
  }
  assert.equal(session.team.phase, "ready", session.team.error);
  const [a, b] = agents.map(agent => session.team.steps.find(s => s.kind === "write" && s.provider === agent.provider));
  const command = async (operation, node, extra = {}, client = access) => core.dispatch("session.command", {
    id, action: "team", operation, node_id: node.id, request_id: randomUUID(), revision: (await detail()).revision, ...extra,
  }, client);
  return { root, store, a, b, command, detail, git,
    visual:async (fields,client)=>core.dispatch("tournament.visual",{id,revision:(await detail()).revision,...fields},client),
    retain: node => core.dispatch("workspace.node.retain", { session_id: id, node_id: node.id }, desktop),
    restart: async () => { core.stop(); core = make(); await core.scan(); } };
}

test("preview, adopt, restart, replace and undo restore overwritten local bytes and candidate-only paths", async t => {
  const { root, a, b, command, detail, restart } = await race(t, { "main.txt": "base", "old.txt": "old" }, (folder, provider) => {
    put(folder, "main.txt", provider);
    if (provider === "claude") {
      put(folder, "only-a.txt", "new");
      rmSync(join(folder, "old.txt"));
    } else put(folder, "only-b.txt", "b");
  });
  await assert.rejects(command("preview_winner", a, {}, readOnly), { status: 403 });
  const { preview } = await command("preview_winner", a);
  assert.deepEqual(preview.added, ["only-a.txt"]);
  assert.deepEqual(preview.deleted, ["old.txt"]);
  assert.equal(get(root, "main.txt"), "base");
  put(root, "main.txt", "manual");
  await assert.rejects(command("select_winner", a, { preview_token: preview.preview_token, force: true }), { status: 409 });
  assert.equal(get(root, "old.txt"), "old");
  const check = (await command("preview_winner", a)).preview;
  assert.deepEqual(check.conflicts, ["main.txt"]);
  await command("select_winner", a, { force: true, preview_token: check.preview_token });
  assert.equal(get(root, "main.txt"), "claude");
  assert.equal(existsSync(join(root, "old.txt")), false);
  await restart();
  await assert.rejects(command("select_winner", b, { request_id: "" }));
  assert.equal(get(root, "main.txt"), "claude");
  assert.equal((await detail()).team.tournamentWinner, a.id);
  const switching = (await command("preview_winner", b)).preview;
  assert.deepEqual(switching.conflicts, []);
  assert.deepEqual(switching.restored.sort(), ["old.txt", "only-a.txt"]);
  await command("select_winner", b, { preview_token: switching.preview_token });
  assert.equal(get(root, "main.txt"), "codex");
  assert.equal(get(root, "old.txt"), "old");
  assert.equal(existsSync(join(root, "only-a.txt")), false);
  assert.equal((await detail()).team.tournamentWinner, b.id);
  await assert.rejects(command("undo_winner", b, {}, readOnly), { status: 403 });
  put(root, "only-b.txt", "later edit");
  await assert.rejects(command("undo_winner", b, { force: true }), { status: 409 });
  assert.equal(get(root, "main.txt"), "codex");
  put(root, "only-b.txt", "b");
  await command("undo_winner", b);
  assert.equal(get(root, "main.txt"), "manual");
  assert.equal(existsSync(join(root, "only-b.txt")), false);
  assert.equal((await detail()).team.phase, "ready");
  assert.equal((await detail()).team.tournamentWinner, undefined);
});

test("opt-in judging uses anonymized diffs, a fresh thread, no workspace and never auto-selects", async t => {
  let prompt, isolated;
  const { a, b, root, detail } = await race(t, { "file.txt": "base" },
    (folder, provider) => put(folder, "file.txt", provider === "claude" ? "first" : "second"), desktop,
    turn => {
      prompt = turn.prompt;
      isolated = !turn.workspaceId && !turn.workspacePath && !turn.allowElevated && turn.threadId === null;
      const { candidates } = JSON.parse(prompt.split("\n").at(-1));
      const scores = candidates.map(({label, files}) => ({ label, score: files[0].diff.includes("first") ? 80 : 90, reason: "根据文本差异" }));
      return { text: JSON.stringify({scores}), threadId: "judge", inputTokens: 99, outputTokens: 55 };
    });
  assert.equal(isolated, true);
  assert.doesNotMatch(prompt, /claude|codex|cand-1|cand-2|done/i);
  const { team } = await detail();
  assert.equal(team.spent.calls, 3);
  assert.equal(team.blindVerdict.status, "complete");
  assert.equal(team.blindVerdict.scores.find(s => s.node === a.id).score, 80);
  assert.equal(team.blindVerdict.scores.find(s => s.node === b.id).score, 90);
  assert.equal(team.tournamentWinner, undefined);
  assert.equal(get(root, "file.txt"), "base");
});

test("malformed ratings are discarded without blocking human choice", async t => {
  const { detail } = await race(t, { "file.txt": "base" }, (folder, provider) => put(folder, "file.txt", "change-" + provider),
    desktop, () => ({ text: '{"scores":[{"label":"A","score":101}]}', threadId: "judge" }));
  const { team } = await detail();
  assert.equal(team.blindVerdict.status, "unverified");
  assert.equal(team.blindVerdict.scores, undefined);
});

test("identical bytes deduplicate judging without losing either adoption receipt or choosing for the user", async t => {
  let judges = 0;
  const {root, a, b, detail, command, restart} = await race(t, {"main.txt":"base", "old.txt":"before"}, folder => {
    put(folder, "main.txt", "new");
    rmSync(join(folder, "old.txt"));
    put(folder, "extra.txt", "extra");
  }, desktop, () => { judges++; throw Error("unnecessary"); });
  assert.ok(a.patchGroup);
  assert.equal(a.patchGroup, b.patchGroup);
  assert.notEqual(a.snapshotDigest, b.snapshotDigest);
  assert.equal(judges, 0);
  await restart();
  const {team} = await detail();
  assert.equal(team.blindVerdict.status, "skipped");
  assert.equal(team.spent.calls, 2);
  assert.equal(team.tournamentWinner, undefined);
  assert.equal(get(root,"main.txt"), "base");
  const {preview} = await command("preview_winner", b);
  await command("select_winner", b, {preview_token: preview.preview_token});
  assert.equal(get(root,"main.txt"), "new");
  await command("undo_winner", b);
  assert.equal(get(root,"main.txt"), "base");
  assert.equal(get(root,"old.txt"), "before");
  assert.equal(existsSync(join(root,"extra.txt")), false);
});

test("a mixed tournament judges two unique patches once and shares only the duplicate's score", async t => {
  let count;
  const {detail} = await race(t, {"main.txt":"base"}, (folder, provider) => {
    put(folder,"main.txt", provider === "claude" ? "first" : "second");
  }, desktop, turn => {
    const {candidates} = JSON.parse(turn.prompt.split("\n").at(-1));
    count = candidates.length;
    const scores = candidates.map(({label, files}) => ({label, score: files[0].diff.includes("first") ? 80 : 90, reason:"evidence"}));
    return {text: JSON.stringify({scores}), threadId:"judge", inputTokens:40, outputTokens:15};
  }, ["codex", "claude", "codex"]);
  const {team} = await detail();
  assert.equal(count, 2);
  assert.equal(team.spent.calls, 4);
  assert.equal(team.blindVerdict.scores.length, 3);
  assert.deepEqual(team.blindVerdict.scores.map(s=>s.score).sort(), [80,90,90]);
  assert.equal(team.blindVerdict.scores.filter(s=>s.sharedWith).length, 1);
});

test("file combinations are bound to the verified candidate and preview, and can be undone", async t => {
  const { root, a, b, command, detail } = await race(t, { "shared.js": "base" }, (folder, provider) => {
    put(folder, "shared.js", provider);
    put(folder, provider + ".txt", provider);
  });
  const picks = [{ path: "shared.js", node_id: a.id }, { path: "codex.txt", node_id: b.id }];
  const { preview } = await command("preview_winner", a, { picks });
  assert.deepEqual(preview.added, ["codex.txt"]);
  assert.deepEqual(preview.modified, ["shared.js"]);
  await assert.rejects(command("select_winner", a, { picks, preview_token: "stale" }), { status: 409 });
  await assert.rejects(command("preview_winner", a, { picks: [...picks, {path: "../outside", node_id: b.id}] }), { status: 400 });
  await assert.rejects(command("preview_winner", a, { picks: [picks[0], {path: "codex.txt", node_id: a.id}] }), { status: 400 });
  assert.equal(get(root, "shared.js"), "base");
  await command("select_winner", a, { picks, preview_token: preview.preview_token });
  assert.deepEqual((await detail()).team.tournamentParts, { [a.id]: 1, [b.id]: 1 });
  assert.equal(get(root, "shared.js"), "claude");
  assert.equal(get(root, "codex.txt"), "codex");
  assert.ok(!existsSync(join(root, "claude.txt")));
  await command("undo_winner", a);
  assert.equal(get(root, "shared.js"), "base");
  assert.ok(!existsSync(join(root, "codex.txt")));
  assert.equal((await detail()).team.tournamentParts, undefined);
});

test("201 files are applied in full despite the shorter public diff receipt", async t => {
  const { a, b, root, command } = await race(t, { "main.txt": "unchanged" }, (folder, provider) => {
    if (provider === "claude") for (let i = 0; i < 201; i++) put(folder, "item-" + i + ".txt", String(i));
  });
  assert.equal(a.snapshotCount, 201);
  const { applied } = await command("select_winner", a);
  assert.equal(applied.applied_files.length, 201);
  for (let i = 0; i < 201; i++) assert.equal(get(root, "item-" + i + ".txt"), String(i));
  await command("select_winner", b);
  for (let i = 0; i < 201; i++) assert.ok(!existsSync(join(root, "item-" + i + ".txt")));
});

test("all three 23 MiB files are preserved in a patch-only snapshot, and missing patch bytes never authorize deletion", async t => {
  const names = ["a.png", "b.png", "c.png"];
  const original = Buffer.alloc(23 * mb, 1), changed = Buffer.alloc(23 * mb, 2);
  const { root, store, a, command, retain, detail } = await race(t, Object.fromEntries(names.map(name => [name, original])),
    (folder, provider) => { if (provider === "claude") for (const name of names) put(folder, name, changed); });
  assert.equal(a.snapshotComplete, false);
  await assert.rejects(retain(a), { status: 409 });
  await command("select_winner", a);
  for (const name of names) assert.ok(readFileSync(join(root, name)).equals(changed));
  await command("undo_winner", a);
  const snap = JSON.parse(get(store, "node-snapshots.json")).items.find(s => s.node_id === a.id);
  rmSync(join(snap.patch_dir, "b.png"));
  await assert.rejects(command("select_winner", a, { force: true }), { status: 409 });
  for (const name of names) assert.ok(readFileSync(join(root, name)).equals(original));
  assert.equal((await detail()).team.phase, "ready");
});

test("34 MiB baseline reopens as a verified execution snapshot after host restart", async t => {
  const bytes = Buffer.alloc(17 * mb, 3);
  const { root, a, retain, restart } = await race(t, { "a.png": bytes, "b.png": bytes }, (folder, provider) => put(folder, "out.txt", provider));
  await restart();
  put(root, "a.png", "modified later");
  const { workspace } = await retain(a);
  assert.equal(workspace.source_kind, "execution_snapshot");
  assert.ok(readFileSync(join(workspace.path, "a.png")).equals(bytes));
  assert.ok(readFileSync(join(workspace.path, "b.png")).equals(bytes));
  assert.equal(get(workspace.path, "out.txt"), "claude");
});

test("patch limit rejects the entire candidate before registration", t => {
  const store = realpathSync(mkdtempSync(join(tmpdir(), "ade-over-limit-")));
  t.after(() => rmSync(store, { recursive: true, force: true }));
  const buf = Buffer.alloc(selectionLimit / 4 + 1);
  const patch = new Map(["a", "b", "c", "d"].map(name => [name, buf]));
  const snapshots = new NodeWorkspaces(store);
  assert.throws(() => snapshots.captureExecutionSnapshot({ session_id: "s", node_id: "n", node_title: "n", workspace_id: "w",
    files: new Map(), full_snapshot: false, patch_files: patch, patch_modes: {}, changed_files: [...patch.keys()],
    base_hashes: Object.fromEntries([...patch.keys()].map(name => [name, digest("base")])) }), { status: 413 });
  assert.ok(!existsSync(join(store, "node-snapshots.json")));
});

test("optional candidate tests require separate approval, run on disposable copies and never publish generated files", async t => {
  const confirmations = [];
  const { a, b, root, command, detail, restart } = await race(t, {
    "package.json": JSON.stringify({ scripts: { test: "node --test verify.cjs" } }),
    "verify.cjs": "const fs = require('node:fs');require('node:test')('verifies output', () => { fs.writeFileSync('generated.txt','test'); require('node:assert/strict').equal(fs.readFileSync('out.txt','utf8'),'claude'); });",
  }, (folder, provider) => put(folder, "out.txt", provider),
  { ...desktop, confirmTeamTest: async (_, cmd) => { confirmations.push(cmd); return true; } });
  assert.equal(confirmations.length, 2);
  assert.ok(confirmations.every(x => x.includes("竞速隔离副本")));
  assert.equal(a.candidateTest.status, "passed", a.candidateTest.output);
  assert.equal(b.candidateTest.status, "failed");
  assert.equal(a.candidateTest.batch, b.candidateTest.batch);
  await command("select_winner", a);
  assert.equal(get(root, "out.txt"), "claude");
  assert.equal(existsSync(join(root, "generated.txt")), false);
  await assert.rejects(command("verify_winner", a, {passed:true}, readOnly), {status:403});
  await assert.rejects(command("verify_winner", a, {}, {...desktop,confirmTeamTest:async()=>false}), {status:403});
  assert.equal((await detail()).team.winnerTest, undefined);
  const revision = (await detail()).revision, request_id = randomUUID();
  const verified = await command("verify_winner", a, {revision, request_id});
  assert.equal(verified.session.team.winnerTest.status, "passed");
  assert.equal(get(root, "generated.txt"), "test");
  await restart();
  await command("verify_winner", a, {revision, request_id});
  assert.equal(confirmations.length, 3, "replaying a verification receipt cannot rerun the project suite");
  assert.equal((await detail()).team.winnerTest.status, "passed");
  put(root, "out.txt", "manual");
  assert.equal((await command("verify_winner", a, {revision, request_id})).session.team.winnerTest.status,"stale");
  assert.equal(confirmations.length,3);
  await assert.rejects(command("verify_winner", a), {status:409});
  put(root, "out.txt", "claude");
  await command("undo_winner", a);
  assert.equal((await detail()).team.winnerTest, undefined);
});

const validFrame=dimensions=>({...dimensions,controls:1,clipped:0,obscured:0,overflow:0,truncated:false,
  empty:false,http_errors:0,blocked:0,console_errors:0,jpeg:"YWJj"});
test("three providers: verified snapshots, isolation, visual evidence with a simulated capture, adopt, retest and undo",async t=>{
  const approvals=[],captures=[], checked=[];
  const access={...desktop,confirmTeamTest:async (_,cmd)=>{approvals.push(cmd);return true;},
    visual:{confirm:async (_key,n,entry)=>{assert.equal(n,3);assert.equal(entry,"index.html");return true;},
      capture:async (site,entry,size,check)=>{
        check();
        const page=assetFor(site,candidateOrigin+"/"+entry,"GET").data.toString();
        const style=assetFor(site,candidateOrigin+"/demo.css","GET").data.toString();
        assert.equal(style,".button{color:blue}");
        captures.push([page,size.width]);
        return {...validFrame(size),overflow:page.includes("wide") && size.width===320 ? 50 : 0};
      }}};
  const f=await race(t,{
    "package.json":JSON.stringify({scripts:{test:"node --test verify.cjs"}}),
    "index.html":"base","demo.css":".button{color:blue}",
    "verify.cjs":"const fs=require('node:fs');require('node:test')('feature',()=>require('node:assert/strict').ok(!fs.readFileSync('index.html','utf8').includes('broken')));",
  },(folder,provider)=>put(folder,"index.html","<main>"+({codex:"good",claude:"wide",gemini:"broken"})[provider]+"</main>"),
  access,turn=>{
    const {candidates,criteria,goal}=JSON.parse(turn.prompt.split("\n").at(-1));
    assert.equal(goal,"implement");
    assert.ok(criteria.some(c=>c.id==="goal"));
    const scores=candidates.map(({label,files})=>({label,reason:"selected file",score:files[0].diff.includes("good")?85:97,
      checks:criteria.map(c=>({id:c.id,status:"passed",evidence:"index.html"}))}));
    checked.push(...scores);
    return {text:JSON.stringify({scores}),threadId:"judge"};
  },["codex","claude","gemini"]);
  assert.equal(approvals.length,3);
  assert.equal(checked.length,3);
  await f.restart();
  const {team}=await f.detail();
  const work=team.steps.filter(s=>s.kind==="write");
  const node_ids=work.map(s=>s.id);
  assert.equal(node_ids.length,3);
  assert.ok(team.blindVerdict.scores.every(s=>s.checks[0].id==="goal"));
  assert.deepEqual(work.map(s=>s.candidateTest.status).sort(),["failed","passed","passed"]);
  put(f.root,"demo.css","newer local edit");
  await assert.rejects(f.visual({node_ids},readOnly),{status:403});
  await assert.rejects(f.visual({node_ids},{clientId:"mobile:test",maxAccessLevel:"shell",visual:access.visual}),{status:403});
  await assert.rejects(f.visual({node_ids},desktop),{status:403});
  await assert.rejects(f.visual({node_ids},{...desktop,visual:{...access.visual,confirm:async()=>false}}),{status:403});
  await assert.rejects(f.visual({node_ids,revision:-1},access),{status:409});
  await assert.rejects(f.visual({node_ids:[work[0].id,work[0].id]},access),{status:400});
  await assert.rejects(f.visual({node_ids,entry:"../index.html"},access),{status:400});
  assert.equal(captures.length,0);
  const result=await f.visual({node_ids},access);
  assert.equal(captures.length,9);
  assert.equal(result.reports.length,3);
  assert.equal(result.reports.flatMap(s=>s.frames).filter(f=>f.result==="issues").length,1);
  const rows=result.reports.map((report,i)=>({step:work[i],report,verdict:team.blindVerdict.scores.find(s=>s.node===work[i].id)}));
  assert.ok(visualAdvice(rows).includes(work.find(s=>s.provider==="codex").title));
  assert.match(visualMarkup(team,work,result),/横向溢出 50 px/);
  assert.match(visualMarkup(team,work,result,2),/横向溢出 0 px/);
  assert.equal(get(f.root,"index.html"),"base");
  const winner=work.find(s=>s.provider==="codex");
  const {preview}=await f.command("preview_winner",winner);
  await f.command("select_winner",winner,{preview_token:preview.preview_token});
  assert.equal(get(f.root,"index.html"),"<main>good</main>");
  await f.command("verify_winner",winner);
  assert.equal((await f.detail()).team.winnerTest.status,"passed");
  await f.command("undo_winner",winner);
  assert.equal(get(f.root,"index.html"),"base");
  assert.equal(get(f.root,"demo.css"),"newer local edit");
  const snap=JSON.parse(get(f.store,"node-snapshots.json")).items.find(item=>item.node_id===node_ids[0]);
  put(snap.dir,"index.html","tampered");
  await assert.rejects(f.visual({node_ids},access),{status:409});
  assert.equal(captures.length,9);
});

test("equal static snapshots render once, stale session during approval aborts before capture",async t=>{
  let count=0;
  const f=await race(t,{"index.html":"base"},folder=>put(folder,"index.html","<h1>changed</h1>"));
  const fields={node_ids:[f.a.id,f.b.id]};
  const visual={confirm:async()=>true,capture:async(_site,_entry,size)=>{count++;return validFrame(size);}};
  const result=await f.visual(fields,{...desktop,visual});
  assert.equal(count,3);
  assert.equal(result.reports[1].shared_with,f.a.id);
  assert.equal(result.reports[0].frames.length,3);
  await assert.rejects(f.visual(fields,{...desktop,visual:{...visual,confirm:async()=>{
    await f.command("select_winner",f.a);
    return true;
  }}}),{status:409});
  assert.equal(count,3);
});

test("candidate assets are snapshot-only and a partial browser run never earns a pass",()=>{
  const site={files:new Map([["index.html",Buffer.from("hello")],["keys.txt",Buffer.from("hidden")],["auth.json",Buffer.from("{}")]])};
  for (const path of ["//example.invalid","file:///home/file","https://snapshot/index.html",candidateOrigin+"/auth.json",
      candidateOrigin+"/keys.txt","ade-candidate://other/index.html",candidateOrigin+"/%2e%2e%2findex.html"])
    assert.equal(assetFor(site,path,"GET"),undefined);
  assert.equal(assetFor(site,candidateOrigin+"/index.html","POST"),undefined);
  assert.equal(assetFor(site,candidateOrigin+"/index.html","HEAD").data,undefined);
  for(const entry of ["auth.html","..\\index.html","/index.html","a.html#fragment","index.js"])
    assert.throws(()=>previewEntry(entry),{status:400});
  const size={width:320,height:568}, f=validFrame(size);
  assert.equal(classifyFrame(f,size),"clear");
  for(const extra of [{truncated:true},{blocked:1}]) assert.equal(classifyFrame({...f,...extra},size),"partial");
  for(const extra of [{overflow:2},{console_errors:1},{http_errors:1},{obscured:1},{clipped:1},{empty:true}])
    assert.equal(classifyFrame({...f,...extra},size),"issues");
  assert.throws(()=>classifyFrame({...f,width:240},size),{status:409});
});

test("automatic retest requests only follow confirmed adoption in the same task and never replay when declined",async()=>{
  const ctx={id:"session",workspace:"w",revision:10};
  const updated={...ctx,revision:11,online:true,team:{tournamentWinner:"a",tournamentReceipt:"r"}};
  const select={action:"select_winner",node_id:"a"};
  for(const [enabled,change,expected] of [[true,{},2],[false,{},1],[true,{id:"another"},1],
      [true,{workspace:"other"},1],[true,{revision:12},1],[true,{online:false},1],[true,{team:{}},1]]) {
    const calls=[],notes=[];
    const result=await adoptWithRetest(ctx,select,enabled,{get:()=>({...updated,...change}),notify:msg=>notes.push(msg),
      async command(data) {calls.push(data);if(calls.length===2)throw Error("declined");return true;}});
    assert.equal(result,true);
    assert.equal(calls.length,expected);
    if(expected===2){assert.equal(calls[1].action,"verify_winner");assert.match(notes[0],/已采纳/);}
  }
});

test("frozen acceptance survives a restart, detects omitted assertions and separates acceptance from delivery", async t => {
  const prompts = [];
  const assertions = "const test = require('node:test'), assert = require('node:assert/strict'), add=require('./sum.cjs');" +
    "test('positive',()=>assert.equal(add(1,2),3));test('zero',()=>assert.equal(add(0,0),0));";
  const suite = assertions + "test('negative',()=>assert.equal(add(-2,-3),-5));";
  const f = await race(t, {
    "package.json": JSON.stringify({scripts:{test:"node --test checks.cjs"}}),
    "checks.cjs":suite, "sum.cjs":"module.exports=(a,b)=>a-b", "helper.cjs":"// initial",
  },(dir,provider) => {
    put(dir,"sum.cjs","module.exports=(a,b)=>"+(provider==="claude"?"Math.abs(a+b)":"a+b"));
    if (provider==="claude") put(dir,"checks.cjs",assertions);
  },{...desktop,confirmTeamTest:async (_id,cmd)=>{prompts.push(cmd);return true;}});
  assert.equal(f.a.candidateTest.status,"unverified");
  await f.command("select_winner",f.a);
  await f.restart();
  const {session:{team:{winnerTest:r}}}=await f.command("verify_winner",f.a);
  assert.equal(r.current.status,"passed",r.current.output);
  assert.equal(r.original.status,"failed",r.original.output);
  assert.match(r.original.output,/negative/);
  assert.doesNotMatch(r.original.output,/ade-original-|ade-team-test-/i);
  assert.equal(r.status,"failed");
  assert.ok(prompts.some(cmd=>cmd.includes("冻结")));
  await assert.rejects(f.command("confirm_delivery",f.a),{status:409});
  assert.equal(get(f.root,"checks.cjs"),assertions);
  await f.command("select_winner",f.b);
  assert.equal(get(f.root,"checks.cjs"),suite);
  const pass=(await f.command("verify_winner",f.b)).session.team.winnerTest;
  assert.equal(pass.status,"passed");
  assert.equal(pass.original.status,"passed");
  assert.equal(pass.identical,true);
  assert.ok(!pass.deliveredAt);
  await assert.rejects(f.command("confirm_delivery",f.b,{},readOnly),{status:403});
  const ok=(await f.command("confirm_delivery",f.b)).session.team.winnerTest;
  assert.ok(ok.deliveredAt);
  await f.restart();
  put(f.root,"helper.cjs","// unrelated helper edited");
  const stale=(await f.detail()).team.winnerTest;
  assert.equal(stale.status,"stale");
  assert.equal(stale.previousStatus,"passed");
  assert.ok(!stale.deliveredAt);
  put(f.root,"sum.cjs","module.exports=()=>42");
  await assert.rejects(f.command("verify_winner",f.b),{status:409});
  await assert.rejects(f.command("undo_winner",f.b),{status:409});
  assert.equal((await f.detail()).team.winnerTest.status,"stale");
});

test("new test command cannot replace the original command, tampered suites never pass",async t=>{
  const f=await race(t,{"package.json":JSON.stringify({scripts:{test:"node original.cjs"}}),
    "original.cjs":"console.log('original');process.exit(1)"},
    dir=>{put(dir,"package.json",JSON.stringify({scripts:{test:"node replacement.cjs"}}));
      put(dir,"replacement.cjs","console.log('replacement')");rmSync(join(dir,"original.cjs"));},
    {...desktop,confirmTeamTest:async()=>true});
  await f.command("select_winner",f.a);
  const receipt=(await f.command("verify_winner",f.a)).session.team.winnerTest;
  assert.equal(receipt.status,"failed");
  assert.equal(receipt.current.status,"passed");
  assert.match(receipt.original.output,/original/);
  const snap=JSON.parse(get(f.store,"node-snapshots.json")).items.find(v=>v.node_id===f.a.id);
  put(snap.dir+"_suite","0","not original");
  const check=(await f.command("verify_winner",f.a)).session.team.winnerTest;
  assert.equal(check.original.status,"unverified");
  assert.equal(check.status,"unverified");
  await assert.rejects(f.command("confirm_delivery",f.a),{status:409});
});

test("the command and all project inputs are checked again after waiting for desktop approval", async t => {
  const f = await race(t, {
    "package.json": JSON.stringify({scripts:{test:"node verify.cjs"}}),
    "verify.cjs": "console.log('original')", "src.cjs":"module.exports=false",
  },dir=>put(dir,"src.cjs","module.exports=true"));
  await f.command("select_winner",f.a);
  const approve={...desktop,confirmTeamTest:async()=>{
    put(f.root,"verify.cjs","require('fs').writeFileSync('unexpected.txt','fired')");
    return true;
  }};
  await assert.rejects(f.command("verify_winner",f.a,{},approve),{status:409});
  assert.equal(existsSync(join(f.root,"unexpected.txt")),false);
  assert.equal((await f.detail()).team.winnerTest,undefined);
});

test("new application source written during a test invalidates that run, even if the process exits zero",async t=>{
  const f=await race(t,{"package.json":JSON.stringify({scripts:{test:"node check.cjs"}}),
    "check.cjs":"require('node:fs').writeFileSync('added.cjs','module.exports=42');console.log('added')"},
    dir=>put(dir,"other.cjs","// candidate"));
  await f.command("select_winner",f.a);
  await assert.rejects(f.command("verify_winner",f.a,{},{...desktop,confirmTeamTest:async()=>true}),{status:409});
  assert.ok(existsSync(join(f.root,"added.cjs")));
  assert.equal((await f.detail()).team.winnerTest,undefined);
});

test("original tests include nested npm hooks without accidentally freezing similarly named source files",async()=>{
  const {freezeSuite}=await import("../dist/tournament-suite.js");
  const manifest = JSON.stringify({scripts:{test:"npm run assertions",assertions:"node ./ops/assertions.js",
    preassertions:"node bootstrap.cjs",docs:"node docs.cjs"}});
  const names=["package.json","bootstrap.cjs","ops/assertions.js","docs.cjs","assertions.js","ops/assert.js","assert"];
  const frozen=await freezeSuite(names,async name=>({bytes:Buffer.from(name==="package.json"?manifest:""),mode:0o644}));
  assert.deepEqual([...frozen.keys()],names.slice(0,3));
});

test("even a byte-identical branch switch and private input changes invalidate a verified tournament",async t=>{
  const f=await race(t,{"package.json":JSON.stringify({scripts:{test:"node checks.cjs"}}),
    "checks.cjs":"console.log('asserted')","code.cjs":"// before"},dir=>put(dir,"code.cjs","// after"));
  await f.command("select_winner",f.a);
  const access={...desktop,confirmTeamTest:async()=>true};
  put(f.root,".env","fixture1");
  const result=await f.command("verify_winner",f.a,{},access);
  assert.equal(result.session.team.winnerTest.status,"passed");
  const branch=f.git("branch","--show-current").toString().trim();
  f.git("switch","--quiet","-c","identical");
  assert.equal((await f.detail()).team.winnerTest.status,"stale");
  await assert.rejects(f.command("confirm_delivery",f.a),{status:409});
  f.git("switch","--quiet",branch);
  assert.equal((await f.detail()).team.winnerTest.status,"passed");
  put(f.root,".env","edited-fixture");
  assert.equal((await f.detail()).team.winnerTest.status,"stale");
  await assert.rejects(f.command("confirm_delivery",f.a),{status:409});
});

test("a separate original test run never copies a local browser profile or hidden credentials", async t=>{
  const {freezeSuite,verifySuites}=await import("../dist/tournament-suite.js");
  const root=realpathSync(mkdtempSync(join(tmpdir(),"ade-boundary-")));
  t.after(()=>rmSync(root,{force:true,recursive:true,maxRetries:4}));
  const name="checks.test.cjs";
  put(root,name,"original");
  const mode=(await import("node:fs")).statSync(join(root,name)).mode & 0o777;
  const files=await freezeSuite([name],async p=>({bytes:readFileSync(join(root,p)),mode}));
  put(root,name,"replaced");
  mkdirSync(join(root,"chrome-user-data"));
  put(root,"chrome-user-data/History","fixture");
  put(root,".env","private fixture");
  put(root,"token.txt","private fixture");
  let calls=0;
  const receipt=await verifySuites(root,files,async(signal,dir,_index,before)=>{
    calls++;
    await before();
    if (dir) {
      assert.equal(get(dir,name),"original");
      for (const item of ["chrome-user-data",".env","token.txt"]) assert.equal(existsSync(join(dir,item)),false);
    }
    return {passed:true,runner:"npm",output:"ok"};
  },new AbortController().signal);
  assert.equal(calls,2);
  assert.equal(receipt.status,"passed");
  assert.doesNotMatch(JSON.stringify(receipt),/private fixture|token.txt|chrome-user-data/);
});
