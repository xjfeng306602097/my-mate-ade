// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import { WebSocket } from "ws";
import type { MqttClient } from "mqtt";
import { emqxFrames, isEmqxHello } from "../../web/emqx-frames.js";
import { account, type EmqxConfig } from "./emqx-config.js";
import { relaySocketOptions } from "./relay.js";

// Only the local phone listener processes RPCs. A topic can neither pick a
// destination nor bypass the existing ephemeral handshake and grant checks.
export function startEmqx(
  config: EmqxConfig,
  port: number,
  signal: AbortSignal,
  onState: (connected: boolean, message?: string) => void,
  isAllowed: (slot: string, identity: string) => boolean
) {
  const { url, room, username, password } = account(config, "host");
  const prefix = "ade/" + room + "/";
  const match = /^(join|p[01]\d|p2[0-3])\/in\/([a-f0-9]{32})$/;
  const options = relaySocketOptions(url);
  const channels = new Map<string, ReturnType<typeof open>>();
  let backoff = 1000;
  let retry: NodeJS.Timeout | undefined;
  let cancel: (() => void) | undefined;
  if (signal.aborted) return;
  signal.addEventListener("abort", () => { clearTimeout(retry); cancel?.(); }, { once: true });

  function open(client: MqttClient, key: string, slot: string, id: string) {
    const output = prefix + slot + "/out/" + id;
    let local: WebSocket | undefined;
    let idle: NodeJS.Timeout | undefined;
    function dispose() {
      clearTimeout(idle);
      channels.delete(key);
      frames.destroy();
      local?.terminate();
    }
    const frames = emqxFrames("host", {
      publish(packet, done) {
        if (!client.connected || signal.aborted) return done(Error("offline"));
        // MQTT.js ships Node-only payload types. The bundled browser client
        // accepts Uint8Array directly and would try to clone a Node Buffer.
        client.publish(output, packet as Buffer, { qos: 1, retain: false }, done);
      },
      message(data) {
        clearTimeout(idle);
        idle = setTimeout(dispose, 75000);
        if (local) {
          if (typeof data === "string" || local.readyState !== WebSocket.OPEN ||
              local.bufferedAmount > 2 * 1024 * 1024) return dispose();
          local.send(data);
          return;
        }
        if (typeof data !== "string" || data.length > 800) return dispose();
        let identity: unknown;
        try { identity = JSON.parse(data)?.id; } catch { return dispose(); }
        if (typeof identity !== "string" || !isAllowed(slot, identity)) return frames.close(4003);
        const socket = local = new WebSocket("ws://127.0.0.1:" + port + "/ade/connect", {
          handshakeTimeout: 5000, perMessageDeflate: false, maxPayload: 32 * 1024 * 1024,
          origin: "http://127.0.0.1", followRedirects: false,
        });
        socket.once("open", () => socket.send(data));
        socket.on("error", () => socket.terminate());
        socket.on("message", (bytes, binary) => {
          if (!Buffer.isBuffer(bytes)) return dispose();
          frames.send(binary ? bytes : bytes.toString());
        });
        socket.once("close", (code) => frames.close(code));
      },
      close: dispose,
    });
    return { dispose, frames };
  }

  async function connect() {
    if (signal.aborted) return;
    let client: MqttClient | undefined;
    let ended = false, ready = false;
    let deadline: NodeJS.Timeout | undefined;
    const finish = () => {
      if (ended) return;
      ended = true;
      clearTimeout(deadline);
      for (const channel of channels.values()) channel.dispose();
      client?.end(true);
      if (signal.aborted) return;
      onState(false, ready ? "国内中继连接中断，正在重试。" : "请检查 EMQX 网络、访问控制和免费额度。");
      retry = setTimeout(connect, backoff);
      backoff = Math.min(30000, backoff * 2);
    };
    cancel = finish;
    try {
      // Use the same offline MQTT.js build as the APK and a verified Node
      // socket. This route is independent of the Cloudflare proxy settings.
      const { default: mqtt } = await import("../../web/vendor/mqtt.js");
      if (ended || signal.aborted) return;
      const broker = client = mqtt.connect(url, {
        username, password, clientId: "ade_host_" + randomBytes(12).toString("hex"),
        clean: true, resubscribe: false, reconnectPeriod: 0, forceNativeWebSocket: true,
        timerVariant: "native", keepalive: 30, connectTimeout: 12000, log: () => {},
        createWebsocket: (target, protocols) => new WebSocket(target, protocols, {
          ...options, followRedirects: false, perMessageDeflate: false,
          handshakeTimeout: 10000, maxPayload: 1024 * 1024,
        }),
      });
      deadline = setTimeout(finish, 15000);
      broker.on("error", finish);
      broker.once("close", finish);
      broker.once("connect", () => {
        if (ended) return;
        broker.subscribe(prefix + "+/in/+", { qos: 1 }, (err, granted) => {
          if (ended) return;
          if (err || granted?.[0]?.qos !== 1) return finish();
          clearTimeout(deadline);
          ready = true;
          backoff = 1000;
          onState(true);
        });
      });
      broker.on("message", (topic, payload, packet) => {
        if (ended || !ready || packet.retain || packet.qos !== 1 || !topic.startsWith(prefix)) return;
        const key = topic.slice(prefix.length);
        const parts = match.exec(key);
        if (!parts) return;
        let channel = channels.get(key);
        if (!channel) {
          if (channels.size >= 24 || !isEmqxHello(payload)) return;
          channel = open(broker, key, parts[1], parts[2]);
          channels.set(key, channel);
        }
        channel.frames.receive(payload);
      });
    } catch { finish(); }
  }
  void connect();
}
