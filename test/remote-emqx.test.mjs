import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { channel, ephemeral } from "../web/protocol.js";
import { MobileClient, targetOf } from "../web/remote.js";

const relay = "wss://relay.invalid/ade/" + "a".repeat(64) + "/connect";
const local = "ws://127.0.0.1:6386/ade/connect";
const broker = "wss://test-1.cn-shanghai.emqxsl.cn:8084/mqtt";
const room = "0123456789abcdef";
const config = (slot) => ({
  url: broker, room, slot, username: "ade_" + room + "_" + slot, password: randomBytes(24).toString("base64url"),
});
const host = (slot, endpoints = [relay]) => ({
  id: randomUUID(), name: "test", secret: randomBytes(32).toString("base64url"), endpoints,
  ...(slot ? { emqx: config(slot) } : {}),
});
const invitation = (data) => ({
  invite: "mymate://pair#" + Buffer.from(JSON.stringify({ v: 1, ...data })).toString("base64url"),
});

test("phone binds broker credentials to their endpoint, room and role without disabling other routes", () => {
  const join = host("join"), grant = host("p00");
  assert.deepEqual(targetOf(invitation(join)), join);
  assert.deepEqual(targetOf({ host: grant }), grant);
  assert.equal(targetOf({ host: join }).emqx, undefined);
  assert.equal(targetOf(invitation(grant)).emqx, undefined);
  assert.throws(() => targetOf({ host: { ...grant, endpoints: [broker] } }));
  const extra = { ...grant.emqx, servers: [{ host: "other.invalid" }], clientId: "other" };
  assert.deepEqual(targetOf({ host: { ...grant, emqx: extra } }), grant);
  const com = { ...grant.emqx, url: broker.replace(".cn:", ".com:") };
  assert.deepEqual(targetOf({ host: { ...grant, emqx: com } }).emqx, com);
  for (const invalid of [
    config("p24"), config("p0"), config("host"), { username: grant.emqx.username + "x" },
    { room: room.toUpperCase() }, { room: [room] }, { slot: ["p00"] }, { password: [grant.emqx.password] },
    { password: "a".repeat(31) }, { password: "+".repeat(32) }, { password: grant.emqx.password + "=" },
    ...[
      broker + "?", broker + "#x", broker + "/..", broker.replace("wss:", "ws:"), broker.replace("8084", "443"),
      broker.replace("test-1", "user@host"), broker.replace("test-1", "-host"), broker.replace("test-1", "t".repeat(64)),
      broker.replace(".cn:", ".cn.example.org:"), "wss://emqxsl.cn:8084/mqtt", "wss://127.0.0.1:8084/mqtt",
    ].map(url => ({ url })),
  ]) {
    const clean = targetOf({ host: { ...grant, emqx: { ...grant.emqx, ...invalid } } });
    assert.equal(clean.emqx, undefined);
    assert.deepEqual(clean.endpoints, [relay]);
  }
});

async function until(predicate) {
  for (let i = 0; i < 300; i++) {
    if (predicate()) return;
    await wait(10);
  }
  assert.fail("expected phone state not reached");
}

// Run the actual end-to-end crypto without contacting a broker. Hold back
// individual challenges to make the winner of a pairing race deterministic.
function phone(t, invite, grant) {
  const states = [], saves = [], forgotten = [], auth = [], dials = [], mqtt = [], pings = [];
  const client = new MobileClient({
    opening: () => JSON.stringify(invitation(invite)),
    save: value => { saves.push(JSON.parse(value)); return true; },
    forget: id => forgotten.push(id),
  }, (...state) => states.push(state),
  url => { dials.push(url); return peer(); },
  async () => ({ emqxSocket: config => { mqtt.push(config); return peer(); } }));
  t.after(() => client.stop());
  function peer(hold) {
    let cipher, identity;
    const receive = data => {
      if (socket.readyState === 1) socket.onmessage({ data });
    };
    const socket = {
      readyState: 0,
      close(code = 1000) {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.onclose({ code });
      },
      async push(message) { receive(await cipher.seal(message)); },
      async send(data) {
        if (!cipher) {
          const hello = JSON.parse(data), pair = await ephemeral();
          identity = hello.id === invite.id ? invite : grant;
          assert.equal(hello.id, identity.id);
          cipher = await channel("host", pair, hello.key, identity.id, identity.secret);
          receive(JSON.stringify({ v: 1, key: pair.key }));
          await hold;
          return this.push({ type: "challenge" });
        }
        const message = await cipher.open(data);
        if (message.type === "ping") {
          pings.push(identity.id);
          return this.push({ type: "pong" });
        }
        assert.deepEqual(message, { type: "auth" });
        auth.push(identity.id);
        return this.push({ type: "ready", host: grant });
      },
    };
    queueMicrotask(() => {
      if (socket.readyState !== 0) return;
      socket.readyState = 1;
      socket.onopen();
    });
    return socket;
  }
  return { client, states, saves, forgotten, auth, dials, mqtt, pings, peer };
}

test("domestic pairing authenticates once, rotates to hosted WSS and resumes with device credentials", { timeout: 12000 }, async t => {
  const invite = host("join"), grant = host("p23", [relay, local]);
  const { client, states, saves, forgotten, auth, dials, mqtt, peer } = phone(t, invite, grant);
  const slow = Promise.withResolvers();
  client.create = url => { dials.push(url); return peer(slow.promise); };
  await client.start();
  slow.resolve();
  assert.deepEqual(dials, [relay]);
  assert.deepEqual(mqtt, [invite.emqx]);
  assert.deepEqual(saves, [grant]);
  assert.deepEqual(auth, [invite.id]);
  assert.equal(states.at(-1)[2], "国内中继");
  assert.equal(client.connection.emqx, true);
  assert.equal(client.connection.line, 0);
  // A transport close is never sufficient to discard a device grant.
  client.connection.socket.close(4003);
  await until(() => states.at(-1)[0] === "unverified");
  assert.deepEqual(forgotten, []);
  client.retryNow();
  await until(() => client.connection);
  assert.equal(states.at(-1)[2], "跨网");
  assert.equal(client.connection.hasEmqx, true);
  assert.deepEqual(dials, [relay, relay]);
  client.connection.socket.close();
  await until(() => !client.connection);
  client.retryNow();
  await until(() => client.connection);
  assert.equal(states.at(-1)[2], "国内中继");
  assert.deepEqual(mqtt, [invite.emqx, grant.emqx]);
  assert.deepEqual(auth, [invite.id, grant.id, grant.id]);
  assert.deepEqual(saves, [grant, grant, grant]);
  const socket = client.connection.socket;
  await socket.push({ type: "revoked" });
  socket.close(4003);
  await until(() => client.stopped);
  assert.deepEqual(forgotten, [grant.id]);
  assert.equal(states.at(-1)[0], "expired");
  for (const config of mqtt)
    for (const secret of [config.url, config.username, config.password, config.room])
      assert.ok(!JSON.stringify(states).includes(secret));
});

test("a busy domestic stream still sends an encrypted heartbeat every 18 seconds", { timeout: 8000 }, async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const invite = host("join"), grant = host("p01");
  const { client, pings } = phone(t, invite, grant);
  client.create = () => { throw Error("other route offline"); };
  let events = 0;
  client.subscribe(() => events++, () => {});
  await client.start();
  for (let i = 1; i <= 5; i++) {
    await client.connection.socket.push({ type: "event", event: { sequence: i } });
    await until(() => events === i);
    t.mock.timers.tick(18000);
    await until(() => pings.length === i && !client.probe);
  }
  assert.deepEqual(pings, Array(5).fill(invite.id));
});

test("only rejection by all configured relays expires an invitation", { timeout: 8000 }, async t => {
  const { client, states, saves, forgotten, peer } = phone(t, host("join"), host("p00"));
  const denied = () => {
    const socket = peer();
    queueMicrotask(() => socket.close(4003));
    return socket;
  };
  client.create = denied;
  client.loadEmqx = async () => ({ emqxSocket: denied });
  void client.start();
  await until(() => client.stopped);
  assert.equal(states.at(-1)[0], "expired");
  assert.deepEqual(saves, []);
  assert.deepEqual(forgotten, []);
});

test("a missing, failed or late MQTT adapter leaves other routes and legacy profiles usable", { timeout: 12000 }, async t => {
  for (const mode of ["missing", "failed", "late", "absent"]) {
    const url = mode === "failed" ? local : relay;
    const invite = host(mode === "absent" ? undefined : "join", [url]), grant = host(undefined, [url]);
    const { client, saves, auth, dials } = phone(t, invite, grant);
    let loads = 0, opened = 0;
    const late = Promise.withResolvers();
    client.loadEmqx = async () => {
      loads++;
      if (mode === "missing") throw Error("module unavailable");
      if (mode === "late") await late.promise;
      return { emqxSocket: () => { opened++; throw Error("broker unavailable"); } };
    };
    await client.start();
    late.resolve();
    client.retryNow();
    await until(() => client.connection);
    assert.equal(loads, mode === "absent" ? 0 : 1);
    assert.equal(opened, mode === "failed" ? 1 : 0);
    assert.deepEqual(dials, [url, url]);
    assert.deepEqual(auth, [invite.id, grant.id]);
    assert.deepEqual(saves, [grant, grant]);
    client.stop();
  }
});
