import assert from "node:assert/strict";
import { on } from "node:events";
import { test } from "node:test";
import mqttPacket from "mqtt-packet";
import { emqxFrames, isEmqxHello } from "../web/emqx-frames.js";
import { emqxSocket } from "../web/emqx.js";
import { channel, ephemeral, encode64 } from "../web/protocol.js";

function endpoint(t, role, publish) {
  const packets = [], messages = [], closed = [];
  const frames = emqxFrames(role, {
    publish: publish ?? ((packet, done) => { packets.push(packet); done(); }),
    message: (data) => messages.push(data),
    close: (code) => closed.push(code),
  });
  t.after(() => frames.destroy());
  return { frames, packets, messages, closed };
}

test("QoS 1 duplicates and reordering preserve message boundaries and final revocation", (t) => {
  const host = endpoint(t, "host"), app = endpoint(t, "app");
  const data = new Uint8Array(150000);
  data.set([1, 2, 3], 65535);
  host.frames.send("hello");
  host.frames.send(data.buffer);
  host.frames.close(4003);
  assert.equal(host.packets.length, 5);
  assert.ok(isEmqxHello(host.packets[0]));
  assert.ok(!isEmqxHello(host.packets[1]));
  for (const i of [1, 1, 0, 0, 4, 3]) app.frames.receive(host.packets[i]);
  assert.deepEqual(app.messages, ["hello"]);
  assert.deepEqual(app.closed, []);
  for (const i of [2, 2, 4]) app.frames.receive(host.packets[i]);
  assert.deepEqual(app.messages, ["hello", data.buffer]);
  assert.deepEqual(app.closed, [4003]);
  assert.deepEqual(host.closed, [4003]);
});

test("both directions enforce WebSocket message limits before allocating or publishing", (t) => {
  for (const [role, peer, size] of [["app", "host", 768 * 1024], ["host", "app", 32 * 1024 * 1024]]) {
    const receiver = endpoint(t, peer);
    const sender = endpoint(t, role, (packet, done) => {
      assert.ok(packet.length + 128 < 96 * 1024);
      receiver.frames.receive(packet);
      done();
    });
    const data = new Uint8Array(size);
    data[size - 1] = 1;
    sender.frames.send(data);
    assert.equal(receiver.messages[0].byteLength, size);
    assert.equal(new Uint8Array(receiver.messages[0]).at(-1), 1);
    assert.equal(sender.frames.bufferedAmount, 0);
    sender.frames.send(new Uint8Array(size + 1));
    assert.deepEqual(sender.closed, [1006]);
    assert.equal(receiver.messages.length, 1);

    const forged = new Uint8Array(10 + 65536);
    forged.set([1, 2]);
    new DataView(forged.buffer).setUint32(6, size + 1);
    receiver.frames.receive(forged);
    assert.deepEqual(receiver.closed, [1006]);
  }
});

test("corrupt continuations, excessive reordering and missing chunks fail closed", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sender = endpoint(t, "app");
  sender.frames.send(new Uint8Array(90000));
  const [first, last] = sender.packets;
  const changed = last.slice(), truncated = last.slice(0, -1);
  changed[1] = 1;
  new DataView(truncated.buffer).setUint32(6, truncated.length - 10);
  for (const bad of [last.slice(1), changed, truncated]) {
    const host = endpoint(t, "host");
    host.frames.receive(first);
    host.frames.receive(bad);
    assert.deepEqual(host.closed, [1006]);
    assert.deepEqual(host.messages, []);
  }
  const far = last.slice(), host = endpoint(t, "host");
  new DataView(far.buffer).setUint32(2, 1000);
  host.frames.receive(far);
  assert.deepEqual(host.closed, [1006]);
  for (const packet of [first, last]) {
    const half = endpoint(t, "host");
    half.frames.receive(packet);
    t.mock.timers.tick(10000);
    half.frames.receive(packet);
    t.mock.timers.tick(6000);
    assert.deepEqual(half.closed, [1006]);
    assert.deepEqual(half.messages, []);
  }
});

test("bounded publish window, ACK deadline and explicit teardown release pending work", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const waiting = [];
  const app = endpoint(t, "app", (_, done) => waiting.push(done));
  app.frames.send(new Uint8Array(768 * 1024));
  assert.equal(waiting.length, 8);
  waiting.shift()();
  assert.equal(waiting.length, 8);
  assert.equal(app.frames.bufferedAmount, 704 * 1024);
  app.frames.close();
  t.mock.timers.tick(16000);
  for (const done of waiting) done();
  assert.deepEqual(app.closed, [1006]);
  assert.equal(app.frames.bufferedAmount, 0);
  const stopped = endpoint(t, "host", () => {});
  stopped.frames.send("hello");
  stopped.frames.destroy();
  t.mock.timers.tick(16000);
  assert.deepEqual(stopped.closed, []);
  const failed = endpoint(t, "host", (_, done) => done(Error("publish failed")));
  failed.frames.send("hello");
  assert.deepEqual(failed.closed, [1006]);
  const full = endpoint(t, "host", () => {});
  full.frames.send(new Uint8Array(9 * 1024 * 1024));
  full.frames.send("excess");
  assert.deepEqual(full.closed, [1006]);
  assert.equal(full.frames.bufferedAmount, 0);
});

const config = {
  url: "wss://abc.emqxsl.cn:8084/mqtt", room: "1234567890abcdef", slot: "join",
  username: "ade_1234567890abcdef_join", password: "a".repeat(32),
};

// Exercise the shipped MQTT.js bundle over an in-memory wire. Only MQTT
// packets cross this boundary. No network, credentials or live broker needed.
async function broker(t) {
  const parser = mqttPacket.parser(), packets = on(parser, "packet");
  const previous = globalThis.WebSocket;
  let wire;
  globalThis.WebSocket = class extends EventTarget {
    readyState = 0;
    OPEN = 1;
    bufferedAmount = 0;
    constructor(url, protocols) {
      super();
      assert.equal(url, config.url);
      assert.deepEqual(protocols, ["mqtt"]);
      wire = this;
      queueMicrotask(() => {
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
      });
    }
    send(data) {
      parser.parse(Buffer.from(data));
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.dispatchEvent(new Event("close"));
    }
  };
  t.after(() => {
    globalThis.WebSocket = previous;
    wire?.close();
    packets.return();
  });
  async function read(command) {
    const { value: [packet] } = await packets.next();
    assert.equal(packet.cmd, command);
    return packet;
  }
  function send(packet) {
    const data = Uint8Array.from(mqttPacket.generate(packet)).buffer;
    wire.dispatchEvent(new MessageEvent("message", { data }));
  }
  const socket = emqxSocket(config);
  assert.equal(socket.readyState, 0);
  assert.throws(() => socket.send("early"));
  const connect = await read("connect");
  assert.equal(connect.clean, true);
  assert.equal(connect.username, config.username);
  assert.equal(connect.password.toString(), config.password);
  send({ cmd: "connack", returnCode: 0 });
  const sub = await read("subscribe");
  assert.equal(sub.subscriptions.length, 1);
  const [{ topic, qos }] = sub.subscriptions;
  assert.match(topic, /^ade\/1234567890abcdef\/join\/out\/[a-f0-9]{32}$/);
  assert.equal(qos, 1);
  assert.equal(socket.readyState, 0);
  const grant = (code) => send({ cmd: "suback", messageId: sub.messageId, granted: [code] });
  return { socket, send, read, grant, topic, wire };
}

test("phone waits for SUBACK, forwards only this channel's non-retained ciphertext and preserves close 4003",
  { timeout: 5000 }, async (t) => {
    const { socket, send, read, grant, topic } = await broker(t);
    const local = await ephemeral(), remote = await ephemeral();
    const secret = encode64(crypto.getRandomValues(new Uint8Array(32)));
    const app = await channel("app", local, remote.key, "test", secret);
    const host = await channel("host", remote, local.key, "test", secret);
    const messages = [], closed = Promise.withResolvers();
    socket.onclose = ({ code }) => closed.resolve(code);
    socket.onmessage = ({ data }) => messages.push(data);
    socket.onopen = () => socket.send(JSON.stringify({ v: 1, key: local.key }));
    grant(1);
    const hello = await read("publish");
    assert.equal(socket.readyState, 1);
    assert.equal(hello.topic, topic.replace("/out/", "/in/"));
    assert.equal(hello.retain, false);
    assert.equal(hello.qos, 1);
    assert.ok(isEmqxHello(hello.payload));
    send({ cmd: "puback", messageId: hello.messageId });
    const peer = endpoint(t, "host");
    peer.frames.receive(hello.payload);
    const auth = { type: "auth" };
    socket.send(await app.seal(auth));
    const encrypted = await read("publish");
    peer.frames.receive(encrypted.payload);
    assert.deepEqual(await host.open(peer.messages[1]), auth);
    send({ cmd: "puback", messageId: encrypted.messageId });
    const revoked = { type: "revoked", detail: "x".repeat(100000) };
    peer.frames.send(await host.seal(revoked));
    peer.frames.close(4003);
    const publish = { cmd: "publish", topic, qos: 1, payload: Buffer.from([0]) };
    send({ ...publish, messageId: 1, retain: true });
    send({ ...publish, messageId: 2, topic: topic + "other" });
    for (const [i, packet] of peer.packets.entries())
      send({ ...publish, messageId: 3 + i, payload: Buffer.from(packet) });
    assert.equal(await closed.promise, 4003);
    assert.equal(socket.readyState, 3);
    assert.equal(messages.length, 1);
    assert.deepEqual(await app.open(messages[0]), revoked);
  });

test("a refused subscription cannot open a socket or masquerade as device revocation",
  { timeout: 5000 }, async (t) => {
    const { socket, grant } = await broker(t);
    const events = [], closed = Promise.withResolvers();
    socket.onopen = () => events.push("open");
    socket.onerror = (event) => { events.push(event); socket.close(); };
    socket.onclose = ({ code }) => { events.push(code); closed.resolve(); };
    grant(128);
    await closed.promise;
    assert.deepEqual(events, [{ type: "error" }, 1006]);
  });

test("phone close flushes the pending request before ending its clean session", { timeout: 5000 }, async (t) => {
  const { socket, send, read, grant } = await broker(t);
  const closed = Promise.withResolvers();
  socket.onclose = ({ code }) => closed.resolve(code);
  socket.onopen = () => {
    socket.send(new Uint8Array(100000));
    socket.close();
  };
  grant(1);
  const host = endpoint(t, "host");
  for (let i = 0; i < 3; ++i) {
    const out = await read("publish");
    assert.equal(socket.readyState, 2);
    host.frames.receive(out.payload);
    send({ cmd: "puback", messageId: out.messageId });
  }
  assert.equal(await closed.promise, 1000);
  assert.equal(host.messages[0].byteLength, 100000);
  assert.deepEqual(host.closed, [1000]);
  assert.equal(socket.bufferedAmount, 0);
});

test("abrupt wire loss ends an attempt once and emits no broker details", { timeout: 5000 }, async (t) => {
  const { socket, grant, wire } = await broker(t);
  const events = [], closed = Promise.withResolvers();
  socket.onerror = (event) => events.push(event);
  socket.onclose = ({ code }) => { events.push(code); closed.resolve(); };
  socket.onopen = () => {
    socket.send("pending");
    wire.close();
  };
  grant(1);
  await closed.promise;
  assert.deepEqual(events, [{ type: "error" }, 1006]);
  assert.equal(socket.bufferedAmount, 0);
  assert.equal(socket.readyState, 3);
});
