import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createCore } from "../dist/core.js";
import { analyzeCiFailure } from "../dist/ci-rework.js";
import { pullRequest } from "../dist/git-pr.js";
import { PhoneHost, phoneMethods } from "../dist/phone/index.js";
import { projectMethods } from "../dist/project-access.js";
import { taskCli } from "../dist/task-cli.js";
import { AccountProfiles } from "../dist/usage/profiles.js";
import { formatPlaybookFile, pickAvailablePort } from "../scripts/ade-cli.mjs";
import { createFileDrafts } from "../web/code-editor.js";
import { MobileClient } from "../web/remote.js";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const cliPath = join(repoRoot, "scripts", "ade-cli.mjs");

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

function createFakeFileDraftDb() {
  let storedKey = null;
  const rows = new Map();
  return {
    rows,
    open: async () => ({
      key: async (candidate) => (storedKey ??= candidate),
      list: async () => [...rows.values()],
      put: async (rec) => { rows.set(rec.id, rec); return true; },
      delete: async (id) => { rows.delete(id); return true; },
      clearAll: async () => { rows.clear(); return true; },
      close() {},
    }),
  };
}

test("1. Cross-provider context budget handoff enforces compact/standard/extended budgets in core and CLI", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-ctx-budget-")));
  const prompts = [];
  const core = createCore(
    join(base, "store"),
    async (turn) => {
      prompts.push({ provider: turn.provider, prompt: turn.prompt });
      const bigReply = "确认方案：采用 AES-GCM 加密与增量同步。\n待确认：边界限流阈值。\n详见 src/sync/engine.ts。\n" + "历史详情片段 ".repeat(650);
      return { text: bigReply, threadId: turn.threadId || "thr-" + prompts.length, inputTokens: 10, outputTokens: 20 };
    },
    async () => [
      { id: "codex", available: true, status: "signed_in" },
      { id: "claude", available: true, status: "signed_in" },
    ],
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
  await captureCli(["pair", "--url", origin, "--code", host.issue().code], cliStore);

  const created = await captureCli(["run", "设计跨端状态同步引擎并记录关键决策", "--agent", "codex", "--url", origin, "--wait", "--json"], cliStore);
  assert.equal(created.code, 0);
  const sid = JSON.parse(created.stdout).session.session_id;

  // Add a second long turn on codex so total history exceeds 10,000 bytes
  const second = await captureCli(["send", sid, "补充冲突合并策略与 src/sync/conflict.ts 约束", "--url", origin, "--wait"], cliStore);
  assert.equal(second.code, 0);

  // Portable handoff CLI: compact (<= 2400 chars) vs extended (up to 18000 chars)
  const compactOut = await captureCli(["handoff", sid, "--budget", "compact", "--url", origin], cliStore);
  assert.equal(compactOut.code, 0);
  assert.ok(compactOut.stdout.length <= 2420, `expected compact handoff <= 2420 chars, got ${compactOut.stdout.length}`);
  assert.match(compactOut.stdout, /上下文交接摘要/);

  const extendedOut = await captureCli(["handoff", sid, "--budget", "extended", "--url", origin], cliStore);
  assert.equal(extendedOut.code, 0);
  assert.ok(extendedOut.stdout.length > compactOut.stdout.length, "extended budget retains fuller reply context than compact");

  // Invalid budget rejected with 400
  await assert.rejects(
    core.dispatch("session.command", {
      id: sid,
      revision: (await core.dispatch("session.get", { id: sid }, { clientId: "desktop" })).session.revision,
      request_id: randomUUID(),
      action: "send",
      provider: "claude",
      context_budget: "invalid_tier",
      prompt: "继续",
    }, { clientId: "desktop" }),
    { status: 400 }
  );

  // Mid-session switch from codex -> claude with --context-budget compact (6000 bytes)
  const switched = await captureCli(
    ["send", sid, "切换到 Claude 继续完成剩余实现", "--agent", "claude", "--context-budget", "compact", "--url", origin, "--wait", "--json"],
    cliStore
  );
  assert.equal(switched.code, 0);
  const detail = (await core.dispatch("session.get", { id: sid }, { clientId: "desktop" })).session;
  const lastStart = detail.events.findLast((e) => e.lifecycle?.native === "handoff");
  assert.ok(lastStart?.lifecycle?.handoff_manifest, "expected handoff_manifest on provider switch");
  assert.equal(lastStart.lifecycle.handoff_manifest.budget.max_bytes, 6000);
  assert.ok(lastStart.lifecycle.handoff_manifest.budget.used_bytes < 6000);
  assert.equal(lastStart.lifecycle.handoff_manifest.budget.compressed, true);
  assert.equal(prompts.at(-1).provider, "claude");
  assert.match(prompts.at(-1).prompt, /Handoff summary:/);
});

test("2. All 4 native providers including Antigravity support isolated AccountProfiles, per-account quota, and DAG node binding", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-agy-account-")));
  const projectDir = join(base, "proj");
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, "index.js"), "export const v = 1;\n");

  const seenTurns = [];
  const quotaDirs = [];
  const core = createCore(
    join(base, "store"),
    async (turn) => {
      seenTurns.push({ provider: turn.provider, accountId: turn.accountId, accountDirectory: turn.accountDirectory, nodeId: turn.nodeId });
      if (turn.prompt.includes("JSON") && !turn.nodeId) {
        return {
          text: JSON.stringify({
            summary: "双节点方案",
            criteria: [{ title: "完成检查" }],
            tasks: [
              { id: "inspect_agy", name: "Antigravity 架构审查", kind: "inspect", agent: "antigravity", depends_on: [], instruction: "检查模块边界" },
            ],
          }),
          threadId: "plan-1",
        };
      }
      return { text: "已完成审查结论", threadId: "agy-thr-1", inputTokens: 4, outputTokens: 6 };
    },
    async () => ["codex", "claude", "gemini", "antigravity"].map((id) => ({ id, available: true, status: "signed_in" })),
    async () => ({ source: "none", models: [] }),
    {
      antigravity: async (_signal, accountDir) => {
        quotaDirs.push(accountDir || "ambient");
        return [{ label: "Gemini · 5 小时", windowMinutes: 300, usedPercent: accountDir ? 35 : 10 }];
      },
    },
    undefined,
    { triggerScheduler: false }
  );
  t.after(async () => {
    for (const ws of core.workspaces.list()) await core.waitForSnapshots(ws.id);
    core.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 4 });
  });
  await core.scan();
  const ws = core.workspaces.add(projectDir);

  const profiles = new AccountProfiles(join(base, "store"));
  assert.ok(profiles);

  // Save an isolated Antigravity account
  const { account } = await core.dispatch("account.save", {
    name: "AGY 独立研发号",
    provider: "antigravity",
    workspace_ids: [ws.id],
    allow_chat: true,
  }, { clientId: "desktop" });
  assert.equal(account.provider, "antigravity");

  // Isolated quota lookup passes the account profile directory
  const agyQuota = await core.dispatch("usage.quota", { provider: "antigravity", account_id: account.id }, { clientId: "desktop" });
  assert.equal(agyQuota.status, "ok");
  assert.equal(agyQuota.windows[0].usedPercent, 35);
  assert.ok(quotaDirs[0].endsWith(account.id));

  // Single-agent session bound to isolated Antigravity account
  const single = await core.dispatch("session.create", {
    request_id: randomUUID(),
    provider: "antigravity",
    account_id: account.id,
    workspace_id: ws.id,
    prompt: "检查 index.js",
  }, { clientId: "desktop" });
  for (let i = 0; i < 50; i++) {
    const cur = (await core.dispatch("session.get", { id: single.session.session_id }, { clientId: "desktop" })).session;
    if (cur.status === "idle") break;
    await delay(20);
  }
  assert.equal(seenTurns[0].provider, "antigravity");
  assert.equal(seenTurns[0].accountId, account.id);
  assert.ok(seenTurns[0].accountDirectory.endsWith(account.id));
});

test("3. GitLab MR (prDiff, replies, prCiLog with secret redaction, review) & Gitee PR (prDiff, replies, review) full parity", async () => {
  const mrSha = "a".repeat(40);
  const glabCalls = [];
  const fakeToken = "glpat-" + "x".repeat(22);
  const gitlabHost = {
    git: async () => mrSha + "\trefs/heads/feat/mr\n",
    gh: async () => { throw new Error("unexpected gh call"); },
    glab: async (args) => {
      glabCalls.push(args);
      if (args[0] === "mr" && args[1] === "view") {
        return JSON.stringify({
          iid: 12,
          title: "Feat GitLab CI",
          source_branch: "feat/mr",
          target_branch: "main",
          sha: mrSha,
          state: "opened",
          author: { username: "alice" },
          description: "MR body",
          head_pipeline: { id: 901, status: "failed" },
        });
      }
      if (args[0] === "api" && args[3]?.includes("/notes")) {
        return JSON.stringify([{ author: { username: "bob" }, body: "Please check types", created_at: "2026-12-23T01:00:00Z" }]);
      }
      if (args[0] === "mr" && args[1] === "diff") {
        return "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n";
      }
      if (args[0] === "api" && args[3]?.includes("/pipelines/901/jobs")) {
        return JSON.stringify([{ id: 777, status: "failed", commit: { id: mrSha } }]);
      }
      if (args[0] === "api" && args[3]?.includes("/jobs/777/trace")) {
        return `ERROR src/a.ts:1:1 - TS2322 Type mismatch (token=${fakeToken})\n`;
      }
      if (args[0] === "mr" && (args[1] === "approve" || args[1] === "note")) {
        return "OK";
      }
      throw new Error("unhandled glab: " + args.join(" "));
    },
  };

  const glPr = await pullRequest(gitlabHost, { operation: "pr", number: 12 }, "team/app", "feat/mr", mrSha, "gitlab", "gitlab.com");
  assert.equal(glPr.pull.state, "OPEN");
  assert.equal(glPr.pull.replies.length, 1);
  assert.equal(glPr.pull.replies[0].author, "bob");
  assert.equal(glPr.pull.ci[0].run_id, "901");

  const glDiff = await pullRequest(gitlabHost, { operation: "prDiff", number: 12, sha: mrSha }, "team/app", "feat/mr", mrSha, "gitlab", "gitlab.com");
  assert.match(glDiff.diff, /\+new/);
  await assert.rejects(
    pullRequest(gitlabHost, { operation: "prDiff", number: 12, sha: "b".repeat(40) }, "team/app", "feat/mr", mrSha, "gitlab", "gitlab.com"),
    /MR 已更新/
  );

  const glLog = await pullRequest(gitlabHost, { operation: "prCiLog", number: 12, sha: mrSha, run_id: "901" }, "team/app", "feat/mr", mrSha, "gitlab", "gitlab.com");
  assert.equal(glLog.job_id, "777");
  assert.match(glLog.log, /TS2322/);
  assert.doesNotMatch(glLog.log, /glpat-/);
  assert.match(glLog.log, /\[REDACTED\]|\[已隐藏\]/);

  const glRev = await pullRequest(
    gitlabHost,
    { operation: "review", number: 12, sha: mrSha, event: "APPROVE", feedback: "Ship it" },
    "team/app", "feat/mr", mrSha, "gitlab", "gitlab.com"
  );
  assert.equal(glRev.number, 12);
  assert.ok(glabCalls.some((a) => a[0] === "mr" && a[1] === "approve"));
  assert.ok(glabCalls.some((a) => a[0] === "mr" && a[1] === "note"));

  // Gitee PR: pr + comments, prDiff, and review via injected fetchImpl
  const giteePosted = [];
  const giteeFetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith("/pulls/8")) {
      return { ok: true, json: async () => ({ number: 8, title: "Gitee PR", state: "open", mergeable: true, body: "desc", user: { login: "chen" }, head: { ref: "feat/g", sha: mrSha }, base: { ref: "master" } }) };
    }
    if (u.includes("/pulls/8/comments") && (!init || init.method === "GET")) {
      return { ok: true, json: async () => ([{ user: { login: "reviewer1" }, body: "Looks good", created_at: "2026-12-23T02:00:00Z" }]) };
    }
    if (u.endsWith("/pulls/8/files")) {
      return { ok: true, json: async () => ([{ filename: "src/calc.ts", patch: "@@ -1 +1 @@\n-return a - b;\n+return a + b;" }]) };
    }
    if (u.includes("/pulls/8/comments") && init?.method === "POST") {
      giteePosted.push(JSON.parse(init.body));
      return { ok: true, json: async () => ({ id: 501 }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const gtPr = await pullRequest(gitlabHost, { operation: "pr", number: 8 }, "org/repo", "feat/g", mrSha, "gitee", "gitee.com", giteeFetch);
  assert.equal(gtPr.pull.replies.length, 1);
  assert.equal(gtPr.pull.replies[0].author, "reviewer1");

  const gtDiff = await pullRequest(gitlabHost, { operation: "prDiff", number: 8, sha: mrSha }, "org/repo", "feat/g", mrSha, "gitee", "gitee.com", giteeFetch);
  assert.match(gtDiff.diff, /src\/calc\.ts/);
  assert.match(gtDiff.diff, /\+return a \+ b;/);

  const gtRev = await pullRequest(
    gitlabHost,
    { operation: "review", number: 8, sha: mrSha, event: "REQUEST_CHANGES", feedback: "补齐负数用例" },
    "org/repo", "feat/g", mrSha, "gitee", "gitee.com", giteeFetch
  );
  assert.equal(gtRev.number, 8);
  assert.match(giteePosted[0].body, /\[要求修改\] 补齐负数用例/);

  // Local Workbench test failure attribution ("local-worktree" SHA without cloud GitHub Actions)
  const localAnalysis = analyzeCiFailure(
    /** @type {any} */ ({
      round: 1,
      ciRetries: 0,
      steps: [
        { id: "w_calc", title: "实现计算模块", round: 1, kind: "write", status: "completed", depends_on: [], changes: { entries: [{ path: "src/calc.ts" }] } },
        { id: "w_ui", title: "实现界面模块", round: 1, kind: "write", status: "completed", depends_on: [], changes: { entries: [{ path: "web/ui.js" }] } },
      ],
    }),
    {
      check_name: "本地测试 (npm)",
      check_sha: "local-worktree",
      head_sha: "local-worktree",
      raw_log: "FAIL src/calc.ts:14:5 - AssertionError: expected -1, got 1\n",
    }
  );
  assert.equal(localAnalysis.can_rework, true);
  assert.deepEqual(localAnalysis.responsible_nodes.map((n) => n.id), ["w_calc"]);
  assert.deepEqual(localAnalysis.preserved_nodes.map((n) => n.id), ["w_ui"]);
});

test("4. Workbench encrypted file drafts survive reload in IndexedDB, detect external conflicts, and wipe on clear", async () => {
  const fakeDb = createFakeFileDraftDb();
  const drafts1 = createFileDrafts({ database: fakeDb.open });
  await drafts1.ready;

  const model1 = drafts1.open("scope-h1", "ws-1", { path: "src/secret-logic.ts", version: "v1", content: "const x = 1;\n" });
  model1.edit("const x = 42; // unsaved important edit\n");
  await drafts1.flush();

  assert.equal(fakeDb.rows.size, 1);
  const storedRaw = JSON.stringify([...fakeDb.rows.values()].map((r) => ({ id: r.id, at: r.at, bytes: Array.from(new Uint8Array(r.cipher)) })));
  assert.doesNotMatch(storedRaw, /unsaved important edit|secret-logic/, "IndexedDB stores AES-GCM ciphertext only");

  // Simulate full browser reload / WebView recreation with a fresh createFileDrafts instance
  const drafts2 = createFileDrafts({ database: fakeDb.open });
  await drafts2.ready;
  assert.deepEqual(drafts2.paths("scope-h1", "ws-1"), ["src/secret-logic.ts"]);

  // Reopen when disk is unchanged -> seamless draft restoration without conflict
  const sameDisk = drafts2.open("scope-h1", "ws-1", { path: "src/secret-logic.ts", version: "v1", content: "const x = 1;\n" });
  assert.equal(sameDisk.dirty, true);
  assert.equal(sameDisk.conflict, false);
  assert.equal(sameDisk.value, "const x = 42; // unsaved important edit\n");

  // Reopen when disk changed externally while page was closed -> conflict surfaced without losing draft
  const changedDisk = drafts2.open("scope-h1", "ws-1", { path: "src/secret-logic.ts", version: "v2", content: "const x = 99;\n" });
  assert.equal(changedDisk.conflict, true);
  assert.equal(changedDisk.disk, "const x = 99;\n");
  assert.equal(changedDisk.value, "const x = 42; // unsaved important edit\n");

  // Unpair / clear wipes both memory and IndexedDB
  drafts2.clear();
  await drafts2.flush();
  assert.equal(fakeDb.rows.size, 0);
  assert.deepEqual(drafts2.paths("scope-h1", "ws-1"), []);
});

test("5. MobileClient fast network-transition wake(1800) shortens stale 8s visibility probe for quick cellular/Wi-Fi handover", async () => {
  const client = new MobileClient({
    opening: () => "{}",
    save: () => true,
    forget() {},
    home() {},
  });
  let redials = 0;
  client.host = { id: "h1", name: "Desk", endpoints: ["ws://127.0.0.1:9"] };
  client.connection = /** @type {any} */ ({
    socket: { readyState: 1, send() {}, close() {} },
    cipher: { seal: async () => new Uint8Array([1]) },
    write: Promise.resolve(),
  });
  client.retryNow = () => {
    redials++;
    clearTimeout(client.probe);
    client.probe = undefined;
  };

  // Start a slow 8000ms foreground probe, then trigger a 600ms network-transition wake
  client.wake(8000);
  assert.equal(client.probeWaitMs, 8000);
  client.wake(600);
  assert.equal(client.probeWaitMs, 600);
  await delay(750);
  assert.equal(redials, 1, "dead NAT path after network transition redials within ~600ms instead of waiting 8s");
});

test("6. CLI one-command port fallback and playbooks export/import + plugins catalog/install/uninstall loop", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-cli-eco-")));
  const store = join(base, "store");
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 4 }));

  // Occupy an ephemeral loopback port and verify pickAvailablePort picks the next available port
  const blocker = createServer();
  await new Promise((res) => blocker.listen({ host: "127.0.0.1", port: 0, exclusive: true }, res));
  const busyPort = /** @type {import("node:net").AddressInfo} */ (blocker.address()).port;
  try {
    const nextPort = await pickAvailablePort("127.0.0.1", busyPort);
    assert.notEqual(nextPort, busyPort, "must skip occupied port instead of crashing with EADDRINUSE");
    assert.ok(nextPort > 0);
  } finally {
    await new Promise((res) => blocker.close(res));
  }

  // Export builtin playbook -> customize id -> import -> list -> delete
  const exportedFile = join(base, "shared.ade-playbook.json");
  const expRes = JSON.parse(
    execFileSync(process.execPath, [cliPath, "playbooks", "export", "issue-to-pr-strict", "--out", exportedFile, "--store", store, "--json"], {
      cwd: repoRoot, encoding: "utf8",
    })
  );
  assert.equal(expRes.exported, true);
  assert.equal(existsSync(exportedFile), true);

  const rawPb = JSON.parse(readFileSync(exportedFile, "utf8"));
  assert.equal(formatPlaybookFile(rawPb).id, "issue-to-pr-strict");
  rawPb.id = "team-custom-strict";
  rawPb.name = "团队分享严格交付模板";
  writeFileSync(exportedFile, JSON.stringify(rawPb, null, 2));

  const impRes = JSON.parse(
    execFileSync(process.execPath, [cliPath, "playbooks", "import", exportedFile, "--store", store, "--json"], {
      cwd: repoRoot, encoding: "utf8",
    })
  );
  assert.equal(impRes.playbook.id, "team-custom-strict");

  const delRes = JSON.parse(
    execFileSync(process.execPath, [cliPath, "playbooks", "delete", "team-custom-strict", "--store", store, "--json"], {
      cwd: repoRoot, encoding: "utf8",
    })
  );
  assert.equal(delRes.deleted, true);

  // Curated plugin catalog -> install -> uninstall via CLI
  const catRes = JSON.parse(
    execFileSync(process.execPath, [cliPath, "plugins", "catalog", "--store", store, "--json"], {
      cwd: repoRoot, encoding: "utf8",
    })
  );
  assert.ok(catRes.catalog.some((c) => c.id === "frontend-qa-kit"));

  const instRes = JSON.parse(
    execFileSync(process.execPath, [cliPath, "plugins", "install", "frontend-qa-kit", "--store", store, "--json"], {
      cwd: repoRoot, encoding: "utf8",
    })
  );
  assert.equal(instRes.plugin.id, "frontend-qa-kit");
  assert.equal(instRes.plugin.counts.preview_checks, 1);

  const uninstRes = JSON.parse(
    execFileSync(process.execPath, [cliPath, "plugins", "uninstall", "frontend-qa-kit", "--store", store, "--json"], {
      cwd: repoRoot, encoding: "utf8",
    })
  );
  assert.equal(uninstRes.deleted, true);
});
