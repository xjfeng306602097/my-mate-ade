import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { WebSocket } from "ws";
import { ProtectedDevices } from "../dist/phone/devices.js";
import {
  hostedService,
  resolveHostedOrigins,
  resolveHostedRelays,
} from "../dist/phone/hosted.js";
import { MobileHost } from "../dist/phone/mobile.js";
import {
  relayIdentity,
  serveMultiTenantRelay,
  startRelay,
} from "../dist/phone/relay.js";
import { MobileClient } from "../web/remote.js";
import {
  configureHostedRelayStore,
  readHostedRelayStatus,
} from "../scripts/ade-cli.mjs";

const token43 = () => randomBytes(32).toString("base64url");
const appOrigin = "http://127.0.0.1";

async function until(predicate, limitMs = 8000) {
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await wait(20);
  }
  assert.fail("expected condition not reached within timeout");
}

function upgradeStatus(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers, handshakeTimeout: 2000 });
    ws.once("open", () => {
      ws.terminate();
      resolve(101);
    });
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      resolve(res.statusCode);
    });
    ws.once("error", (err) => {
      if (!/Unexpected server response/i.test(String(err?.message || ""))) reject(err);
    });
  });
}

test("multi-tenant WSS relay enforces allowlist, Bearer sha256 auth, origin, rate limit, and healthz", async (t) => {
  const hostA = token43();
  const hostAId = relayIdentity(hostA);
  const hostB = token43();
  const hostBId = relayIdentity(hostB);
  const stop = new AbortController();
  const server = serveMultiTenantRelay(0, stop.signal, {
    publicRegistration: false,
    allowedHosts: [hostAId],
  });
  t.after(() => stop.abort());
  await once(server, "listening");
  const { port } = server.address();
  const httpBase = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}`;

  const healthRes = await fetch(`${httpBase}/healthz`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.mode, "multi-tenant");
  assert.equal(health.public_registration, false);
  assert.ok(!JSON.stringify(health).includes(hostAId));
  assert.equal((await fetch(`${httpBase}/ade/${hostAId}/connect`)).status, 404);

  // Disallowed host rejected with 403
  assert.equal(await upgradeStatus(`${wsBase}/ade/${hostBId}/host`, { Authorization: `Bearer ${hostB}` }), 403);
  // Missing or mismatched token rejected with 401
  assert.equal(await upgradeStatus(`${wsBase}/ade/${hostAId}/host`), 401);
  assert.equal(await upgradeStatus(`${wsBase}/ade/${hostAId}/host`, { Authorization: `Bearer ${hostB}` }), 401);
  // Phone connect before host ready -> 503; disallowed Origin -> 403
  assert.equal(await upgradeStatus(`${wsBase}/ade/${hostAId}/connect`, { Origin: "https://bad.invalid" }), 403);
  assert.equal(await upgradeStatus(`${wsBase}/ade/${hostAId}/connect`, { Origin: appOrigin }), 503);
  // Query string rejected -> 404
  assert.equal(await upgradeStatus(`${wsBase}/ade/${hostAId}/host?x=1`, { Authorization: `Bearer ${hostA}` }), 404);

  // Connect Host A control socket
  const control = new WebSocket(`${wsBase}/ade/${hostAId}/host`, {
    headers: { Authorization: `Bearer ${hostA}` },
  });
  t.after(() => control.terminate());
  const readyMsg = once(control, "message");
  await once(control, "open");
  assert.equal((await readyMsg)[0].toString(), "ready");
  // Duplicate host control -> 409
  assert.equal(await upgradeStatus(`${wsBase}/ade/${hostAId}/host`, { Authorization: `Bearer ${hostA}` }), 409);

  // Public registration + per-IP rate limiting (with trustProxy)
  const stopPub = new AbortController();
  const pubServer = serveMultiTenantRelay(0, stopPub.signal, {
    publicRegistration: true,
    rateLimitPerMinute: 2,
    trustProxy: true,
  });
  t.after(() => stopPub.abort());
  await once(pubServer, "listening");
  const pubWs = `ws://127.0.0.1:${pubServer.address().port}`;
  assert.equal(await upgradeStatus(`${pubWs}/ade/${hostBId}/connect`, { Origin: appOrigin, "X-Real-IP": "198.51.100.10" }), 503);
  assert.equal(await upgradeStatus(`${pubWs}/ade/${hostBId}/connect`, { Origin: appOrigin, "X-Real-IP": "198.51.100.10" }), 503);
  // 3rd attempt from same IP within window -> 429
  assert.equal(await upgradeStatus(`${pubWs}/ade/${hostBId}/connect`, { Origin: appOrigin, "X-Real-IP": "198.51.100.10" }), 429);
  // Different IP is unaffected -> 503
  assert.equal(await upgradeStatus(`${pubWs}/ade/${hostBId}/connect`, { Origin: appOrigin, "X-Real-IP": "198.51.100.11" }), 503);
});

test("multi-tenant WSS relay isolates multiple desktops concurrently with full E2EE MobileHost + MobileClient pairing", { timeout: 15000 }, async (t) => {
  const stop = new AbortController();
  const server = serveMultiTenantRelay(0, stop.signal, { publicRegistration: true });
  t.after(() => stop.abort());
  await once(server, "listening");
  const { port } = server.address();
  const httpBase = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}`;

  async function bootDesktop(label) {
    const token = token43();
    const hostId = relayIdentity(token);
    let registry = { devices: [] };
    const states = [];
    const host = new MobileHost({
      port: 0,
      addresses: () => [],
      store: {
        load: () => structuredClone(registry),
        save: (next) => { registry = structuredClone(next); },
      },
      relay: {
        origin: `https://${label}.example.com`,
        token,
        hosted: true,
        start: (_origin, auth, localPort, signal, onState, hosted) => {
          startRelay(httpBase, auth, localPort, signal, (online, problem) => {
            states.push(online);
            onState(online, problem);
          }, hosted);
        },
      },
      dispatch: async (method, body) => ({ host: label, method, echo: body.echo }),
    });
    t.after(() => host.close());
    await host.start("relay");
    await until(() => states.at(-1) === true);
    return { host, hostId, token };
  }

  const desktopA = await bootDesktop("cn-desktop-a");
  const desktopB = await bootDesktop("cn-desktop-b");
  assert.notEqual(desktopA.hostId, desktopB.hostId);

  async function pairPhone(desktop, expectedDomain) {
    const invite = desktop.host.issue().link;
    let saved;
    const modes = [];
    const client = new MobileClient(
      {
        opening: () => JSON.stringify({ invite }),
        save: (data) => { saved = JSON.parse(data); return true; },
        forget: () => { saved = null; },
      },
      (mode) => modes.push(mode),
      (url) => {
        const parsed = new URL(url);
        assert.equal(parsed.host, expectedDomain);
        return new WebSocket(wsBase + parsed.pathname, { origin: appOrigin });
      }
    );
    t.after(() => client.stop());
    await client.start();
    assert.ok(saved?.id);
    return { client, id: saved.id, modes };
  }

  const phoneA = await pairPhone(desktopA, "cn-desktop-a.example.com");
  const phoneB = await pairPhone(desktopB, "cn-desktop-b.example.com");

  const [resA, resB] = await Promise.all([
    phoneA.client.rpc("overview", { echo: "alpha" }),
    phoneB.client.rpc("overview", { echo: "beta" }),
  ]);
  assert.deepEqual(resA, { host: "cn-desktop-a", method: "overview", echo: "alpha" });
  assert.deepEqual(resB, { host: "cn-desktop-b", method: "overview", echo: "beta" });

  // Revoking phoneA on desktopA must not disturb phoneB on desktopB
  desktopA.host.revoke(phoneA.id);
  await until(() => phoneA.modes.at(-1) === "expired");
  assert.deepEqual(await phoneB.client.rpc("overview", { echo: "still-alive" }), {
    host: "cn-desktop-b",
    method: "overview",
    echo: "still-alive",
  });
});

test("hosted.ts, MobileHost, and ade-cli support primary + up to 4 backup relay routes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ade-multi-backup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const missingLocal = join(dir, "no-local.json");
  const codec = {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(text).reverse(),
    decryptString: (data) => data.reverse().toString(),
  };
  const devices = new ProtectedDevices(dir, codec);

  // CLI multi-backup configuration
  const saved = configureHostedRelayStore(dir, "https://cn-relay.example.com", [
    "https://cf-1.example.workers.dev",
    "https://cf-2.example.workers.dev",
    "https://hk-relay.example.com",
    "https://sg-relay.example.com",
    "https://ignored-6th.example.com",
  ]);
  assert.equal(saved.origin, "https://cn-relay.example.com");
  assert.equal(saved.backup, "https://cf-1.example.workers.dev");
  assert.deepEqual(saved.backups, [
    "https://cf-1.example.workers.dev",
    "https://cf-2.example.workers.dev",
    "https://hk-relay.example.com",
    "https://sg-relay.example.com",
  ]);

  const cliStatus = readHostedRelayStatus(dir, { env: {}, localFile: missingLocal });
  assert.equal(cliStatus.source, "store_config");
  assert.deepEqual(cliStatus.backups, saved.backups);

  const relays = resolveHostedRelays({ env: {}, localFile: missingLocal, storeDir: dir });
  assert.equal(relays.origin, "https://cn-relay.example.com");
  assert.deepEqual(relays.backups, saved.backups);

  // Env var MY_MATE_ADE_HOSTED_BACKUPS overrides store
  const fromEnv = resolveHostedOrigins({
    env: {
      MY_MATE_ADE_HOSTED_ORIGIN: "https://cn-main.example.com",
      MY_MATE_ADE_HOSTED_BACKUPS: "https://b1.example.com, https://b2.example.com, https://cn-main.example.com",
    },
    localFile: missingLocal,
    storeDir: dir,
  });
  assert.deepEqual(fromEnv, {
    origin: "https://cn-main.example.com",
    backup: "https://b1.example.com",
    backups: ["https://b1.example.com", "https://b2.example.com"],
  });

  // hostedService derives distinct credentials per route (pass resolved origins so operator hosted-relay.local.json does not shadow the temp store)
  const svc = hostedService(devices, async () => "DIRECT", relays.origin, relays.backups);
  assert.equal(svc.origin, "https://cn-relay.example.com");
  assert.equal(svc.backups.length, 4);
  const allTokens = [svc.token, ...svc.backups.map((b) => b.token)];
  assert.equal(new Set(allTokens).size, 5);

  // MobileHost starts primary + all 4 backups (5 routes total)
  const attempts = [];
  const makeRelay = (origin, token) => ({
    origin,
    token,
    hosted: true,
    start: (url, auth, _port, signal, update) => {
      attempts.push({ url, auth, signal, update });
    },
  });
  const host = new MobileHost({
    port: 0,
    addresses: () => ["192.168.10.2"],
    store: { load: () => ({ devices: [] }), save() {} },
    relay: {
      ...makeRelay(svc.origin, svc.token),
      backups: [
        ...svc.backups.map((b) => makeRelay(b.origin, b.token)),
        // Duplicate origin & 5th backup must be ignored
        makeRelay(svc.backups[0].origin, token43()),
        makeRelay("https://extra-over-cap.example.com", token43()),
      ],
    },
    dispatch: async () => null,
  });
  t.after(() => host.close());
  await host.start("relay");
  assert.equal(attempts.length, 5);
  assert.equal(host.status().relayOnline, false);
  // Bring only the 4th route online -> overall relay is online and invite includes all 5 wss:// endpoints
  attempts[3].update(true);
  assert.equal(host.status().relayOnline, true);
  assert.equal(host.status().relayRoutes.length, 5);
  const invitePayload = JSON.parse(Buffer.from(host.issue().link.split("#")[1], "base64url").toString("utf8"));
  assert.equal(invitePayload.endpoints.length, 5);
  assert.ok(invitePayload.endpoints.every((ep) => ep.startsWith("wss://") && ep.endsWith("/connect")));
  assert.equal(new URL(invitePayload.endpoints[0]).host, "cn-relay.example.com");
});
