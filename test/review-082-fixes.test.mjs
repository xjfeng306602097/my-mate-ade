import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createCore } from "../dist/core.js";
import { PhoneHost } from "../dist/phone/index.js";
import { TurnCheckpoints } from "../dist/turn-checkpoints.js";
import { clearWarmWorkspacePool, runIsolatedWrites } from "../dist/dag/isolated-writes.js";
import { harnessCollabCapability } from "../dist/dag/collaboration.js";
import {
  createRemoteDraftController,
  formatRemoteSessionEvents,
  globalMonitor,
  mergeMonitorRows,
} from "../web/attention.js";

async function waitFor(fn, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 35));
  }
  throw new Error("Timed out waiting for: " + label);
}

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// =========================================================================
// P0-1a: Real session.get events ({ kind, created_at }) render visibly AND
//        Global Monitor Center merges remote hosts' sessions cleanly
// =========================================================================
test("P0-1a: Real two-host session.get events render user + assistant messages & timestamps; Global Monitor merges remote tasks", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-082-p01a-")));
  const dataA = join(base, "hostA");
  const dataB = join(base, "hostB");
  const projB = join(base, "projB");
  mkdirSync(projB, { recursive: true });

  let holdRun = false;
  let releaseRun = null;
  const coreB = createCore(
    dataB,
    async (turn) => {
      if (holdRun) {
        await new Promise((resolve) => { releaseRun = resolve; });
      }
      return { threadId: turn.threadId || randomUUID(), text: "REMOTE_VISIBLE_ANSWER:" + turn.prompt, inputTokens: 2, outputTokens: 2 };
    },
    async () => [{ id: "codex", available: true, status: "signed_in" }],
    async () => ({ models: [], source: "none" }),
    undefined, undefined, { triggerScheduler: false }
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
    undefined, undefined, { triggerScheduler: false }
  );
  await coreA.scan();

  t.after(async () => {
    if (releaseRun) releaseRun();
    coreA.stop();
    await phoneB.stop().catch(() => {});
    coreB.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  const rpcA = (m, b = {}) => coreA.dispatch(m, b, { clientId: "desktop" });
  await rpcA("host.connect", { id: "remote-b", name: "远端研发机 B", origin: startedB.origin, code: phoneB.issue().code });

  const created = await rpcA("host.dispatch", {
    host_id: "remote-b",
    method: "session.create",
    body: { workspace_id: wsB, provider: "codex", prompt: "USER_QUESTION_ALPHA", request_id: randomUUID() },
  });
  const sid = created.session.session_id;
  const detail = await waitFor(async () => {
    const d = await rpcA("host.dispatch", { host_id: "remote-b", method: "session.get", body: { id: sid, tail_turns: 8 } });
    return d.session?.status === "idle" && d.session.events.some((e) => e.text?.includes("REMOTE_VISIBLE_ANSWER")) ? d.session : null;
  }, "remote reply");

  // Feed REAL backend session.get events directly into production formatter!
  const rendered = formatRemoteSessionEvents(detail.events, esc);
  assert.ok(rendered.count >= 2, "must render real user + assistant events, got count=" + rendered.count);
  assert.doesNotMatch(rendered.html, /暂无可见对话记录/);
  assert.match(rendered.html, /USER_QUESTION_ALPHA/, "user prompt visible");
  assert.match(rendered.html, /REMOTE_VISIBLE_ANSWER:USER_QUESTION_ALPHA/, "assistant reply visible");
  assert.match(rendered.html, /我<\/strong> · /, "user timestamp rendered from created_at");
  assert.match(rendered.html, /远端 Agent<\/strong> · /, "assistant timestamp rendered from created_at");

  // Now start a running task on Host B, probe Host B, and verify Global Monitor includes it!
  holdRun = true;
  await rpcA("host.dispatch", {
    host_id: "remote-b",
    method: "session.command",
    body: { id: sid, action: "send", prompt: "LONG_MONITOR_TASK", revision: detail.revision, request_id: randomUUID() },
  });
  await waitFor(async () => {
    await rpcA("host.probe", { id: "remote-b" });
    const hosts = (await rpcA("host.list")).hosts;
    const hb = hosts.find((h) => h.id === "remote-b");
    return hb?.sessions?.some((s) => s.session_id === sid && s.status === "running") ? hosts : null;
  }, "remote running session synced to host.list");

  const hosts = (await rpcA("host.list")).hosts;
  const merged = mergeMonitorRows([], hosts);
  assert.ok(merged.some((r) => r.host_id === "remote-b" && r.session_id === sid), "mergeMonitorRows includes remote host session");

  const mon = globalMonitor({ hosts, rows: [], filterHost: "remote-b", filterStatus: "running" }, esc);
  assert.equal(mon.total, 1, "Global Monitor displays running remote host task");
  assert.match(mon.html, /data-host="remote-b"/);
  assert.match(mon.html, /data-host-name="远端研发机 B"/);
  assert.match(mon.html, new RegExp(`data-session="${sid}"`));
});

// =========================================================================
// P0-1b: Race-safe remote draft controller (rapid send <250ms, in-flight typing, dispose)
// =========================================================================
test("P0-1b: Remote draft controller never resurrects sent text after 500ms and never clobbers newer user typing", async () => {
  let serverDraft = "";
  const saves = [];
  const ctrl = createRemoteDraftController({
    debounceMs: 120,
    save: async (text) => {
      saves.push(text);
      await new Promise((r) => setTimeout(r, 25));
      serverDraft = text;
    },
  });

  // 1. Type and send within 30ms (<120ms debounce), wait 350ms -> draft MUST stay ""!
  ctrl.onInput("rapidly-sent-text");
  await new Promise((r) => setTimeout(r, 30));
  const token1 = ctrl.beginSend();
  await new Promise((r) => setTimeout(r, 20)); // simulated RPC latency
  const cleared1 = await token1.finishClear();
  assert.equal(cleared1, true);
  await new Promise((r) => setTimeout(r, 350));
  assert.equal(serverDraft, "", "old debounce timer must NEVER resurrect already-sent text");

  // 2. User types newer text while send #2 is in-flight -> late finishClear must NOT erase newer typing!
  ctrl.onInput("message-two");
  const token2 = ctrl.beginSend();
  ctrl.onInput("brand-new-followup");
  const cleared2 = await token2.finishClear();
  assert.equal(cleared2, false, "finishClear must back off when user typed newer text");
  await new Promise((r) => setTimeout(r, 220));
  assert.equal(serverDraft, "brand-new-followup", "newer user input preserved intact");

  // 3. Switch host / dispose cancels pending write cleanly
  ctrl.onInput("discarded-on-switch");
  ctrl.dispose();
  await new Promise((r) => setTimeout(r, 220));
  assert.equal(serverDraft, "brand-new-followup", "disposed controller must never write to server");
});

// =========================================================================
// P0-2: SQLite TriggerManager multi-instance concurrency (zero lost tasks & zero duplicate delivery)
// =========================================================================
test("P0-2: SQLite TriggerManager survives interleaved multi-instance create/remove/toggle/handover with ZERO lost tasks & ZERO duplicate delivery_id", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-082-p02-sqlite-")));
  const data = join(base, "data");
  const root = join(base, "proj");
  mkdirSync(root, { recursive: true });

  const calls = [];
  const makeCore = () => createCore(
    data,
    async (turn) => {
      calls.push(turn.prompt);
      return { threadId: turn.threadId || randomUUID(), text: "ok", inputTokens: 1, outputTokens: 1 };
    },
    async () => [{ id: "codex", available: true, status: "signed_in" }],
    async () => ({ models: [], source: "none" }),
    undefined, undefined, { triggerScheduler: false }
  );

  const coreA = makeCore();
  const coreB = makeCore();
  await Promise.all([coreA.scan(), coreB.scan()]);
  const ws = coreA.workspaces.add(root).id;
  t.after(() => {
    coreA.stop();
    coreB.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  // Scenario 1: Exact dual-instance create (A creates X, B creates Y -> BOTH must exist!)
  const txX = (await coreA.dispatch("trigger.create", {
    name: "任务 X", kind: "schedule", interval_seconds: 60, workspace_id: ws, prompt: "RUN_X",
  }, { clientId: "desktop" })).trigger;
  const txY = (await coreB.dispatch("trigger.create", {
    name: "任务 Y", kind: "schedule", interval_seconds: 60, workspace_id: ws, prompt: "RUN_Y",
  }, { clientId: "desktop" })).trigger;

  const listAfterBoth = (await coreA.dispatch("trigger.list", {}, { clientId: "desktop" })).items;
  assert.equal(listAfterBoth.length, 2, "creating X on A and Y on B must keep BOTH triggers");
  assert.ok(listAfterBoth.some((x) => x.id === txX.id));
  assert.ok(listAfterBoth.some((x) => x.id === txY.id));

  // Scenario 2: Exact reviewer repro: A runs slot 1 of X & releases lease -> B creates Z -> B scans -> X MUST NOT re-run!
  const slot1Ms = Date.parse(txX.next_run_at) + 1000;
  // Disable Y temporarily so only X is due in slot 1
  await coreB.dispatch("trigger.toggle", { id: txY.id, enabled: false }, { clientId: "desktop" });

  const resA = await coreA.runDueTriggers(slot1Ms);
  assert.equal(resA.length, 1);
  assert.equal(resA[0].trigger_id, txX.id);
  assert.equal(resA[0].triggered, true);
  assert.equal(calls.filter((c) => c === "RUN_X").length, 1);

  // Release A's lease
  coreA.triggers.releaseLease();

  // B creates trigger Z BEFORE scanning!
  const txZ = (await coreB.dispatch("trigger.create", {
    name: "任务 Z", kind: "webhook", workspace_id: ws, prompt: "RUN_Z",
  }, { clientId: "desktop" })).trigger;

  // B takes over lease at the exact same slot1Ms -> X must NOT run again!
  const resB = await coreB.runDueTriggers(slot1Ms);
  assert.equal(resB.length, 0, "B creating Z before handover must NEVER replay slot #1 of X");
  assert.equal(calls.filter((c) => c === "RUN_X").length, 1);

  // Concurrent duplicate webhook fire across A & B with identical delivery_id -> physically fires ONCE!
  const [f1, f2] = await Promise.all([
    coreA.dispatch("trigger.fire", { id: txZ.id, delivery_id: "same-evt-99" }, { clientId: "desktop" }),
    coreB.dispatch("trigger.fire", { id: txZ.id, delivery_id: "same-evt-99" }, { clientId: "desktop" }),
  ]);
  assert.equal(Number(f1.triggered) + Number(f2.triggered), 1, "SQLite UNIQUE constraint guarantees exactly one execution");
  assert.equal(calls.filter((c) => c === "RUN_Z").length, 1);

  // Verify A removing Y does NOT wipe X or Z
  await coreA.dispatch("trigger.delete", { id: txY.id }, { clientId: "desktop" });
  const finalList = (await coreB.dispatch("trigger.list", {}, { clientId: "desktop" })).items;
  assert.deepEqual(finalList.map((t) => t.id).sort(), [txX.id, txZ.id].sort());

  // Verify read-only CLI disables scheduler
  const cliSource = readFileSync(join(process.cwd(), "scripts", "ade-cli.mjs"), "utf8");
  assert.match(cliSource, /triggerScheduler:\s*false/, "read-only CLI must explicitly disable scheduler");
});

// =========================================================================
// P0-3a: Git repo with .gitignore + >1,000 files + binary asset + Git worktree
// =========================================================================
test("P0-3a: Git repo (.gitignore + 1,050 files + binary file) AND linked Git worktree have complete checkpoints & lossless rewind", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-082-p03a-git-")));
  const data = join(base, "data");
  const root = join(base, "repo");
  const wtRoot = join(base, "repo-wt");
  mkdirSync(join(root, "many"), { recursive: true });
  writeFileSync(join(root, ".gitignore"), "ignored.log\n");
  writeFileSync(join(root, "main.ts"), "export const v = 1;\n");
  const origBin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0xff, 0xfe]);
  writeFileSync(join(root, "logo.bin"), origBin);
  for (let i = 0; i < 1050; i++) {
    writeFileSync(join(root, "many", `m-${i}.txt`), `val-${i}\n`);
  }
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: root });
  execFileSync("git", ["add", ".gitignore", "main.ts", "logo.bin"], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });
  execFileSync("git", ["worktree", "add", "-q", "-b", "wt-branch", wtRoot], { cwd: root });

  const cps = new TurnCheckpoints(data);
  t.after(() => {
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  const sid1 = "ade_" + "1".repeat(64);
  const cp1 = cps.capture(sid1, 2, "ws-main", root);
  assert.ok(cp1);
  assert.equal(cp1.storage, "git_blob_store", "Git repo uses raw-byte git_blob_store storage");
  assert.equal(cp1.complete, true, "Git repo with .gitignore + 1,050 files + binary logo.bin is COMPLETE");
  assert.ok(Object.keys(cp1.files).length >= 1053);

  // Mutate .gitignore, binary file, main.ts, and add extra.txt
  writeFileSync(join(root, ".gitignore"), "ignored.log\n*.tmp\n");
  writeFileSync(join(root, "logo.bin"), Buffer.from([0x00, 0x99, 0x88, 0x77]));
  writeFileSync(join(root, "main.ts"), "export const v = 2;\n");
  writeFileSync(join(root, "extra.txt"), "added-in-turn-2\n");

  const prev = cps.previewRewind(sid1, 2, "ws-main", root);
  assert.equal(prev.checkpoint_complete, true);
  assert.ok(prev.preview_token);
  assert.equal(prev.file_diffs.length, 4);

  cps.restoreToCheckpoint(sid1, 2, "ws-main", root, prev.preview_token);
  assert.equal(readFileSync(join(root, ".gitignore"), "utf8"), "ignored.log\n");
  assert.deepEqual(readFileSync(join(root, "logo.bin")), origBin, "binary file restored byte-for-byte");
  assert.equal(readFileSync(join(root, "main.ts"), "utf8"), "export const v = 1;\n");
  assert.equal(existsSync(join(root, "extra.txt")), false);

  // Linked Git worktree (.git is a FILE, not directory!) must also be complete & rewind cleanly
  const sid2 = "ade_" + "2".repeat(64);
  const cpWt = cps.capture(sid2, 2, "ws-wt", wtRoot);
  assert.ok(cpWt);
  assert.equal(cpWt.complete, true, "Linked Git worktree checkpoint must be complete");
  writeFileSync(join(wtRoot, "main.ts"), "export const v = 99;\n");
  const prevWt = cps.previewRewind(sid2, 2, "ws-wt", wtRoot);
  assert.equal(prevWt.checkpoint_complete, true);
  cps.restoreToCheckpoint(sid2, 2, "ws-wt", wtRoot, prevWt.preview_token);
  assert.equal(readFileSync(join(wtRoot, "main.ts"), "utf8"), "export const v = 1;\n");
});

// =========================================================================
// P0-3b: Double I/O fault injection (write fail + undo fail) + restart recovery!
// =========================================================================
test("P0-3b: Double I/O fault injection persists rollback_incomplete journal, lists affected files, blocks session send across restart, and recovers cleanly", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-082-p03b-fault-")));
  const data = join(base, "data");
  const root = join(base, "proj");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "a.txt"), "v1-a\n");
  writeFileSync(join(root, "z.txt"), "v1-z\n");

  let turnNo = 0;
  const makeCore = () => createCore(
    data,
    async (turn) => {
      turnNo += 1;
      if (turnNo === 2) {
        writeFileSync(join(root, "a.txt"), "v2-a\n");
        writeFileSync(join(root, "z.txt"), "v2-z\n");
      }
      return { threadId: turn.threadId || randomUUID(), text: `turn-${turnNo}`, inputTokens: 1, outputTokens: 1 };
    },
    async () => [{ id: "codex", available: true, status: "signed_in" }],
    async () => ({ models: [], source: "none" }),
    undefined, undefined, { triggerScheduler: false }
  );

  let core = makeCore();
  await core.scan();
  const ws = core.workspaces.add(root).id;
  t.after(() => {
    core?.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });
  const rpc = (m, b = {}) => core.dispatch(m, b, { clientId: "desktop" });

  // Turn 1 & Turn 2
  const created = await rpc("session.create", { request_id: randomUUID(), provider: "codex", workspace_id: ws, prompt: "t1" });
  const sid = created.session.session_id;
  const after1 = await waitFor(async () => {
    const s = (await rpc("session.get", { id: sid })).session;
    return s.status === "idle" && s.events.some((e) => e.text === "turn-1") ? s : null;
  }, "turn 1");
  const seq1 = after1.events.length;

  await rpc("session.command", { id: sid, action: "send", prompt: "t2", revision: after1.revision, request_id: randomUUID() });
  const after2 = await waitFor(async () => {
    const s = (await rpc("session.get", { id: sid })).session;
    return s.status === "idle" && s.events.some((e) => e.text === "turn-2") ? s : null;
  }, "turn 2");

  const prev = await rpc("session.command", { id: sid, action: "rewind_preview", to_sequence: seq1 });
  assert.equal(prev.checkpoint_complete, true);

  // Inject DOUBLE I/O fault directly into TurnCheckpoints on the real session dataDir:
  // 1) a.txt write succeeds (disk becomes v1-a), z.txt write fails (EACCES)
  // 2) undo restore of a.txt ALSO fails (EIO)
  const cps = new TurnCheckpoints(data);
  let thrown = null;
  try {
    cps.restoreToCheckpoint(sid, seq1, ws, root, prev.preview_token, {
      writeAtomic(targetPath, bytes) {
        if (targetPath.endsWith("z.txt")) throw Object.assign(new Error("EACCES injected on z.txt"), { code: "EACCES" });
        writeFileSync(targetPath, bytes);
      },
      restoreBackup(targetPath) {
        if (targetPath.endsWith("a.txt")) throw Object.assign(new Error("EIO injected on undo a.txt"), { code: "EIO" });
      },
    });
  } catch (err) {
    thrown = err;
  }

  assert.ok(thrown, "double I/O fault must throw");
  assert.match(thrown.message, /未完整完成/, "must clearly state rollback was incomplete");
  assert.match(thrown.message, /a\.txt/, "must list affected unrecovered file a.txt");
  assert.doesNotMatch(thrown.message, /已回滚全部改动/, "must NEVER claim full rollback when undo failed");

  // Real disk state is indeed mixed (a.txt = v1, z.txt = v2)
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "v1-a\n");
  assert.equal(readFileSync(join(root, "z.txt"), "utf8"), "v2-z\n");

  // Simulate HOST RESTART! Fresh core instance must detect pending rollback_incomplete journal!
  core.stop();
  core = makeCore();
  await core.scan();
  const rpcRestart = (m, b = {}) => core.dispatch(m, b, { clientId: "desktop" });

  const prevAfterRestart = await rpcRestart("session.command", { id: sid, action: "rewind_preview", to_sequence: seq1 });
  assert.equal(prevAfterRestart.checkpoint_complete, false, "pending incomplete rollback must block assuming complete state");
  assert.equal(prevAfterRestart.pending_recovery?.status, "rollback_incomplete");
  assert.deepEqual(prevAfterRestart.pending_recovery?.unrecovered_paths, ["a.txt"]);

  // Session MUST NOT allow normal send while rollback_incomplete is unresolved!
  await assert.rejects(
    () => rpcRestart("session.command", { id: sid, action: "send", prompt: "keep going", revision: after2.revision, request_id: randomUUID() }),
    /未完整恢复.*a\.txt/,
    "session send must be blocked until pending recovery is resolved"
  );

  // Execute rewind_recover -> restores a.txt from persisted backup back to v2-a and clears journal!
  const rec = await rpcRestart("session.command", { id: sid, action: "rewind_recover" });
  assert.deepEqual(rec.still_unrecovered, []);
  assert.equal(rec.pending_recovery, null);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "v2-a\n", "a.txt cleanly recovered from durable backup");
  assert.equal(readFileSync(join(root, "z.txt"), "utf8"), "v2-z\n");
});

// =========================================================================
// P1-1: ACP model identity separation (unreported / mismatch / rejected / confirmed)
// =========================================================================
test("P1-1: Extended ACP strictly separates Selected / Requested / Confirmed models across all 4 server behaviors", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-082-p11-acp-")));
  const data = join(base, "data");
  const root = join(base, "proj");
  mkdirSync(root, { recursive: true });

  const makeAcpScript = (name, mode) => {
    const file = join(base, `${name}.mjs`);
    writeFileSync(file, `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
let sid = "${name}-sid";
let currentModel = ${mode === "unreported" ? "null" : '"engine-default"'};
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (msg.method === "session/new") {
    return send({
      id: msg.id,
      result: currentModel ? { sessionId: sid, models: { currentModelId: currentModel } } : { sessionId: sid },
    });
  }
  if (msg.method === "session/set_model") {
    if ("${mode}" === "rejected") {
      return send({ id: msg.id, error: { code: -32001, message: "Model switch not permitted" } });
    }
    if ("${mode}" === "mismatch") {
      // Accepts RPC but keeps engine-default!
      return send({ id: msg.id, result: { models: { currentModelId: "engine-default" } } });
    }
    if ("${mode}" === "confirmed") {
      currentModel = msg.params.modelId;
      return send({ id: msg.id, result: { models: { currentModelId: currentModel } } });
    }
    // unreported: accepts silently without returning any model identity
    return send({ id: msg.id, result: {} });
  }
  if (msg.method === "session/prompt") {
    send({
      method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK_${mode}" } } },
    });
    return send({ id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`);
    return file;
  };

  const modes = ["unreported", "mismatch", "rejected", "confirmed"];
  const scripts = Object.fromEntries(modes.map((m) => [m, makeAcpScript("acp-" + m, m)]));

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
            criteria: [{ id: "c1", title: "verify 4 model identity cases" }],
            nodes: modes.map((m) => ({
              id: m, name: "Case " + m, kind: "inspect", agent: "ext:acp-" + m, model: "chosen-test",
              depends_on: [], instruction: "run " + m,
            })),
            reviewer: { provider: "codex", reason: "review" },
          }),
          inputTokens: 1, outputTokens: 1,
        };
      }
      return { threadId: tid, text: "done", inputTokens: 1, outputTokens: 1 };
    },
    async () => [{ id: "codex", available: true, status: "signed_in" }],
    async () => ({ models: [], source: "none" }),
    undefined, undefined, { triggerScheduler: false }
  );
  t.after(() => {
    core.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  await core.scan();
  const ws = core.workspaces.add(root).id;
  const rpc = (m, b = {}) => core.dispatch(m, b, { clientId: "desktop" });

  for (const m of modes) {
    await rpc("adapter.save", { id: "acp-" + m, name: "ACP-" + m, kind: "acp", command: process.execPath, args: [scripts[m]], model: "chosen-test", enabled: true });
  }

  const created = await rpc("session.create", {
    request_id: randomUUID(), provider: "codex", workspace_id: ws, prompt: "test 4 ACP model behaviors",
    team: { orchestration: "dag", routing: "auto", confirmPlan: true, auto: false, reviewPolicy: "auto", independentReview: true, parallelism: 4 },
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

  const getAttempt = (m) => ready.team.steps.find((s) => s.id === "r1-task-" + m).attempts.at(-1);

  // 1. Unreported: NEVER fabricates chosen-test as reportedModel!
  const aUnrep = getAttempt("unreported");
  assert.equal(aUnrep.reportedModel, undefined, "unreported server must leave reportedModel undefined");
  assert.equal(aUnrep.route.selected_model, "chosen-test");
  assert.equal(aUnrep.route.requested_model, "chosen-test");
  assert.equal(aUnrep.route.confirmed_model, undefined);
  assert.equal(aUnrep.route.model_status, "unconfirmed");
  assert.equal(aUnrep.route.actual_backend, "unknown");

  // 2. Mismatch: server confirmed engine-default instead of chosen-test!
  const aMis = getAttempt("mismatch");
  assert.equal(aMis.reportedModel, "engine-default");
  assert.equal(aMis.route.selected_model, "chosen-test");
  assert.equal(aMis.route.requested_model, "chosen-test");
  assert.equal(aMis.route.confirmed_model, "engine-default");
  assert.equal(aMis.route.model_status, "mismatch");
  assert.equal(aMis.route.actual_backend, "unknown");

  // 3. Rejected: server refused session/set_model!
  const aRej = getAttempt("rejected");
  assert.equal(aRej.reportedModel, "engine-default");
  assert.equal(aRej.route.selected_model, "chosen-test");
  assert.equal(aRej.route.requested_model, "chosen-test");
  assert.equal(aRej.route.confirmed_model, "engine-default");
  assert.equal(aRej.route.model_status, "switch_rejected");

  // 4. Confirmed: server switched and confirmed chosen-test!
  const aConf = getAttempt("confirmed");
  assert.equal(aConf.reportedModel, "chosen-test");
  assert.equal(aConf.route.selected_model, "chosen-test");
  assert.equal(aConf.route.requested_model, "chosen-test");
  assert.equal(aConf.route.confirmed_model, "chosen-test");
  assert.equal(aConf.route.model_status, "confirmed");
  assert.equal(aConf.route.actual_backend, "verified");

  // Honest per-harness collab capability check
  assert.equal(harnessCollabCapability("ext:acp-confirmed", "acp").delivery, "live_push");
  assert.equal(harnessCollabCapability("antigravity").delivery, "next_turn_inject");
  assert.equal(harnessCollabCapability("codex").delivery, "next_turn_inject");
  assert.equal(harnessCollabCapability("host").delivery, "unsupported");
});

// =========================================================================
// Structural Upgrade: Parallel Prepare Progress + Warm Workspace Reuse Pool
// =========================================================================
test("Structural: runIsolatedWrites emits live prepare progress and Warm Workspace Reuse Pool cleanly syncs Wave 2 without leaking dirty files", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-082-pool-")));
  const root = join(base, "proj");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "base.txt"), "base-v1\n");
  for (let i = 0; i < 40; i++) writeFileSync(join(root, "src", `f-${i}.txt`), `init-${i}\n`);

  t.after(() => {
    clearWarmWorkspacePool(root);
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  // Wave 1 (cold): populates pool & emits progress phases
  const phases1 = [];
  const proof1 = { files: new Map() };
  const ok1 = await runIsolatedWrites(
    root,
    [
      async (folder) => { writeFileSync(join(folder, "src", "w1-a.txt"), "from-w1-a\n"); },
      async (folder) => { writeFileSync(join(folder, "src", "w1-b.txt"), "from-w1-b\n"); },
    ],
    new AbortController().signal,
    undefined,
    true,
    () => {},
    proof1,
    {
      reusePool: true,
      onPrepareProgress: (p) => phases1.push(p.phase),
    }
  );
  assert.equal(ok1, true);
  assert.ok(phases1.includes("scanning") && phases1.includes("materializing") && phases1.includes("ready"));
  assert.equal(proof1.metrics?.reused_workers ?? 0, 0);
  assert.equal(readFileSync(join(root, "src", "w1-a.txt"), "utf8"), "from-w1-a\n");
  assert.equal(readFileSync(join(root, "src", "w1-b.txt"), "utf8"), "from-w1-b\n");

  // External change on root before Wave 2: warm pool MUST pick up root changes & NOT leak dirty files!
  writeFileSync(join(root, "src", "base.txt"), "base-v2\n");
  rmSync(join(root, "src", "w1-b.txt"));

  const phases2 = [];
  const proof2 = { files: new Map() };
  let sawUpdatedBase = false;
  let sawRemovedW1B = false;
  const ok2 = await runIsolatedWrites(
    root,
    [
      async (folder) => {
        sawUpdatedBase = readFileSync(join(folder, "src", "base.txt"), "utf8") === "base-v2\n";
        sawRemovedW1B = !existsSync(join(folder, "src", "w1-b.txt"));
        writeFileSync(join(folder, "src", "w2-a.txt"), "from-w2-a\n");
      },
      async (folder) => {
        writeFileSync(join(folder, "src", "w2-b.txt"), "from-w2-b\n");
      },
    ],
    new AbortController().signal,
    undefined,
    true,
    () => {},
    proof2,
    {
      reusePool: true,
      onPrepareProgress: (p) => phases2.push(p.phase),
    }
  );
  assert.equal(ok2, true);
  assert.ok(phases2.includes("scanning") && phases2.includes("syncing_pool") && phases2.includes("ready"));
  assert.equal(proof2.metrics?.reused_workers, 2, "Wave 2 must reuse both pooled workspace folders");
  assert.equal(sawUpdatedBase, true, "warm slot must sync modified root file base.txt -> base-v2");
  assert.equal(sawRemovedW1B, true, "warm slot must delete file removed from root");
  assert.equal(readFileSync(join(root, "src", "w2-a.txt"), "utf8"), "from-w2-a\n");
  assert.equal(readFileSync(join(root, "src", "w2-b.txt"), "utf8"), "from-w2-b\n");
});
