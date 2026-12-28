import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createCore } from "../dist/core.js";
import { PhoneHost, phoneMethods } from "../dist/phone/index.js";
import { ProjectAccess, projectMethods } from "../dist/project-access.js";
import { projectCheckout, projectRequest } from "../dist/project.js";
import { taskCli } from "../dist/task-cli.js";
import { createContinuity, monitorTasks } from "../web/mobile-continuity.js";

function initGitRepo(root, base) {
  mkdirSync(root, { recursive: true });
  const git = (...args) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "core.autocrlf=false",
    "-c", "core.hooksPath=" + join(base, "no-hooks"), "-c", "commit.gpgsign=false", ...args,
  ], {
    cwd: root, windowsHide: true, encoding: "utf8",
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(base, "no-global"), GIT_TERMINAL_PROMPT: "0",
    },
  }).trim();
  writeFileSync(join(root, "math.mjs"), "export const add = (a, b) => a + b;\n");
  git("init", "-q", "--template=");
  git("add", "--all");
  git("commit", "-qm", "init");
  return git;
}

async function captureCli(argv, store) {
  const out = [], err = [];
  const origLog = console.log, origErr = console.error, prevCode = process.exitCode;
  process.exitCode = 0;
  console.log = (...args) => out.push(args.join(" "));
  console.error = (...args) => err.push(args.join(" "));
  try {
    await taskCli(argv, store);
    return { code: process.exitCode ?? 0, stdout: out.join("\n"), stderr: err.join("\n") };
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.exitCode = prevCode;
  }
}

test("CLI send and run retry with identical --request-id return replayed receipt without 409 or double execution, while rejecting altered text", async t => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-cli-retry-")));
  const calls = [];
  const core = createCore(
    join(base, "store"),
    async turn => {
      calls.push(turn.prompt);
      return { text: "reply-" + calls.length, threadId: turn.threadId || "thr-1", inputTokens: 2, outputTokens: 2 };
    },
    async () => [{ id: "codex", available: true, status: "signed_in" }],
    async () => ({ source: "none", models: [] }),
    undefined,
    undefined,
    { triggerScheduler: false }
  );
  const host = new PhoneHost({
    port: 0,
    host: "127.0.0.1",
    assets: "web",
    methods: new Set([...phoneMethods, ...projectMethods]),
    dispatch: (method, body, id) => core.dispatch(method, body, { clientId: "browser:" + id }),
  });
  t.after(async () => {
    await host.stop();
    core.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 4 });
  });
  await core.scan();
  const { origin } = await host.start("");
  const cliStore = join(base, "cli");
  const pairRes = await captureCli(["pair", "--url", origin, "--code", host.issue().code], cliStore);
  assert.equal(pairRes.code, 0);

  const runReq = "req_create_1";
  const r1 = await captureCli(["run", "FIRST_TASK", "--url", origin, "--request-id", runReq, "--wait", "--json"], cliStore);
  assert.equal(r1.code, 0);
  const created = JSON.parse(r1.stdout);
  const sid = created.session.session_id;
  assert.equal(calls.length, 1);

  const r1Replay = await captureCli(["run", "FIRST_TASK", "--url", origin, "--request-id", runReq], cliStore);
  assert.equal(r1Replay.code, 0);
  assert.match(r1Replay.stdout, /主机已接收原请求/);
  assert.equal(calls.length, 1);

  const sendReq = "req_followup_1";
  const s1 = await captureCli(["send", sid, "FOLLOWUP_SAME", "--url", origin, "--request-id", sendReq, "--wait"], cliStore);
  assert.equal(s1.code, 0);
  assert.equal(calls.length, 2);

  // Retry exact same send command WITHOUT --revision after session.revision already advanced
  const s1ReplayJson = await captureCli(["send", sid, "FOLLOWUP_SAME", "--url", origin, "--request-id", sendReq, "--json"], cliStore);
  assert.equal(s1ReplayJson.code, 0);
  assert.equal(JSON.parse(s1ReplayJson.stdout).replayed, true);
  assert.equal(calls.length, 2, "must not invoke Agent a second time");

  const s1ReplayText = await captureCli(["send", sid, "FOLLOWUP_SAME", "--url", origin, "--request-id", sendReq], cliStore);
  assert.equal(s1ReplayText.code, 0);
  assert.match(s1ReplayText.stdout, /主机已接收原请求/);
  assert.equal(calls.length, 2);

  // Changing prompt text while reusing the same --request-id must STILL be rejected with 409
  const tampered = await captureCli(["send", sid, "TAMPERED_PROMPT", "--url", origin, "--request-id", sendReq, "--json"], cliStore);
  assert.equal(tampered.code, 1);
  assert.equal(JSON.parse(tampered.stderr).status, 409);
  assert.equal(calls.length, 2);
});

test("Android background monitor refreshes linkState liveness only while socket activity is fresh and continuity preserves preempted notification routes", async t => {
  const original = [globalThis.window, globalThis.document];
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), { hidden: true });
  t.after(() => { [globalThis.window, globalThis.document] = original; });

  const linkStates = [];
  let wakes = 0;
  const client = {
    connection: {},
    lastSeen: Date.now() - 5000,
    wake: () => { wakes++; },
    rpc: async () => ({ sessions: [], permissions: [] }),
  };
  const bridge = {
    linkState: active => linkStates.push(active),
    pendingReviewEvents() {},
    taskAlert() {},
  };
  const watch = monitorTasks(client, bridge, () => ({ attention: true, reviewAlerts: false }), true);
  watch.pulse();
  assert.deepEqual(linkStates, [true], "healthy socket refreshes ConnectionService lastReply on 15s pulse");
  assert.equal(wakes, 0);

  // Stale socket (>30s since lastSeen): do NOT claim linkState(true), wake socket instead
  client.lastSeen = Date.now() - 35000;
  watch.pulse();
  assert.deepEqual(linkStates, [true], "stale socket must not mask frozen/disconnected state");
  assert.equal(wakes, 1);

  const heartbeat=[];
  const probes=[];
  const link = {...client, wake:ms=>probes.push(ms), lastSeen:Date.now()-10000};
  const timing = monitorTasks(link,{...bridge,heartbeat:age=>heartbeat.push(age)},()=>({reviewAlerts:false}),true);
  timing.pulse();
  assert.ok(heartbeat[0] >= 10000 && heartbeat[0]<30000);
  link.lastSeen = Date.now() - 55000;
  timing.pulse();
  assert.equal(heartbeat.length,1);
  assert.deepEqual(probes,[1800]);
  // Notification tap routing: capture on ade-open-task and retry if first open() is preempted
  const targetId = "ade_" + "b".repeat(64);
  let pendingNativeRoute = targetId;
  const state = { id: "ade_" + "a".repeat(64), page: "session", teamDraftTargets: new Map() };
  const opened = [];
  let attempt = 0;
  const cont = createContinuity({
    client: { connection: {}, lastSeen: Date.now() },
    bridge: {
      readOffline: () => null,
      saveOffline: () => true,
      clearOffline() {},
      linkState() {},
      takeRoute: () => {
        const r = pendingNativeRoute;
        pendingNativeRoute = null;
        return r;
      },
      background() {},
    },
    prefs: () => ({ mobileCache: false, mobileBackground: true, reviewAlerts: true, attention: true }),
    drafts: new Map(),
    state,
    notify() {},
    open: async next => {
      opened.push(next);
      attempt++;
      // Simulate Round 2 preemption on attempt 1 (state.id remained on previous session)
      if (attempt >= 2) state.id = next;
    },
  });

  // 1. ade-open-task fires during onNewIntent before onBoard runs
  window.dispatchEvent(new Event("ade-open-task"));
  assert.equal(pendingNativeRoute, null, "native route immediately captured on ade-open-task");

  // 2. First board arrives, open() is preempted -> target must be retained
  const board = { sessions: [{ session_id: state.id, revision: 1, status: "idle" }, { session_id: targetId, revision: 2, status: "idle", team_phase: "awaiting_review" }], workflows: [] };
  cont.onBoard(board);
  await delay(20);
  assert.equal(opened.length, 1);
  assert.notEqual(state.id, targetId);

  // 3. Next board sync retries and lands on targetId, then clears route
  cont.onBoard(board);
  await delay(20);
  assert.equal(opened.length, 2);
  assert.equal(state.id, targetId);

  // 4. Subsequent board sync does not re-open after landing
  cont.onBoard(board);
  await delay(20);
  assert.equal(opened.length, 2);
});

test("tournament isolation gives actionable local guidance for untracked private.local and secret files without deleting or leaking them", async t => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-iso-diag-")));
  const repoLocal = join(base, "repo-local");
  initGitRepo(repoLocal, base);
  writeFileSync(join(repoLocal, "private.local"), "local-scratch-notes\n");

  const core = createCore(
    join(base, "store"),
    async turn => ({ text: "ok", threadId: turn.threadId || randomUUID(), inputTokens: 1, outputTokens: 1 }),
    async () => [
      { id: "codex", available: true, status: "signed_in" },
      { id: "claude", available: true, status: "signed_in" },
    ],
    async () => ({ source: "none", models: [] }),
    undefined,
    undefined,
    { triggerScheduler: false }
  );
  t.after(() => {
    core.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 4 });
  });
  await core.scan();
  const wsLocal = core.workspaces.add(repoLocal).id;
  const created = await core.dispatch("session.create", {
    request_id: randomUUID(),
    provider: "codex",
    workspace_id: wsLocal,
    prompt: "实现整数加法",
    team: {
      orchestration: "dag",
      tournament: true,
      agents: [{ provider: "codex" }, { provider: "claude" }],
    },
  }, { clientId: "desktop" });
  const sid = created.session.session_id;
  for (let i = 0; i < 60; i++) {
    const cur = (await core.dispatch("session.get", { id: sid }, { clientId: "desktop" })).session;
    if (cur.team?.phase === "blocked") {
      const msg = JSON.stringify([cur.observation, cur.team.steps.map(s => s.summary)]);
      assert.match(msg, /\.gitignore|git stash/);
      assert.match(msg, /非标准后缀|\.local/);
      assert.doesNotMatch(msg, /tournament_requires_isolation/);
      break;
    }
    if (i === 59) assert.fail("expected tournament to block on untracked private.local");
    await delay(30);
  }

  // Secret filename (.env): actionable .gitignore advice without leaking secret filename or content
  const repoSecret = join(base, "repo-secret");
  initGitRepo(repoSecret, base);
  writeFileSync(join(repoSecret, ".env"), "OPENAI_API_KEY=" + "sk-" + "s".repeat(24) + "\n");
  const wsSecret = core.workspaces.add(repoSecret).id;
  const createdSecret = await core.dispatch("session.create", {
    request_id: randomUUID(),
    provider: "codex",
    workspace_id: wsSecret,
    prompt: "实现整数加法",
    team: {
      orchestration: "dag",
      tournament: true,
      agents: [{ provider: "codex" }, { provider: "claude" }],
    },
  }, { clientId: "desktop" });
  const sid2 = createdSecret.session.session_id;
  for (let i = 0; i < 60; i++) {
    const cur = (await core.dispatch("session.get", { id: sid2 }, { clientId: "desktop" })).session;
    if (cur.team?.phase === "blocked") {
      const msg = JSON.stringify([cur.observation, cur.team.steps.map(s => s.summary)]);
      assert.match(msg, /\.gitignore/);
      assert.doesNotMatch(msg, /sk-ssss/);
      break;
    }
    if (i === 59) assert.fail("expected tournament to block on untracked .env");
    await delay(30);
  }
});

test("workbench project.search finds path and line matches, skips secret/ignored paths, redacts inline secrets, and enforces read grant", async t => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-proj-search-")));
  const repo = join(base, "app");
  initGitRepo(repo, base);
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(repo, "src", "calc.ts"), "export function computeTotal(a: number, b: number) {\n  return a + b;\n}\n");
  writeFileSync(join(repo, "src", "readme.md"), "Documentation for computeTotal helper\n");
  writeFileSync(join(repo, "src", "leaked.md"), "Token sample " + "sk-" + "a".repeat(28) + " for computeTotal test\n");
  writeFileSync(join(repo, ".env"), "SECRET=computeTotal\n");
  writeFileSync(join(repo, "secrets.json"), "{\"k\":\"computeTotal\"}\n");
  writeFileSync(join(repo, "node_modules", "pkg", "index.js"), "export const computeTotal = 1;\n");
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 4 }));

  // ProjectAccess requires at least "read" (level 1)
  const access = new ProjectAccess();
  assert.throws(() => access.check("dev1", "ws1", "project.search"), { status: 403 });
  access.set("dev1", "ws1", "read");
  assert.doesNotThrow(() => access.check("dev1", "ws1", "project.search"));

  const checkout = projectCheckout(repo);
  const res = await projectRequest("project.search", { query: "computeTotal", checkout }, () => repo);
  assert.equal(res.truncated, false);
  const paths = res.matches.map(m => m.path);
  assert.deepEqual(paths, ["src/calc.ts", "src/readme.md"]);
  assert.equal(res.matches[0].line, 1);
  assert.equal(res.matches[0].editable, true);
  assert.doesNotMatch(JSON.stringify(res.matches), /sk-aaaa|leaked\.md/);

  // Path-only match
  const byPath = await projectRequest("project.search", { query: "calc.ts" }, () => repo);
  assert.equal(byPath.matches.length, 1);
  assert.equal(byPath.matches[0].path, "src/calc.ts");
  assert.equal(byPath.matches[0].line, 0);

  // Checkout mismatch rejected with 409
  await assert.rejects(projectRequest("project.search", { query: "computeTotal", checkout: "0".repeat(64) }, () => repo), { status: 409 });
});
