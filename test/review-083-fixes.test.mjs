import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createCore } from "../dist/core.js";
import { TriggerManager } from "../dist/triggers.js";
import { TurnCheckpoints } from "../dist/turn-checkpoints.js";
import { postAgentMessage } from "../dist/dag/collaboration.js";

async function waitFor(fn, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 35));
  }
  throw new Error("Timed out waiting for: " + label);
}

// =========================================================================
// P0-1: SQLite legacy migration idempotency (deleted triggers NEVER resurrect!)
// =========================================================================
test("P0-1: Legacy triggers.json migrates once atomically; deleting last trigger NEVER resurrects after restart even with triggers.json still on disk", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-083-p01-mig-")));
  const data = join(base, "data");
  mkdirSync(data, { recursive: true });
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

  const legacyDueIso = "2026-12-14T10:00:00.000Z";
  const legacyJson = join(data, "triggers.json");
  writeFileSync(legacyJson, JSON.stringify({
    version: 1,
    items: [{
      id: "trg_legacy_001",
      kind: "schedule",
      direction: "inbound",
      name: "旧版每日巡检",
      enabled: true,
      prompt: "LEGACY_PING",
      interval_seconds: 60,
      misfire_policy: "skip",
      public_endpoint: false,
      created_at: "2026-12-14T09:59:00.000Z",
      next_run_at: legacyDueIso,
      seen_deliveries: [],
      runs: [],
    }],
  }));

  // 1. Concurrent first-start across two TriggerManager instances on legacy JSON
  const tm1 = new TriggerManager(data);
  const tm2 = new TriggerManager(data);
  const [list1, list2] = [tm1.list(), tm2.list()];
  assert.equal(list1.length, 1);
  assert.equal(list2.length, 1);
  assert.equal(list1[0].id, "trg_legacy_001");
  assert.equal(existsSync(legacyJson + ".migrated.bak"), true, "auditable migration backup preserved");

  // 2. User deletes the ONLY trigger (SQLite triggers table is now empty, while legacy triggers.json remains on disk!)
  tm1.remove("trg_legacy_001");
  assert.equal(tm1.list().length, 0);
  assert.equal(existsSync(legacyJson), true, "original triggers.json still on disk");

  // 3. Restart fresh TriggerManager instances multiple times & scan at due timestamp -> MUST stay 0 & NEVER execute!
  let executions = 0;
  for (let restart = 0; restart < 3; restart++) {
    const fresh = new TriggerManager(data);
    assert.equal(fresh.list().length, 0, `restart #${restart + 1}: deleted legacy trigger must NOT resurrect`);
    const ran = await fresh.scanDue(
      () => ({ exists: true }),
      async () => { executions += 1; return {}; },
      Date.parse(legacyDueIso) + 5000
    );
    assert.equal(ran.length, 0);
    fresh.close();
  }
  assert.equal(executions, 0, "deleted trigger must NEVER call model after restart");
});

// =========================================================================
// P0-2: Surgical recovery never overwrites untouched/manual edits + UI wiring
// =========================================================================
test("P0-2: Surgical abnormal recovery preserves user manual edit on untouched z.txt, protects manual edit on unrecovered a.txt, handles crash journal & idempotent retry", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-083-p02-rec-")));
  const data = join(base, "data");
  const root = join(base, "proj");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "a.txt"), "v1-a\n");
  writeFileSync(join(root, "z.txt"), "v1-z\n");
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

  const cps = new TurnCheckpoints(data);
  const sid = "ade_" + "a".repeat(64);
  cps.capture(sid, 2, "ws1", root);

  // Turn 2 mutates both files
  writeFileSync(join(root, "a.txt"), "v2-a\n");
  writeFileSync(join(root, "z.txt"), "v2-z\n");
  cps.capture(sid, 4, "ws1", root);

  const prev = cps.previewRewind(sid, 2, "ws1", root);
  assert.equal(prev.checkpoint_complete, true);

  // Exact reviewer repro: a.txt writes (v1-a), z.txt write fails (never touched!), a.txt undo fails!
  assert.throws(() => {
    cps.restoreToCheckpoint(sid, 2, "ws1", root, prev.preview_token, {
      writeAtomic(targetPath, bytes) {
        if (targetPath.endsWith("z.txt")) throw Object.assign(new Error("EACCES z.txt"), { code: "EACCES" });
        writeFileSync(targetPath, bytes);
      },
      restoreBackup(targetPath) {
        if (targetPath.endsWith("a.txt")) throw Object.assign(new Error("EIO undo a.txt"), { code: "EIO" });
      },
    });
  }, /未完整完成.*a\.txt/);

  // User manually edits untouched z.txt AFTER the failure!
  writeFileSync(join(root, "z.txt"), "USER_MANUAL_EDIT_ON_Z\n");

  // Fresh TurnCheckpoints after restart executes surgical recovery:
  const cpsRestart = new TurnCheckpoints(data);
  const pending = cpsRestart.getPendingRecovery(sid);
  assert.ok(pending);
  assert.deepEqual(pending.unrecovered_paths, ["a.txt"]);

  const rec = cpsRestart.recoverPending(sid, root, { op_id: pending.op_id, workspace_id: "ws1" });
  assert.deepEqual(rec.still_unrecovered, []);
  assert.deepEqual(rec.manual_conflicts, []);
  assert.deepEqual(rec.recovered, ["a.txt"]);
  assert.ok(rec.preserved_untouched.includes("z.txt"), "z.txt must be explicitly preserved untouched");
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "v2-a\n", "unrecovered a.txt restored from backup");
  assert.equal(readFileSync(join(root, "z.txt"), "utf8"), "USER_MANUAL_EDIT_ON_Z\n", "user's manual edit on z.txt MUST NOT be overwritten!");

  // Duplicate recovery call is idempotent
  const dup = cpsRestart.recoverPending(sid, root);
  assert.equal(dup.already_clean, true);

  // Bonus test: User manually edits even the UNRECOVERED file a.txt -> default recovery MUST preserve & report manual_conflicts!
  writeFileSync(join(root, "z.txt"), "v2-z\n");
  const prev2 = cpsRestart.previewRewind(sid, 2, "ws1", root);
  assert.throws(() => {
    cpsRestart.restoreToCheckpoint(sid, 2, "ws1", root, prev2.preview_token, {
      writeAtomic(targetPath, bytes) {
        if (targetPath.endsWith("z.txt")) throw new Error("EACCES");
        writeFileSync(targetPath, bytes);
      },
      restoreBackup() { throw new Error("EIO"); },
    });
  });
  writeFileSync(join(root, "a.txt"), "USER_MANUAL_FIX_ON_A\n");
  const conflictRes = cpsRestart.recoverPending(sid, root, { workspace_id: "ws1" });
  assert.equal(conflictRes.manual_conflicts.length, 1);
  assert.equal(conflictRes.manual_conflicts[0].path, "a.txt");
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "USER_MANUAL_FIX_ON_A\n", "manual edit on a.txt must NOT be clobbered without confirmation");

  // User chooses keep_manual: true -> preserves manual edit and clears journal cleanly!
  const keepRes = cpsRestart.recoverPending(sid, root, { workspace_id: "ws1", keep_manual: true });
  assert.equal(keepRes.manual_conflicts.length, 0);
  assert.equal(cpsRestart.getPendingRecovery(sid), null);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "USER_MANUAL_FIX_ON_A\n");

  // Frontend recovery UI wiring check (shared by Desktop & Android, modularized into web/ops-panels.js)
  const appJs = readFileSync(join(process.cwd(), "web", "app.js"), "utf8");
  const opsJs = readFileSync(join(process.cwd(), "web", "ops-panels.js"), "utf8");
  assert.match(appJs, /openRewindRecoveryDialog\(/);
  assert.match(opsJs, /export async function openRewindRecoveryDialog\(/);
  assert.match(opsJs, /action:\s*"rewind_recover"/);
  assert.match(opsJs, /id="rewind-recover-safe"/);
  assert.match(opsJs, /id="rewind-recover-keep"/);
  assert.match(opsJs, /id="rewind-recover-force"/);
});

// =========================================================================
// P0-3: Git snapshot includes tracked-even-if-gitignored, preserves exact CRLF/LF & binary,
//       never fails with git add Permission denied, and explicitly reports degradation reasons
// =========================================================================
test("P0-3: Git snapshot captures tracked+gitignored files, preserves exact CRLF/LF & binary bytes under core.autocrlf=true, handles 1,050 files & worktrees, and reports sensitive degradation", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-083-p03-git-")));
  const data = join(base, "data");
  const root = join(base, "repo");
  const wtRoot = join(base, "repo-wt");
  mkdirSync(join(root, "many"), { recursive: true });

  // Exact CRLF & LF & binary & tracked-but-gitignored files!
  const crlfBytes = Buffer.from("line1\r\nline2\r\nline3\r\n", "utf8");
  const lfBytes = Buffer.from("unix1\nunix2\nunix3\n", "utf8");
  const binBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a, 0xff, 0x00, 0x7f]);
  writeFileSync(join(root, ".gitignore"), "tracked.txt\nignored-untracked.log\n");
  writeFileSync(join(root, "tracked.txt"), "TRACKED_ORIGINAL_CONTENT\n");
  writeFileSync(join(root, "ignored-untracked.log"), "should-be-ignored\n");
  writeFileSync(join(root, "crlf.txt"), crlfBytes);
  writeFileSync(join(root, "lf.txt"), lfBytes);
  writeFileSync(join(root, "logo.bin"), binBytes);
  for (let i = 0; i < 1050; i++) {
    writeFileSync(join(root, "many", `f-${i}.txt`), `bulk-${i}\r\n`);
  }

  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
  // Explicitly turn ON core.autocrlf=true as in the reviewer's repro!
  execFileSync("git", ["config", "core.autocrlf", "true"], { cwd: root });
  execFileSync("git", ["add", ".gitignore", "crlf.txt", "lf.txt", "logo.bin"], { cwd: root });
  execFileSync("git", ["add", "-f", "tracked.txt"], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });
  // Re-write exact raw CRLF/LF on working tree in case git commit touched timestamps
  writeFileSync(join(root, "crlf.txt"), crlfBytes);
  writeFileSync(join(root, "lf.txt"), lfBytes);
  execFileSync("git", ["worktree", "add", "-q", "-b", "wt-check", wtRoot], { cwd: root });
  writeFileSync(join(wtRoot, "crlf.txt"), crlfBytes);

  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

  const cps = new TurnCheckpoints(data);
  const sid = "ade_" + "b".repeat(64);
  const t0 = Date.now();
  const cp = cps.capture(sid, 2, "ws-git", root);
  const captureMs = Date.now() - t0;

  assert.ok(cp);
  assert.equal(cp.storage, "git_blob_store");
  assert.equal(cp.complete, true, "Git repo with tracked+gitignored + CRLF + binary + 1,050 files must be COMPLETE");
  assert.ok(cp.files["tracked.txt"], "tracked.txt matching .gitignore MUST be in checkpoint");
  assert.equal(cp.files["ignored-untracked.log"], undefined, "untracked ignored file excluded");
  assert.ok(captureMs < 15000, `capture of 1,055 files should be fast (was ${captureMs}ms)`);

  // Mutate all 4 special files (flip CRLF->LF, LF->CRLF, overwrite tracked.txt & logo.bin)
  writeFileSync(join(root, "tracked.txt"), "TRACKED_MUTATED\n");
  writeFileSync(join(root, "crlf.txt"), Buffer.from("line1\nline2\nline3\n", "utf8"));
  writeFileSync(join(root, "lf.txt"), Buffer.from("unix1\r\nunix2\r\nunix3\r\n", "utf8"));
  writeFileSync(join(root, "logo.bin"), Buffer.from([0x01, 0x02, 0x03]));

  const prev = cps.previewRewind(sid, 2, "ws-git", root);
  assert.equal(prev.checkpoint_complete, true);
  assert.equal(prev.file_diffs.length, 4);

  cps.restoreToCheckpoint(sid, 2, "ws-git", root, prev.preview_token);
  assert.equal(readFileSync(join(root, "tracked.txt"), "utf8"), "TRACKED_ORIGINAL_CONTENT\n", "tracked+gitignored file restored!");
  assert.deepEqual(readFileSync(join(root, "crlf.txt")), crlfBytes, "CRLF raw bytes preserved identically even with core.autocrlf=true!");
  assert.deepEqual(readFileSync(join(root, "lf.txt")), lfBytes, "LF raw bytes preserved identically!");
  assert.deepEqual(readFileSync(join(root, "logo.bin")), binBytes, "binary raw bytes restored byte-for-byte!");

  // Linked worktree also preserves raw CRLF cleanly
  const sidWt = "ade_" + "c".repeat(64);
  const cpWt = cps.capture(sidWt, 2, "ws-wt", wtRoot);
  assert.equal(cpWt.complete, true);
  writeFileSync(join(wtRoot, "crlf.txt"), Buffer.from("changed\n", "utf8"));
  const prevWt = cps.previewRewind(sidWt, 2, "ws-wt", wtRoot);
  cps.restoreToCheckpoint(sidWt, 2, "ws-wt", wtRoot, prevWt.preview_token);
  assert.deepEqual(readFileSync(join(wtRoot, "crlf.txt")), crlfBytes);

  // Sensitive file (.env.local) MUST be filtered BEFORE storing & report explicit degrade_reason!
  writeFileSync(join(root, ".env.local"), "SECRET_KEY=super-secret\n");
  const cpSensitive = cps.capture(sid, 6, "ws-git", root);
  assert.equal(cpSensitive.complete, false);
  assert.equal(cpSensitive.files[".env.local"], undefined, "sensitive file must never enter checkpoint");
  assert.match(cpSensitive.degrade_reason || "", /敏感|受限/, "degradation reason explicitly reported");
});

// =========================================================================
// P1-1: ACP silent switch empty ack `{}` clears stale initial `engine-default`!
// =========================================================================
test("P1-1: ACP server returning initial engine-default then empty {} ack on set_model clears stale confirmed model to unconfirmed", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-083-p11-silent-")));
  const data = join(base, "data");
  const root = join(base, "proj");
  mkdirSync(root, { recursive: true });

  const scriptSilent = join(base, "acp-silent-switch.mjs");
  writeFileSync(scriptSilent, `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
let sid = "acp-silent-1";
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (msg.method === "session/new") return send({ id: msg.id, result: { sessionId: sid, models: { currentModelId: "engine-default" } } });
  if (msg.method === "session/set_model") return send({ id: msg.id, result: {} });
  if (msg.method === "session/prompt") {
    send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SILENT_ACK_OK" } } } });
    return send({ id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`);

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
            criteria: [{ id: "c1", title: "silent switch check" }],
            nodes: [{ id: "s1", name: "Silent Switch", kind: "inspect", agent: "ext:acp-silent", model: "chosen-test", depends_on: [], instruction: "run" }],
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
  await rpc("adapter.save", { id: "acp-silent", name: "ACP-Silent", kind: "acp", command: process.execPath, args: [scriptSilent], model: "chosen-test", enabled: true });

  const created = await rpc("session.create", {
    request_id: randomUUID(), provider: "codex", workspace_id: ws, prompt: "test silent switch",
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

  const att = ready.team.steps.find((s) => s.id === "r1-task-s1").attempts.at(-1);
  assert.equal(att.route.selected_model, "chosen-test");
  assert.equal(att.route.requested_model, "chosen-test");
  assert.equal(att.route.confirmed_model, undefined, "stale engine-default must NOT remain confirmed after empty switch ack");
  assert.equal(att.reportedModel, undefined, "reportedModel must be cleared when unconfirmed");
  assert.equal(att.route.model_status, "unconfirmed");
  assert.equal(att.route.actual_backend, "unknown");
});

// =========================================================================
// P1-2: Completed-peer consultation opt-in, unified deadline, budget & late replies
// =========================================================================
test("P1-2: Asking completed peer without opt-in times out with 0 extra calls; slow opt-in consult aborts at unified deadline; late replies preserve timed_out", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-083-p12-consult-")));
  const data = join(base, "data");
  const root = join(base, "proj");
  mkdirSync(root, { recursive: true });

  // ACP Node A:
  // 1) Asks already-completed design node WITHOUT consult_completed (timeout 120ms) -> MUST get timed_out & 0 extra calls!
  // 2) Asks already-completed design node WITH consult_completed: true (timeout 120ms), while design mock takes 450ms -> MUST abort & get timed_out!
  const scriptA = join(base, "acp-ask-deadline.mjs");
  writeFileSync(scriptA, `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
let sid = "acp-dl-1";
let pendingPromptId = null;
let r1 = "";
let r2 = "";
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (msg.method === "session/new") return send({ id: msg.id, result: { sessionId: sid } });
  if (msg.method === "session/prompt") {
    pendingPromptId = msg.id;
    // Call 1: NO consult_completed opt-in -> must NOT wake completed peer, must return timed_out!
    return send({
      id: "ask-no-optin",
      method: "ade/collab",
      params: {
        action: "agent_message",
        message_id: "m-no-optin",
        to_node: "r1-task-design",
        kind: "request",
        body: "Ping without opt-in",
        wait_for_reply: true,
        timeout_ms: 120,
      },
    });
  }
  if (msg.id === "ask-no-optin") {
    r1 = msg.result?.status || "unknown";
    // Call 2: WITH consult_completed: true, 120ms deadline while peer takes 450ms -> MUST abort & return timed_out!
    return send({
      id: "ask-slow-consult",
      method: "ade/collab",
      params: {
        action: "agent_message",
        message_id: "m-slow-consult",
        to_node: "r1-task-design",
        kind: "request",
        body: "SLOW_CONSULT_REQUEST",
        wait_for_reply: true,
        consult_completed: true,
        timeout_ms: 120,
      },
    });
  }
  if (msg.id === "ask-slow-consult") {
    r2 = msg.result?.status || "unknown";
    send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "R1:" + r1 + "|R2:" + r2 } } } });
    return send({ id: pendingPromptId, result: { stopReason: "end_turn" } });
  }
});
`);

  let consultCalls = 0;
  let consultAborted = false;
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
            criteria: [{ id: "c1", title: "verify deadline & opt-in" }],
            nodes: [
              { id: "design", name: "Design", kind: "inspect", agent: "codex", depends_on: [], instruction: "design" },
              { id: "impl", name: "Impl", kind: "inspect", agent: "ext:acp-dl", depends_on: ["design"], instruction: "ask" },
            ],
            reviewer: { provider: "codex", reason: "review" },
          }),
          inputTokens: 1, outputTokens: 1,
        };
      }
      if (turn.prompt.includes("SLOW_CONSULT_REQUEST")) {
        consultCalls += 1;
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 600);
          turn.signal.addEventListener("abort", () => {
            clearTimeout(timer);
            consultAborted = true;
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          }, { once: true });
        });
        return { threadId: tid, text: "TOO_LATE_ANSWER", inputTokens: 1, outputTokens: 1 };
      }
      if (turn.prompt.includes("Ping without opt-in")) {
        consultCalls += 1;
        return { threadId: tid, text: "SHOULD_NEVER_BE_CALLED", inputTokens: 1, outputTokens: 1 };
      }
      return { threadId: tid, text: "DESIGN_DONE", inputTokens: 1, outputTokens: 1 };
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
  await rpc("adapter.save", { id: "acp-dl", name: "ACP-DL", kind: "acp", command: process.execPath, args: [scriptA], enabled: true });

  const created = await rpc("session.create", {
    request_id: randomUUID(), provider: "codex", workspace_id: ws, prompt: "test consult deadline",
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

  const impl = ready.team.steps.find((s) => s.id === "r1-task-impl");
  assert.match(impl.summary, /R1:timed_out\|R2:timed_out/, "both non-opt-in AND slow opt-in consult MUST time out cleanly");
  assert.equal(consultCalls, 1, "non-opt-in call must NOT invoke completed peer; only opt-in consult invoked it once");
  assert.equal(consultAborted, true, "slow opt-in consultation was aborted at the unified 120ms deadline");

  // Verify late reply arriving AFTER timed_out preserves status = "timed_out" and records late_reply_body!
  const mockTeam = structuredClone(ready.team);
  const lateMsg = postAgentMessage(mockTeam, {
    from_node: "r1-task-design",
    to_node: "r1-task-impl",
    round: mockTeam.round,
    kind: "reply",
    in_reply_to: "m-no-optin",
    body: "ARRIVED_AFTER_TIMEOUT",
    sender_bound_by_host: true,
  });
  const origReq = mockTeam.mailbox.find((m) => m.id === "m-no-optin");
  assert.equal(origReq.status, "timed_out", "late reply must NOT flip timed_out back to replied");
  assert.equal(origReq.late_reply_body, "ARRIVED_AFTER_TIMEOUT");
  assert.equal(lateMsg.late_reply, true);
});
