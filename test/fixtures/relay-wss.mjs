import assert from "node:assert/strict";
import { randomBytes, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import tls from "node:tls";
import { duplexPair } from "node:stream";
import WebSocket from "ws";
import { MobileHost } from "../../dist/phone/mobile.js";
import { serveRelay } from "../../dist/phone/relay.js";
import { MobileClient } from "../../web/remote.js";

const loopback = "127.0.0.1";
const stop = new AbortController();
const token = randomBytes(32).toString("base64url");
const relay = serveRelay(token, 0, stop.signal);
await once(relay, "listening");

// Capture the HTTP upgrades and opaque frames visible after TLS termination.
const transit = [];
const sockets = new Set();
function forward(tls) {
  const upstream = connect(relay.address().port, loopback);
  const chunks = [];
  transit.push(chunks);
  for (const socket of [tls, upstream]) {
    sockets.add(socket);
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      sockets.delete(socket);
      (socket === tls ? upstream : tls).destroy();
    });
  }
  tls.pipe(upstream).pipe(tls);
}

const credentials = { key: readFileSync("tls.key"), cert: readFileSync("tls.crt") };
let origin;
if (process.argv[2] === "TCP") {
  const proxy = tls.createServer(credentials);
  proxy.listen({ host: loopback, port: 0, signal: stop.signal });
  await once(proxy, "listening");
  const port = proxy.address().port;
  origin = "https://" + loopback + ":" + port;
  // A local HTTPS scanner may substitute its own certificate. Compare the exact
  // leaf before authorization, and never skip on an ordinary verification failure.
  proxy.once("secureConnection", (socket) => socket.end());
  const probe = tls.connect({ host: loopback, port });
  let fingerprint;
  probe.prependOnceListener("secure", () => {
    fingerprint = probe.getPeerCertificate().fingerprint256;
  });
  probe.resume();
  const error = await once(probe, "end").then(
    () => null,
    (e) => e
  );
  if (fingerprint && fingerprint !== new X509Certificate(credentials.cert).fingerprint256) {
    stop.abort();
    process.stdout.write("replaced");
    process.exit(0);
  }
  if (error) throw error;
  proxy.on("secureConnection", forward);
} else {
  origin = "https://relay.invalid";
  const secureContext = tls.createSecureContext(credentials);
  // Only the underlying transport differs. The child still runs Node's TLS
  // handshake, hostname validation, and HTTPS WebSocket upgrades at both ends.
  const dial = tls.connect;
  tls.connect = (options) => {
    assert.equal(options.host, "relay.invalid");
    const [a, b] = duplexPair();
    forward(new tls.TLSSocket(a, { isServer: true, secureContext }));
    // Present a mismatched name on the first attempt. The desktop must
    // withhold its credential and recover when the expected name returns.
    const first = transit.length === 1;
    const client = dial({ ...options, socket: b, ...(first ? { servername: "wrong.invalid" } : {}) });
    sockets.add(client);
    return client;
  };
}
const host = new MobileHost({
  port: 0,
  addresses: () => [],
  relay: { origin, token },
  store: { load: () => ({ devices: [] }), save() {} },
  dispatch: async (method, body) => ({ method, question: body.question, result: "CONFIDENTIAL-OUTPUT" }),
});
let phone;
try {
  await host.start("relay");
  if (process.argv[2] === "in-memory") {
    for (let i = 0; i < 100 && !host.status().error; i++) await wait(10);
    assert.match(host.status().error ?? "", /证书/);
    assert.equal(host.status().relayOnline, false);
    assert.equal(Buffer.concat(transit[0]).length, 0);
  }
  for (let i = 0; i < 200 && !host.status().relayOnline; i++) await wait(20);
  assert.equal(host.status().relayOnline, true);
  assert.equal(host.status().error, undefined);
  const invite = host.issue().link;
  let saved, route;
  phone = new MobileClient(
    {
      opening: () => JSON.stringify({ invite }),
      save: (data) => {
        saved = JSON.parse(data);
        return true;
      },
    },
    (_state, _name, mode) => (route = mode),
    (url) => {
      if (url !== origin.replace("https:", "wss:") + "/ade/connect") throw Error("direct route unavailable");
      return new WebSocket(url, { origin: "http://127.0.0.1" });
    }
  );
  await phone.start();
  assert.equal(route, "跨网");
  assert.deepEqual(await phone.rpc("overview", { question: "CONFIDENTIAL-INPUT" }), {
    method: "overview",
    question: "CONFIDENTIAL-INPUT",
    result: "CONFIDENTIAL-OUTPUT",
  });
  const streams = transit.map((chunks) => Buffer.concat(chunks).toString("latin1")).filter(Boolean);
  assert.equal(streams.length, 3);
  assert.match(streams[0], /^GET \/ade\/host HTTP/);
  assert.match(streams[1], /^GET \/ade\/connect HTTP/);
  assert.match(streams[2], /^GET \/ade\/channel\/[\w-]{32} HTTP/);
  assert.ok(!streams[1].includes(token) && !JSON.stringify(saved).includes(token));
  for (const secret of ["CONFIDENTIAL", invite, saved.secret, "overview"]) {
    assert.ok(streams.every((stream) => !stream.includes(secret)));
  }
} finally {
  phone?.stop();
  stop.abort();
  for (const socket of sockets) socket.destroy();
  await host.close();
}

process.stdout.write("passed");
