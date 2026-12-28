import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import mqttPacket from "mqtt-packet";
import { MobileHost } from "../dist/phone/mobile.js";
import { account, generateConfig, importTables, phoneSlots } from "../dist/phone/emqx-config.js";
import mqtt from "../web/vendor/mqtt.js";
import { emqxSocket } from "../web/emqx.js";
import { MobileClient } from "../web/remote.js";
import { ephemeral } from "../web/protocol.js";

const hostname = "offline.cn-shanghai.emqxsl.cn";
const timeout = { timeout: 15000 };
async function until(condition) {
  for (let i = 0; i < 500; ++i) {
    if (condition()) return;
    await wait(10);
  }
  assert.fail("expected transport state not reached");
}

test("EMQX import tables grant only the two directional operations for each account", () => {
  for (const invalid of ["localhost", "emqxsl.cn", hostname + ".invalid", "x@" + hostname, hostname + "/mqtt"])
    assert.throws(() => generateConfig(invalid));
  const config = generateConfig(hostname);
  assert.match(config.room, /^[a-f0-9]{16}$/);
  assert.throws(() => account(config, "p24"));
  const { accounts, permissions } = importTables(config);
  const slots = ["host", "join", ...Array.from({ length: 24 }, (_, i) => "p" + String(i).padStart(2, "0"))];
  assert.deepEqual(phoneSlots, slots.slice(2));
  assert.equal(new Set(Object.values(config.passwords)).size, slots.length);
  const users = ["username,password"], rules = ["username,topic,action,access"];
  for (const slot of slots) {
    const name = "ade_" + config.room + "_" + slot;
    const prefix = "ade/" + config.room + "/" + (slot === "host" ? "+" : slot);
    assert.match(config.passwords[slot], /^[a-zA-Z0-9_-]{32}$/);
    users.push([name, config.passwords[slot]].join(","));
    rules.push(name + "," + prefix + "/in/+," + (slot === "host" ? "sub" : "pub") + ",allow");
    rules.push(name + "," + prefix + "/out/+," + (slot === "host" ? "pub" : "sub") + ",allow");
  }
  assert.deepEqual(accounts.trimEnd().split("\r\n"), users);
  assert.deepEqual(permissions.trimEnd().split("\r\n"), rules);
});

// Use the shipped MQTT.js client on both sides. Replace its network factory
// only in this test, before it can create a WSS connection. The host still
// bridges actual loopback WebSocket frames to the unmodified ADE listener.
function broker(t, config) {
  const clients = new Set(), hosts = [], publishes = [];
  let id = 0;
  class Wire extends EventTarget {
    OPEN = 1;
    readyState = 0;
    bufferedAmount = 0;
    parser = mqttPacket.parser();
    constructor(client) {
      super();
      this.client = client;
      this.parser.on("packet", (p) => this.receive(p));
      clients.add(this);
      queueMicrotask(() => {
        if (!clients.has(this)) return;
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
      });
    }
    send(bytes) { this.parser.parse(Buffer.from(bytes)); }
    close() {
      if (!clients.delete(this)) return;
      this.readyState = 3;
      this.dispatchEvent(new Event("close"));
    }
    reply(packet) {
      const data = Uint8Array.from(mqttPacket.generate(packet)).buffer;
      queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data })));
    }
    receive(packet) {
      const { cmd, messageId } = packet;
      if (cmd === "connect") {
        this.login = packet;
        this.reply({ cmd: "connack", returnCode: 0 });
      } else if (cmd === "subscribe") {
        this.subscription = packet.subscriptions;
        this.grant = (qos) => {
          if (qos === 1) this.filter = this.subscription[0].topic;
          this.reply({ cmd: "suback", messageId, granted: [qos] });
        };
        if (this.login.username === account(config, "host").username) hosts.push(this);
        else this.grant(1);
      } else if (cmd === "publish") {
        publishes.push(packet);
        const path = packet.topic.split("/");
        for (const peer of clients) {
          const parts = peer.filter?.split("/");
          if (parts?.length === path.length && parts.every((part, i) => part === "+" || part === path[i]))
            peer.reply({ cmd, topic: packet.topic, payload: packet.payload, qos: 1, messageId: ++id });
        }
        this.reply({ cmd: "puback", messageId });
      }
    }
  }
  const connect = mqtt.MqttClient.prototype.connect;
  t.mock.method(mqtt.MqttClient.prototype, "connect", function () {
    this.options.createWebsocket = () => new Wire(this);
    return connect.call(this);
  });
  return { hosts, publishes, clients };
}

function setup(t, exhausted = false) {
  const config = generateConfig(hostname), token = randomBytes(32).toString("base64url");
  const mock = broker(t, config);
  let registry = { devices: [] };
  if (exhausted) registry.emqx = { room: config.room, identities: phoneSlots.map(() => randomUUID()) };
  const store = {
    load: () => structuredClone(registry),
    save: (next) => { registry = structuredClone(next); },
  };
  const fallback = [], requests = [];
  function create() {
    const host = new MobileHost({
      port: 0, addresses: () => ["192.168.1.50"], store, emqx: config,
      relay: {
        origin: "https://fallback.invalid", token, hosted: true,
        start(_origin, _token, _port, _signal, update) { fallback.push(update); },
      },
      async dispatch(method, body, device) {
        requests.push({ method, body, device });
        return body;
      },
    });
    t.after(() => host.close());
    return host;
  }
  return { ...mock, create, config, token, store, fallback, requests };
}

function issue(host) {
  const { link, qr } = host.issue();
  assert.match(qr, /^data:image\/.+;base64,/);
  const raw = Buffer.from(link.split("#")[1], "base64url").toString();
  return { link, raw, invite: JSON.parse(raw) };
}

test("desktop waits for SUBACK, isolates relay failures and keeps host and device credentials out of QR and status",
  timeout, async (t) => {
    const { config, create, hosts, clients, fallback, token, store } = setup(t);
    const host = create();
    await host.start("lan");
    assert.equal(issue(host).invite.emqx, undefined);
    assert.equal(clients.size, 0);
    await host.start("relay");
    await until(() => hosts.length === 1);
    const [wire] = hosts;
    assert.equal(wire.login.clean, true);
    assert.equal(wire.login.password.toString(), config.passwords.host);
    assert.equal(wire.client.options.reconnectPeriod, 0);
    assert.deepEqual(wire.subscription, [{ topic: "ade/" + config.room + "/+/in/+", qos: 1 }]);
    assert.equal(host.status().relayOnline, false);
    assert.throws(() => host.issue(), /中继尚未连接/);
    wire.grant(1);
    await until(() => host.status().relayOnline);
    const { invite, raw } = issue(host);
    assert.deepEqual(invite.emqx, account(config, "join"));
    assert.doesNotMatch(raw, /ws:\/\/|192\.168|127\.0\.0\.1/);
    assert.equal(invite.endpoints.length, 1);
    assert.ok(invite.endpoints[0].startsWith("wss://fallback.invalid/ade/"));
    fallback[0](true);
    wire.client.emit("error", Error("private broker error " + config.passwords.host));
    const status = host.status();
    assert.equal(status.relayOnline, true);
    assert.equal(status.error, undefined);
    assert.equal(status.relayRoutes.find((r) => r.emqx).online, false);
    assert.ok(issue(host).link);
    for (const [slot, password] of Object.entries(config.passwords)) {
      if (slot !== "join") assert.ok(!raw.includes(password));
      assert.ok(!JSON.stringify([status, store.load()]).includes(password));
    }
    assert.ok(!(raw + JSON.stringify(status)).includes(token));
    await host.close();
    await until(() => clients.size === 0);
    await host.resume();
    await until(() => hosts.length === 2);
    hosts[1].grant(128);
    await until(() => host.status().error);
    assert.equal(host.status().relayOnline, false);
    fallback[1](true);
    assert.equal(host.status().relayOnline, true);
    assert.equal(host.status().error, undefined);
  });

async function phone(t, opening) {
  let saved;
  const forgotten = Promise.withResolvers();
  const client = new MobileClient({
    opening: () => JSON.stringify(opening),
    save(data) { saved = JSON.parse(data); return true; },
    forget: forgotten.resolve,
  }, () => {}, () => { throw Error("No direct or hosted routes in this test"); });
  t.after(() => client.stop());
  await client.start();
  assert.equal(client.connection.emqx, true);
  return { client, saved, forgotten: forgotten.promise };
}

async function refused(t, credentials, id) {
  const pair = await ephemeral(), closed = Promise.withResolvers();
  const socket = emqxSocket(credentials);
  t.after(() => socket.close());
  socket.onopen = () => socket.send(JSON.stringify({ v: 1, id, key: pair.key }));
  socket.onmessage = () => closed.reject(Error("wrong account received an ADE challenge"));
  socket.onclose = ({ code }) => closed.resolve(code);
  assert.equal(await closed.promise, 4003);
}

test("pairing through the domestic bridge carries encrypted RPCs and never reassigns a revoked slot after restart",
  timeout, async (t) => {
    const { create, config, store, hosts, publishes, requests } = setup(t);
    let host = create();
    await host.start();
    await until(() => hosts.length === 1);
    hosts[0].grant(1);
    await until(() => host.status().relayOnline);
    const { invite, link } = issue(host);
    const first = await phone(t, { invite: link });
    const grant = first.saved;
    assert.deepEqual(grant.emqx, account(config, "p00"));
    assert.notEqual(grant.secret, invite.secret);
    const exposed = JSON.stringify(host.status()) + issue(host).raw;
    for (const secret of [grant.secret, grant.emqx.password, invite.secret, config.passwords.host])
      assert.ok(!exposed.includes(secret));
    const body = { text: "private phone payload " + "a".repeat(120000) };
    assert.deepEqual(await first.client.rpc("overview", body), body);
    assert.deepEqual(requests, [{ method: "overview", body, device: grant.id }]);
    const payloads = Buffer.concat(publishes.map((p) => p.payload));
    for (const secret of [invite.secret, grant.secret, "private phone payload", ...Object.values(config.passwords)])
      assert.ok(!payloads.includes(secret));
    assert.ok(publishes.every((p) => p.qos === 1 && !p.retain));
    first.client.stop();
    const reconnected = await phone(t, { host: grant });
    assert.deepEqual(reconnected.saved.emqx, grant.emqx);
    await refused(t, invite.emqx, grant.id);
    await refused(t, account(config, "p01"), grant.id);
    host.revoke(grant.id);
    assert.equal(await reconnected.forgotten, grant.id);
    assert.deepEqual(store.load().devices, []);
    assert.deepEqual(store.load().emqx, { room: config.room, identities: [grant.id] });
    await host.close();
    host = create();
    await host.resume();
    await until(() => hosts.length === 2);
    hosts[1].grant(1);
    await until(() => host.status().relayOnline);
    await refused(t, grant.emqx, grant.id);
    const second = await phone(t, { invite: issue(host).link });
    assert.deepEqual(second.saved.emqx, account(config, "p01"));
    assert.deepEqual(store.load().emqx.identities, [grant.id, second.saved.id]);
    await refused(t, grant.emqx, second.saved.id);
    assert.equal(host.status().devices[0].online, true);
  });

test("exhausted domestic slots require another working route without recycling old accounts", timeout, async (t) => {
  const { create, hosts, fallback } = setup(t, true);
  const host = create();
  await host.start();
  await until(() => hosts.length === 1);
  hosts[0].grant(1);
  await until(() => host.status().relayOnline);
  assert.throws(() => host.issue(), /账号已用完/);
  fallback[0](true);
  assert.equal(issue(host).invite.emqx, undefined);
});
