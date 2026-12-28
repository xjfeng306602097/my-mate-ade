import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { createCore } from "../dist/core.js";

test("R01 controlled clock: exact 2 slots, exclusive lease across hosts, restart dedup, sleep misfire, in-flight overlap, manual pause & gates", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-r01-ctrl-")));
  const data = join(base, "data");
  const root = join(base, "proj");
  mkdirSync(root, { recursive: true });

  let now = Date.parse("2026-12-14T10:00:00.000Z");
  const clock = () => now;
  const active = [];
  let calls = 0;

  const makeMock = () => (turn) => {
    calls++;
    const { promise, resolve } = Promise.withResolvers();
    const tid = randomUUID();
    turn.onEvent({ kind: "thread", text: tid });
    const rec = {
      turn,
      finish: (text = "done") => resolve({ threadId: tid, text, inputTokens: 2, outputTokens: 2 }),
    };
    active.push(rec);
    return promise;
  };

  let coreA = createCore(
    data,
    makeMock(),
    async () => [{ id: "codex", available: true, status: "signed_in" }],
    async () => ({ models: [], source: "none" }),
    undefined,
    undefined,
    { triggerScheduler: false, clock }
  );
  let coreB;
  t.after(() => {
    coreA?.stop();
    coreB?.stop();
    for (const r of active) try { r.finish("cleanup"); } catch {}
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  await coreA.scan();
  const ws = coreA.workspaces.add(root).id;
  const rpcA = (m, b = {}) => coreA.dispatch(m, b, { clientId: "desktop" });

  // Create 10s schedule trigger (skip on misfire) + 10s schedule trigger (run_once on misfire)
  const tSkip = (await rpcA("trigger.create", {
    kind: "schedule", name: "slot-skip", workspace_id: ws, prompt: "check-skip", interval_seconds: 10, misfire_policy: "skip",
  })).trigger;
  assert.equal(tSkip.direction, "inbound");
  assert.equal(tSkip.next_run_at, "2026-12-14T10:00:10.000Z");

  // Before due: 0 executions
  now = Date.parse("2026-12-14T10:00:09.000Z");
  assert.equal((await coreA.runDueTriggers(now)).length, 0);
  assert.equal(calls, 0);

  // Slot #1 due at 10:00:10 -> executes autonomously (no manual fire)
  now = Date.parse("2026-12-14T10:00:10.000Z");
  const r1 = await coreA.runDueTriggers(now);
  assert.equal(r1.length, 1);
  assert.equal(r1[0].triggered, true);
  assert.equal(r1[0].run.source, "scheduler");
  assert.equal(r1[0].run.delivery_id, `slot:${tSkip.id}:${Date.parse("2026-12-14T10:00:10.000Z")}`);
  assert.equal(calls, 1);

  // While slot #1 session is STILL running, slot #2 at 10:00:20 is gated to prevent overlap!
  now = Date.parse("2026-12-14T10:00:20.000Z");
  const rOverlap = await coreA.runDueTriggers(now);
  assert.equal(rOverlap.length, 1);
  assert.equal(rOverlap[0].triggered, false);
  assert.equal(rOverlap[0].run.status, "gated");
  assert.match(rOverlap[0].run.reason, /仍在运行/);
  assert.equal(calls, 1);

  // Complete slot #1 session so slot #3 at 10:00:30 executes cleanly
  active[0].finish("slot-1-ok");
  await wait(30);

  // Second host on SAME dataDir cannot steal active lease and double-fire!
  coreB = createCore(
    data,
    makeMock(),
    async () => [{ id: "codex", available: true, status: "signed_in" }],
    async () => ({ models: [], source: "none" }),
    undefined,
    undefined,
    { triggerScheduler: false, clock }
  );
  await coreB.scan();
  now = Date.parse("2026-12-14T10:00:30.000Z");
  const rB = await coreB.runDueTriggers(now);
  assert.equal(rB.length, 0, "second host must not steal live scheduler lease");
  assert.equal(calls, 1);

  // Owner host coreA runs slot #3 cleanly
  const r3 = await coreA.runDueTriggers(now);
  assert.equal(r3.length, 1);
  assert.equal(r3[0].triggered, true);
  assert.equal(calls, 2);
  active[1].finish("slot-3-ok");
  await wait(30);

  // Host sleep: jump ahead 55s (missed multiple slots) -> skip policy records misfire_skipped
  now = Date.parse("2026-12-14T10:01:25.000Z");
  const rSleep = await coreA.runDueTriggers(now);
  assert.equal(rSleep.length, 1);
  assert.equal(rSleep[0].triggered, false);
  assert.equal(rSleep[0].run.status, "misfire_skipped");
  assert.equal(calls, 2);

  // Verify run_once misfire policy coalesces missed slots into ONE run
  const tRunOnce = (await rpcA("trigger.create", {
    kind: "schedule", name: "slot-run-once", workspace_id: ws, prompt: "check-once", interval_seconds: 10, misfire_policy: "run_once",
  })).trigger;
  now = Date.parse("2026-12-14T10:02:05.000Z");
  const rCoalesced = await coreA.runDueTriggers(now);
  const runOnceRes = rCoalesced.find(x => x.trigger_id === tRunOnce.id);
  assert.equal(runOnceRes?.triggered, true);
  assert.equal(calls, 3);
  active[2].finish("once-ok");
  await wait(30);

  // Disable trigger -> never runs on future due slots
  await rpcA("trigger.toggle", { id: tRunOnce.id, enabled: false });
  now = Date.parse("2026-12-14T10:02:20.000Z");
  const afterDisable = await coreA.runDueTriggers(now);
  assert.ok(!afterDisable.some(x => x.trigger_id === tRunOnce.id));

  // Manual pause gate: heartbeat bound to manually paused team is gated!
  const teamSess = await rpcA("session.create", {
    request_id: randomUUID(), provider: "codex", workspace_id: ws, prompt: "pause test",
    team: { orchestration: "dag", agents: [{ provider: "codex" }], writer: { provider: "codex" }, reviewer: { provider: "codex" }, auto: false, reviewPolicy: "auto" },
  });
  const sid = teamSess.session.session_id;
  await wait(30);
  active.at(-1).finish(JSON.stringify({
    criteria: [{ id: "c1", title: "done" }],
    nodes: [{ id: "n1", name: "N1", kind: "inspect", agent: "codex", depends_on: [], instruction: "inspect" }],
  }));
  await wait(40);
  const sPlanned = (await rpcA("session.get", { id: sid })).session;
  await rpcA("session.command", { id: sid, action: "team", operation: "dispatch", revision: sPlanned.revision, request_id: randomUUID() });
  await wait(30);
  const sRunning = (await rpcA("session.get", { id: sid })).session;
  await rpcA("session.command", { id: sid, action: "team", operation: "pause", revision: sRunning.revision, request_id: randomUUID() });
  await wait(30);

  const hb = (await rpcA("trigger.create", {
    kind: "heartbeat", name: "hb-paused", session_id: sid, interval_seconds: 10, prompt: "continue",
  })).trigger;
  const gatedPause = await rpcA("trigger.fire", { id: hb.id, delivery_id: "hb-pause-1", now_ms: now });
  assert.equal(gatedPause.triggered, false);
  assert.equal(gatedPause.run.status, "gated");
  assert.match(gatedPause.run.reason, /手动暂停|正在运行/);

  // Restart host cleanly: coreA stops (releases lease), coreB reloads and does NOT re-execute claimed slots!
  coreA.stop();
  coreA = undefined;
  coreB.stop();
  coreB = createCore(
    data,
    makeMock(),
    async () => [{ id: "codex", available: true, status: "signed_in" }],
    async () => ({ models: [], source: "none" }),
    undefined,
    undefined,
    { triggerScheduler: false, clock }
  );
  await coreB.scan();
  // Calling same slot delivery_id directly returns duplicate
  const dupAfterRestart = await coreB.dispatch("trigger.fire", {
    id: tSkip.id,
    delivery_id: `slot:${tSkip.id}:${Date.parse("2026-12-14T10:00:10.000Z")}`,
    now_ms: now,
  }, { clientId: "desktop" });
  assert.equal(dupAfterRestart.triggered, false);
  assert.equal(dupAfterRestart.run.status, "duplicate");
});

test("R01 real-clock scheduler fires due 10s trigger automatically without manual trigger.fire", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-r01-real-")));
  let calls = 0;
  const core = createCore(
    base,
    async (turn) => {
      calls++;
      const tid = randomUUID();
      turn.onEvent({ kind: "thread", text: tid });
      return { threadId: tid, text: "real-clock-ok", inputTokens: 1, outputTokens: 1 };
    },
    async () => [{ id: "codex", available: true, status: "signed_in" }],
    async () => ({ models: [], source: "none" }),
    undefined,
    undefined,
    { triggerScheduler: true, triggerPollMs: 250 }
  );
  t.after(() => {
    core.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });
  await core.scan();
  const { trigger } = await core.dispatch("trigger.create", {
    kind: "schedule", name: "real-clock-probe", prompt: "ping", interval_seconds: 10,
  }, { clientId: "desktop" });

  // Wait up to 12s for real timer to fire autonomously (NO trigger.fire call!)
  const deadline = Date.now() + 12_500;
  while (calls < 1 && Date.now() < deadline) await wait(200);
  const listed = (await core.dispatch("trigger.list", {}, { clientId: "desktop" })).items.find(x => x.id === trigger.id);
  assert.equal(calls, 1, "background scheduler must execute due trigger autonomously");
  assert.equal(listed.runs.length, 1);
  assert.equal(listed.runs[0].status, "triggered");
  assert.equal(listed.runs[0].source, "scheduler");
});

test("R05 Phase 1: registering an unpaired host never claims online=true even if caller forges online:true, and persists across restart", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-r05-honest-")));
  let core = createCore(
    base,
    async () => ({ threadId: randomUUID(), text: "ok", inputTokens: 1, outputTokens: 1 }),
    async () => [{ id: "codex", available: true, status: "signed_in" }],
    async () => ({ models: [], source: "none" }),
    undefined,
    undefined,
    { triggerScheduler: false }
  );
  t.after(() => {
    core?.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  const reg = await core.dispatch("host.register", {
    id: "forged-online-host",
    name: "伪造在线主机",
    online: true,
    routes: ["relay"],
  }, { clientId: "desktop" });
  assert.equal(reg.host.online, false);
  assert.equal(reg.host.authenticated, false);
  assert.equal(reg.host.connection_state, "unpaired");
  assert.equal(core.hosts.canAccess("forged-online-host"), false);

  const list = (await core.dispatch("host.list", {}, { clientId: "desktop" })).hosts;
  const local = list.find(h => h.id === "local");
  const remote = list.find(h => h.id === "forged-online-host");
  assert.equal(local.online, true);
  assert.equal(local.connection_state, "local");
  assert.equal(remote.online, false);
  assert.equal(remote.connection_state, "unpaired");

  // Revoke and restart -> stays revoked and cannot be re-registered without explicit re-pairing
  await core.dispatch("host.revoke", { id: "forged-online-host" }, { clientId: "desktop" });
  core.stop();
  core = createCore(base, undefined, undefined, undefined, undefined, undefined, { triggerScheduler: false });
  const listAfter = (await core.dispatch("host.list", {}, { clientId: "desktop" })).hosts;
  assert.ok(!listAfter.some(h => h.id === "forged-online-host"));
  await assert.rejects(
    core.dispatch("host.register", { id: "forged-online-host", name: "绕过撤销" }, { clientId: "desktop" }),
    { status: 403 }
  );
});
