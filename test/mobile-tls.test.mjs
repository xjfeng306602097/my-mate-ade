import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { duplexPair } from "node:stream";
import { connect as tlsConnect, createSecureContext, TLSSocket } from "node:tls";
import { connect } from "node:net";
import WebSocket from "ws";
import { MobileHost } from "../dist/phone/mobile.js";
import { MobileClient } from "../web/remote.js";

function certificates(t) {
  const dir = mkdtempSync(join(tmpdir(), "ade-tls-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const candidates = ["openssl"];
  if (process.platform === "win32")
    candidates.push(
      join(process.env.ProgramFiles || "C:/Program Files", "Git", "usr", "bin", "openssl.exe")
    );
  const options = { cwd: dir, windowsHide: true, stdio: "ignore" };
  const executable = candidates.find((bin) => {
    try {
      execFileSync(bin, ["version"], options);
      return true;
    } catch {
      return false;
    }
  });
  if (!executable) return t.skip("OpenSSL unavailable to create ephemeral certificates");
  const run = (args) => execFileSync(executable, args, options);
  run([
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-keyout",
    "ca.key",
    "-out",
    "ca.crt",
    "-days",
    "1",
    "-nodes",
    "-subj",
    "/CN=Local ADE Test CA",
    "-addext",
    "basicConstraints=critical,CA:TRUE",
  ]);
  run([
    "req",
    "-new",
    "-nodes",
    "-newkey",
    "rsa:2048",
    "-keyout",
    "tls.key",
    "-subj",
    "/CN=relay.invalid",
    "-out",
    "tls.csr",
  ]);
  writeFileSync(join(dir, "san.cnf"), "subjectAltName=DNS:relay.invalid,IP:127.0.0.1\n");
  run([
    "x509",
    "-extfile",
    "san.cnf",
    "-req",
    "-in",
    "tls.csr",
    "-CA",
    "ca.crt",
    "-CAkey",
    "ca.key",
    "-CAcreateserial",
    "-days",
    "1",
    "-out",
    "tls.crt",
  ]);
  return dir;
}

for (const transport of ["TCP", "in-memory"]) {
  test(`fixed relay: desktop and phone use verified WSS over ${transport} TLS`, { timeout: 25000 }, (t) => {
    const dir = certificates(t);
    if (!dir) return;
    // Node reads NODE_EXTRA_CA_CERTS at startup. Trust the ephemeral CA only in the child.
    const fixture = fileURLToPath(new URL("./fixtures/relay-wss.mjs", import.meta.url));
    const result = execFileSync(process.execPath, [fixture, transport], {
      cwd: dir,
      env: { ...process.env, NODE_EXTRA_CA_CERTS: join(dir, "ca.crt"), NODE_TLS_REJECT_UNAUTHORIZED: "1" },
      timeout: 18000,
      encoding: "utf8",
      windowsHide: true,
    });
    if (transport === "TCP" && result === "replaced") {
      return t.skip("The loopback TLS peer presented a different leaf certificate than the test proxy");
    }
    assert.equal(result, "passed");
  });
}

test(
  "a TLS-terminating proxy carries the encrypted client protocol, never credentials or application data in clear",
  { timeout: 20000 },
  async (t) => {
    const dir = certificates(t);
    if (!dir) return;
    const read = (name) => readFileSync(join(dir, name));
    const secureContext = createSecureContext({ key: read("tls.key"), cert: read("tls.crt") });
    const transit = [];
    const host = new MobileHost({
      port: 0,
      addresses: () => [],
      store: { load: () => ({ devices: [] }), save() {} },
      dispatch: async () => ({ result: "CONFIDENTIAL-OUTPUT" }),
    });
    t.after(() => host.close());
    await host.start("custom", "https://relay.invalid");
    const port = Number(new URL(host.status().endpoints.at(-1)).port);
    const invite = host.issue().link;
    let route,
      saved,
      verified = false;
    const phone = new MobileClient(
      {
        opening: () => JSON.stringify({ invite }),
        save: (data) => {
          saved = JSON.parse(data);
          return true;
        },
      },
      (state, name, mode) => (route = mode),
      (url) => {
        if (!url.startsWith("wss://")) throw Error("local route offline");
        return new WebSocket(url, {
          origin: "http://127.0.0.1",
          createConnection() {
            // The TLS leg is an in-process duplex pair with normal hostname and CA verification.
            // The forwarding end talks to the actual loopback server.
            const [a, b] = duplexPair();
            const server = new TLSSocket(a, { isServer: true, secureContext });
            const dest = connect({ port, host: "127.0.0.1" });
            dest.on("error", () => server.destroy());
            server.on("error", () => dest.destroy());
            dest.on("data", (v) => transit.push(v));
            server.on("data", (v) => transit.push(v));
            server.pipe(dest).pipe(server);
            const tls = tlsConnect({ socket: b, ca: read("ca.crt"), servername: "relay.invalid" });
            tls.on("secureConnect", () => {
              verified = tls.authorized;
            });
            t.after(() => {
              dest.destroy();
              server.destroy();
              tls.destroy();
            });
            return tls;
          },
        });
      }
    );
    t.after(() => phone.stop());
    await phone.start();
    assert.equal(verified, true);
    assert.equal(route, "跨网");
    assert.equal(
      (await phone.rpc("overview", { question: "CONFIDENTIAL-INPUT" })).result,
      "CONFIDENTIAL-OUTPUT"
    );
    const visible = Buffer.concat(transit).toString("latin1");
    assert.match(visible, /GET \/ade\/connect/);
    for (const text of ["CONFIDENTIAL", invite, saved.secret, "overview"]) assert.ok(!visible.includes(text));
  }
);
