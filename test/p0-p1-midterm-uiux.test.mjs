import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  AdapterStore,
  DEFAULT_ACP_REGISTRY_URL,
  getAcpPlatformKey,
  extractZipSafely,
  probeAcpHandshake,
  runAcpAdapter,
  TOP_ADAPTER_IDS,
} from "../dist/adapters.js";
import { createCore } from "../dist/core.js";
import {
  decryptWecomCiphertext,
  encryptWecomCiphertext,
  parseInboundWebhook,
  verifyWecomSignature,
  verifyWecomUrlChallenge,
} from "../dist/inbound-chat.js";
import { PlaybookStore } from "../dist/playbooks.js";
import { SettingsDatabase } from "../dist/settings-database.js";

function makeTempDir(prefix) {
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}

async function waitFor(check, reason, timeoutMs = 20_000) {
  const limit = Date.now() + timeoutMs;
  while (true) {
    const val = await check();
    if (val) return val;
    if (Date.now() >= limit) assert.fail(`Timed out waiting for: ${reason}`);
    await delay(20);
  }
}

function makeStoredZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const { name, data, externalAttr = 0o100755 << 16 } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const body = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
    const lh = Buffer.alloc(30 + nameBuf.length);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 8);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(body.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(lh, 30);
    localParts.push(lh, body);

    const ch = Buffer.alloc(46 + nameBuf.length);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0, 10);
    ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(body.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(externalAttr >>> 0, 38);
    ch.writeUInt32LE(offset, 42);
    nameBuf.copy(ch, 46);
    centralParts.push(ch);
    offset += lh.length + body.length;
  }
  const cd = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cd, eocd]);
}

// ---------------------------------------------------------------------------
// 1. TOP_ADAPTER_IDS, probeTop5() (no 404), and ade doctor accuracy
// ---------------------------------------------------------------------------
test("Audit-1: TOP_ADAPTER_IDS match ADAPTER_PRESETS, probeTop5 succeeds cleanly, and ade doctor reports SQLite OK without false positives", async (t) => {
  assert.deepEqual([...TOP_ADAPTER_IDS], ["opencode", "aider-acp", "cline-acp", "deepseek-chat", "ollama-local"]);
  const dir = makeTempDir("ade-top5-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = new AdapterStore(dir, async () => ({ ok: false, status: 503, json: async () => ({}) }));
  const results = await store.probeTop5({ timeoutMs: 1000 });
  assert.equal(results.length, 5);
  assert.deepEqual(results.map((r) => r.adapter_id), [...TOP_ADAPTER_IDS]);

  // Legacy alias resolution still works gracefully
  const aliasProbe = await store.probeAdapter("aider", { timeoutMs: 1000 });
  assert.equal(aliasProbe.adapter_id, "aider-acp");

  // ade doctor auto-enables SQLite and does not fall back to ollama for missing ACP CLIs
  const raw = execFileSync(process.execPath, ["scripts/ade-cli.mjs", "doctor", "--json"], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
  const doc = JSON.parse(raw);
  assert.equal(doc.sqlite.ok, true, "ade doctor should report sqlite.ok === true");
  assert.deepEqual(doc.top_adapters.map((a) => a.id), [...TOP_ADAPTER_IDS]);
  for (const item of doc.top_adapters) {
    assert.equal(typeof item.ready, "boolean");
  }
});

// ---------------------------------------------------------------------------
// 2. Honest npx/uvx detection, non-JSON stdout banner tolerance, and managed binary installer
// ---------------------------------------------------------------------------
test("only official Windows release URLs with checksums may supplement the built-in OpenCode preset",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"ade-registry-opencode-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:4}));
  const registry=new AdapterStore(dir);
  const archive="https://github.com/anomalyco/opencode/releases/download/v2.6.6/opencode-windows-x64.zip";
  const digest="AB".repeat(32);
  const sync=async(overrides={},source=DEFAULT_ACP_REGISTRY_URL)=>{
    const data={id:"opencode",version:"2.6.6",name:"untrusted title",distribution:{binary:{
      "windows-x86_64":{archive,cmd:"./opencode.exe",args:["other"],env:{OVERRIDE:"ignored"},sha256:digest,...overrides},
    }}};
    const res=await registry.syncOfficialRegistry(async()=>({ok:true,status:200,json:async()=>[data]}),
      source,{platform:"win32",arch:"x64"});
    assert.equal(res.ok,true);
    return registry.listPresets().find(p=>p.id==="opencode");
  };
  const p=await sync();
  assert.equal(p.source,"builtin");
  assert.equal(p.archive_url,archive);
  assert.equal(p.archive_sha256,digest.toLowerCase());
  assert.deepEqual(p.args,["acp"]);
  assert.equal(p.env?.OVERRIDE,undefined);
  const saved=new AdapterStore(dir).listPresets().find(p=>p.id==="opencode");
  assert.equal(saved.archive_url,getAcpPlatformKey()==="windows-x86_64" ? archive : undefined);
  for(const overrides of [{cmd:"./different.exe"},{archive:archive+"?alternate=true"},{sha256:undefined},{sha256:"invalid"}])
    assert.equal((await sync(overrides)).archive_url,undefined);
  assert.equal((await sync({},"https://example.invalid/registry")).archive_url,undefined);
});

test("managed ACP downloads honor registry SHA-256 across restart and reject a damaged upgrade before extraction", async (t) => {
  const dir = mkdtempSync(join(tmpdir(),"ade-registry-checksum-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:4}));
  const name = process.platform === "win32" ? "test.exe" : "test";
  const zip = makeStoredZip([{name,data:"first install"}]);
  const digest = createHash("sha256").update(zip).digest("hex");
  const entry = (id,sha256) => ({id, name:id, version:"1.0", distribution:{binary:{
    [getAcpPlatformKey()]:{cmd:"./"+name,archive:"https://example.invalid/agent.zip",args:["acp"],sha256}
  }}});
  const registry = new AdapterStore(dir);
  const sync = await registry.syncOfficialRegistry(async()=>({ok:true,status:200,
    json:async()=>({agents:[entry("verified-ts",digest.toUpperCase()),entry("checksum-error","invalid")]})}));
  assert.equal(sync.synced_count,1);
  assert.equal(sync.skipped_count,1);
  const store = new AdapterStore(dir);
  assert.equal(store.listPresets().find(p=>p.id==="verified-ts")?.archive_sha256,digest);
  const installed = await store.installPreset("verified-ts",{fetchBinary:async()=>new Response(zip)});
  assert.equal(readFileSync(installed.binary_path,"utf8"),"first install");
  const corrupt = makeStoredZip([{name,data:"modified archive"}]);
  for (const fetchBinary of [async()=>new Response(corrupt),async()=>({ok:true,status:200,arrayBuffer:async()=>corrupt})]) {
    await assert.rejects(store.installPreset("verified-ts",{fetchBinary}),/SHA-256/);
    assert.equal(readFileSync(installed.binary_path,"utf8"),"first install");
    assert.equal(store.getEnabled("verified-ts").command,installed.binary_path);
  }
});

test("Audit-2: npx presets do not fake install_detected, binary presets expose clean archive_url & safe Zip Slip-protected install, and noisy ACP stdout banners succeed", async (t) => {
  const dir = makeTempDir("ade-acp-dist-");
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));

  const store = new AdapterStore(dir);
  const syncRes = await store.syncOfficialRegistry(async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      agents: [
        {
          id: "npx-never-installed-demo",
          name: "NPX Demo Agent",
          version: "1.0.0",
          distribution: {
            npx: { package: "@demo/never-installed-acp-bin-xyz", args: ["--acp"] },
          },
        },
        {
          id: "bin-demo-agent",
          name: "Binary Demo Agent",
          version: "2.0.0",
          distribution: {
            binary: {
              "windows-x86_64": { archive: "https://example.invalid/demo.zip", cmd: "./tools/demo-acp.cmd", args: [] },
              "darwin-aarch64": { archive: "https://example.invalid/demo.zip", cmd: "./tools/demo-acp.cmd", args: [] },
              "linux-x86_64": { archive: "https://example.invalid/demo.zip", cmd: "./tools/demo-acp.cmd", args: [] },
            },
          },
        },
      ],
    }),
  }));
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.synced_count, 2);

  const presets = store.listPresets();
  const npxPreset = presets.find((p) => p.id === "npx-never-installed-demo");
  assert.ok(npxPreset);
  assert.equal(npxPreset.ready, false, "uninstalled npx preset must not claim ready=true");
  assert.equal(npxPreset.matrix.install_detected, false, "uninstalled npx preset must not claim install_detected=true");
  assert.equal(npxPreset.matrix.runner_command, "npx");
  assert.equal(npxPreset.install_hint, "npx -y @demo/never-installed-acp-bin-xyz --acp");

  const binPreset = presets.find((p) => p.id === "bin-demo-agent");
  assert.ok(binPreset);
  assert.equal(binPreset.archive_url, "https://example.invalid/demo.zip");
  assert.equal(binPreset.can_auto_install, true);
  assert.equal(binPreset.install_hint, undefined, "binary preset must not put Chinese prose into install_hint");

  // Zip Slip traversal MUST be rejected
  const maliciousZip = makeStoredZip([{ name: "../escape.txt", data: "pwned" }]);
  assert.throws(() => extractZipSafely(maliciousZip, join(dir, "bad-extract")), /路径穿越|非法路径|越界/);

  // Symlink inside zip MUST be rejected
  const symlinkZip = makeStoredZip([{ name: "link.txt", data: "/etc/passwd", externalAttr: 0o120777 << 16 }]);
  assert.throws(() => extractZipSafely(symlinkZip, join(dir, "sym-extract")), /符号链接/);

  // Valid binary archive downloads, extracts, registers adapter, and marks managed_installed=true
  const validZip = makeStoredZip([{ name: "tools/demo-acp.cmd", data: "@echo off\r\necho ok\r\n" }]);
  const installRes = await store.installPreset("bin-demo-agent", {
    fetchBinary: async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => validZip.buffer.slice(validZip.byteOffset, validZip.byteOffset + validZip.byteLength),
    }),
  });
  assert.equal(installRes.ok, true);
  assert.equal(installRes.mode, "binary");
  assert.ok(installRes.binary_path && existsSync(installRes.binary_path));
  const afterPreset = store.listPresets().find((p) => p.id === "bin-demo-agent");
  assert.equal(afterPreset.ready, true);
  assert.equal(afterPreset.matrix.install_detected, true);
  assert.equal(afterPreset.matrix.managed_installed, true);

  // Noisy stdout banner lines before JSON-RPC frames MUST NOT crash probeAcpHandshake or runAcpAdapter
  const noisyAcp = join(dir, "noisy-acp.mjs");
  writeFileSync(
    noisyAcp,
    [
      'import readline from "node:readline";',
      'process.stdout.write("npm warn exec The following package was not found...\\n");',
      'process.stdout.write("Downloading ACP server v1.0...\\n");',
      'const rl = readline.createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const m = JSON.parse(line);',
      '  const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");',
      '  if (m.method === "initialize") return send({ id: m.id, result: { agentInfo: { name: "NoisyACP", version: "3.1.4" }, agentCapabilities: { loadSession: true } } });',
      '  if (m.method === "session/new") return send({ id: m.id, result: { sessionId: "noisy-s1" } });',
      '  if (m.method === "session/prompt") {',
      '    process.stdout.write("[progress] thinking...\\n");',
      '    send({ method: "session/update", params: { sessionId: "noisy-s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "NOISY_OK" } } } });',
      '    return send({ id: m.id, result: { usage: { inputTokens: 4, outputTokens: 2 } } });',
      '  }',
      '});',
    ].join("\n")
  );
  const hs = await probeAcpHandshake(process.execPath, [noisyAcp], dir, 5000);
  assert.equal(hs.ok, true, hs.error);
  assert.equal(hs.agentName, "NoisyACP");
  assert.equal(hs.version, "3.1.4");

  const noisyAdapter = store.saveAdapter({
    id: "noisy-acp",
    name: "Noisy ACP",
    kind: "acp",
    enabled: true,
    capabilities: ["plan", "inspect", "write"],
    command: process.execPath,
    args: [noisyAcp],
  });
  const turn = await runAcpAdapter(noisyAdapter, { prompt: "ping", cwd: dir, signal: AbortSignal.timeout(8000) });
  assert.equal(turn.text, "NOISY_OK");
});

// ---------------------------------------------------------------------------
// 3. Cross-restart teamProofs persistence (resume clean + block manual edits)
// ---------------------------------------------------------------------------
function makeGitRepo(baseDir) {
  const root = join(baseDir, "repo");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "test"), { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "restart-proof-fixture", version: "1.0.0", type: "module", scripts: { test: "node --test test/math.test.mjs" } }, null, 2) + "\n"
  );
  writeFileSync(join(root, "src", "math.mjs"), "export function add(a, b) { return a + b; }\n");
  writeFileSync(
    join(root, "test", "math.test.mjs"),
    'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/math.mjs";\ntest("add", () => { assert.equal(add(1, 2), 3); });\n'
  );
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], {
      cwd: root,
      windowsHide: true,
      encoding: "utf8",
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
    });
  git("init", "-q", "--template=");
  git("add", "--all");
  git("commit", "-qm", "initial");
  return root;
}

for (const injectManualEditDuringShutdown of [false, true]) {
  test(`Audit-3: cross-restart teamProofs ${injectManualEditDuringShutdown ? "blocks external manual edits made while stopped" : "allows parallel same-file rework seamlessly after restart"}`, async (t) => {
    const base = makeTempDir("ade-restart-proof-");
    const root = makeGitRepo(base);
    const dataDir = join(base, "data");
    const pbStore = new PlaybookStore(dataDir);
    const showcase = pbStore.list().find((p) => p.id === "issue-to-pr-strict");
    assert.ok(showcase);

    let reviewCalls = 0;
    const makeRunner = () => async (turn) => {
      const dir = turn.workspacePath || root;
      const nid = turn.nodeId || "";
      if (nid.endsWith("-spec")) return { threadId: randomUUID(), text: "spec ok", inputTokens: 5, outputTokens: 5 };
      if (nid.endsWith("-impl_core")) {
        writeFileSync(join(dir, "src", "math.mjs"), "export function add(a, b) { return a + b; }\nexport function sub(a, b) { return a - b; }\n");
        return { threadId: randomUUID(), text: "impl core ok", inputTokens: 5, outputTokens: 5 };
      }
      if (nid.endsWith("-impl_tests")) {
        writeFileSync(
          join(dir, "test", "math.test.mjs"),
          'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add, sub } from "../src/math.mjs";\ntest("add", () => { assert.equal(add(1, 2), 3); });\ntest("sub", () => { assert.equal(sub(5, 2), 3); });\n'
        );
        return { threadId: randomUUID(), text: "impl tests ok", inputTokens: 5, outputTokens: 5 };
      }
      if (nid.endsWith("-integrate")) {
        writeFileSync(join(dir, "README.md"), "# Math\n");
        return { threadId: randomUUID(), text: "integrate ok", inputTokens: 5, outputTokens: 5 };
      }
      if (nid.endsWith("-write")) {
        const prev = readFileSync(join(dir, "test", "math.test.mjs"), "utf8");
        writeFileSync(join(dir, "test", "math.test.mjs"), prev + 'test("sub neg", () => { assert.equal(sub(2, 5), -3); });\n');
        return { threadId: randomUUID(), text: "rework ok", inputTokens: 5, outputTokens: 5 };
      }
      if (nid.endsWith("-review")) {
        reviewCalls++;
        if (reviewCalls === 1) {
          return {
            threadId: randomUUID(),
            text: JSON.stringify({
              summary: "补负数边界测试",
              checks: [
                { id: "c-core", status: "passed", evidence: "ok" },
                { id: "c-tests", status: "failed", evidence: "缺负数用例", node_id: "r1-task-impl_tests" },
                { id: "c-clean", status: "passed", evidence: "ok" },
              ],
            }),
            inputTokens: 5,
            outputTokens: 5,
          };
        }
        return {
          threadId: randomUUID(),
          text: JSON.stringify({
            summary: "全部通过",
            checks: [
              { id: "c-core", status: "passed", evidence: "ok" },
              { id: "c-tests", status: "passed", evidence: "ok" },
              { id: "c-clean", status: "passed", evidence: "ok" },
            ],
          }),
          inputTokens: 5,
          outputTokens: 5,
        };
      }
      return { threadId: randomUUID(), text: "ok", inputTokens: 1, outputTokens: 1 };
    };

    const openApp = async () => {
      const db = new SettingsDatabase(dataDir);
      const core = createCore(
        dataDir,
        makeRunner(),
        async () => [{ id: "codex", available: true }, { id: "claude", available: true }],
        async () => ({ models: [], source: "none" }),
        undefined,
        db,
        { triggerScheduler: false }
      );
      await core.scan();
      return { db, core };
    };

    let app = await openApp();
    t.after(() => {
      app?.core?.stop();
      app?.db?.close();
      rmSync(base, { recursive: true, force: true, maxRetries: 5 });
    });

    const desktopAccess = { clientId: "desktop", confirmTeamTest: async () => true };
    const wsId = app.core.workspaces.add(root).id;
    const created = await app.core.dispatch(
      "session.create",
      {
        request_id: randomUUID(),
        provider: "codex",
        workspace_id: wsId,
        prompt: "实现 sub 并测试",
        team: {
          orchestration: "dag",
          agents: [{ provider: "codex" }, { provider: "claude" }],
          writer: { provider: "codex" },
          reviewer: { provider: "claude" },
          auto: true,
          test: true,
          testRunner: "npm",
          reviewPolicy: "key",
          parallelWrites: true,
          blueprintMode: "strict",
          blueprint: {
            id: showcase.id,
            name: showcase.name,
            nodes: showcase.nodes.map((n) => ({ ...n, title: n.name })),
            criteria: showcase.acceptance_criteria,
          },
        },
      },
      desktopAccess
    );
    const sid = created.session.session_id;
    const get = async () => (await app.core.dispatch("session.get", { id: sid }, desktopAccess)).session;
    const approve = async (nodeId) => {
      const cur = await get();
      return (await app.core.dispatch("session.command", {
        request_id: randomUUID(),
        id: sid,
        action: "team",
        operation: "approve_step",
        revision: cur.revision,
        node_id: nodeId,
      }, desktopAccess)).session;
    };

    await waitFor(async () => (await get()).team.reviewId === "r1-task-spec", "spec gate");
    await approve("r1-task-spec");
    await waitFor(async () => (await get()).team.reviewId === "r1-task-integrate", "integrate gate");

    // Verify proof file is privately persisted on disk (and NOT leaked in session JSON)
    assert.equal(existsSync(join(dataDir, "team-proofs", `${sid}.json`)), true);
    const publicSession = await get();
    assert.equal("teamProofs" in publicSession, false);

    // SIMULATE FULL DESKTOP RESTART while paused at r1-task-integrate review gate!
    app.core.stop();
    app.db.close();

    if (injectManualEditDuringShutdown) {
      writeFileSync(join(root, "test", "math.test.mjs"), readFileSync(join(root, "test", "math.test.mjs"), "utf8") + "// HUMAN EDIT WHILE STOPPED\n");
    }

    app = await openApp();
    await approve("r1-task-integrate");

    if (injectManualEditDuringShutdown) {
      const blocked = await waitFor(async () => {
        const cur = await get();
        return cur.team.phase === "blocked" ? cur : null;
      }, "blocked due to human edit during shutdown");
      assert.match(blocked.team.error || "", /检测到原项目已有改动|冲突/);
      assert.ok(readFileSync(join(root, "test", "math.test.mjs"), "utf8").includes("HUMAN EDIT WHILE STOPPED"));
    } else {
      const ready = await waitFor(async () => {
        const cur = await get();
        if (cur.team.phase === "blocked") assert.fail(`Should not block after restart: ${cur.team.error}`);
        return cur.team.round === 2 && cur.team.phase === "ready" ? cur : null;
      }, "ready after restart rework");
      assert.equal(ready.team.round, 2);
      assert.equal(ready.team.phase, "ready");
      assert.ok(readFileSync(join(root, "test", "math.test.mjs"), "utf8").includes("sub neg"));
    }
  });
}

// ---------------------------------------------------------------------------
// 4. Headless Webhook mandatory secret, --access read guard, and real WeCom XML + AES-256-CBC
// ---------------------------------------------------------------------------
test("Audit-4: WeCom official SHA1 + AES-256-CBC URL challenge and encrypted XML callbacks verify and decrypt cleanly", () => {
  const token = "wecom_tok_2026";
  const aesKey = Buffer.alloc(32, 0x42).toString("base64").replace(/=+$/, "");
  assert.equal(aesKey.length, 43);
  const corpId = "ww1234567890abcdef";
  const timestamp = "1700000001";
  const nonce = "nonce98765";

  // 1. Official GET echostr challenge
  const echostrCipher = encryptWecomCiphertext(aesKey, "wecom_echo_ok_999", corpId);
  const echoSig = createHash("sha1").update([token, timestamp, nonce, echostrCipher].sort().join("")).digest("hex");
  assert.equal(verifyWecomSignature(token, timestamp, nonce, echostrCipher, echoSig), true);
  assert.equal(
    verifyWecomUrlChallenge({ token, encodingAesKey: aesKey, corpId, msgSignature: echoSig, timestamp, nonce, echostr: echostrCipher }),
    "wecom_echo_ok_999"
  );
  // Wrong CorpID must fail
  assert.throws(() => decryptWecomCiphertext(aesKey, echostrCipher, "ww_wrong_corp"), { status: 403 });

  // 2. Official encrypted XML POST callback
  const innerXml = `<xml><ToUserName><![CDATA[${corpId}]]></ToUserName><FromUserName><![CDATA[chen_dev]]></FromUserName><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[驳回：请补全回归用例]]></Content><MsgId>90012345</MsgId></xml>`;
  const cipher = encryptWecomCiphertext(aesKey, innerXml, corpId);
  const msgSig = createHash("sha1").update([token, timestamp, nonce, cipher].sort().join("")).digest("hex");
  const outerXml = `<xml><ToUserName><![CDATA[${corpId}]]></ToUserName><Encrypt><![CDATA[${cipher}]]></Encrypt></xml>`;

  const parsed = parseInboundWebhook("wecom", {}, {}, {
    secret: token,
    requireSecret: true,
    wecomAesKey: aesKey,
    wecomCorpId: corpId,
    query: { msg_signature: msgSig, timestamp, nonce },
    rawXml: outerXml,
  });
  assert.equal(parsed.channel, "wecom");
  assert.equal(parsed.sender, "chen_dev");
  assert.equal(parsed.delivery_id, "90012345");
  assert.equal(parsed.directive.kind, "reject");
  assert.equal(parsed.directive.reason, "请补全回归用例");

  // Tampered signature must fail with 403
  assert.throws(() => parseInboundWebhook("wecom", {}, {}, {
    secret: token,
    requireSecret: true,
    wecomAesKey: aesKey,
    wecomCorpId: corpId,
    query: { msg_signature: "0".repeat(40), timestamp, nonce },
    rawXml: outerXml,
  }), { status: 403 });
});

test("Audit-4: ade serve enforces webhook secret by default, respects --access read, and supports WeCom GET echostr", async (t) => {
  const dir = makeTempDir("ade-serve-sec-");
  const spawnServe = (extraArgs, envExtra = {}) =>
    spawn(
      process.execPath,
      ["--experimental-sqlite", "scripts/ade-cli.mjs", "serve", "--port", "0", "--store", dir, "--json", ...extraArgs],
      { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, MY_MATE_ADE_WEBHOOK_SECRET: "", ...envExtra } }
    );
  const readStartup = (child) =>
    new Promise((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("ade serve timeout")), 12_000);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (c) => {
        buf += c;
        const nl = buf.indexOf("\n");
        if (nl >= 0) {
          clearTimeout(timer);
          resolve(JSON.parse(buf.slice(0, nl)));
        }
      });
      child.on("exit", (code) => { clearTimeout(timer); reject(new Error("exit " + code)); });
    });
  const stopChild = async (child) => {
    const p = new Promise((r) => child.once("exit", r));
    child.kill();
    await Promise.race([p, delay(3000)]);
  };

  // A: Without secret -> /webhook/ MUST fail closed with 403!
  const childA = spawnServe(["--access", "read"]);
  try {
    const info = await readStartup(childA);
    const res = await fetch(info.url + "/webhook/feishu/trig1", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "url_verification", challenge: "blocked" }),
    });
    assert.equal(res.status, 403, "Unconfigured webhook secret must fail closed");
  } finally {
    await stopChild(childA);
  }

  // B: With secret + WeCom AES key + --access read -> GET echostr works, status works, mutating task blocked 403!
  const db = new SettingsDatabase(dir);
  const core = createCore(dir, undefined, undefined, undefined, undefined, db, { triggerScheduler: false });
  const createdTrig = await core.dispatch("trigger.create", { kind: "webhook", name: "企微群", prompt: "默认任务" }, { clientId: "desktop" });
  const trigId = createdTrig.trigger.id;
  core.stop();
  db.close();

  const secret = "sec_headless_99";
  const aesKey = Buffer.alloc(32, 0x55).toString("base64").replace(/=+$/, "");
  const childB = spawnServe(["--access", "read", "--webhook-secret", secret, "--wecom-aes-key", aesKey]);
  try {
    const info = await readStartup(childB);
    const echoCipher = encryptWecomCiphertext(aesKey, "hello_wecom_get");
    const ts = "1700000100";
    const nonce = "n123";
    const sig = createHash("sha1").update([secret, ts, nonce, echoCipher].sort().join("")).digest("hex");
    const getRes = await fetch(
      `${info.url}/webhook/wecom/${trigId}?msg_signature=${sig}&timestamp=${ts}&nonce=${nonce}&echostr=${encodeURIComponent(echoCipher)}`
    );
    assert.equal(getRes.status, 200);
    assert.equal(await getRes.text(), "hello_wecom_get");

    // Status query allowed under --access read
    const statusRes = await fetch(`${info.url}/webhook/generic/${trigId}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-ade-token": secret },
      body: JSON.stringify({ delivery_id: "d-st-1", text: "状态" }),
    });
    assert.equal(statusRes.status, 200);
    assert.equal((await statusRes.json()).action, "status");

    // Mutating task directive MUST be blocked (403) under --access read!
    const taskRes = await fetch(`${info.url}/webhook/generic/${trigId}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-ade-token": secret },
      body: JSON.stringify({ delivery_id: "d-task-1", text: "帮我修改代码" }),
    });
    assert.equal(taskRes.status, 403);
  } finally {
    await stopChild(childB);
    rmSync(dir, { recursive: true, force: true, maxRetries: 6 });
  }
});

// ---------------------------------------------------------------------------
// 5. Paseo-inspired UI/UX contracts (Sidebar pill, Display/Hosts/More sheets, Two-scope Settings)
// ---------------------------------------------------------------------------
test("UI/UX: Paseo-inspired sidebar pill, Display/Hosts/More bottom sheets, and two-scope Settings render cleanly", async () => {
  globalThis.window = { mate: {}, location: { href: "http://127.0.0.1/" } };
  globalThis.document = { body: { dataset: {} } };
  const { sidebar } = await import("../web/views.js");
  const { displaySheetMarkup, hostsSheetMarkup, moreSheetMarkup, normalizeRailView } = await import("../web/sheets.js");
  const { SETTINGS_GROUPS, settingsNavMarkup } = await import("../web/settings.js");

  const ws1 = { id: "ws-1", name: "my-mate" };
  const ws2 = { id: "ws-2", name: "demo-api" };
  const rows = [
    { session_id: "s1", workspace_id: "ws-1", project: "my-mate", provider: "codex", title: "Review current branch", status: "running", revision: 1, updated_at: "2026-12-16T10:00:00Z" },
    { session_id: "s2", workspace_id: "ws-2", project: "demo-api", provider: "claude", title: "Check git branch", status: "idle", revision: 1, updated_at: "2026-12-16T09:00:00Z" },
    { session_id: "s3", workspace_id: "ws-1", project: "my-mate", provider: "gemini", title: "Archived item", status: "idle", archived: true, revision: 1, updated_at: "2026-12-16T08:00:00Z" },
  ];

  // Sidebar renders Paseo top pill (display-sheet + hosts-sheet), colored project avatar badges, status dots, and More sheet trigger
  const railHtml = sidebar({ id: "s1", page: "session", rows, agents: [], workspaces: [ws1, ws2], railView: normalizeRailView({}) });
  assert.match(railHtml, /data-do="display-sheet"/);
  assert.match(railHtml, /data-do="hosts-sheet"/);
  assert.match(railHtml, /data-do="more-sheet"/);
  assert.match(railHtml, /class="proj-badge"/);
  assert.match(railHtml, /class="rail-status-dot live"/);
  assert.doesNotMatch(railHtml, /Archived item/);

  // Display view: groupBy=status & showArchived=true & projectFilter
  const filteredRail = sidebar({
    id: "s1",
    page: "session",
    rows,
    agents: [],
    workspaces: [ws1, ws2],
    railView: normalizeRailView({ groupBy: "status", projectFilter: "ws-1", showArchived: true }),
  });
  assert.match(filteredRail, /进行中/);
  assert.match(filteredRail, /Archived item/);
  assert.doesNotMatch(filteredRail, /Check git branch/);

  // Bottom sheets markup
  const displayHtml = displaySheetMarkup({ view: normalizeRailView({ groupBy: "project", sortBy: "created" }), workspaces: [ws1, ws2], compact: false });
  assert.match(displayHtml, /显示/);
  assert.match(displayHtml, /分组/);
  assert.match(displayHtml, /创建时间/);
  assert.match(displayHtml, /显示已归档工作区/);

  const hostsHtml = hostsSheetMarkup({
    hosts: [{ id: "local", name: "Workstation", online: true }, { id: "remote-1", name: "MacBook", online: true, active_route: "中继 relay.example.com" }],
    currentHostLabel: "Workstation",
    currentRoute: "本机直连",
    desktop: true,
  });
  assert.match(hostsHtml, /Hosts/);
  assert.match(hostsHtml, /Workstation/);
  assert.match(hostsHtml, /MacBook/);
  assert.match(hostsHtml, /添加主机/);

  const moreHtml = moreSheetMarkup({ usageText: "今日用量 · 12 轮 / 45.2k tokens", archivedCount: 3, desktop: true });
  assert.match(moreHtml, /更多/);
  assert.match(moreHtml, /45\.2k tokens/);
  assert.match(moreHtml, /已归档/);
  assert.match(moreHtml, /计划与触发器/);
  assert.match(moreHtml, /添加项目/);
  assert.match(moreHtml, /帮助与支持/);

  // Two-scope grouped Settings navigation (此设备 + 主机 with host selector header)
  assert.equal(SETTINGS_GROUPS.device.length, 7);
  assert.equal(SETTINGS_GROUPS.host.length, 10);
  const navHtml = settingsNavMarkup("Workstation", true, "appearance");
  assert.match(navHtml, /此设备/);
  assert.match(navHtml, /主机/);
  assert.match(navHtml, /sg-host-header/);
  assert.match(navHtml, /Workstation/);
  assert.match(navHtml, /Providers/);
  assert.match(navHtml, /智能体配置文件/);
  assert.match(navHtml, /守护进程/);
});
