// A private round trip using only a throwaway registry. This script cannot
// dispatch to the real desktop, read any projects or use a fallback route.
import { randomBytes } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { WebSocket } from "ws";
import { MobileHost } from "../dist/phone/mobile.js";
import { relaySocketOptions } from "../dist/phone/relay.js";
import { account } from "../dist/phone/emqx-config.js";
import { MobileClient } from "../web/remote.js";
import mqtt from "../web/vendor/mqtt.js";

function check(value, message) {
  if (!value) throw Object.assign(Error(message), { safe: true });
}
async function until(condition, message, ms = 17000) {
  const deadline = Date.now() + ms;
  while (!condition() && Date.now() < deadline) await wait(30);
  check(condition(), message);
}

async function checkIsolation(config) {
  const { url, username, password } = account(config, "p01");
  const client = mqtt.connect(url, {
    username, password, clean: true, forceNativeWebSocket: true, timerVariant: "native", protocolVersion: 5,
    log: () => {}, reconnectPeriod: 0, connectTimeout: 10000,
  });
  let done = false, allowed = false, refused = false;
  // MQTT.js wraps failed subscriptions in ErrorWithSubackPacket. Inspect
  // the broker's actual SUBACK instead of treating any exception as a denial.
  client.on("packetreceive", packet => {
    if (packet.cmd === "suback" && allowed) {
      refused = packet.granted[0] === 0x87;
    }
  });
  const topic = slot => "ade/" + config.room + "/" + slot + "/out/" + randomBytes(16).toString("hex");
  client.on("error", () => { done = true; });
  client.once("close", () => { done = true; });
  client.once("connect", () => {
    client.subscribe(topic("p01"), { qos: 1 }, (err, grants) => {
      allowed = !err && grants?.[0]?.qos === 1;
      if (!allowed) return void (done = true);
      client.subscribe(topic("p00"), { qos: 1 }, () => { done = true; });
    });
  });
  try {
    await until(() => done, "等待 EMQX 授权验证超时。");
    check(allowed, "EMQX 未允许手机订阅自己的下行主题。");
    check(refused, "未能确认 EMQX 拒绝跨设备订阅，请检查主题授权。");
    console.log("通过：单设备可订阅自己的主题，跨设备订阅被拒绝。");
  } finally { client.end(true); }
}

export async function verify(config) {
  const savedSocket = globalThis.WebSocket;
  const options = relaySocketOptions(config.url);
  globalThis.WebSocket = class extends WebSocket {
    constructor(url, protocols) {
      check(url === config.url, "意外的验证地址。");
      super(url, protocols, { ...options, followRedirects: false, handshakeTimeout: 9000 });
    }
  };
  let registry = { devices: [] }, saved;
  const host = new MobileHost({
    store: { load: () => registry, save: (next) => { registry = next; } },
    addresses: () => [], port: 0, emqx: config,
    relay: { origin: "https://disabled.invalid", hosted: true, token: randomBytes(32).toString("base64url"), start() {} },
    dispatch: async (method, body) => {
      if (method !== "overview") throw Error();
      return { echo: body.value };
    },
  });
  let phone;
  async function connect(opening) {
    phone = new MobileClient({
      opening: () => JSON.stringify(opening),
      save: value => { saved = JSON.parse(value); return true; },
      forget: () => { saved = undefined; },
    }, () => {}, () => { throw Error("Other transports disabled"); });
    void phone.start();
    await until(() => phone.connection?.emqx, "未完成国内中继验证，请核实认证、授权及主题。");
    check(saved?.emqx?.slot === "p00", "未成功下发独立设备凭据。");
    return phone.connection.elapsed;
  }
  try {
    await host.start("relay");
    await until(() => host.status().relayOnline, "桌面端未能订阅 EMQX，请检查网络、证书、主机账号和授权。");
    console.log("通过：桌面端 WSS 直连和订阅。");
    const first = await connect({ invite: host.issue().link });
    console.log("通过：模拟扫码及加密握手，耗时 " + first + " ms。");
    const value = randomBytes(72000).toString("base64url");
    check((await phone.rpc("overview", { value })).echo === value, "跨分片请求和响应未完整传输。");
    console.log("通过：96 KB 随机消息双向分片及内容校验。");
    phone.stop();
    const next = await connect({ host: saved });
    check((await phone.rpc("overview", { value: "ok" })).echo === "ok", "重连后没有收到预期响应。");
    console.log("通过：独立手机凭据重连，耗时 " + next + " ms。");
    host.revoke(saved.id);
    await until(() => !saved, "未收到设备撤销消息。");
    console.log("通过：已配对设备收到加密撤销消息。");
    await checkIsolation(config);
  } finally {
    phone?.stop();
    await host.close();
    globalThis.WebSocket = savedSocket;
  }
}
