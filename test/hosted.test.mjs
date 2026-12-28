import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProtectedDevices } from "../dist/phone/devices.js";
import {
  hostedService,
  publishedOrigin,
  backupOrigin,
  defaultPublicOrigin,
  defaultPublicBackup,
  resolveHostedOrigins,
  validHostedOrigin,
} from "../dist/phone/hosted.js";

function store(t) {
  const root = mkdtempSync(join(tmpdir(), "ade-identity-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const codec = {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(text).reverse(),
    decryptString: (data) => data.reverse().toString(),
  };
  return { root, codec, devices: new ProtectedDevices(root, codec) };
}

test("desktop identity is independent, stable, and specific to a single trusted HTTPS origin", (t) => {
  const { devices, root, codec } = store(t);
  const host = "https://service.invalid";
  const token = devices.hostedCredential(host);
  assert.match(token, /^[a-zA-Z0-9_-]{43}$/);
  assert.notEqual(store(t).devices.hostedCredential(host), token);
  assert.notEqual(devices.hostedCredential("https://changed.invalid"), token);
  assert.equal(new ProtectedDevices(root, codec).hostedCredential(host), token);
  const file = join(root, "relay-identity.bin");
  assert.ok(!readFileSync(file).includes(token));
  assert.throws(() => devices.hostedCredential("http://service.invalid"));
  assert.throws(() => devices.hostedCredential(host + "/path"));
  writeFileSync(file, "damaged");
  assert.equal(hostedService(devices, () => Promise.resolve("DIRECT"), host), undefined);
  assert.equal(readFileSync(file, "utf8"), "damaged");
});

test("a distributed desktop needs no operator credential and resolves its own proxy only on demand", async (t) => {
  const { devices, codec } = store(t);
  const primaryOrigin = publishedOrigin || "https://relay-primary.example.org";
  const secondaryOrigin = publishedOrigin ? backupOrigin : "https://relay-backup.example.org";
  const resolutions = [];
  const relay = hostedService(
    devices,
    async (url) => {
      resolutions.push(url);
      return "PROXY 127.0.0.1:8080; DIRECT";
    },
    publishedOrigin ? undefined : primaryOrigin,
    publishedOrigin ? undefined : secondaryOrigin
  );
  assert.equal(relay.hosted, true);
  assert.match(relay.origin, /^https:\/\/[a-z0-9.-]+$/);
  assert.deepEqual(resolutions, []);
  assert.equal(await relay.resolveProxy(), "http://127.0.0.1:8080");
  assert.deepEqual(resolutions, [primaryOrigin]);
  if (secondaryOrigin) {
    assert.equal(relay.backups.length, 1);
    assert.equal(relay.backups[0].origin, secondaryOrigin);
    assert.notEqual(relay.token, relay.backups[0].token);
    await relay.backups[0].resolveProxy();
    assert.deepEqual(resolutions, [primaryOrigin, secondaryOrigin]);
  }
  assert.equal(hostedService(devices, async () => "DIRECT", "https://example.org").backups.length, 0);
  for (const rule of ["DIRECT", "PROXY user@example.org:80", "PROXY 127.0.0.1:99999"]) {
    assert.equal(await hostedService(devices, async () => rule, primaryOrigin).resolveProxy(), undefined);
  }
  codec.isEncryptionAvailable = () => false;
  assert.equal(hostedService(devices, async () => "DIRECT", primaryOrigin), undefined);
});

test("public builds fall back to built-in public beta relays while respecting env, local operator file, and user store priority", (t) => {
  const { devices, root } = store(t);
  const missingLocal = join(root, "nonexistent-relay.json");
  const emptyStore = join(root, "empty-store");
  assert.deepEqual(resolveHostedOrigins({ env: {}, localFile: missingLocal }), {
    origin: defaultPublicOrigin,
    backup: defaultPublicBackup,
  });
  assert.deepEqual(resolveHostedOrigins({ env: {}, localFile: missingLocal, storeDir: emptyStore }), {
    origin: defaultPublicOrigin,
    backup: defaultPublicBackup,
  });
  // Built-in public defaults must never be persisted into store/hosted-relay.json.
  assert.equal(existsSync(join(emptyStore, "hosted-relay.json")), false);
  assert.deepEqual(resolveHostedOrigins({ env: {}, localFile: missingLocal, useDefault: false }), { origin: "", backup: "" });
  assert.equal(validHostedOrigin("http://insecure.example.org"), "");
  assert.equal(validHostedOrigin("https://user:pass@example.org"), "");
  assert.equal(validHostedOrigin("https://relay.example.org/"), "https://relay.example.org");

  const localFile = join(root, "hosted-relay.local.json");
  writeFileSync(
    localFile,
    JSON.stringify({
      origin: "https://personal-primary.example.org",
      backup: "https://personal-backup.example.org",
    })
  );
  const resolved = resolveHostedOrigins({ env: {}, localFile, storeDir: root });
  assert.deepEqual(resolved, {
    origin: "https://personal-primary.example.org",
    backup: "https://personal-backup.example.org",
  });
  // Even after upgrading to a public binary without hosted-relay.local.json, the local userData store overrides the public default.
  assert.deepEqual(resolveHostedOrigins({ env: {}, localFile: missingLocal, storeDir: root }), resolved);
  const fromStore = hostedService(devices, async () => "DIRECT", "", "", root);
  assert.equal(fromStore, undefined);
  const autoStore = resolveHostedOrigins({ env: {}, localFile: missingLocal, storeDir: root });
  const svc = hostedService(devices, async () => "DIRECT", autoStore.origin, autoStore.backup);
  assert.equal(svc.origin, "https://personal-primary.example.org");
  assert.equal(svc.backups[0].origin, "https://personal-backup.example.org");

  // Environment variables override local/store files and built-in defaults.
  assert.deepEqual(
    resolveHostedOrigins({
      env: { MY_MATE_ADE_HOSTED_ORIGIN: "https://public.example.org" },
      localFile,
      storeDir: root,
    }),
    { origin: "https://public.example.org", backup: "" }
  );
});
