// Explicit online smoke test. No real CLI, stored credential, project, or local fallback.
import { randomBytes } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import WebSocket from "ws";
import { MobileHost } from "../dist/phone/mobile.js";
import { publishedOrigin, backupOrigin } from "../dist/phone/hosted.js";
import { relaySocketOptions, startRelay } from "../dist/phone/relay.js";
import { MobileClient, targetOf } from "../web/remote.js";

if (process.argv[2] !== "--public") throw Error("Use --public to test both published relays with synthetic data.");
const origins = [publishedOrigin, backupOrigin];
const controls = origins.map(() => new AbortController());
const proxy = process.env.ADE_PREVIEW_PROXY;
const configs = origins.map((origin, i) => ({
  origin, token: randomBytes(32).toString("base64url"), hosted: true, proxy,
  start(url, token, port, signal, ready, hosted, agent) {
    const control = controls[i];
    control.signal.addEventListener("abort", () => ready(false), { once: true });
    startRelay(url, token, port, AbortSignal.any([control.signal, signal]), ready, hosted, agent);
  },
}));
let counter = 0;
const host = new MobileHost({
  port: 0, addresses: () => [], store: { load: () => ({ devices: [] }), save() {} },
  relay: { ...configs[0], backups: [configs[1]] },
  dispatch: async (method) => {
    if (method !== "overview") throw Error();
    return { synthetic: true, count: ++counter };
  },
});
let phone, saved, stage = "desktop registration";
function check(ok) { if (!ok) throw Error(); }
async function until(predicate, limit = 30000) {
  const end = Date.now() + limit;
  while (!predicate()) {
    if (Date.now() > end) throw Error();
    await wait(75);
  }
}
try {
  await host.start("relay");
  await until(() => host.status().relayRoutes.filter((r) => r.online).length === 2);
  stage = "two hosted endpoints";
  const invite = host.issue().link;
  const { endpoints } = targetOf({ invite });
  check(endpoints.length === 2 && endpoints.every((url, i) => url.startsWith(origins[i].replace("https:", "wss:") + "/ade/")));
  const online = [];
  phone = new MobileClient({
    opening: () => JSON.stringify({ invite }),
    save: (data) => { saved = JSON.parse(data); return true; },
    forget: () => { saved = undefined; },
  }, (state) => {
    if (state === "online") online.push(phone.connection.line);
  }, (url) => {
    const i = endpoints.indexOf(url);
    if (i === -1) throw Error("Direct fallback disabled");
    return new WebSocket(url, { ...relaySocketOptions(origins[i], proxy), origin: "http://127.0.0.1",
      perMessageDeflate: false, followRedirects: false });
  });
  stage = "first encrypted connection";
  void phone.start();
  await until(() => online.length > 0);
  const id = saved.id;
  check((await phone.rpc("overview")).count === 1 && host.status().devices.length === 1);
  const first = online[0];
  check(first === 1 || first === 2);
  stage = "automatic switch after losing live route";
  const start = Date.now();
  controls[first - 1].abort();
  await until(() => online.length > 1);
  const ms = Date.now() - start;
  check(online[1] === 3 - first && saved.id === id && saved.endpoints[0] === endpoints[online[1] - 1]);
  check(host.status().devices.length === 1 && (await phone.rpc("overview")).count === 2);
  console.log("PASS online switch " + first + " -> " + online[1] + " in " + ms + " ms, same grant, no direct fallback");
  stage = "revoke after switching";
  host.revoke(id);
  await until(() => !saved, 8000);
  console.log("PASS encrypted RPC before/after switch and remote revocation");
} catch {
  console.error("Failed during " + stage);
  process.exitCode = 1;
} finally {
  phone?.stop();
  await host.stop();
}
