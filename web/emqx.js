// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import mqtt from "./vendor/mqtt.js";
import { emqxFrames } from "./emqx-frames.js";

// The pairing parser checks the broker allowlist and credentials. Use only
// this attempt's topics and never put credentials in URLs or error events.
export function emqxSocket({ url, username, password, room, slot }) {
  if (typeof url !== "string" || !/^wss:\/\/[a-z0-9.-]+:8084\/mqtt$/.test(url) ||
      typeof room !== "string" || !/^[a-f0-9]{16}$/.test(room) ||
      typeof slot !== "string" || !/^(?:join|p[01]\d|p2[0-3])$/.test(slot))
    throw Error("中继连接信息无效。");
  const channel = Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
    n.toString(16).padStart(2, "0")).join("");
  const base = "ade/" + room + "/" + slot;
  const input = base + "/in/" + channel, output = base + "/out/" + channel;
  const client = mqtt.connect(url, {
    username, password, clientId: "ade_" + channel,
    clean: true, reconnectPeriod: 0, resubscribe: false,
    forceNativeWebSocket: true, timerVariant: "native",
    keepalive: 20, connectTimeout: 12000, log: () => {},
  });
  let state = 0;
  const socket = {
    binaryType: "arraybuffer",
    get readyState() { return state; },
    get bufferedAmount() { return frames.bufferedAmount; },
    send(data) {
      if (state !== 1) throw Error("中继尚未连接。");
      frames.send(data);
    },
    close(code = 1000) {
      if (state >= 2) return;
      if (state === 0) return finish(1000);
      state = 2;
      frames.close(code);
    },
  };
  function finish(code) {
    if (state === 3) return;
    state = 3;
    frames.destroy();
    client.end(true);
    if (code === 1006) socket.onerror?.({ type: "error" });
    socket.onclose?.({ code });
  }
  const fail = () => finish(1006);
  const frames = emqxFrames("app", {
    publish: (packet, done) => client.publish(input, /** @type {any} */ (packet), { qos: 1, retain: false }, done),
    message: (data) => socket.onmessage?.({ data }),
    close: finish,
  });
  client.on("error", fail);
  client.once("close", fail);
  client.on("message", (topic, payload, packet) => {
    if (state === 1 && topic === output && !packet.retain && packet.qos === 1) frames.receive(payload);
  });
  client.once("connect", () => {
    if (state !== 0) return;
    client.subscribe(output, { qos: 1 }, (error, grants) => {
      if (state !== 0) return;
      if (error || grants?.[0]?.qos !== 1) return fail();
      state = 1;
      socket.onopen?.();
    });
  });
  return socket;
}
