import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTick } from "node:timers/promises";
import { Sessions } from "../dist/agents/index.js";

const id = "ade_" + "a".repeat(64);
const workspace = "ws-demo";
const request = { action: "rewind_preview", to_sequence: 2, revision: 4 };

function fixture(t) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-rewind-worker-")));
  const root = join(base, "project");
  const file = join(root, "index.txt");
  const data = join(base, "data");
  const path = join(data, "sessions", id+".json");
  mkdirSync(join(data, "sessions"), { recursive: true });
  mkdirSync(root);
  const events = ["first","reply","second","result"].map((text, i) => ({
    text, sequence: i+1, kind: i%2 ? "assistant" : "user", created_at: new Date().toISOString(),
  }));
  const record = {
    session_id:id, version:1, workspace_id:workspace, project:"test", archived:false, title:"demo",
    provider:"codex", mode:"default", effort:"default", revision:4, turns:2, status:"idle",
    updated_at:new Date().toISOString(), observation:"", thread:null, events, receipts:{},
  };
  writeFileSync(path, JSON.stringify(record));
  let resolved = root;
  const sessions = new Sessions(data, async () => assert.fail("no models"),
    undefined, () => "test", undefined, () => resolved);
  t.after(async () => {
    sessions.stop();
    await rm(base, { recursive:true, force:true, maxRetries:5 });
  });
  writeFileSync(file, "original");
  assert.ok(sessions.turnCheckpoints.capture(id, 2, workspace, root)?.complete);
  writeFileSync(file, "current");
  assert.ok(sessions.turnCheckpoints.capture(id, 4, workspace, root)?.complete);
  return { sessions, file, data, preview: () => sessions.previewRewind(id,request),
    bumpRevision: () => writeFileSync(path, JSON.stringify({...record,revision:5})),
    switchRoot: () => { resolved = base; } };
}

test("rewind preview yields the host event loop, matches the sync API and cannot apply a stale ticket", async t=>{
  const f=fixture(t);
  const expected=f.sessions.command(id,request);
  const pending=f.preview();
  const other=f.preview();
  const first=await Promise.race([pending.then(()=>"preview"),nextTick("host")]);
  assert.equal(first,"host");
  const [a,b]=await Promise.all([pending,other]);
  assert.deepEqual(a,expected);
  assert.deepEqual(b,expected);
  assert.ok(a.preview_token);
  writeFileSync(f.file,"edited manually");
  assert.throws(()=>f.sessions.command(id,{
    ...request,action:"rewind",rewind_mode:"session_and_files",preview_token:a.preview_token,request_id:"test-rewind"
  }),{status:409});
  assert.equal(readFileSync(f.file,"utf8"),"edited manually");
  const fresh=await f.preview();
  assert.notEqual(fresh.preview_token,a.preview_token);
});

test("a same-project writer finishing while preview runs invalidates the scan",async t=>{
  const f=fixture(t);
  const pending=f.preview();
  await f.sessions.snapshots.withWriter(workspace,async ()=>{});
  await assert.rejects(pending,{status:409});
  const fresh=f.preview();
  await f.sessions.snapshots.withWriter("different-project",async ()=>{});
  assert.ok((await fresh).preview_token);
});

for (const apply of ["bumpRevision","switchRoot"]) {
  test("rewind ignores results after "+apply,async t=>{
    const f=fixture(t);
    const pending=f.preview();
    f[apply]();
    await assert.rejects(pending,{status:409});
  });
}

test("stop invalidates all outstanding previews",async t=>{
  const f=fixture(t);
  const pending=f.preview();
  f.sessions.stop();
  await assert.rejects(pending,{status:503});
});

test("recovery after a failed send uses the journal target without a selected bubble", async t=>{
  const f=fixture(t);
  const body={action:"rewind_preview"};
  await assert.rejects(f.sessions.previewRewind(id,body),{status:400});
  const path=join(f.data,"turn-checkpoints",id,"rewind-journal.json");
  const op_id="rw_"+"1".repeat(32);
  writeFileSync(path,JSON.stringify({
    version:1, op_id, session_id:id, workspace_id:workspace, target_sequence:2,
    status:"applying", started_at:new Date().toISOString(), backups:[], applied_paths:[], unrecovered_paths:[],
  }));
  const pending=await f.sessions.previewRewind(id,body);
  assert.equal(pending.pending_recovery.op_id,op_id);
  assert.equal(pending.to_sequence,2);
  assert.equal(pending.preview_token,null);
  assert.equal(readFileSync(f.file,"utf8"),"current");
});
