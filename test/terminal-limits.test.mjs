import assert from "node:assert/strict";
import test from "node:test";
import { Terminals, terminalLimits } from "../dist/terminal.js";

const GiB = 1024 ** 3;

function fakePty() {
  let exit = () => {};
  return {
    write() {}, resize() {},
    kill() { exit({ exitCode: -1 }); },
    onData() { return { dispose() {} }; },
    onExit(fn) { exit = fn; return { dispose() {} }; },
  };
}

test("terminal limits keep 4/16 on small machines and grow with CPU and memory", () => {
  assert.deepEqual(terminalLimits({ cpus: 4, memoryBytes: 8 * GiB, override: "" }), { perWorkspace: 4, total: 16 });
  assert.deepEqual(terminalLimits({ cpus: 16, memoryBytes: 8 * GiB, override: "" }), { perWorkspace: 4, total: 16 });
  assert.deepEqual(terminalLimits({ cpus: 8, memoryBytes: 16 * GiB, override: "" }), { perWorkspace: 6, total: 24 });
  assert.deepEqual(terminalLimits({ cpus: 16, memoryBytes: 32 * GiB, override: "" }), { perWorkspace: 8, total: 32 });
});

test("MY_MATE_ADE_TERMINAL_TABS accepts 1-12 and ignores invalid values", () => {
  const small = { cpus: 2, memoryBytes: 4 * GiB };
  assert.deepEqual(terminalLimits({ ...small, override: "12" }), { perWorkspace: 12, total: 32 });
  assert.deepEqual(terminalLimits({ ...small, override: "2" }), { perWorkspace: 2, total: 16 });
  for (const bad of ["0", "13", "3.5", "-1", "many"])
    assert.equal(terminalLimits({ ...small, override: bad }).perWorkspace, 4, bad);
});

test("the per-project limit is enforced, reported by terminal.list and frees up when a tab exits", async () => {
  const ptys = [];
  const terminals = new Terminals(() => { const p = fakePty(); ptys.push(p); return p; }, { perWorkspace: 6 });
  assert.deepEqual(terminals.limits, { perWorkspace: 6, total: 24 });
  const root = process.cwd();
  const open = tab => terminals.request("terminal.open", { workspace_id: "ws", cols: 80, rows: 24, ...(tab ? { tab } : {}) }, () => root);
  await open("");
  for (let i = 2; i <= 6; i++) await open("t" + i);
  await assert.rejects(open("t7"), /最多同时运行 6 个终端标签/);
  const listed = await terminals.request("terminal.list", { workspace_id: "ws" }, () => root);
  assert.equal(listed.limit, 6);
  assert.equal(listed.tabs.length, 6);
  ptys[1].kill();
  await open("t7");
  terminals.stopAll();
});
