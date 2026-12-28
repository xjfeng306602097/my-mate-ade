import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createCore } from "../dist/core.js";
import { PhoneHost } from "../dist/phone/index.js";

async function waitFor(fn, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error("Timed out waiting for: " + label);
}

// =========================================================================
// P0-1 (R03): Completed-peer live consultation (Codex -> ACP -> Codex -> ACP)
// =========================================================================
test("P0-1 (R03): Running ACP node asks already-completed Codex node mid-turn and receives real answer echoing runtime nonce", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-p01-consult-")));
  const data = join(base, "data");
  const root = join(base, "proj");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "app.js"), "export const v = 1;\n");

  const scriptImpl = join(base, "acp-impl.mjs");
  writeFileSync(scriptImpl, `
import readline from "node:readline";
import crypto from "node:crypto";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
let sid = "acp-impl-1";
let pendingPromptId = null;
const nonce = "CONSULT-" + crypto.randomUUID().slice(0, 8);
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (msg.method === "session/new") return send({ id: msg.id, result: { sessionId: sid } });
  if (msg.method === "session/prompt") {
    pendingPromptId = msg.id;
    return send({
      id: "ask-codex",
      method: "ade/collab",
      params: {
        action: "agent_message",
        message_id: "m-ask-codex-1",
        to_node: "r1-task-design",
        kind: "request",
        body: "Need auth token expiry rule for " + nonce,
        wait_for_reply: true,
        consult_completed: true,
        timeout_ms: 8000,
      },
    });
  }
  if (msg.id === "ask-codex") {
    const replyBody = msg.result?.reply?.body || "NO_CONSULT_REPLY";
    send({
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "IMPL_ASKED:" + nonce + "|IMPL_GOT:" + replyBody },
        },
      },
    });
    return send({ id: pendingPromptId, result: { stopReason: "end_turn" } });
  }
});
`);

  let consultInvocations = 0;
  const core = createCore(
    data,
    async (turn) => {
      const tid = turn.threadId || randomUUID();
      turn.onEvent({ kind: "thread", text: tid });
      if (turn.responseFormat === "json") {
        if (turn.nodeId && !turn.nodeId.endsWith("-plan")) {
          return { threadId: tid, text: JSON.stringify({ summary: "ok", checks: [{ id: "c1", status: "passed", evidence: "ok" }] }), inputTokens: 1, outputTokens: 1 };
        }
        return {
          threadId: tid,
          text: JSON.stringify({
            criteria: [{ id: "c1", title: "完成设计与实现咨询" }],
            nodes: [
              { id: "design", name: "Codex 架构设计", kind: "inspect", agent: "codex", depends_on: [], instruction: "分析需求并输出设计方案" },
              { id: "impl", name: "实施节点", kind: "inspect", agent: "ext:acp-impl", depends_on: ["design"], instruction: "实施期间向 design 咨询细节" },
            ],
            reviewer: { provider: "codex", reason: "验收" },
          }),
          inputTokens: 1, outputTokens: 1,
        };
      }
      // When consulted mid-turn by impl, echo the exact runtime nonce from the question!
      if (turn.prompt.includes("CONSULT-")) {
        consultInvocations += 1;
        const m = turn.prompt.match(/CONSULT-[a-f0-9-]+/i);
        return { threadId: tid, text: "CODEX_SUPPLEMENT:" + (m ? m[0] : "MISSING") + ":TTL_3600S", inputTokens: 1, outputTokens: 1 };
      }
      return { threadId: tid, text: "INITIAL_DESIGN_DONE", inputTokens: 1, outputTokens: 1 };
    },
    async () => [{ id: "codex", available: true, status: "signed_in" }],
    async () => ({ models: [], source: "none" }),
    undefined,
    undefined,
    { triggerScheduler: false }
  );
  t.after(() => {
    core.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  await core.scan();
  const ws = core.workspaces.add(root).id;
  const rpc = (m, b = {}) => core.dispatch(m, b, { clientId: "desktop" });

  await rpc("adapter.save", { id: "acp-impl", name: "ACP-Impl", kind: "acp", command: process.execPath, args: [scriptImpl], enabled: true });

  const created = await rpc("session.create", {
    request_id: randomUUID(), provider: "codex", workspace_id: ws, prompt: "设计后实施并中途咨询设计者",
    team: { orchestration: "dag", routing: "auto", confirmPlan: true, auto: false, reviewPolicy: "auto", independentReview: true, parallelism: 2 },
  });
  const sid = created.session.session_id;
  const planned = await waitFor(async () => {
    const s = (await rpc("session.get", { id: sid })).session;
    return s.team?.phase === "planned" ? s : null;
  }, "planned");

  await rpc("session.command", { id: sid, action: "team", operation: "dispatch", revision: planned.revision, request_id: randomUUID() });
  const ready = await waitFor(async () => {
    const s = (await rpc("session.get", { id: sid })).session;
    return s.team?.phase === "ready" ? s : null;
  }, "ready");

  assert.equal(consultInvocations, 1, "completed Codex node must be consulted once on demand");
  const implStep = ready.team.steps.find((s) => s.id === "r1-task-impl");
  const m = implStep.summary.match(/IMPL_ASKED:(CONSULT-[a-f0-9-]+)/i);
  assert.ok(m, "impl must output its runtime nonce: " + implStep.summary);
  assert.match(implStep.summary, new RegExp("IMPL_GOT:CODEX_SUPPLEMENT:" + m[1] + ":TTL_3600S"), "impl received Codex's real consultation answer");
});

// =========================================================================
// P0-2 (R08): Git repo checkpoint completeness + atomic file rewind rollback
// =========================================================================
test("P0-2 (R08): Git repo (>200 files) has complete checkpoint; file-became-directory aborts atomically with ZERO partial disk edits", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-p02-rewind-")));
  const data = join(base, "data");
  const root = join(base, "git-proj");
  mkdirSync(join(root, "bulk"), { recursive: true });
  writeFileSync(join(root, "a.txt"), "v1-a\n");
  writeFileSync(join(root, "b.txt"), "v1-b\n");
  writeFileSync(join(root, "c.txt"), "v1-c\n");
  // >200 files to prove old 200-file cap no longer marks normal repos incomplete
  for (let i = 0; i < 230; i++) {
    writeFileSync(join(root, "bulk", `f-${i}.txt`), `bulk-${i}\n`);
  }
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: root });
  execFileSync("git", ["add", "a.txt", "b.txt", "c.txt"], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });

  let turnNo = 0;
  const core = createCore(
    data,
    async (turn) => {
      turnNo += 1;
      if (turnNo === 2) {
        writeFileSync(join(root, "a.txt"), "v2-a\n");
        writeFileSync(join(root, "b.txt"), "v2-b\n");
        writeFileSync(join(root, "c.txt"), "v2-c\n");
      }
      return { threadId: turn.threadId || randomUUID(), text: `turn-${turnNo}-ok`, inputTokens: 1, outputTokens: 1 };
    },
    async () => [{ id: "codex", available: true, status: "signed_in" }],
    async () => ({ models: [], source: "none" }),
    undefined,
    undefined,
    { triggerScheduler: false }
  );
  t.after(() => {
    core.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  await core.scan();
  const ws = core.workspaces.add(root).id;
  const rpc = (m, b = {}) => core.dispatch(m, b, { clientId: "desktop" });

  // Turn 1
  const created = await rpc("session.create", { request_id: randomUUID(), provider: "codex", workspace_id: ws, prompt: "first" });
  const sid = created.session.session_id;
  const after1 = await waitFor(async () => {
    const s = (await rpc("session.get", { id: sid })).session;
    return s.status === "idle" && s.events.some((e) => e.text === "turn-1-ok") ? s : null;
  }, "turn 1 idle");
  const turn1Seq = after1.events.length;

  // Turn 2 mutates a.txt, b.txt, c.txt
  await rpc("session.command", { id: sid, action: "send", prompt: "second", revision: after1.revision, request_id: randomUUID() });
  const after2 = await waitFor(async () => {
    const s = (await rpc("session.get", { id: sid })).session;
    return s.status === "idle" && s.events.some((e) => e.text === "turn-2-ok") ? s : null;
  }, "turn 2 idle");

  // Preview on Git repo with 233 files must be COMPLETE!
  const preview = await rpc("session.command", { id: sid, action: "rewind_preview", to_sequence: turn1Seq });
  assert.equal(preview.checkpoint_complete, true, "Git repo with .git and 233 files must have complete checkpoint");
  assert.equal(preview.file_diffs.length, 3);

  // Replace c.txt with a directory c.txt/inside.txt -> triggers conflict on file #3!
  rmSync(join(root, "c.txt"), { force: true });
  mkdirSync(join(root, "c.txt"), { recursive: true });
  writeFileSync(join(root, "c.txt", "inside.txt"), "keep-me\n");

  const previewConflict = await rpc("session.command", { id: sid, action: "rewind_preview", to_sequence: turn1Seq });
  const revBefore = after2.revision;
  const eventsBefore = after2.events.length;

  await assert.rejects(
    () => rpc("session.command", {
      id: sid, action: "rewind", rewind_mode: "session_and_files",
      preview_token: previewConflict.preview_token,
      to_sequence: turn1Seq, revision: revBefore, request_id: randomUUID(),
    }),
    /已变为目录|冲突|失败/,
    "file-became-directory must fail cleanly"
  );

  // CRITICAL: ZERO partial disk mutation! a.txt and b.txt must remain v2!
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "v2-a\n", "a.txt must NOT be partially rolled back");
  assert.equal(readFileSync(join(root, "b.txt"), "utf8"), "v2-b\n", "b.txt must NOT be partially rolled back");
  assert.equal(readFileSync(join(root, "c.txt", "inside.txt"), "utf8"), "keep-me\n", "c.txt/inside.txt must remain intact");
  const afterFail = (await rpc("session.get", { id: sid })).session;
  assert.equal(afterFail.revision, revBefore, "session revision must stay unchanged");
  assert.equal(afterFail.events.length, eventsBefore, "session history must stay unchanged");

  // Remove the conflicting directory, restore c.txt as file, re-preview & rewind MUST succeed cleanly!
  rmSync(join(root, "c.txt"), { recursive: true, force: true });
  writeFileSync(join(root, "c.txt"), "v2-c\n");
  const previewClean = await rpc("session.command", { id: sid, action: "rewind_preview", to_sequence: turn1Seq });
  await rpc("session.command", {
    id: sid, action: "rewind", rewind_mode: "session_and_files",
    preview_token: previewClean.preview_token,
    to_sequence: turn1Seq, revision: revBefore, request_id: randomUUID(),
  });
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "v1-a\n");
  assert.equal(readFileSync(join(root, "b.txt"), "utf8"), "v1-b\n");
  assert.equal(readFileSync(join(root, "c.txt"), "utf8"), "v1-c\n");
});

// =========================================================================
// P0-3 (R02): HTTP extension adapters preserve real multi-turn conversation
// =========================================================================
test("P0-3 (R02): OpenAI-compat and Anthropic-compat HTTP adapters send full prior user + assistant turns on Turn 2", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-p03-multiturn-")));
  const data = join(base, "data");
  const oaiPayloads = [];
  const antPayloads = [];

  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (req.url === "/v1/chat/completions") {
        oaiPayloads.push(body);
        const turnIdx = oaiPayloads.length;
        const reply = turnIdx === 1 ? "SAVED-OAI-771" : "RECALLED-OAI-771";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          choices: [{ message: { role: "assistant", content: reply } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }));
        return;
      }
      if (req.url === "/v1/messages") {
        antPayloads.push(body);
        const turnIdx = antPayloads.length;
        const reply = turnIdx === 1 ? "SAVED-ANT-992" : "RECALLED-ANT-992";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          content: [{ type: "text", text: reply }],
          usage: { input_tokens: 10, output_tokens: 5 },
        }));
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  const core = createCore(
    data,
    async () => { throw new Error("native runner must not be called for ext providers"); },
    async () => [],
    async () => ({ models: [], source: "none" }),
    undefined,
    undefined,
    { triggerScheduler: false }
  );
  t.after(() => {
    core.stop();
    server.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  await core.scan();
  const rpc = (m, b = {}) => core.dispatch(m, b, { clientId: "desktop" });

  // --- OpenAI-compat ---
  await rpc("adapter.save", {
    id: "local-oai", name: "Local OpenAI", kind: "openai_compat",
    base_url: `http://127.0.0.1:${port}/v1`, model: "mock-oai", enabled: true,
  });
  const s1 = (await rpc("session.create", {
    request_id: randomUUID(), provider: "ext:local-oai", prompt: "Remember token MARK-OAI-771",
  })).session;
  const oai1 = await waitFor(async () => {
    const s = (await rpc("session.get", { id: s1.session_id })).session;
    return s.status === "idle" && s.events.some((e) => e.text === "SAVED-OAI-771") ? s : null;
  }, "oai turn 1");

  await rpc("session.command", {
    id: s1.session_id, action: "send", prompt: "What was the token?",
    revision: oai1.revision, request_id: randomUUID(),
  });
  await waitFor(async () => {
    const s = (await rpc("session.get", { id: s1.session_id })).session;
    return s.status === "idle" && s.events.some((e) => e.text === "RECALLED-OAI-771") ? s : null;
  }, "oai turn 2");

  assert.equal(oaiPayloads.length, 2);
  assert.deepEqual(oaiPayloads[1].messages, [
    { role: "user", content: "Remember token MARK-OAI-771" },
    { role: "assistant", content: "SAVED-OAI-771" },
    { role: "user", content: "What was the token?" },
  ], "OpenAI-compat Turn 2 payload must include Turn 1 user message AND assistant reply");

  // --- Anthropic-compat ---
  await rpc("adapter.save", {
    id: "local-ant", name: "Local Anthropic", kind: "anthropic_compat",
    base_url: `http://127.0.0.1:${port}/v1`, model: "mock-ant", enabled: true,
  });
  const s2 = (await rpc("session.create", {
    request_id: randomUUID(), provider: "ext:local-ant", prompt: "Remember token MARK-ANT-992",
  })).session;
  const ant1 = await waitFor(async () => {
    const s = (await rpc("session.get", { id: s2.session_id })).session;
    return s.status === "idle" && s.events.some((e) => e.text === "SAVED-ANT-992") ? s : null;
  }, "ant turn 1");

  await rpc("session.command", {
    id: s2.session_id, action: "send", prompt: "Recall the token",
    revision: ant1.revision, request_id: randomUUID(),
  });
  await waitFor(async () => {
    const s = (await rpc("session.get", { id: s2.session_id })).session;
    return s.status === "idle" && s.events.some((e) => e.text === "RECALLED-ANT-992") ? s : null;
  }, "ant turn 2");

  assert.equal(antPayloads.length, 2);
  assert.deepEqual(antPayloads[1].messages, [
    { role: "user", content: "Remember token MARK-ANT-992" },
    { role: "assistant", content: "SAVED-ANT-992" },
    { role: "user", content: "Recall the token" },
  ], "Anthropic-compat Turn 2 payload must include Turn 1 user message AND assistant reply");
});

// =========================================================================
// P0-4 (R01): Dual-scheduler lease handover executes each cron slot ONCE
// =========================================================================
test("P0-4 (R01): Dual-scheduler handover (A runs slot -> releases lease -> B takes over) NEVER duplicates delivery_id", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-p04-handover-")));
  const data = join(base, "data");
  const root = join(base, "proj");
  mkdirSync(root, { recursive: true });

  const deliveries = [];
  const makeCore = () => createCore(
    data,
    async (turn) => {
      deliveries.push(turn.prompt);
      return { threadId: turn.threadId || randomUUID(), text: "cron-ok", inputTokens: 1, outputTokens: 1 };
    },
    async () => [{ id: "codex", available: true, status: "signed_in" }],
    async () => ({ models: [], source: "none" }),
    undefined,
    undefined,
    { triggerScheduler: false }
  );

  const coreA = makeCore();
  await coreA.scan();
  const ws = coreA.workspaces.add(root).id;
  await coreA.dispatch("trigger.create", {
    name: "每分钟巡检",
    kind: "schedule",
    interval_seconds: 60,
    workspace_id: ws,
    provider: "codex",
    prompt: "巡检任务",
  }, { clientId: "desktop" });

  // Construct Scheduler B AFTER trigger exists so BOTH A and B hold the exact same initial in-memory state!
  const coreB = makeCore();
  await coreB.scan();
  t.after(() => {
    coreA.stop();
    coreB.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  const listA = await coreA.dispatch("trigger.list", {}, { clientId: "desktop" });
  const slot1Ms = Date.parse(listA.items[0].next_run_at) + 1000;

  // 1. Scheduler A acquires lease and runs slot #1
  const resA = await coreA.runDueTriggers(slot1Ms);
  assert.equal(resA.length, 1);
  assert.equal(resA[0].triggered, true);
  assert.equal(deliveries.length, 1);

  // 2. Scheduler A releases lease
  coreA.stop();

  // 3. Scheduler B takes over lease at the EXACT same slot timestamp -> must reload disk & skip already-delivered slot!
  const resB_same = await coreB.runDueTriggers(slot1Ms);
  assert.equal(resB_same.length, 0, "Scheduler B must NOT re-execute slot #1 already run by Scheduler A");
  assert.equal(deliveries.length, 1, "total executions must stay 1 (zero duplicate delivery)");

  // 4. At slot #2 (+60s), Scheduler B fires once cleanly with a distinct delivery_id!
  const slot2Ms = slot1Ms + 60_000;
  const resB_next = await coreB.runDueTriggers(slot2Ms);
  assert.equal(resB_next.length, 1);
  assert.equal(resB_next[0].triggered, true);
  assert.ok(resA[0].run?.delivery_id, "slot #1 must record run.delivery_id");
  assert.ok(resB_next[0].run?.delivery_id, "slot #2 must record run.delivery_id");
  assert.notEqual(resB_next[0].run.delivery_id, resA[0].run.delivery_id, "slot #2 must get a distinct delivery_id");
  assert.equal(deliveries.length, 2);
});

// =========================================================================
// P1 (R05): Multi-host UI wiring + live two-host remote enter/send/interrupt
// =========================================================================
test("P1 (R05): Multi-host panel wires remote session enter/create/send/interrupt AND real two-host dispatch works end-to-end", async (t) => {
  // 1. Verify frontend UI wiring across modularized web/app.js + web/ops-panels.js
  const appJs = readFileSync(join(process.cwd(), "web", "app.js"), "utf8");
  const opsJs = readFileSync(join(process.cwd(), "web", "ops-panels.js"), "utf8");
  const frontendJs = appJs + "\n" + opsJs;
  assert.match(appJs, /openRemoteSession/, "app.js imports/invokes openRemoteSession");
  assert.match(opsJs, /export async function openRemoteSession\(/, "openRemoteSession helper present in ops-panels.js");
  assert.match(frontendJs, /data-host-open-session=/, "hosts-panel renders enter remote session button");
  assert.match(frontendJs, /data-host-interrupt-session=/, "hosts-panel renders abort remote task button");
  assert.match(frontendJs, /data-host-create-session=/, "hosts-panel renders create remote session action");
  assert.match(frontendJs, /rpc\("host\.dispatch",\s*\{[\s\S]*?method:\s*"session\.get"/, "calls host.dispatch session.get");
  const sender = readFileSync(join(process.cwd(), "web", "send-receipts.js"), "utf8");
  assert.match(appJs, /createRemoteSender\(/, "installs the receipt-aware remote sender");
  assert.match(opsJs, /await ctx\.sendRemote\(hid,\s*body,\s*current,\s*hosts\.find\(h=>h\.id===hid\)\?\.host_binding\)/, "creates a remote task using the displayed pairing");
  assert.match(opsJs, /await ctx\.sendRemote\(hostId,\s*\{/, "follows up through the same sender");
  assert.match(sender, /body\.id \? "session\.command" : "session\.create"/, "distinguishes remote send and create");
  assert.match(sender, /const payload = [^\n]*await withPromptProof\(data\)/, "binds long remote writes to the complete prompt");
  assert.match(sender, /rpc\("host\.dispatch",\s*\{host_id:hostId,host_binding:binding,method:name,body:payload\}/, "dispatches the checked payload to the scoped host");
  assert.match(frontendJs, /action:\s*"send"/, "calls host.dispatch session.command send");
  assert.match(frontendJs, /action:\s*"interrupt"/, "calls host.dispatch session.command interrupt");
  assert.match(frontendJs, /rpc\("host\.draft"/, "saves/loads isolated remote draft");

  // 2. Real two-host loopback end-to-end: create -> get -> send -> interrupt!
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-p1-twohost-")));
  const dataA = join(base, "hostA");
  const dataB = join(base, "hostB");
  const projB = join(base, "projB");
  mkdirSync(projB, { recursive: true });

  let holdSecondTurn = false;
  let releaseSecondTurn = null;
  let interruptedSignal = false;
  const coreB = createCore(
    dataB,
    async (turn) => {
      if (holdSecondTurn) {
        await new Promise((resolve, reject) => {
          releaseSecondTurn = resolve;
          turn.signal.addEventListener("abort", () => {
            interruptedSignal = true;
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          }, { once: true });
        });
      }
      return { threadId: turn.threadId || randomUUID(), text: "REMOTE_REPLY:" + turn.prompt, inputTokens: 1, outputTokens: 1 };
    },
    async () => [{ id: "codex", available: true, status: "signed_in" }],
    async () => ({ models: [], source: "none" }),
    undefined,
    undefined,
    { triggerScheduler: false }
  );
  await coreB.scan();
  const wsB = coreB.workspaces.add(projB).id;
  const phoneB = new PhoneHost({ port: 0, assets: join(process.cwd(), "web"), dispatch: (m, b) => coreB.dispatch(m, b, { clientId: "mobile:peer-b" }) });
  const startedB = await phoneB.start("");

  const coreA = createCore(
    dataA,
    async () => ({ threadId: randomUUID(), text: "local", inputTokens: 1, outputTokens: 1 }),
    async () => [{ id: "codex", available: true, status: "signed_in" }],
    async () => ({ models: [], source: "none" }),
    undefined,
    undefined,
    { triggerScheduler: false }
  );
  await coreA.scan();

  t.after(async () => {
    if (releaseSecondTurn) releaseSecondTurn();
    coreA.stop();
    await phoneB.stop().catch(() => {});
    coreB.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  const rpcA = (m, b = {}) => coreA.dispatch(m, b, { clientId: "desktop" });

  await rpcA("host.connect", {
    id: "remote-b",
    name: "远端研发机 B",
    origin: startedB.origin,
    code: phoneB.issue().code,
  });

  // Create session on remote host B via host.dispatch
  const created = await rpcA("host.dispatch", {
    host_id: "remote-b",
    method: "session.create",
    body: { workspace_id: wsB, provider: "codex", prompt: "hello-remote", request_id: randomUUID() },
  });
  const remoteSid = created.session.session_id;
  assert.ok(remoteSid);

  // Enter/read remote session via host.dispatch session.get
  const detail1 = await waitFor(async () => {
    const d = await rpcA("host.dispatch", { host_id: "remote-b", method: "session.get", body: { id: remoteSid, tail_turns: 8 } });
    return d.session?.status === "idle" && d.session.events.some((e) => e.text === "REMOTE_REPLY:hello-remote") ? d.session : null;
  }, "remote session idle");

  // Save/load host-isolated draft
  await rpcA("host.draft", { host_id: "remote-b", session_id: remoteSid, text: "draft-on-B" });
  const draft = await rpcA("host.draft", { host_id: "remote-b", session_id: remoteSid });
  assert.equal(draft.text, "draft-on-B");

  // Send message that stays running, then interrupt from Host A via host.dispatch!
  holdSecondTurn = true;
  const sent = await rpcA("host.dispatch", {
    host_id: "remote-b",
    method: "session.command",
    body: { id: remoteSid, action: "send", prompt: "long-running-remote", revision: detail1.revision, request_id: randomUUID() },
  });
  await waitFor(async () => {
    const d = await rpcA("host.dispatch", { host_id: "remote-b", method: "session.get", body: { id: remoteSid, tail_turns: 8 } });
    return d.session?.status === "running" ? d.session : null;
  }, "remote session running");

  const latest = (await rpcA("host.dispatch", { host_id: "remote-b", method: "session.get", body: { id: remoteSid, tail_turns: 8 } })).session;
  await rpcA("host.dispatch", {
    host_id: "remote-b",
    method: "session.command",
    body: { id: remoteSid, action: "interrupt", revision: latest.revision, request_id: randomUUID() },
  });
  await waitFor(() => interruptedSignal, "remote abort signal");
  assert.equal(interruptedSignal, true, "remote host B actually aborted the running task");
});
