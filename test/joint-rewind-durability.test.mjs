import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Sessions } from "../dist/agents/index.js";

const sid = "ade_" + "7".repeat(64);
const ws = "ws-demo";
const request = { action: "rewind", request_id: "rewind-demo", rewind_mode: "session_and_files", revision: 4, to_sequence: 2 };

function fixture(t) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-joint-rewind-")));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const data = join(base, "data");
  const root = join(base, "project");
  const file = name => join(root, name);
  mkdirSync(root);
  mkdirSync(join(data, "sessions"), { recursive: true });
  // Fixed on-disk record avoids involving the model or live checkpoint scheduler.
  const events = ["first", "ok", "second", "ok"].map((text, i) => ({
    kind: i % 2 ? "assistant" : "user", text, sequence: i + 1, created_at: new Date().toISOString(),
  }));
  writeFileSync(join(data, "sessions", sid + ".json"), JSON.stringify({
    session_id: sid, version: 1, workspace_id: ws, project: "demo", archived: false, title: "demo",
    provider: "codex", mode: "default", effort: "default", revision: 4, turns: 2, status: "idle",
    updated_at: new Date().toISOString(), observation: "", thread: null, events, receipts: {},
  }));
  const boot = () => new Sessions(data, async () => assert.fail("must not invoke an agent"),
    undefined, () => "demo", undefined, () => root);
  const sessions = boot();
  const cps = sessions.turnCheckpoints;
  writeFileSync(file("a.txt"), "before");
  writeFileSync(file("removed.txt"), "gone");
  assert.ok(cps.capture(sid, 2, ws, root)?.complete);
  writeFileSync(file("a.txt"), "after");
  rmSync(file("removed.txt"));
  writeFileSync(file("added.txt"), "new");
  assert.ok(cps.capture(sid, 4, ws, root)?.complete);
  const cmd = { ...request, preview_token: sessions.command(sid, { action: "rewind_preview", to_sequence: 2 }).preview_token };
  const journal = join(data, "turn-checkpoints", sid, "rewind-journal.json");
  const disk = () => ["a.txt", "removed.txt", "added.txt"].map(name =>
    existsSync(file(name)) ? readFileSync(file(name), "utf8") : null);
  function crashAt(stage) {
    const child = spawnSync(process.execPath, ["--experimental-sqlite", "--input-type=module", "-"], {
      windowsHide: true, encoding: "utf8", timeout: 15000,
      input: `
        import { Sessions } from ${JSON.stringify(new URL("../dist/agents/index.js", import.meta.url).href)};
        import { writeFileSync, rmSync } from "node:fs";
        const {data,root,sid,cmd,stage} = ${JSON.stringify({data,root,sid,cmd,stage})};
        const sessions = new Sessions(data, async () => {}, undefined, () => "demo", undefined, () => root);
        if (stage === "during_undo") {
          sessions.turnCheckpoints.recoverPending(sid, root, { io: {
            restoreBackup(file, data) {
              if (data === null) rmSync(file); else writeFileSync(file, data);
              process.exit(71);
            }
          } });
        } else {
          const save = sessions.save.bind(sessions);
          sessions.save = record => {
            if (stage === "after_save") save(record);
            process.exit(71);
          };
          sessions.command(sid, cmd);
        }
      `,
    });
    assert.equal(child.status, 71, child.stderr);
    assert.ok(existsSync(journal));
  }
  return { boot, sessions, cps, cmd, disk, crashAt, file, journal };
}

test("joint rewind: a failed session save safely undoes file create/edit/delete, keeps all checkpoints and allows retry", t => {
  const { boot, sessions, cps, cmd, disk } = fixture(t);
  sessions.save = () => { throw new Error("injected failed rename"); };
  assert.throws(() => sessions.command(sid, cmd), /会话保存失败/);
  assert.deepEqual(disk(), ["after", null, "new"]);
  assert.equal(cps.getPendingRecovery(sid), null);
  assert.deepEqual(cps.list(sid).map(cp => cp.sequence), [2, 4]);
  const fresh = boot();
  assert.equal(fresh.get(sid).session.turns, 2);
  assert.equal(fresh.command(sid, cmd).session.turns, 1);
  assert.deepEqual(disk(), ["before", "gone", null]);
  assert.deepEqual(cps.list(sid).map(cp => cp.sequence), [2]);
});

test("joint rewind: hard exit before save and another during undo retain backups and detect manual edits", t => {
  const { boot, crashAt, disk, file, cps, cmd } = fixture(t);
  crashAt("before_save");
  assert.deepEqual(disk(), ["before", "gone", null]);
  const first = boot();
  assert.equal(first.get(sid).session.turns, 2);
  const pending = first.command(sid, { action: "rewind_preview", to_sequence: 2 }).pending_recovery;
  assert.ok(pending.op_id);
  for (const action of ["archive", "workspace", "delete", "rewind"]) {
    assert.throws(() => first.command(sid, { ...cmd, workspace_id: null, action, rewind_mode: "session_only" }), /未完整恢复/);
  }
  crashAt("during_undo");
  writeFileSync(file("a.txt"), "edited by user");
  const fresh = boot();
  const recover = { action: "rewind_recover", op_id: pending.op_id };
  const conflicts = fresh.command(sid, recover);
  assert.deepEqual(conflicts.manual_conflicts.map(c => c.path), ["a.txt"]);
  assert.deepEqual(disk(), ["edited by user", null, "new"]);
  assert.equal(fresh.command(sid, { ...recover, keep_manual: true }).pending_recovery, null);
  assert.equal(fresh.command(sid, recover).already_clean, true);
  assert.deepEqual(disk(), ["edited by user", null, "new"]);
  assert.deepEqual(cps.list(sid).map(cp => cp.sequence), [2, 4]);
});

test("joint rewind: restart after durable save finishes cleanup only, even when force recovery is requested", t => {
  const { boot, crashAt, disk, file, cps, cmd, journal } = fixture(t);
  crashAt("after_save");
  assert.deepEqual(disk(), ["before", "gone", null]);
  writeFileSync(file("a.txt"), "edited after commit");
  const fresh = boot();
  assert.equal(fresh.get(sid).session.turns, 1);
  assert.equal(fresh.command(sid, { action: "rewind_recover", force: true }).already_clean, true);
  assert.deepEqual(disk(), ["edited after commit", "gone", null]);
  assert.deepEqual(cps.list(sid).map(cp => cp.sequence), [2]);
  assert.equal(existsSync(journal), false);
  assert.equal(fresh.command(sid, cmd).session.revision, 5);
  assert.throws(() => fresh.command(sid, { ...cmd, rewind_mode: "session_only" }), /请求编号/);
});

test("joint rewind: lost save acknowledgement never rolls back a committed receipt", t => {
  const { sessions, cmd, disk, cps } = fixture(t);
  const save = sessions.save.bind(sessions);
  sessions.save = record => { save(record); throw new Error("lost acknowledgement"); };
  assert.equal(sessions.command(sid, cmd).session.turns, 1);
  assert.equal(cps.getPendingRecovery(sid), null);
  assert.deepEqual(disk(), ["before", "gone", null]);
});
