import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { WebSocket } from "ws";

import { createCore } from "../dist/core.js";
import { linuxLoginItem } from "../dist/linux-autostart.js";
import { createPassphraseCodec, ProtectedDevices, resolveCredentialCodec } from "../dist/phone/devices.js";
import { PhoneHost } from "../dist/phone/index.js";
import { MobileHost } from "../dist/phone/mobile.js";
import { sendDraft } from "../dist/send-draft.js";

globalThis.window ??= /** @type {any} */ ({ location: { href: "http://127.0.0.1/" }, innerWidth: 1440 });
globalThis.document ??= /** @type {any} */ ({ body: { dataset: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false } } });
globalThis.navigator ??= /** @type {any} */ ({ userAgent: "Mozilla/5.0" });

const { queueMarkup } = await import("../web/attention.js");
const { createBrowserBridge, createBrowserVault, extractPairInvite, memoryVaultBackend } = await import("../web/browser-vault.js");
const { MobileClient } = await import("../web/remote.js");
const { chatControls } = await import("../web/views.js");

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

test("UI/UX invariants: workbench 2-row tabbar and non-crushing flex-wrap composer bar", () => {
  const wbJs = readFileSync("web/workbench.js", "utf8");
  const wbCss = readFileSync("web/workbench.css", "utf8");
  const composerCss = readFileSync("web/composer.css", "utf8");
  const teamCss = readFileSync("web/team.css", "utf8");

  assert.match(wbJs, /<nav class="wb-tabbar"/);
  assert.match(wbCss, /\.wb-tabs button\s*\{[\s\S]*flex:\s*1 0 auto;/);
  assert.match(composerCss, /body:not\(\.compact-composer\) \.agent-input \.composer-bar\s*\{[\s\S]*flex-wrap:\s*wrap;/);
  assert.match(composerCss, /\.mode-capsule,\s*\.composer-flow-seg\s*\{[\s\S]*flex:\s*none;/);
  assert.doesNotMatch(composerCss, /grid-template-areas:\s*"insert model effort mode send"/);
  assert.doesNotMatch(teamCss, /grid-template-areas:\s*"insert model effort mode send"/);

  // When running with attached images and empty text, queue submit is visible & steer is hidden
  const html = chatControls({
    id: "ade_" + "a".repeat(64),
    page: "session",
    chatQueue: true,
    offline: false,
    draft: "",
    agents: [{ id: "codex", available: true, status: "signed_in" }],
    workspaces: [],
    workspaceId: "",
    models: {},
    attachments: [{ uid: "u1", id: "att_" + "1".repeat(32), name: "shot.png", size: 1024, is_image: true, uploading: false }],
    contextChips: [],
    detail: {
      session_id: "ade_" + "a".repeat(64),
      status: "running",
      provider: "codex",
      mode: "default",
      effort: "default",
      live_steer: true,
      actions: ["send", "interrupt"],
      queue: [],
      events: [],
    },
  });
  assert.match(html, /data-cmd="interrupt"[^>]*hidden/);
  assert.match(html, /data-value="steer"[^>]*hidden/);
  const addBtn = /<button[^>]*data-value="add"[^>]*>/.exec(html)?.[0] || "";
  assert.ok(addBtn && !/\bhidden\b/.test(addBtn), "queue add button should be visible when attachments are ready");
});

test("queued messages preserve image and text attachments through edit, preview, auto-drain, and manual resume", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ade-queue-att-"));
  const calls = [];
  const threadId = randomUUID();
  const fakeRun = (input) =>
    new Promise((resolve, reject) =>
      calls.push({
        input,
        reject,
        done: () => resolve({ threadId, text: "done", inputTokens: 2, outputTokens: 2 }),
      })
    );
  const core = createCore(
    dir,
    fakeRun,
    async () => [{ id: "codex", status: "signed_in", available: true }],
    async () => ({ source: "cli", models: [] }),
    undefined,
    undefined,
    { triggerScheduler: false }
  );
  t.after(() => {
    core.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  await core.scan();

  const img = (
    await core.dispatch(
      "attachment.upload",
      { name: "bug.png", mime: "image/png", total_size: PNG_1X1.length, offset: 0, chunk: PNG_1X1.toString("base64"), done: true },
      { clientId: "desktop" }
    )
  ).attachment;
  const txtBuf = Buffer.from("console.log('hello');\n", "utf8");
  const txt = (
    await core.dispatch(
      "attachment.upload",
      { name: "repro.js", mime: "text/plain", total_size: txtBuf.length, offset: 0, chunk: txtBuf.toString("base64"), done: true },
      { clientId: "desktop" }
    )
  ).attachment;
  const otherImg = (
    await core.dispatch(
      "attachment.upload",
      { name: "other.png", mime: "image/png", total_size: PNG_1X1.length, offset: 0, chunk: PNG_1X1.toString("base64"), done: true },
      { clientId: "desktop" }
    )
  ).attachment;

  const { session: s0 } = await core.dispatch(
    "session.create",
    { provider: "codex", prompt: "turn 1", request_id: randomUUID() },
    { clientId: "desktop" }
  );
  const id = s0.session_id;

  // Live steer still rejects attachments with clear message
  await assert.rejects(
    () =>
      core.dispatch(
        "session.command",
        { id, action: "queue", operation: "steer", revision: s0.revision, prompt: "steer", attachments: [img.id], request_id: randomUUID() },
        { clientId: "desktop" }
      ),
    /实时纠偏仅支持纯文本/
  );

  // Queue item 1 with image + text file
  const { session: s1 } = await core.dispatch(
    "session.command",
    {
      id,
      action: "queue",
      operation: "add",
      revision: s0.revision,
      prompt: "请看这张截图\n\n📎 bug.png (68 B) · repro.js (22 B)",
      attachments: [img.id, txt.id],
      request_id: randomUUID(),
    },
    { clientId: "desktop" }
  );
  assert.equal(s1.queue.length, 1);
  assert.equal(s1.queue[0].attachments.length, 2);
  const qItemId = s1.queue[0].id;

  // Queue markup renders clickable attachment pills and preserves notice in edit mode
  const qHtml = queueMarkup(s1, (v) => String(v), { open: true });
  assert.match(qHtml, /data-do="preview-attachment"/);
  assert.match(qHtml, /data-queue-item="/);
  assert.match(qHtml, /bug\.png/);
  const qEditHtml = queueMarkup(s1, (v) => String(v), { open: true, edit: { id: qItemId, text: s1.queue[0].text } });
  assert.match(qEditHtml, /保留 2 个附件/);

  // Preview works for queued attachment (even from another client) and rejects unbound attachment
  const previewRes = await core.dispatch(
    "attachment.preview",
    { id, queue_item: qItemId, attachment_id: img.id },
    { clientId: "mobile:phone-1" }
  );
  assert.equal(previewRes.mime, "image/png");
  await assert.rejects(
    () => core.dispatch("attachment.preview", { id, queue_item: qItemId, attachment_id: otherImg.id }, { clientId: "mobile:phone-1" }),
    /只能预览该排队消息中实际附加的文件/
  );

  // Editing queued item text preserves its attachments
  const { session: s2 } = await core.dispatch(
    "session.command",
    { id, action: "queue", operation: "edit", item: qItemId, revision: s1.revision, prompt: "更新后的排队说明", request_id: randomUUID() },
    { clientId: "desktop" }
  );
  assert.equal(s2.queue[0].text, "更新后的排队说明");
  assert.equal(s2.queue[0].attachments.length, 2);

  // Queue item 2 with image only to test manual resume after failure
  const { session: s3 } = await core.dispatch(
    "session.command",
    {
      id,
      action: "queue",
      operation: "add",
      revision: s2.revision,
      prompt: "📎 other.png (68 B)",
      attachments: [otherImg.id],
      request_id: randomUUID(),
    },
    { clientId: "desktop" }
  );
  assert.equal(s3.queue.length, 2);

  // Finish turn 1 -> auto-drains queued item 1 with image & text instructions
  calls[0].done();
  await tick();
  assert.equal(calls.length, 2);
  assert.match(calls[1].input.prompt, /repro\.js/);
  assert.match(calls[1].input.prompt, /console\.log\('hello'\)/);
  assert.equal(calls[1].input.images?.length, 1);
  assert.equal(calls[1].input.images[0].name, "bug.png");

  const afterDrain = (await core.dispatch("session.get", { id }, { clientId: "desktop" })).session;
  const secondUser = afterDrain.events.filter((e) => e.kind === "user")[1];
  assert.equal(secondUser.attachments?.length, 2);

  // Fail turn 2 -> queue pauses; manual resume drains item 2 with its image
  calls[1].reject(new Error("transient failure"));
  await tick();
  const paused = (await core.dispatch("session.get", { id }, { clientId: "desktop" })).session;
  assert.equal(paused.queue_paused, true);
  assert.equal(paused.queue.length, 1);

  await core.dispatch(
    "session.command",
    { id, action: "queue", operation: "resume", revision: paused.revision, request_id: randomUUID() },
    { clientId: "desktop" }
  );
  assert.equal(calls.length, 3);
  assert.equal(calls[2].input.images?.length, 1);
  assert.equal(calls[2].input.images[0].name, "other.png");
  calls[2].done();
  await tick();
});

test("iOS PWA PNG icons, PhoneHost WS CSP expansion, and browser Web Crypto E2EE vault pair end-to-end", async (t) => {
  // Verify PNG icon headers and dimensions
  for (const [file, dim] of [
    ["web/apple-touch-icon.png", 180],
    ["web/icon-192.png", 192],
    ["web/icon-512.png", 512],
  ]) {
    const buf = readFileSync(file);
    assert.equal(buf.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", file + " PNG signature");
    assert.equal(buf.readUInt32BE(16), dim, file + " width");
    assert.equal(buf.readUInt32BE(20), dim, file + " height");
  }
  assert.match(readFileSync("web/index.html", "utf8"), /apple-touch-icon\.png/);
  assert.match(readFileSync("web/manifest.webmanifest", "utf8"), /icon-192\.png/);

  // PhoneHost serves PNG icons as image/png and expands connect-src for browser E2EE WebSockets
  const phoneHost = new PhoneHost({ port: 0, assets: join(process.cwd(), "web"), dispatch: async () => ({}) });
  t.after(() => phoneHost.stop());
  const { origin } = await phoneHost.start("");
  const { port } = new URL(origin);
  const fetchLocal = (path) =>
    new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path, headers: { host: new URL(origin).host } }, async (res) => {
        const chunks = [];
        for await (const c of res) chunks.push(c);
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
      });
      req.on("error", reject);
      req.end();
    });
  const iconRes = await fetchLocal("/apple-touch-icon.png");
  assert.equal(iconRes.status, 200);
  assert.equal(iconRes.headers["content-type"], "image/png");
  const indexRes = await fetchLocal("/");
  assert.match(indexRes.headers["content-security-policy"], /connect-src 'self' ws: wss:/);
  assert.match(indexRes.body.toString("utf8"), /connect-src 'self' ws: wss:/);

  // Browser Web Crypto vault uses non-extractable key and never stores plaintext secret
  const backend = memoryVaultBackend();
  const vault = createBrowserVault({ backend });
  let registry = { devices: [] };
  const mobileHost = new MobileHost({
    port: 0,
    addresses: () => [],
    store: { load: () => structuredClone(registry), save: (v) => { registry = structuredClone(v); } },
    dispatch: async (method) => ({ echoed: method }),
  });
  let client;
  t.after(async () => {
    client?.stop();
    await mobileHost.close();
  });
  await mobileHost.start("lan");
  const invite = mobileHost.issue().link;
  assert.equal(extractPairInvite("  copy: " + invite + "  "), invite);

  const bridge = createBrowserBridge(vault, { invite }, () => {});
  client = new MobileClient(bridge, () => {}, (url) => new WebSocket(url, { origin: "http://127.0.0.1" }));
  await client.start();
  assert.deepEqual(await client.rpc("overview"), { echoed: "overview" });

  // Verify stored vault record is encrypted and wrapping key is non-extractable
  const masterKey = await backend.getKey();
  assert.equal(masterKey.extractable, false);
  await assert.rejects(() => globalThis.crypto.subtle.exportKey("raw", masterKey));
  const rawRows = await backend.getAllHosts();
  assert.equal(rawRows.length, 1);
  assert.doesNotMatch(JSON.stringify(rawRows[0]), new RegExp(registry.devices[0].secret));

  const hosts = await vault.listHosts();
  assert.equal(hosts.length, 1);
  assert.equal(hosts[0].id, registry.devices[0].id);
});

test("Linux passphrase codec fallback, XDG autostart, and ade serve --e2ee / ade service templates", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ade-linux-e2ee-"));
  let child = null;
  t.after(async () => {
    if (child && child.exitCode === null) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 3000);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
        try { child.kill(); } catch { clearTimeout(timer); resolve(); }
      });
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });

  // Passphrase codec enforces min length, encrypts with salt, rejects wrong passphrase
  assert.throws(() => createPassphraseCodec(dir, "short"), /至少 12 位/);
  const basicTextCodec = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "basic_text",
    encryptString: (s) => Buffer.from(s),
    decryptString: (b) => b.toString("utf8"),
  };
  const unavail = resolveCredentialCodec(dir, basicTextCodec, { platform: "linux", passphrase: "" });
  assert.equal(unavail.source, "unavailable");
  assert.match(unavail.diagnostic, /MY_MATE_ADE_VAULT_PASSPHRASE/);

  const resolved = resolveCredentialCodec(dir, basicTextCodec, {
    platform: "linux",
    passphrase: "correct-horse-battery-staple",
  });
  assert.equal(resolved.source, "passphrase");
  assert.equal(existsSync(join(dir, "vault.salt")), true);

  const devices = new ProtectedDevices(dir, resolved.codec);
  const sample = { devices: [{ id: randomUUID(), secret: "A".repeat(43), name: "iPhone", pairedAt: new Date().toISOString() }] };
  devices.save(sample);
  assert.ok(!readFileSync(join(dir, "mobile.bin")).includes("A".repeat(43)));
  assert.deepEqual(devices.load(), sample);

  const wrongCodec = createPassphraseCodec(dir, "wrong-passphrase-123456");
  assert.throws(() => new ProtectedDevices(dir, wrongCodec).load());

  // Works with sendDraft too
  const reqId = randomUUID();
  const sealed = sendDraft(resolved.codec, { slot: "ade.send.v1/test", request_id: reqId, draft: "hello linux" });
  assert.equal(sendDraft(resolved.codec, { slot: "ade.send.v1/test", request_id: reqId, sealed }), "hello linux");

  // Linux XDG autostart desktop file
  const xdgHome = join(dir, "xdg");
  const autostart = linuxLoginItem("/opt/My Mate/my-mate-ade", ["--background"], { XDG_CONFIG_HOME: xdgHome });
  assert.equal(autostart.isEnabled(), false);
  autostart.setEnabled(true);
  assert.equal(autostart.isEnabled(), true);
  assert.match(readFileSync(autostart.file, "utf8"), /Exec="\/opt\/My Mate\/my-mate-ade" --background/);
  autostart.setEnabled(false);
  assert.equal(autostart.isEnabled(), false);

  // `ade service` templates (systemd & launchd)
  const systemdOut = JSON.parse(
    execFileSync(process.execPath, ["scripts/ade-cli.mjs", "service", "systemd", "--e2ee", "--port", "6400", "--json"], {
      encoding: "utf8",
    })
  );
  assert.equal(systemdOut.kind, "systemd");
  assert.match(systemdOut.content, /\[Service\]/);
  assert.match(systemdOut.content, /--e2ee/);

  const launchdOut = JSON.parse(
    execFileSync(process.execPath, ["scripts/ade-cli.mjs", "service", "launchd", "--json"], { encoding: "utf8" })
  );
  assert.equal(launchdOut.kind, "launchd");
  assert.match(launchdOut.content, /com\.mymate\.ade\.serve/);

  // `ade serve --e2ee` starts both HTTP PhoneHost and E2EE MobileHost
  const storeDir = join(dir, "serve-store");
  child = spawn(
    process.execPath,
    ["--experimental-sqlite", "scripts/ade-cli.mjs", "serve", "--store", storeDir, "--port", "0", "--e2ee", "--mobile-mode", "lan", "--mobile-port", "0", "--json"],
    {
      env: { ...process.env, MY_MATE_ADE_VAULT_PASSPHRASE: "server-passphrase-987654" },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  const started = await new Promise((resolve, reject) => {
    let out = "";
    let err = "";
    const timer = setTimeout(() => reject(new Error("ade serve --e2ee timeout: " + err)), 15000);
    child.stdout.on("data", (d) => {
      out += d.toString("utf8");
      const trimmed = out.trim();
      if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        clearTimeout(timer);
        resolve(JSON.parse(trimmed));
      }
    });
    child.stderr.on("data", (d) => { err += d.toString("utf8"); });
    child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`ade serve exited (${code}): ${err}`)); });
  });
  assert.equal(started.capabilities.e2ee_mobile, true);
  assert.equal(started.capabilities.e2ee_persisted, true);
  assert.match(started.e2ee.link, /^mymate:\/\/pair#/);
});
