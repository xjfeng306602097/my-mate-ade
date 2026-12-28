import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createCore } from "../dist/core.js";
import { PhoneHost } from "../dist/phone/index.js";
import { SettingsDatabase } from "../dist/settings-database.js";
import { createApprovalDedup, monitorTasks } from "../web/mobile-continuity.js";

globalThis.window ??= {};
const { hostsSheetMarkup } = await import("../web/sheets.js");

async function waitFor(fn, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function startRealHost(baseDir, label, opts = {}) {
  const storeDir = join(baseDir, `${label}-store`);
  const projectDir = join(baseDir, `${label}-proj`);
  mkdirSync(storeDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, "README.md"), `# ${label}\n`, "utf8");

  const db = new SettingsDatabase(storeDir);
  let permissionRespondedCount = 0;
  let lastPermissionAllowed = null;
  const core = createCore(
    storeDir,
    async (turn) => {
      if (turn.prompt === "NEED_PERM" && turn.askPermission) {
        const ok = await turn.askPermission({ kind: "execute", title: "运行构建脚本" }, turn.signal);
        lastPermissionAllowed = ok;
        return { threadId: randomUUID(), text: `${label}: perm=${ok}`, inputTokens: 4, outputTokens: 4 };
      }
      if (turn.nodeId === "r1-task-step1") {
        return { threadId: randomUUID(), text: `${label}: step1 ready for review`, inputTokens: 8, outputTokens: 6 };
      }
      if (turn.responseFormat === "json") {
        return {
          threadId: randomUUID(),
          text: JSON.stringify({ summary: "ok", checks: [{ id: "c1", status: "passed", evidence: "verified" }] }),
          inputTokens: 5,
          outputTokens: 5,
        };
      }
      return { threadId: randomUUID(), text: `${label}: reply`, inputTokens: 4, outputTokens: 4 };
    },
    async () => [{ id: "codex", available: true }, { id: "claude", available: true }, { id: "antigravity", available: true }],
    async () => ({ models: [], source: "none" }),
    undefined,
    db,
    { triggerScheduler: false }
  );
  await core.scan();
  const ws = core.workspaces.add(projectDir);

  const startPhone = async () => {
    const phone = new PhoneHost({
      assets: join(process.cwd(), "web"),
      port: 0,
      allowSameHostOrigin: true,
      dispatch: async (method, body, deviceId) => {
        if (method === "permission.respond") permissionRespondedCount++;
        return core.dispatch(method, body, {
          clientId: `mobile:${deviceId}`,
          confirmTeamTest: async () => true,
          checkRead: () => {},
          canElevate: () => true,
        });
      },
    });
    const status = await phone.start("");
    const issued = phone.issue();
    return { phone, origin: status.origin, code: issued.code };
  };

  let endpoint = await startPhone();
  return {
    label,
    ws,
    core,
    db,
    getEndpoint: () => endpoint,
    getPermissionRespondCount: () => permissionRespondedCount,
    getLastPermissionAllowed: () => lastPermissionAllowed,
    async disconnectNetwork() {
      await endpoint.phone.stop();
    },
    async reconnectOnSameOrAlternateRoute(keepPhone) {
      // Simulate host restarting / binding on an alternate route while keeping same authenticated session when requested,
      // or starting a fresh PhoneHost instance on a new port.
      endpoint = await startPhone();
      return endpoint;
    },
    async stop() {
      await endpoint.phone.stop().catch(() => {});
      core.stop();
      db.close();
    },
  };
}

test("P2 Paseo cross-host continuity: two real hosts + phone/hub disconnect, reconnect/failover, switch, and approval deduplication", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "ade-p2-cross-host-"));
  const hubDir = join(base, "hub-store");
  mkdirSync(hubDir, { recursive: true });

  const hostA = await startRealHost(base, "host-a");
  const hostB = await startRealHost(base, "host-b");
  const hubDb = new SettingsDatabase(hubDir);
  const hubCore = createCore(
    hubDir,
    async () => ({ threadId: randomUUID(), text: "local", inputTokens: 1, outputTokens: 1 }),
    async () => [{ id: "codex", available: true }],
    async () => ({ models: [], source: "none" }),
    undefined,
    hubDb,
    { triggerScheduler: false }
  );
  await hubCore.scan();

  let hubClosed = false;
  let hubCore2 = null;
  let hubDb2 = null;
  const closeHub1 = () => {
    if (hubClosed) return;
    hubClosed = true;
    hubCore.stop();
    hubDb.close();
  };

  t.after(async () => {
    try {
      closeHub1();
      if (hubCore2) hubCore2.stop();
      if (hubDb2) hubDb2.close();
    } finally {
      await hostA.stop().catch(() => {});
      await hostB.stop().catch(() => {});
      rmSync(base, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  const desktop = { clientId: "desktop", confirmTeamTest: async () => true };

  // 1. Seed real awaiting_review DAG task on Host A and a live pending permission on Host B
  const teamA = await hostA.core.dispatch(
    "session.create",
    {
      request_id: randomUUID(),
      provider: "codex",
      workspace_id: hostA.ws.id,
      prompt: "Host A review task",
      team: {
        orchestration: "dag",
        agents: [{ provider: "codex" }, { provider: "claude" }],
        writer: { provider: "codex" },
        reviewer: { provider: "claude" },
        auto: false,
        test: false,
        reviewPolicy: "key",
        blueprintMode: "strict",
        blueprint: {
          id: "host-a-review",
          name: "Host A Review",
          nodes: [
            { id: "step1", title: "Step 1", kind: "inspect", provider: "codex", depends_on: [], review_after: true, instruction: "inspect" },
          ],
          criteria: [{ id: "c1", title: "ok" }],
        },
      },
    },
    desktop
  );
  const sidA = teamA.session.session_id;
  const gateA = await waitFor(async () => {
    const s = (await hostA.core.dispatch("session.get", { id: sidA }, desktop)).session;
    return s.team?.phase === "awaiting_review" && s.team?.reviewId === "r1-task-step1" ? s : null;
  }, "Host A awaiting_review");

  // Pending permission request triggered by a live antigravity turn on Host B
  const sessB = await hostB.core.dispatch(
    "session.create",
    { request_id: randomUUID(), provider: "antigravity", workspace_id: hostB.ws.id, prompt: "NEED_PERM" },
    desktop
  );
  const sidB = sessB.session.session_id;
  const permIdB = await waitFor(async () => {
    const ov = await hostB.core.dispatch("overview", {}, desktop);
    return ov.permissions?.find((p) => p.owner_id === sidB)?.id;
  }, "Host B pending permission");

  // 2. Pair BOTH Host A and Host B into hub (simulating multi-host controller / mobile hub)
  const connA = await hubCore.dispatch(
    "host.connect",
    { id: "host-a", name: "办公室主机 A", origin: hostA.getEndpoint().origin, code: hostA.getEndpoint().code },
    desktop
  );
  assert.equal(connA.host.online, true);
  assert.ok(connA.sessions.some((s) => s.session_id === sidA));

  const connB = await hubCore.dispatch(
    "host.connect",
    { id: "host-b", name: "家里主机 B", origin: hostB.getEndpoint().origin, code: hostB.getEndpoint().code },
    desktop
  );
  assert.equal(connB.host.online, true);
  assert.ok(connB.sessions.some((s) => s.session_id === sidB));

  // Save isolated drafts per host
  await hubCore.dispatch("host.draft", { host_id: "host-a", session_id: sidA, text: "草稿-主机A" }, desktop);
  await hubCore.dispatch("host.draft", { host_id: "host-b", session_id: sidB, text: "草稿-主机B" }, desktop);

  // 3. Switch between Host A <-> Host B cleanly
  const swA = await hubCore.dispatch("host.switch", { id: "host-a" }, desktop);
  assert.equal(swA.active_host_id, "host-a");
  assert.equal(swA.pending_approvals, 1, "Host A has 1 pending awaiting_review");

  const swB = await hubCore.dispatch("host.switch", { id: "host-b" }, desktop);
  assert.equal(swB.active_host_id, "host-b");
  assert.equal(swB.pending_approvals, 1, "Host B has 1 pending permission");
  assert.equal((await hubCore.dispatch("host.draft", { host_id: "host-a", session_id: sidA }, desktop)).text, "草稿-主机A");
  assert.equal((await hubCore.dispatch("host.draft", { host_id: "host-b", session_id: sidB }, desktop)).text, "草稿-主机B");

  // 4. Simulate DISCONNECT of Host A while Host B stays online!
  // We keep Host A's original server stopped so Host A goes offline cleanly.
  const oldPortA = hostA.getEndpoint().origin;
  await hostA.disconnectNetwork();

  const probeOffA = await hubCore.dispatch("host.probe", { id: "host-a" }, desktop);
  assert.equal(probeOffA.online, false);
  assert.equal(probeOffA.host.connection_state, "offline");
  // Host B is completely unaffected!
  const probeStillOnB = await hubCore.dispatch("host.probe", { id: "host-b" }, desktop);
  assert.equal(probeStillOnB.online, true);
  // Draft on offline Host A is preserved!
  assert.equal((await hubCore.dispatch("host.draft", { host_id: "host-a", session_id: sidA }, desktop)).text, "草稿-主机A");

  // 5. Simulate RECONNECT of Host A (new route + re-establish connection / multi-route failover)
  // Start Host A on a new port; first demonstrate reconnect fails over cleanly when paired on the new route,
  // and also demonstrate multi-route failover from a dead primary route to a live secondary route!
  const newEpA = await hostA.reconnectOnSameOrAlternateRoute();
  // Pair directly with a dead primary + live route list to exercise real failover on reconnect
  const reconnectedA = await hubCore.dispatch(
    "host.connect",
    {
      id: "host-a",
      name: "办公室主机 A",
      origin: newEpA.origin,
      code: newEpA.code,
      routes: [oldPortA, newEpA.origin],
    },
    desktop
  );
  assert.equal(reconnectedA.host.online, true);
  // Now exercise host.reconnect with failover routes (dead oldPortA first, live newEpA.origin second)
  const recCheck = await hubCore.dispatch(
    "host.reconnect",
    { id: "host-a", routes: [oldPortA, newEpA.origin] },
    desktop
  );
  assert.equal(recCheck.online, true);
  assert.equal(recCheck.route, newEpA.origin);
  assert.equal((await hubCore.dispatch("host.draft", { host_id: "host-a", session_id: sidA }, desktop)).text, "草稿-主机A");

  // 6. Cross-Host Approval Deduplication:
  // 6A. Approve Host A's awaiting_review step once -> executes; replay after switch/reconnect -> DEDUPED!
  const approveA1 = await hubCore.dispatch(
    "host.approve",
    {
      host_id: "host-a",
      kind: "team_review",
      session_id: sidA,
      node_id: "r1-task-step1",
      operation: "approve_step",
      revision: gateA.revision,
      review_revision: gateA.team_review_revision ?? gateA.revision,
    },
    desktop
  );
  assert.equal(approveA1.ok, true);
  assert.equal(approveA1.duplicate, false);

  // Switch to Host B, then switch back to Host A, and replay the exact same approval (e.g. phone double-tap after reconnect)
  await hubCore.dispatch("host.switch", { id: "host-b" }, desktop);
  await hubCore.dispatch("host.switch", { id: "host-a" }, desktop);
  const approveA2 = await hubCore.dispatch(
    "host.approve",
    {
      host_id: "host-a",
      kind: "team_review",
      session_id: sidA,
      node_id: "r1-task-step1",
      operation: "approve_step",
      revision: gateA.revision,
      review_revision: gateA.team_review_revision ?? gateA.revision,
    },
    desktop
  );
  assert.equal(approveA2.ok, true);
  assert.equal(approveA2.duplicate, true, "Duplicate review approval across host switch must be deduplicated");
  assert.equal(approveA2.deduped, true);

  // Confirm Host A's DAG actually finished cleanly!
  await waitFor(async () => {
    const s = (await hostA.core.dispatch("session.get", { id: sidA }, desktop)).session;
    return s.team?.phase === "ready" ? s : null;
  }, "Host A DAG reached ready");

  // 6B. Approve Host B's permission concurrently (double tap) -> remote Host B receives ONLY ONE permission.respond!
  const [permRes1, permRes2] = await Promise.all([
    hubCore.dispatch("host.approve", { host_id: "host-b", kind: "permission", permission_id: permIdB, allow: true }, desktop),
    hubCore.dispatch("host.approve", { host_id: "host-b", kind: "permission", permission_id: permIdB, allow: true }, desktop),
  ]);
  assert.equal(permRes1.ok, true);
  assert.equal(permRes2.ok, true);
  assert.equal(permRes2.duplicate, true, "Concurrent duplicate permission approval must be deduplicated");
  await waitFor(() => hostB.getLastPermissionAllowed() === true, "Host B turn received permission approval");
  assert.equal(hostB.getPermissionRespondCount(), 1, "Remote Host B must only receive permission.respond ONCE");

  // 6C. Replay permission approval AFTER full Hub restart (persisted dedup receipts in hosts.json)
  const listed = await hubCore.dispatch("host.list", {}, desktop);
  assert.equal(listed.active_host_id, "host-a");
  closeHub1();

  hubDb2 = new SettingsDatabase(hubDir);
  hubCore2 = createCore(
    hubDir,
    async () => ({ threadId: randomUUID(), text: "local", inputTokens: 1, outputTokens: 1 }),
    async () => [{ id: "codex", available: true }],
    async () => ({ models: [], source: "none" }),
    undefined,
    hubDb2,
    { triggerScheduler: false }
  );
  await hubCore2.scan();
  const replayAfterRestart = await hubCore2.dispatch(
    "host.approve",
    { host_id: "host-b", kind: "permission", permission_id: permIdB, allow: true },
    desktop
  );
  assert.equal(replayAfterRestart.ok, true);
  assert.equal(replayAfterRestart.duplicate, true, "Approval dedup must persist across hub restart");
  assert.equal(hostB.getPermissionRespondCount(), 1);
});

test("P2 Paseo mobile continuity: host-scoped monitorTasks, approval dedup & Paseo Hosts sheet markup", () => {
  const alerts = [];
  const fakeClient = { connection: {}, host: { id: "host-a" }, lastSeen: Date.now(), wake: () => {} };
  const fakeBridge = {
    taskAlert: (id, kind, eventKey) => alerts.push({ id, kind, eventKey }),
  };
  const prefs = () => ({ reviewAlerts: true, attention: true, finished: true });
  const monitor = monitorTasks(fakeClient, fakeBridge, prefs, false);

  const sidA = "ade_" + "a".repeat(64);
  const sidB = "ade_" + "b".repeat(64);

  // Host A receives an approval alert
  monitor.observe({ sessions: [{ session_id: sidA, status: "running", revision: 3 }], workflows: [], permissions: [{ owner_id: sidA }] }, true, false, "host-a");
  assert.equal(alerts.length, 1);
  assert.ok(alerts[0].eventKey.startsWith("host-a:"));

  // Switch phone to Host B -> Host B gets its own approval alert
  monitor.switchHost("host-b");
  fakeClient.host.id = "host-b";
  monitor.reconcile({ sessions: [{ session_id: sidB, status: "running", revision: 5 }], workflows: [], permissions: [{ owner_id: sidB }] }, "host-b");
  assert.equal(alerts.length, 2);
  assert.ok(alerts[1].eventKey.startsWith("host-b:"));

  // Disconnect & reconnect back on Host A -> reconcile MUST NOT duplicate Host A's already-seen approval alert!
  monitor.switchHost("host-a");
  fakeClient.host.id = "host-a";
  monitor.reconcile({ sessions: [{ session_id: sidA, status: "running", revision: 3 }], workflows: [], permissions: [{ owner_id: sidA }] }, "host-a");
  assert.equal(alerts.length, 2, "Reconnecting back to Host A must not duplicate already-seen alert");

  // Client-side approval dedup across hosts
  const dedup = createApprovalDedup();
  assert.equal(dedup.claim("host-a", "perm:1").allowed, true);
  assert.equal(dedup.claim("host-a", "perm:1").duplicate, true);
  assert.equal(dedup.claim("host-b", "perm:1").allowed, true, "Same permission ID on different host stays isolated");
  dedup.settle("host-a", "perm:1", "allow");
  assert.equal(dedup.has("host-a", "perm:1"), true);
  assert.equal(dedup.has("host-b", "perm:1"), false);

  // Paseo Hosts bottom sheet renders active host, pending approval badge & native paired switchable host
  const html = hostsSheetMarkup({
    activeHostId: "host-a",
    hosts: [
      { id: "host-a", name: "办公室主机 A", online: true, active: true, pending_approvals: 2, active_route: "跨网中继" },
      { id: "host-b", name: "家里主机 B", online: false, paired_native: true, supports_remote: true },
    ],
  });
  assert.match(html, /2 待审/);
  assert.match(html, /data-ps-native="true"/);
  assert.match(html, /一键切换/);
});
