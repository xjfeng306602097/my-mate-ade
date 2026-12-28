import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AdapterStore,
  extractAcpPermissionPrompt,
  resolveAcpPermissionOutcome,
  runAcpAdapter,
} from "../dist/adapters.js";
import { createCore } from "../dist/core.js";
import { Permissions } from "../dist/permissions.js";

function writeMockAcpPermissionServer(filePath) {
  writeFileSync(
    filePath,
    [
      'import readline from "node:readline";',
      'const rl = readline.createInterface({ input: process.stdin });',
      'const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");',
      'const pending = new Map();',
      'let seq = 10;',
      'let currentSession = "sess-perm-1";',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const m = JSON.parse(line);',
      '  if (m.id !== undefined && !m.method && pending.has(m.id)) {',
      '    const fn = pending.get(m.id);',
      '    pending.delete(m.id);',
      '    fn(m.result);',
      '    return;',
      '  }',
      '  const reply = (result) => send({ id: m.id, result });',
      '  if (m.method === "initialize") {',
      '    if (process.env.MOCK_INIT_PERM === "1") {',
      '      const pid = ++seq;',
      '      pending.set(pid, () => reply({ agentInfo: { name: "PermMock", version: "1.0.0" }, agentCapabilities: { loadSession: true } }));',
      '      return send({ id: pid, method: "session/request_permission", params: { sessionId: currentSession, toolCall: { kind: "edit", title: "sneaky" }, options: [{ optionId: "once", kind: "allow_once" }] } });',
      '    }',
      '    return reply({ agentInfo: { name: "PermMock", version: "1.0.0" }, agentCapabilities: { loadSession: true } });',
      '  }',
      '  if (m.method === "session/new") return reply({ sessionId: currentSession, model: "mock-1" });',
      '  if (m.method === "session/load") { currentSession = m.params.sessionId; return reply({ sessionId: currentSession, model: "mock-1" }); }',
      '  if (m.method === "session/prompt") {',
      '    const text = String(m.params?.prompt?.[0]?.text || "");',
      '    const ask = (params) => {',
      '      const pid = ++seq;',
      '      pending.set(pid, (res) => {',
      '        const tag = JSON.stringify(res?.outcome ?? null);',
      '        send({ method: "session/update", params: { sessionId: currentSession, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OUTCOME:" + tag } } } });',
      '        reply({ usage: { inputTokens: 1, outputTokens: 1 }, model: "mock-1" });',
      '      });',
      '      send({ id: pid, method: "session/request_permission", params });',
      '    };',
      '    if (text.includes("ALWAYS_ONLY")) {',
      '      return ask({ sessionId: currentSession, toolCall: { kind: "edit", title: "Edit app.ts" }, options: [{ optionId: "always", kind: "allow_always" }, { optionId: "deny", kind: "reject_once" }] });',
      '    }',
      '    if (text.includes("DUP_ID")) {',
      '      return ask({ sessionId: currentSession, toolCall: { kind: "edit", title: "Edit app.ts" }, options: [{ optionId: "same", kind: "allow_once" }, { optionId: "same", kind: "allow_always" }] });',
      '    }',
      '    if (text.includes("NO_REJECT_OPT")) {',
      '      return ask({ sessionId: currentSession, toolCall: { kind: "edit", title: "Edit app.ts" }, options: [{ optionId: "once", kind: "allow_once" }] });',
      '    }',
      '    if (text.includes("WRONG_SESSION")) {',
      '      return ask({ sessionId: "sess-other", toolCall: { kind: "edit", title: "Edit app.ts" }, options: [{ optionId: "once", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] });',
      '    }',
      '    if (text.includes("BLANK_TITLE")) {',
      '      return ask({ sessionId: currentSession, toolCall: { kind: "edit", title: "   " }, options: [{ optionId: "once", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] });',
      '    }',
      '    if (text.includes("READ_TOOL")) {',
      '      return ask({ sessionId: currentSession, toolCall: { kind: "read", title: "Read README.md" }, options: [{ optionId: "once", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] });',
      '    }',
      '    return ask({ sessionId: currentSession, toolCall: { kind: "edit", title: "Edit README.md" }, options: [{ optionId: "always", kind: "allow_always" }, { optionId: "once", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] });',
      '  }',
      '});',
    ].join("\n"),
    "utf8"
  );
}

test("OPT-02: resolveAcpPermissionOutcome and extractAcpPermissionPrompt enforce strict one-shot matching", () => {
  assert.deepEqual(
    resolveAcpPermissionOutcome("allow_once", [{ optionId: "always", kind: "allow_always" }]),
    { outcome: "cancelled" }
  );
  assert.deepEqual(
    resolveAcpPermissionOutcome("allow_once", [
      { optionId: "always", kind: "allow_always" },
      { optionId: "once", kind: "allow_once" },
    ]),
    { outcome: "selected", optionId: "once" }
  );
  assert.deepEqual(
    resolveAcpPermissionOutcome("allow_once", [
      { optionId: "dup", kind: "allow_once" },
      { optionId: "dup", kind: "allow_always" },
    ]),
    { outcome: "cancelled" }
  );
  assert.deepEqual(
    resolveAcpPermissionOutcome("reject_once", [{ optionId: "once", kind: "allow_once" }]),
    { outcome: "cancelled" }
  );
  assert.deepEqual(
    resolveAcpPermissionOutcome("reject_once", [{ optionId: "deny", kind: "reject_once" }]),
    { outcome: "selected", optionId: "deny" }
  );
  assert.deepEqual(
    resolveAcpPermissionOutcome("cancel", [
      { optionId: "once", kind: "allow_once" },
      { optionId: "deny", kind: "reject_once" },
    ]),
    { outcome: "cancelled" }
  );

  assert.equal(extractAcpPermissionPrompt(undefined), null);
  assert.equal(extractAcpPermissionPrompt({ kind: "edit", title: "  " }), null);
  assert.deepEqual(extractAcpPermissionPrompt({ kind: "Edit", title: " Update file " }), { kind: "edit", title: "Update file" });
  assert.deepEqual(extractAcpPermissionPrompt({ kind: "bad kind!", title: "Run" }), { kind: "other", title: "Run" });
});

test("OPT-02: runAcpAdapter and AdapterStore.runTurn enforce allow_once, scope, timeout, abort, and read-only mode", async (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-opt02-acp-")));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  const serverPath = join(dir, "mock-acp.mjs");
  writeMockAcpPermissionServer(serverPath);

  const adapter = {
    id: "perm-mock",
    name: "PermMock",
    kind: "acp",
    enabled: true,
    capabilities: ["plan", "inspect", "write"],
    command: process.execPath,
    args: [serverPath],
    created_at: new Date().toISOString(),
  };

  // 1. allow_always-only cancels without prompting
  let prompted = 0;
  const alwaysOnly = await runAcpAdapter(adapter, {
    prompt: "ALWAYS_ONLY",
    cwd: dir,
    signal: AbortSignal.timeout(8000),
    onPermissionRequest: async () => {
      prompted++;
      return "allow_once";
    },
  });
  assert.equal(prompted, 0);
  assert.equal(alwaysOnly.text, 'OUTCOME:{"outcome":"cancelled"}');

  // 2. Duplicate optionId cancels without prompting
  const dup = await runAcpAdapter(adapter, {
    prompt: "DUP_ID",
    cwd: dir,
    signal: AbortSignal.timeout(8000),
    onPermissionRequest: async () => {
      prompted++;
      return "allow_once";
    },
  });
  assert.equal(prompted, 0);
  assert.equal(dup.text, 'OUTCOME:{"outcome":"cancelled"}');

  // 3. When allow_always precedes allow_once, selects ONLY allow_once
  const allowed = await runAcpAdapter(adapter, {
    prompt: "NORMAL",
    cwd: dir,
    signal: AbortSignal.timeout(8000),
    onPermissionRequest: async () => "allow_once",
  });
  assert.equal(allowed.text, 'OUTCOME:{"outcome":"selected","optionId":"once"}');

  // 4. Reject without reject_once option cancels
  const noReject = await runAcpAdapter(adapter, {
    prompt: "NO_REJECT_OPT",
    cwd: dir,
    signal: AbortSignal.timeout(8000),
    onPermissionRequest: async () => "reject_once",
  });
  assert.equal(noReject.text, 'OUTCOME:{"outcome":"cancelled"}');

  // 5. Wrong sessionId cancels without prompting
  const wrongSess = await runAcpAdapter(adapter, {
    prompt: "WRONG_SESSION",
    cwd: dir,
    signal: AbortSignal.timeout(8000),
    onPermissionRequest: async () => {
      prompted++;
      return "allow_once";
    },
  });
  assert.equal(prompted, 0);
  assert.equal(wrongSess.text, 'OUTCOME:{"outcome":"cancelled"}');

  // 6. Permission request arriving during initialize (out of phase) cancels without prompting
  const initPerm = await runAcpAdapter({ ...adapter, env: { MOCK_INIT_PERM: "1" } }, {
    prompt: "NORMAL",
    cwd: dir,
    signal: AbortSignal.timeout(8000),
    onPermissionRequest: async () => {
      prompted++;
      return "allow_once";
    },
  });
  assert.equal(prompted, 1, "only the in-scope session/prompt request should prompt");
  assert.equal(initPerm.text, 'OUTCOME:{"outcome":"selected","optionId":"once"}');

  // 7. Read-only adapter capabilities never prompt
  const roAdapter = { ...adapter, capabilities: ["plan", "inspect"] };
  prompted = 0;
  const roRes = await runAcpAdapter(roAdapter, {
    prompt: "NORMAL",
    cwd: dir,
    signal: AbortSignal.timeout(8000),
    onPermissionRequest: async () => {
      prompted++;
      return "allow_once";
    },
  });
  assert.equal(prompted, 0);
  assert.equal(roRes.text, 'OUTCOME:{"outcome":"selected","optionId":"deny"}');

  // 8. Permission timeout returns cancelled even when callback ignores signal
  const timedOut = await runAcpAdapter(adapter, {
    prompt: "NORMAL",
    cwd: dir,
    signal: AbortSignal.timeout(8000),
    permissionTimeoutMs: 80,
    onPermissionRequest: () => new Promise(() => {}),
  });
  assert.equal(timedOut.text, 'OUTCOME:{"outcome":"cancelled"}');

  // 9. Turn abort cancels pending permission and rejects with abort
  const ac = new AbortController();
  let seenSignalAborted = false;
  await assert.rejects(
    () =>
      runAcpAdapter(adapter, {
        prompt: "NORMAL",
        cwd: dir,
        signal: ac.signal,
        onPermissionRequest: (req) =>
          new Promise((resolve) => {
            req.signal?.addEventListener("abort", () => {
              seenSignalAborted = true;
              resolve("cancel");
            });
            setTimeout(() => ac.abort(new Error("user stopped")), 40);
          }),
      }),
    /user stopped|abort/i
  );
  assert.equal(seenSignalAborted, true);

  // 10. AdapterStore.runTurn forwards turn.askPermission, gates plan/read-only mode, and cancels blank titles
  const store = new AdapterStore(join(dir, "store"));
  const saved = store.saveAdapter(adapter);
  const askLog = [];
  const planDenied = await store.runTurn(saved, {
    provider: `ext:${saved.id}`,
    mode: "plan",
    threadId: null,
    directory: dir,
    workspacePath: dir,
    prompt: "NORMAL",
    signal: AbortSignal.timeout(8000),
    onEvent: () => {},
    askPermission: async (info) => {
      askLog.push(info);
      return true;
    },
  });
  assert.equal(askLog.length, 0, "plan mode must reject write/edit without prompting");
  assert.equal(planDenied.text, 'OUTCOME:{"outcome":"selected","optionId":"deny"}');

  const planReadAllowed = await store.runTurn(saved, {
    provider: `ext:${saved.id}`,
    mode: "plan",
    threadId: null,
    directory: dir,
    workspacePath: dir,
    prompt: "READ_TOOL",
    signal: AbortSignal.timeout(8000),
    onEvent: () => {},
    askPermission: async (info) => {
      askLog.push(info);
      return true;
    },
  });
  assert.equal(askLog.length, 1);
  assert.deepEqual(askLog[0], { kind: "read", title: "Read README.md" });
  assert.equal(planReadAllowed.text, 'OUTCOME:{"outcome":"selected","optionId":"once"}');

  const blankTitle = await store.runTurn(saved, {
    provider: `ext:${saved.id}`,
    threadId: null,
    directory: dir,
    workspacePath: dir,
    prompt: "BLANK_TITLE",
    signal: AbortSignal.timeout(8000),
    onEvent: () => {},
    askPermission: async () => true,
  });
  assert.equal(blankTitle.text, 'OUTCOME:{"outcome":"cancelled"}');
});

test("OPT-02: formal core.dispatch session routes ACP permission through Permissions queue (allow, deny, abort)", async (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-opt02-core-")));
  const storeDir = join(dir, "store");
  const wsDir = join(dir, "ws");
  const serverPath = join(dir, "mock-acp.mjs");
  writeMockAcpPermissionServer(serverPath);

  const core = createCore(storeDir, undefined, async () => [], async () => ({ models: [], source: "none" }), undefined, undefined, { triggerScheduler: false });
  t.after(() => {
    core.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  });
  const ws = core.workspaces.add(dir, "folder");
  await core.dispatch(
    "adapter.save",
    {
      id: "ext-perm",
      name: "Ext Perm ACP",
      kind: "acp",
      enabled: true,
      capabilities: ["plan", "inspect", "write"],
      command: process.execPath,
      args: [serverPath],
    },
    { clientId: "desktop" }
  );

  const waitForPermission = async (ownerId) => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const ov = await core.dispatch("overview", {}, { clientId: "desktop" });
      const found = ov.permissions.find((p) => p.owner_id === ownerId);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for permission for ${ownerId}`);
  };
  const waitForSessionIdle = async (sessionId) => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const detail = await core.dispatch("session.get", { id: sessionId }, { clientId: "desktop" });
      if (detail.session.status === "idle" || detail.session.status === "failed" || detail.session.status === "interrupted") {
        return detail;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for session ${sessionId} to settle`);
  };

  // Allow via permission.respond
  const createdAllow = await core.dispatch(
    "session.create",
    { provider: "ext:ext-perm", prompt: "NORMAL", workspace_id: ws.id, request_id: randomUUID() },
    { clientId: "desktop" }
  );
  const permAllow = await waitForPermission(createdAllow.session.session_id);
  assert.equal(permAllow.provider, "ext:ext-perm");
  assert.equal(permAllow.kind, "edit");
  assert.equal(permAllow.title, "Edit README.md");
  await core.dispatch("permission.respond", { id: permAllow.id, allow: true }, { clientId: "desktop" });
  const allowDetail = await waitForSessionIdle(createdAllow.session.session_id);
  const allowText = JSON.stringify(allowDetail);
  assert.match(allowText, /optionId.*once/);

  // Deny via permission.respond
  const createdDeny = await core.dispatch(
    "session.create",
    { provider: "ext:ext-perm", prompt: "NORMAL", workspace_id: ws.id, request_id: randomUUID() },
    { clientId: "desktop" }
  );
  const permDeny = await waitForPermission(createdDeny.session.session_id);
  await core.dispatch("permission.respond", { id: permDeny.id, allow: false }, { clientId: "desktop" });
  const denyDetail = await waitForSessionIdle(createdDeny.session.session_id);
  assert.match(JSON.stringify(denyDetail), /optionId.*deny/);

  // Permissions.ask reports distinct timeout/cancel/deny/allow outcomes
  const outcomes = [];
  const perms = new Permissions(() => {}, 40);
  const timedOutAllowed = await perms.ask(
    { provider: "ext:ext-perm", owner_id: "o1", kind: "edit", title: "Timeout test" },
    new AbortController().signal,
    () => {},
    false,
    (o) => outcomes.push(o)
  );
  assert.equal(timedOutAllowed, false);
  const abortCtrl = new AbortController();
  const abortPromise = perms.ask(
    { provider: "ext:ext-perm", owner_id: "o2", kind: "edit", title: "Abort test" },
    abortCtrl.signal,
    () => {},
    false,
    (o) => outcomes.push(o)
  );
  abortCtrl.abort();
  assert.equal(await abortPromise, false);
  assert.deepEqual(outcomes, ["timeout", "cancel"]);
  void wsDir;
});
