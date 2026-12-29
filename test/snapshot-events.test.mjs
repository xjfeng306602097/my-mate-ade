import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TurnCheckpoints } from "../dist/turn-checkpoints.js";
import { WorkspaceSnapshots } from "../dist/workspace-snapshots.js";

// Model FSEvents delivery independently of the host OS and its event timings.
// Only intercept registration. The real Git worker scans and publishes the files.
for (const scenario of ["late notification", "late delete notification", "silent delete", "silent edit", "watch failure", "unknown path", "large tree"]) {
  test("macOS snapshot guard: " + scenario, async t => {
    const base = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "ade-events-")));
    const root = join(base, "repo"), data = join(base, "data");
    const store = new TurnCheckpoints(data);
    const queue = new WorkspaceSnapshots(data, store, () => root);
    t.after(async () => {
      await queue.drain("project");
      queue.stop();
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
    });
    fs.mkdirSync(root);
    execFileSync("git", ["init", "-q"], { cwd: root, windowsHide: true });
    const file = join(root, "report.txt");
    fs.writeFileSync(file, "turn");
    const removed = join(root, "removed.txt");
    const session = "ade_" + "9".repeat(64);
    if (scenario === "late delete notification") {
      fs.writeFileSync(removed, "before turn");
      store.capture(session, 0, "project", root, false, Infinity, randomUUID());
      fs.unlinkSync(removed);
    }
    if (scenario === "large tree") {
      for (let i = 0; i < 257; i++) fs.writeFileSync(join(root, i + ".txt"), "");
    }
    const watcher = new EventEmitter();
    watcher.close = () => watcher.removeAllListeners();
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    const watch = t.mock.method(fs, "watch", (_, options, listener) => watcher.on("change", listener));
    try {
      syncBuiltinESMExports();
      Object.defineProperty(process, "platform", { value: "darwin" });
      queue.enqueue(session, 1, "project", randomUUID());
    } finally {
      Object.defineProperty(process, "platform", platform);
      watch.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(watcher.listenerCount("change"), 1);
    if (scenario === "late notification" || scenario === "large tree") watcher.emit("change", "rename", "report.txt");
    if (scenario === "late delete notification") watcher.emit("change", "rename", "removed.txt");
    if (scenario === "silent delete") fs.unlinkSync(file);
    if (scenario === "silent edit") fs.writeFileSync(file, "external edit");
    if (scenario === "watch failure") watcher.emit("error", new Error("watch lost"));
    if (scenario === "unknown path") watcher.emit("change", "rename", "unknown.txt");
    await queue.drain("project");
    const [cp] = store.list(session);
    assert.equal(cp.complete, scenario === "late notification" || scenario === "late delete notification", cp.degrade_reason);
    if (cp.complete) assert.ok(cp.files["report.txt"]);
  });
}
