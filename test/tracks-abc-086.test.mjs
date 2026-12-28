import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Terminals, terminalLimits } from "../dist/terminal.js";
import { pullRequest } from "../dist/git-pr.js";
import { buildPortableHandoff } from "../dist/context-handoff.js";
import { createCore } from "../dist/core.js";
import { extractTerminalExcerpt } from "../web/terminal.js";

function fakePty() {
  let onDataCb = () => {};
  let onExitCb = () => {};
  let killed = false;
  const writes = [];
  return {
    writes,
    get killed() { return killed; },
    emit(chunk) { onDataCb(chunk); },
    write(data) { writes.push(data); onDataCb(data); },
    resize() {},
    kill() { if (!killed) { killed = true; onExitCb({ exitCode: -1 }); } },
    onData(fn) { onDataCb = fn; return { dispose() {} }; },
    onExit(fn) { onExitCb = fn; return { dispose() {} }; },
  };
}

test("Track B: Multi-tab Terminals supports up to 4 tabs per workspace, terminal.list, independent I/O, and workspace-wide stop", async () => {
  const ptys = [];
  const terminals = new Terminals(() => {
    const p = fakePty();
    ptys.push(p);
    return p;
  }, { perWorkspace: 4 });
  const root = process.cwd();
  const resolveRoot = () => root;

  const mainTab = await terminals.request("terminal.open", { workspace_id: "ws1", cols: 80, rows: 24 }, resolveRoot);
  assert.equal(mainTab.tab, "");
  assert.equal(mainTab.label, "主终端");

  const t2 = await terminals.request("terminal.open", { workspace_id: "ws1", tab: "t2", label: "构建日志", cols: 80, rows: 24 }, resolveRoot);
  assert.equal(t2.tab, "t2");
  assert.equal(t2.label, "构建日志");

  const nodeTab = await terminals.request("terminal.open", { workspace_id: "ws1", tab: "node-n1", label: "调试 · 前端", cols: 80, rows: 24 }, resolveRoot);
  assert.equal(nodeTab.tab, "node-n1");

  await terminals.request("terminal.write", { workspace_id: "ws1", tab: "t2", id: t2.id, data: "echo hello-t2\r" }, resolveRoot);
  const readT2 = await terminals.request("terminal.read", { workspace_id: "ws1", tab: "t2", id: t2.id, offset: 0 }, resolveRoot);
  assert.match(readT2.data, /hello-t2/);

  const readMain = await terminals.request("terminal.read", { workspace_id: "ws1", id: mainTab.id, offset: 0 }, resolveRoot);
  assert.doesNotMatch(readMain.data, /hello-t2/);

  const listed = await terminals.request("terminal.list", { workspace_id: "ws1" }, resolveRoot);
  assert.equal(listed.tabs.length, 3);
  assert.equal(listed.limit, 4);
  assert.deepEqual(listed.tabs.map(x => x.tab), ["", "t2", "node-n1"]);

  // 4th tab succeeds, 5th tab is rejected by per-workspace cap (4)
  await terminals.request("terminal.open", { workspace_id: "ws1", tab: "t4", cols: 80, rows: 24 }, resolveRoot);
  await assert.rejects(
    () => terminals.request("terminal.open", { workspace_id: "ws1", tab: "t5", cols: 80, rows: 24 }, resolveRoot),
    /最多同时运行 4 个终端标签/
  );

  // Stopping workspace stops ALL tabs in ws1
  terminals.stop("ws1");
  assert.equal(ptys.every(p => p.killed), true);
  assert.equal(terminals.hasRunning(), false);

  // extractTerminalExcerpt helper strips trailing blank lines and returns recent output
  const mockTerm = {
    buffer: {
      active: {
        length: 5,
        getLine: (i) => ({ translateToString: () => ["line1", "ERR: build failed", "at src/app.ts:42", "", "   "][i] }),
      },
    },
  };
  assert.equal(extractTerminalExcerpt(mockTerm, 10), "line1\nERR: build failed\nat src/app.ts:42");
});

test("Track B: GitHub CLI issues listing, PR CI run_id extraction, and redacted prCiLog fetch", async () => {
  const sha = "a".repeat(40);
  const calls = [];
  const host = {
    git: async () => "",
    gh: async (args) => {
      calls.push(args);
      if (args[0] === "issue" && args[1] === "list") {
        return JSON.stringify([
          { number: 42, title: "Fix mobile layout", body: "Please polish 360dp view", author: { login: "alice" }, labels: [{ name: "bug" }], updatedAt: "2026-12-15T01:00:00Z" },
        ]);
      }
      if (args[0] === "pr" && args[1] === "view") {
        return JSON.stringify({
          number: 7,
          title: "Feat: multi-tab terminal",
          headRefName: "feat/term",
          baseRefName: "main",
          headRefOid: sha,
          author: { login: "bob" },
          isDraft: false,
          state: "OPEN",
          reviewDecision: "",
          mergeStateStatus: "CLEAN",
          body: "PR body",
          statusCheckRollup: [
            { name: "CI / test", conclusion: "FAILURE", detailsUrl: "https://github.com/org/repo/actions/runs/987654321/job/111" },
          ],
          comments: [],
          reviews: [],
        });
      }
      if (args[0] === "run" && args[1] === "view") {
        if (args.includes("--json")) return JSON.stringify({
          databaseId: 987654321, headSha: sha, status: "completed", conclusion: "failure", attempt: 1,
          jobs: [{ databaseId: 111, conclusion: "failure" }],
        });
        return "FAIL test/app.test.mjs\nError: expected 1 to equal 2\nleaked token ghp_fake1234567890abcdef1234567890ab and sk-secret1234567890abcdef";
      }
      throw new Error("unexpected gh args: " + args.join(" "));
    },
  };

  const issueRes = await pullRequest(host, { operation: "issues" }, "org/repo", "main", sha);
  assert.equal(issueRes.issues.length, 1);
  assert.equal(issueRes.issues[0].number, 42);
  assert.deepEqual(issueRes.issues[0].labels, ["bug"]);

  const prRes = await pullRequest(host, { operation: "pr", number: 7 }, "org/repo", "feat/term", sha);
  assert.equal(prRes.pull.ci[0].run_id, "987654321");

  const logRes = await pullRequest(host, { operation: "prCiLog", number: 7, sha, check_name: "CI / test" }, "org/repo", "feat/term", sha);
  assert.equal(logRes.run_id, "987654321");
  assert.match(logRes.log, /FAIL test\/app\.test\.mjs/);
  assert.doesNotMatch(logRes.log, /ghp_fake123456/);
  assert.doesNotMatch(logRes.log, /sk-secret123456/);
  assert.match(logRes.log, /\[REDACTED\]/);
});

test("Track B: Structured Portable Context Handoff preserves decisions, files, open items, redacts secrets, and works over core RPC", async (t) => {
  const bundle = buildPortableHandoff({
    session_id: "ade_demo",
    project: "my-mate-ade",
    provider: "codex",
    model: "gpt-5.3-codex",
    events: [
      { kind: "user", text: "实现多标签终端与 GitHub CI 自动拉取" },
      { kind: "assistant", text: "先修改 src/terminal.ts 支持按 tab 分槽，密钥 sk-1234567890abcdefghij 已忽略。" },
      { kind: "user", text: "每个项目最多允许 4 个终端标签" },
      { kind: "assistant", text: "已更新 src/terminal.ts 与 web/terminal.js，所有测试通过。" },
      { kind: "error", text: "上次在 web/git-desk.js 遇到一次 lint 提示" },
    ],
    team: {
      criteria: [{ title: "真机切网验证", status: "pending" }],
    },
  });

  assert.equal(bundle.turns, 2);
  assert.ok(bundle.files.includes("src/terminal.ts"));
  assert.ok(bundle.files.includes("web/terminal.js"));
  assert.ok(bundle.files.includes("web/git-desk.js"));
  assert.equal(bundle.redacted_secrets, 1);
  assert.doesNotMatch(bundle.markdown, /sk-1234567890/);
  assert.match(bundle.markdown, /\[REDACTED\]/);
  assert.match(bundle.markdown, /每个项目最多允许 4 个终端标签/);
  assert.match(bundle.markdown, /真机切网验证/);

  // Verify RPC endpoint session.handoff_summary
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-handoff-")));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const core = createCore(
    base,
    async () => ({ text: "已修改 src/core.ts 并完成验证。", threadId: "t1", inputTokens: 10, outputTokens: 12 }),
    async () => [{ id: "codex", available: true }],
    async () => ({ models: [], source: "none" }),
    { triggerScheduler: false }
  );
  t.after(() => core.stop());
  await core.dispatch("overview", {});

  const created = await core.dispatch("session.create", {
    provider: "codex",
    prompt: "梳理会话交接方案",
    request_id: "req-h1",
  });
  // Wait briefly for turn completion
  for (let i = 0; i < 40; i++) {
    const cur = await core.dispatch("session.get", { id: created.session.session_id });
    if (cur.session.status === "idle") break;
    await new Promise(r => setTimeout(r, 25));
  }
  const res = await core.dispatch("session.handoff_summary", { id: created.session.session_id });
  assert.ok(res.handoff);
  assert.match(res.handoff.markdown, /梳理会话交接方案/);
  assert.ok(res.handoff.files.includes("src/core.ts"));
});

test("Track A & C: Android NetworkCallback/haptics, phone-panel modularization, and 100% tsconfig.web.json coverage", () => {
  const root = process.cwd();
  const connJava = readFileSync(join(root, "android", "src", "main", "java", "com", "mymate", "ade", "ConnectionService.java"), "utf8");
  const wsJava = readFileSync(join(root, "android", "src", "main", "java", "com", "mymate", "ade", "Workspace.java"), "utf8");
  const remoteJs = readFileSync(join(root, "web", "remote.js"), "utf8");
  const monitorJs = readFileSync(join(root, "web", "mobile-monitor.js"), "utf8");
  const appJs = readFileSync(join(root, "web", "app.js"), "utf8");
  const phoneIndex = readFileSync(join(root, "src", "phone", "index.ts"), "utf8");
  const buildAndroid = readFileSync(join(root, "scripts", "build-android.mjs"), "utf8");
  const tsconfigWeb = JSON.parse(readFileSync(join(root, "tsconfig.web.json"), "utf8"));

  assert.match(connJava, /registerDefaultNetworkCallback/);
  assert.match(connJava, /ade-network-change/);
  assert.match(wsJava, /registerDefaultNetworkCallback/);
  assert.match(wsJava, /public void haptic\(\)/);
  assert.match(remoteJs, /ade-network-change/);
  assert.match(monitorJs, /ade-network-change/);

  assert.match(appJs, /from "\.\/phone-panel\.js"/);
  assert.match(phoneIndex, /\["\/phone-panel\.js",\s*"text\/javascript"\]/);
  assert.match(buildAndroid, /"phone-panel\.js"/);
  assert.ok(tsconfigWeb.include.includes("web/*.js"), "tsconfig.web.json must cover 100% of web/*.js");
});
