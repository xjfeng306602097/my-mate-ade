import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TurnCheckpoints } from "../dist/turn-checkpoints.js";

const sid = "ade_" + "a".repeat(64);
function fixture(t, added = false) {
  const base = mkdtempSync(join(tmpdir(), "ade-rewind-editor-"));
  t.after(() => rmSync(base, { recursive:true, force:true, maxRetries:5 }));
  const root = join(base,"project"), store = new TurnCheckpoints(join(base,"data"));
  mkdirSync(root);
  const a = join(root,"a.txt"), b = join(root,"b.txt");
  if (!added) for (const path of [a,b]) writeFileSync(path,"old");
  assert.ok(store.capture(sid, 2, "ws", root)?.complete);
  for (const path of [a,b]) writeFileSync(path,"current");
  assert.ok(store.capture(sid, 4, "ws", root)?.complete);
  const token = store.previewRewind(sid,2,"ws",root).preview_token;
  return {a,b,root,store,read: () => [a,b].map(p=>readFileSync(p,"utf8")),
    restore: io => store.restoreToCheckpoint(sid,2,"ws",root,token,io)};
}

test("rewind rejects edits between the final scan and backup preflight", t => {
  const f = fixture(t);
  const preview = f.store.previewRewind.bind(f.store);
  f.store.previewRewind = (...args) => {
    const result = preview(...args);
    writeFileSync(f.b, "manual");
    return result;
  };
  assert.throws(() => f.restore(), {status:409});
  assert.deepEqual(f.read(), ["current","manual"]);
  assert.equal(f.store.getPendingRecovery(sid), null);
});

for (const added of [false,true]) test("rewind preserves a concurrent edit before " + (added ? "unlink" : "replace"), t => {
  const f = fixture(t, added);
  assert.throws(() => f.restore({
    writeAtomic(path,bytes) { writeFileSync(path,bytes); writeFileSync(f.b,"manual"); },
    unlinkFile(path) { rmSync(path); writeFileSync(f.b,"manual"); },
  }), {status:409});
  assert.deepEqual(f.read(), ["current","manual"]);
  assert.equal(f.store.getPendingRecovery(sid), null);
});

for (const fail of [false,true]) test("rewind preserves an edit to an already applied file on " + (fail ? "rollback" : "commit check"), t => {
  const f = fixture(t);
  assert.throws(() => f.restore({
    writeAtomic(path,bytes) {
      if (path === f.b) {
        writeFileSync(f.a,"manual");
        if (fail) throw Error("simulated write error");
      }
      writeFileSync(path,bytes);
    },
  }), {status:500});
  assert.deepEqual(f.read(), ["manual","current"]);
  assert.deepEqual(f.store.getPendingRecovery(sid).unrecovered_paths, ["a.txt"]);
  assert.deepEqual(f.store.recoverPending(sid,f.root).manual_conflicts.map(c=>c.path), ["a.txt"]);
  f.store.recoverPending(sid,f.root,{keep_manual:true});
  assert.deepEqual(f.read(), ["manual","current"]);
  assert.equal(f.store.getPendingRecovery(sid), null);
});
