import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { createCore } from "../dist/core.js";
import { PhoneHost } from "../dist/phone/index.js";
import { monitorTasks, encodeCopy, readCopy } from "../web/mobile-continuity.js";
import { canExecuteAlertAction } from "../web/attention.js";

test("R05 real two-host integration: independent dirs, same-named project, real pairing, real remote send/cancel, host A shutdown isolation & revocation across alternate routes", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-r05-two-hosts-")));
  const dirA = join(base, "host-a-data");
  const dirB = join(base, "host-b-data");
  const dirClient = join(base, "client-data");
  // Same folder basename "orders-app" on BOTH Host A and Host B!
  const projA = join(base, "machine-a", "orders-app");
  const projB = join(base, "machine-b", "orders-app");
  mkdirSync(projA, { recursive: true });
  mkdirSync(projB, { recursive: true });
  writeFileSync(join(projA, "host.txt"), "A\n");
  writeFileSync(join(projB, "host.txt"), "B\n");

  const executedOnA = [];
  const executedOnB = [];
  const pendingOnA = [];

  const coreA = createCore(
    dirA,
    (turn) => {
      executedOnA.push(turn.prompt);
      const tid = randomUUID();
      turn.onEvent({ kind: "thread", text: tid });
      const { promise, resolve, reject } = Promise.withResolvers();
      turn.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      if (turn.prompt.includes("WAIT-CANCEL")) {
        pendingOnA.push({ resolve, tid });
        return promise;
      }
      resolve({ threadId: tid, text: "EXEC-BY-HOST-A:" + turn.prompt, inputTokens: 2, outputTokens: 2 });
      return promise;
    },
    async () => [{ id: "codex", available: true, status: "signed_in" }],
    async () => ({ models: [], source: "none" }),
    undefined, undefined, { triggerScheduler: false }
  );

  const coreB = createCore(
    dirB,
    async (turn) => {
      executedOnB.push(turn.prompt);
      const tid = randomUUID();
      turn.onEvent({ kind: "thread", text: tid });
      return { threadId: tid, text: "EXEC-BY-HOST-B:" + turn.prompt, inputTokens: 2, outputTokens: 2 };
    },
    async () => [{ id: "codex", available: true, status: "signed_in" }],
    async () => ({ models: [], source: "none" }),
    undefined, undefined, { triggerScheduler: false }
  );

  const clientCore = createCore(
    dirClient,
    async () => ({ threadId: randomUUID(), text: "local", inputTokens: 1, outputTokens: 1 }),
    async () => [{ id: "codex", available: true, status: "signed_in" }],
    async () => ({ models: [], source: "none" }),
    undefined, undefined, { triggerScheduler: false }
  );

  const phoneA = new PhoneHost({ port: 0, assets: join(process.cwd(), "web"), dispatch: (m, b) => coreA.dispatch(m, b, { clientId: "mobile:peer-a" }) });
  const phoneAAlt = new PhoneHost({ port: 0, assets: join(process.cwd(), "web"), dispatch: (m, b) => coreA.dispatch(m, b, { clientId: "mobile:peer-a-alt" }) });
  const phoneB = new PhoneHost({ port: 0, assets: join(process.cwd(), "web"), dispatch: (m, b) => coreB.dispatch(m, b, { clientId: "mobile:peer-b" }) });

  t.after(async () => {
    await phoneA.stop().catch(() => {});
    await phoneAAlt.stop().catch(() => {});
    await phoneB.stop().catch(() => {});
    coreA.stop();
    coreB.stop();
    clientCore.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  await Promise.all([coreA.scan(), coreB.scan(), clientCore.scan()]);
  const wsA = coreA.workspaces.add(projA).id;
  const wsB = coreB.workspaces.add(projB).id;

  const startedA = await phoneA.start("");
  const startedAAlt = await phoneAAlt.start("");
  const startedB = await phoneB.start("");
  const rpc = (m, b = {}) => clientCore.dispatch(m, b, { clientId: "desktop" });

  // 1. Unpaired host cannot come online or dispatch
  const unp = await rpc("host.register", { id: "host-a", name: "主机 A", origin: startedA.origin, online: true });
  assert.equal(unp.host.online, false);
  assert.equal(unp.host.connection_state, "unpaired");
  await assert.rejects(rpc("host.dispatch", { host_id: "host-a", method: "overview" }), { status: 403 });

  // 2. Real authenticated pairing to Host A & Host B (wrong pairing code rejected!)
  await assert.rejects(
    rpc("host.connect", { id: "host-a", name: "主机 A", origin: startedA.origin, code: "WRONG-CODE" }),
    { status: 403 }
  );
  const connA = await rpc("host.connect", {
    id: "host-a", name: "主机 A", origin: startedA.origin, code: phoneA.issue().code, routes: [startedAAlt.origin],
  });
  const connB = await rpc("host.connect", {
    id: "host-b", name: "主机 B", origin: startedB.origin, code: phoneB.issue().code,
  });
  assert.equal(connA.host.online, true);
  assert.equal(connB.host.online, true);

  // Same-named projects cleanly disambiguated by host
  const listed = (await rpc("host.list")).hosts;
  const ha = listed.find(h => h.id === "host-a");
  const hb = listed.find(h => h.id === "host-b");
  assert.equal(ha.workspaces[0].display_name, "主机 A · orders-app");
  assert.equal(hb.workspaces[0].display_name, "主机 B · orders-app");

  // 3. Real remote dispatch: send task to Host A and Host B -> verify EACH runs on its own real backend!
  const sA = await rpc("host.dispatch", {
    host_id: "host-a", method: "session.create",
    body: { request_id: randomUUID(), provider: "codex", workspace_id: wsA, prompt: "TASK-FOR-A" },
  });
  const sB = await rpc("host.dispatch", {
    host_id: "host-b", method: "session.create",
    body: { request_id: randomUUID(), provider: "codex", workspace_id: wsB, prompt: "TASK-FOR-B" },
  });
  await wait(80);
  assert.ok(executedOnA.includes("TASK-FOR-A") && !executedOnA.includes("TASK-FOR-B"));
  assert.ok(executedOnB.includes("TASK-FOR-B") && !executedOnB.includes("TASK-FOR-A"));

  // Real remote cancel on Host A
  const sCancel = await rpc("host.dispatch", {
    host_id: "host-a", method: "session.create",
    body: { request_id: randomUUID(), provider: "codex", workspace_id: wsA, prompt: "WAIT-CANCEL-A" },
  });
  await wait(40);
  await rpc("host.dispatch", {
    host_id: "host-a", method: "session.command",
    body: { id: sCancel.session.session_id, action: "interrupt", revision: sCancel.session.revision, request_id: randomUUID() },
  });
  let afterCancel;
  for (let i = 0; i < 40; i++) {
    afterCancel = (await rpc("host.dispatch", { host_id: "host-a", method: "session.get", body: { id: sCancel.session.session_id } })).session;
    if (afterCancel.status === "interrupted") break;
    await wait(25);
  }
  assert.equal(afterCancel.status, "interrupted");

  // Isolated per-host drafts
  await rpc("host.draft", { host_id: "host-a", session_id: sA.session.session_id, text: "仅主机 A 草稿" });
  await rpc("host.draft", { host_id: "host-b", session_id: sB.session.session_id, text: "仅主机 B 草稿" });
  assert.equal((await rpc("host.draft", { host_id: "host-a", session_id: sB.session.session_id })).text, "");
  assert.equal((await rpc("host.draft", { host_id: "host-b", session_id: sB.session.session_id })).text, "仅主机 B 草稿");

  // 4. Shutdown Host A -> Host A transitions to offline, Host B unaffected!
  await phoneA.stop();
  const probeA = await rpc("host.probe", { id: "host-a" });
  const probeB = await rpc("host.probe", { id: "host-b" });
  assert.equal(probeA.online, false);
  assert.equal(probeA.host.connection_state, "offline");
  assert.equal(probeB.online, true);

  // Stale Host A dispatch fails with 503 while Host B still executes tasks!
  await assert.rejects(rpc("host.dispatch", { host_id: "host-a", method: "overview" }), { status: 503 });
  const sB2 = await rpc("host.dispatch", {
    host_id: "host-b", method: "session.create",
    body: { request_id: randomUUID(), provider: "codex", workspace_id: wsB, prompt: "TASK-B-WHILE-A-DOWN" },
  });
  await wait(60);
  assert.ok(executedOnB.includes("TASK-B-WHILE-A-DOWN"));
  assert.ok(sB2.session.session_id);

  // 5. Revoke Host A -> CANNOT reconnect even via alternate route (phoneAAlt with a fresh valid code)!
  await rpc("host.revoke", { id: "host-a" });
  await assert.rejects(
    rpc("host.connect", { id: "host-a", name: "主机 A", origin: startedAAlt.origin, code: phoneAAlt.issue().code }),
    { status: 403 }
  );
  // Host B draft & access still intact!
  assert.equal((await rpc("host.draft", { host_id: "host-b", session_id: sB.session.session_id })).text, "仅主机 B 草稿");
});

test("R10 mobile continuity: offline review backfill emits exactly ONE deduplicated alert, preserves drafts & blocks stale approvals", () => {
  const sid = "ade_" + "a".repeat(64);
  const alerts = [];
  const pendingReviews = [];
  const bridge = {
    taskAlert: (id, kind, eventKey) => alerts.push({ id, kind, eventKey }),
    pendingReviewAt: (count, target) => pendingReviews.push({ count, target }),
  };
  const client = { connection: { id: 1 }, lastSeen: Date.now(), wake() {} };
  const monitor = monitorTasks(client, bridge, () => ({ reviewAlerts: true, attention: true, finished: true }), true);

  // Initial state before going offline: task running
  monitor.observe({
    sessions: [{ session_id: sid, revision: 3, status: "running", team_phase: "implementing", archived: false }],
    workflows: [],
    permissions: [],
  }, true, false);
  assert.equal(alerts.length, 0);

  // Save offline draft while disconnected
  const now = Date.now();
  const encoded = encodeCopy({
    records: new Map(),
    drafts: new Map([[sid, { id: sid, value: "手机离线期间编写的审核反馈草稿", at: now }]]),
  });
  const restored = readCopy(encoded);
  assert.equal(restored.drafts.get(sid)?.value, "手机离线期间编写的审核反馈草稿");

  // Reconnect after host entered awaiting_review while phone was offline -> reconcile runs TWICE (flaky network)!
  const reviewBoard = {
    sessions: [{ session_id: sid, revision: 4, status: "idle", team_phase: "awaiting_review", archived: false }],
    workflows: [],
    permissions: [],
  };
  monitor.reconcile(reviewBoard);
  monitor.reconcile(reviewBoard);

  // Exactly ONE review alert fired, pointing to exact session ID!
  assert.equal(alerts.length, 1, "reconcile must emit exactly ONE alert without duplicates");
  assert.equal(alerts[0].id, sid);
  assert.equal(alerts[0].kind, "review");
  assert.equal(pendingReviews.at(-1).count, 1);
  assert.equal(pendingReviews.at(-1).target, sid);

  // Stale notification from revision 4 cannot approve once task moved to revision 5!
  assert.equal(
    canExecuteAlertAction({ host_id: "local", session_id: sid, revision: 4, round: 1 }, { host_id: "local", session_id: sid, revision: 5, round: 1 }),
    false
  );
  assert.equal(
    canExecuteAlertAction({ host_id: "local", session_id: sid, revision: 5, round: 1 }, { host_id: "local", session_id: sid, revision: 5, round: 1 }),
    true
  );
});
