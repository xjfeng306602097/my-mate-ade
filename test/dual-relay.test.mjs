import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { MobileHost } from "../dist/phone/mobile.js";
import { targetOf } from "../web/remote.js";

const secret = () => randomBytes(32).toString("base64url");
const route = ({ origin, token }) =>
  "wss://" + new URL(origin).host + "/ade/" + createHash("sha256").update(token).digest("hex") + "/connect";

// Only the loopback ADE listener is real. Both outbound transports are injected
// before construction, and all desktop and phone credentials are disposable.
function setup(t) {
  const phone = { id: randomUUID(), name: "Test phone", secret: secret(), pairedAt: new Date().toISOString() };
  let registry = { devices: [phone] };
  const store = {
    load: () => structuredClone(registry),
    save: (next) => { registry = structuredClone(next); },
  };
  const attempts = [];
  function config(name, port) {
    return {
      origin: "https://" + name + ".invalid:" + port,
      token: secret(),
      hosted: true,
      proxy: "http://" + name + "-proxy.invalid:8080",
      start(origin, token, localPort, signal, update, hosted, proxy) {
        attempts.push({ name, origin, token, localPort, signal, update, hosted, proxy });
      },
    };
  }
  const primary = config("primary", 8443);
  const backup = config("backup", 9443);
  const create = (backups = [backup]) => {
    const host = new MobileHost({
      port: 0,
      addresses: () => ["192.168.23.45"],
      store,
      relay: { ...primary, backups },
      dispatch: async () => assert.fail("unexpected RPC"),
    });
    t.after(() => host.close());
    return host;
  };
  return { create, attempts, store, phone, primary, backup };
}

function checkInvite(host, configs, store, phone) {
  const { link } = host.issue();
  const raw = Buffer.from(link.split("#")[1], "base64url").toString("utf8");
  const expected = configs.map(route);
  assert.deepEqual(JSON.parse(raw).endpoints, expected);
  assert.deepEqual(targetOf({ invite: link }).endpoints, expected);
  assert.doesNotMatch(raw, /ws:\/\/|127\.0\.0\.1|192\.168\.23\.45/);
  const visible = raw + JSON.stringify(host.status());
  assert.ok(!visible.includes(phone.secret));
  for (const { token, proxy } of configs) {
    assert.ok(!visible.includes(token) && !visible.includes(proxy));
    assert.ok(!JSON.stringify(store.load()).includes(token));
  }
}

test("both hosted transports receive only their own origin, proxy and credential and target one loopback listener", async (t) => {
  const { create, attempts, primary, backup, store, phone } = setup(t);
  const host = create();
  await host.start("relay", "https://untrusted.invalid");
  assert.equal(attempts.length, 2);
  const configs = [primary, backup];
  const port = Number(new URL(host.status().endpoints.find((url) => url.startsWith("ws://127.0.0.1:"))).port);
  assert.ok(port > 0);
  assert.notEqual(primary.token, backup.token);
  for (const [n, attempt] of attempts.entries()) {
    assert.equal(attempt.name, n === 0 ? "primary" : "backup");
    assert.equal(attempt.origin, configs[n].origin);
    assert.equal(attempt.token, configs[n].token);
    assert.equal(attempt.proxy, configs[n].proxy);
    assert.equal(attempt.localPort, port);
    assert.equal(attempt.hosted, true);
    assert.equal(attempt.signal.aborted, false);
  }
  const state = (first, second) => {
    const status = host.status();
    assert.equal(status.enabled, true);
    assert.equal(status.relayOnline, first || second);
    assert.deepEqual(status.relayRoutes, [
      { host: new URL(primary.origin).host, online: first },
      { host: new URL(backup.origin).host, online: second },
    ]);
    assert.deepEqual(store.load().devices, [phone]);
    assert.deepEqual(status.devices.map((device) => device.id), [phone.id]);
    if (first || second) {
      assert.equal(status.error, undefined);
      checkInvite(host, configs, store, phone);
    } else assert.throws(() => host.issue(), /中继尚未连接/);
  };
  const [main, spare] = attempts;
  state(false, false);
  spare.update(true);
  state(false, true);
  main.update(true);
  state(true, true);
  spare.update(false, "secondary disconnected");
  state(true, false);
  main.update(false, "primary disconnected");
  state(false, false);
  assert.ok(host.status().error);
  spare.update(true);
  state(false, true);
  main.update(true);
  state(true, true);
  assert.equal(attempts.length, 2);
});

test("closing, resuming and explicitly stopping retire both callbacks without losing phone grants", async (t) => {
  const { create, attempts, store, phone, primary, backup } = setup(t);
  const host = create();
  await host.start();
  const [oldMain, oldBackup] = attempts;
  oldMain.update(true);
  await host.close();
  assert.ok(oldMain.signal.aborted && oldBackup.signal.aborted);
  assert.equal(host.status().enabled, false);
  await host.resume();
  assert.equal(attempts.length, 4);
  const [, , main, spare] = attempts;
  oldMain.update(true);
  oldBackup.update(true);
  assert.equal(host.status().relayOnline, false);
  assert.throws(() => host.issue(), /中继尚未连接/);
  spare.update(true);
  oldBackup.update(false, "stale");
  assert.equal(host.status().relayOnline, true);
  checkInvite(host, [primary, backup], store, phone);
  await host.stop();
  assert.ok(main.signal.aborted && spare.signal.aborted);
  main.update(true);
  spare.update(false, "stale");
  await host.resume();
  assert.equal(host.status().enabled, false);
  assert.equal(host.status().error, undefined);
  assert.equal(attempts.length, 4);
  assert.deepEqual(store.load().devices, [phone]);
});

test("unsafe, duplicate or credential-reusing backups never receive a registration attempt", async (t) => {
  const { create, primary, backup, attempts, store, phone } = setup(t);
  const host = create([
    { ...backup, origin: "http://backup.invalid" },
    { ...backup, origin: primary.origin + "/" },
    { ...backup, token: primary.token },
    { ...backup, token: "invalid" },
    { ...backup, hosted: false },
  ]);
  await host.start();
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].origin, primary.origin);
  attempts[0].update(true);
  checkInvite(host, [primary], store, phone);
});

test("a failed dual-relay upgrade rolls back both connections and leaves the LAN listener intact", async (t) => {
  const { create, store, attempts, phone } = setup(t);
  const host = create();
  await host.start("lan");
  const before = host.status();
  store.save = () => { throw Error("unavailable"); };
  await assert.rejects(host.start("relay"), /安全保存/);
  assert.equal(attempts.length, 2);
  for (const attempt of attempts) {
    assert.equal(attempt.signal.aborted, true);
    attempt.update(true);
  }
  assert.deepEqual(host.status(), before);
  assert.deepEqual(store.load().devices, [phone]);
});
