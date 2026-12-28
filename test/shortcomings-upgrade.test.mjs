import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { MAX_EDIT_BYTES, projectRequest } from "../dist/project.js";
import { ProjectAccess } from "../dist/project-access.js";
import { previewOperation, probeLocalDevPorts } from "../dist/live-preview.js";
import { parseTaskRef, readTaskRef } from "../dist/git-pr.js";
import { gitRequest } from "../dist/git-operations.js";
import { Workspaces } from "../dist/workspaces.js";
import { resolveHostedOrigins } from "../dist/phone/hosted.js";
import { createCore } from "../dist/core.js";
import { applyEditorShortcut, detectEditorLang, highlightSource, lineOffsetRange, MAX_HIGHLIGHT_CHARS } from "../web/code-editor.js";
import { configureHostedRelayStore, DEFAULT_PUBLIC_HOSTED_BACKUP, DEFAULT_PUBLIC_HOSTED_ORIGIN, readHostedRelayStatus } from "../scripts/ade-cli.mjs";
import { exportPublicRepository } from "../scripts/export-public-release.mjs";
import { hasPrivateRelayHistory, isPrivateTenant } from "../scripts/relay-audit.mjs";
import { clientInfo } from "../scripts/build-info.mjs";
import buildFiles from "../src/build-files.cjs";

function initGitRepo(dir, files = { "app.ts": "export const winner = 'baseline';\n" }) {
  mkdirSync(dir, { recursive: true });
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "ADE Test",
    GIT_AUTHOR_EMAIL: "test@ade.local",
    GIT_COMMITTER_NAME: "ADE Test",
    GIT_COMMITTER_EMAIL: "test@ade.local",
  };
  execFileSync("git", ["init", "--quiet", "--initial-branch=main"], { cwd: dir, env });
  for (const [rel, content] of Object.entries(files)) {
    writeFileSync(join(dir, rel), content, "utf8");
  }
  execFileSync("git", ["add", "-A"], { cwd: dir, env });
  execFileSync("git", ["commit", "--quiet", "--no-gpg-sign", "-m", "init"], { cwd: dir, env });
}

test("Gap-1a: Workbench code editor supports 512 KB files, XSS-safe syntax highlighting, block indent, auto-indent, comments & :line jump", async (t) => {
  assert.equal(MAX_EDIT_BYTES, 512 * 1024);
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ade-editor-512k-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const content320k = "// header\n" + "const x = 1;\n".repeat(25_000);
  assert.ok(Buffer.byteLength(content320k) > 192 * 1024 && Buffer.byteLength(content320k) < 512 * 1024);
  writeFileSync(join(base, "big-module.ts"), content320k, "utf8");
  const readRes = await projectRequest("project.read", { path: "big-module.ts" }, () => base);
  assert.equal(readRes.editable, true);
  const savedRes = await projectRequest(
    "project.save",
    { path: "big-module.ts", version: readRes.version, content: content320k + "export const ok = true;\n" },
    () => base
  );
  assert.ok(savedRes.content.endsWith("export const ok = true;\n"));

  assert.equal(detectEditorLang("src/main.ts"), "code");
  assert.equal(detectEditorLang("scripts/deploy.py"), "py");
  assert.equal(detectEditorLang("web/style.css"), "css");
  assert.equal(detectEditorLang("Dockerfile"), "py");

  const highlighted = highlightSource('const msg = "<img onerror=alert(1)>"; // note\n', "app.ts");
  assert.ok(highlighted.includes('<span class="ce-kw">const</span>'));
  assert.ok(highlighted.includes("&lt;img onerror=alert(1)&gt;"));
  assert.ok(!highlighted.includes("<img"));
  assert.ok(highlighted.endsWith(" "), "trailing newline gets trailing space for pixel-matched <pre> height");

  const hugePlain = highlightSource("a".repeat(MAX_HIGHLIGHT_CHARS + 10), "app.ts");
  assert.ok(!hugePlain.includes("<span"), "files larger than MAX_HIGHLIGHT_CHARS gracefully skip regex spans");

  // Multi-line Tab & Shift+Tab
  const indented = applyEditorShortcut({ value: "function f() {\nconst a = 1;\nconst b = 2;\n}", start: 15, end: 38 }, "tab");
  assert.equal(indented.value, "function f() {\n  const a = 1;\n  const b = 2;\n}");
  const outdented = applyEditorShortcut(indented, "untab");
  assert.equal(outdented.value, "function f() {\nconst a = 1;\nconst b = 2;\n}");

  // Smart Enter between braces
  const braceEnter = applyEditorShortcut({ value: "  if (ok) {}", start: 11, end: 11 }, "enter");
  assert.equal(braceEnter.value, "  if (ok) {\n    \n  }");
  assert.equal(braceEnter.start, 16);

  // Comment toggle (code & markup)
  const commented = applyEditorShortcut({ value: "  const a = 1;\n  const b = 2;", start: 2, end: 28 }, "comment", { lang: "code" });
  assert.equal(commented.value, "  // const a = 1;\n  // const b = 2;");
  const uncommented = applyEditorShortcut(commented, "comment", { lang: "code" });
  assert.equal(uncommented.value, "  const a = 1;\n  const b = 2;");

  // Selection wrap & Go-to-line
  const wrapped = applyEditorShortcut({ value: "hello world", start: 6, end: 11 }, "wrap", { openChar: "(" });
  assert.equal(wrapped.value, "hello (world)");
  const jump = lineOffsetRange("first\nsecond\nthird\nfourth", 3);
  assert.deepEqual(jump, { line: 3, start: 13, end: 18 });
});

test("Gap-1b: Live preview supports local dev port auto-discovery, 30-min session renewal & shell permission gating", async (t) => {
  const workspace_id = "ws-live";
  const id = randomUUID();
  assert.deepEqual(previewOperation("live.ports", { workspace_id }), { kind: "ports" });
  assert.deepEqual(previewOperation("live.renew", { workspace_id, id }), { kind: "renew", id });
  assert.throws(() => previewOperation("live.ports", { workspace_id, extra: 1 }), { status: 400 });
  assert.throws(() => previewOperation("live.renew", { workspace_id, id: "not-a-uuid" }), { status: 400 });

  const access = new ProjectAccess();
  access.set("phone-1", workspace_id, "edit");
  assert.throws(() => access.check("phone-1", workspace_id, "live.ports"), { status: 403 });
  assert.throws(() => access.check("phone-1", workspace_id, "live.renew"), { status: 403 });
  access.set("phone-1", workspace_id, "shell");
  assert.doesNotThrow(() => access.check("phone-1", workspace_id, "live.ports"));
  assert.doesNotThrow(() => access.check("phone-1", workspace_id, "live.renew"));

  const server = createServer((sock) => sock.end());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const boundPort = server.address().port;
  const closedPort = boundPort === 65123 ? 65124 : 65123;
  const active = await probeLocalDevPorts([boundPort, closedPort], 250);
  assert.ok(active.includes(boundPort));
  assert.ok(!active.includes(closedPort));
});

test("Gap-2: Cross-Agent Tournament races multiple models on conflicting files in isolated worktrees without touching main repo until select_winner", async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ade-tournament-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const storeDir = join(base, "store");
  const repoDir = join(base, "repo");
  initGitRepo(repoDir, {
    "app.ts": "export const winner = 'baseline';\n",
    "old.txt": "remove-me\n",
  });

  const core = createCore(
    storeDir,
    async (turn) => {
      if (turn.provider === "gemini") {
        throw new Error("Simulated Gemini rate limit");
      }
      assert.ok(turn.workspacePath && turn.workspacePath !== repoDir, "racer must execute in isolated worktree");
      writeFileSync(
        join(turn.workspacePath, "app.ts"),
        `export const winner = '${turn.provider}';\n`,
        "utf8"
      );
      if (turn.provider === "claude") {
        writeFileSync(join(turn.workspacePath, "added-by-claude.ts"), "export const bonus = 42;\n", "utf8");
        rmSync(join(turn.workspacePath, "old.txt"), { force: true });
      }
      const reply = `Implemented solution via ${turn.provider}`;
      turn.onEvent({ kind: "text", text: reply });
      return { text: reply, threadId: "th-" + turn.provider, inputTokens: 120, outputTokens: 80 };
    },
    async () => [
      { id: "codex", name: "Codex", available: true, status: "signed_in" },
      { id: "claude", name: "Claude Code", available: true, status: "signed_in" },
      { id: "gemini", name: "Gemini CLI", available: true, status: "signed_in" },
    ],
    async () => ({ models: [], source: "none" }),
    undefined,
    undefined,
    { triggerScheduler: false }
  );
  t.after(() => core.stop());
  await core.scan();

  const ws = core.workspaces.add(repoDir);
  const desktopAccess = {
    clientId: "desktop",
    canElevate: () => true,
    projectLevel: () => ({ level: "shell", remembered: true }),
  };

  const created = await core.dispatch(
    "session.create",
    {
      request_id: "req-tourn-create-1",
      workspace_id: ws.id,
      provider: "codex",
      prompt: "重构 app.ts 并清理无用文件",
      team: {
        orchestration: "dag",
        tournament: true,
        auto: false,
        agents: [
          { provider: "codex" },
          { provider: "claude" },
          { provider: "gemini" },
        ],
      },
    },
    desktopAccess
  );
  const sid = created.session.session_id;

  // Poll until tournament reaches ready phase
  let detail;
  for (let i = 0; i < 80; i++) {
    detail = (await core.dispatch("session.get", { id: sid }, desktopAccess)).session;
    if (["ready", "blocked", "accepted"].includes(detail.team?.phase)) break;
    await new Promise((r) => setTimeout(r, 60));
  }
  assert.equal(detail.team.tournament, true);
  assert.equal(detail.team.phase, "ready", `expected tournament phase ready, got ${detail.team.phase}: ${detail.team.error || ""}`);

  // Main working directory MUST remain 100% untouched while waiting for winner selection!
  assert.equal(readFileSync(join(repoDir, "app.ts"), "utf8"), "export const winner = 'baseline';\n");
  assert.equal(existsSync(join(repoDir, "old.txt")), true);
  assert.equal(existsSync(join(repoDir, "added-by-claude.ts")), false);

  const codexStep = detail.team.steps.find((s) => s.provider === "codex" && s.kind === "write");
  const claudeStep = detail.team.steps.find((s) => s.provider === "claude" && s.kind === "write");
  const geminiStep = detail.team.steps.find((s) => s.provider === "gemini" && s.kind === "write");
  assert.equal(codexStep.status, "completed");
  assert.equal(claudeStep.status, "completed");
  assert.equal(geminiStep.status, "failed", "partial failure of 1 racer must not abort surviving racers");
  assert.equal(claudeStep.changes.unmerged, true);
  assert.equal(claudeStep.changes.count, 3);

  // Read-only mobile client must be denied from applying winner to disk
  await assert.rejects(
    core.dispatch(
      "session.command",
      { id: sid, request_id: "req-tourn-ro-1", action: "team", operation: "select_winner", node_id: claudeStep.id, revision: detail.revision },
      {
        clientId: "mobile:phone-ro",
        maxAccessLevel: "read",
        projectLevel: () => ({ level: "read", remembered: false }),
      }
    ),
    { status: 403 }
  );

  // External manual edit conflict detection (409 without force, clean apply with force)
  writeFileSync(join(repoDir, "app.ts"), "export const winner = 'manual-local-edit';\n", "utf8");
  await assert.rejects(
    core.dispatch(
      "session.command",
      { id: sid, request_id: "req-tourn-conflict-1", action: "team", operation: "select_winner", node_id: claudeStep.id, revision: detail.revision },
      desktopAccess
    ),
    { status: 409 }
  );
  assert.equal(readFileSync(join(repoDir, "app.ts"), "utf8"), "export const winner = 'manual-local-edit';\n");

  const won = await core.dispatch(
    "session.command",
    { id: sid, request_id: "req-tourn-win-1", action: "team", operation: "select_winner", node_id: claudeStep.id, force: true, revision: detail.revision },
    desktopAccess
  );
  assert.equal(won.session.team.phase, "accepted");
  assert.equal(won.session.team.tournamentWinner, claudeStep.id);
  assert.equal(readFileSync(join(repoDir, "app.ts"), "utf8"), "export const winner = 'claude';\n");
  assert.equal(readFileSync(join(repoDir, "added-by-claude.ts"), "utf8"), "export const bonus = 42;\n");
  assert.equal(existsSync(join(repoDir, "old.txt")), false);
});

test("Gap-3: Linear & Jira ticket URLs/shorthands create isolated worktrees even on local repos and prevent Jira token exfiltration", async (t) => {
  const lin = parseTaskRef({ url: "https://linear.app/acme/issue/eng-128/fix-oauth-callback" }, "org/repo", "github");
  assert.equal(lin.provider, "linear");
  assert.equal(lin.issueKey, "ENG-128");
  assert.equal(lin.number, 128);
  assert.equal(lin.slug, "fix-oauth-callback");

  const linShort = parseTaskRef({ url: "linear:ENG-42" });
  assert.equal(linShort.provider, "linear");
  assert.equal(linShort.issueKey, "ENG-42");

  const jira = parseTaskRef({ url: "https://acme.atlassian.net/browse/proj-405?focusedCommentId=1" }, "org/repo", "gitlab", "gitlab.com");
  assert.equal(jira.provider, "jira");
  assert.equal(jira.issueKey, "PROJ-405");
  assert.equal(jira.host, "acme.atlassian.net");

  const jiraBoard = parseTaskRef({ url: "https://acme.atlassian.net/jira/software/projects/PROJ/boards/9?selectedIssue=PROJ-99" });
  assert.equal(jiraBoard.provider, "jira");
  assert.equal(jiraBoard.issueKey, "PROJ-99");

  // Verify Jira credential isolation: NEVER send JIRA_PAT to an untrusted host!
  const prevBase = process.env.JIRA_BASE_URL;
  const prevPat = process.env.JIRA_PAT;
  process.env.JIRA_BASE_URL = "https://trusted.atlassian.net";
  process.env.JIRA_PAT = "jira_pat_test_only";
  t.after(() => {
    if (prevBase === undefined) delete process.env.JIRA_BASE_URL; else process.env.JIRA_BASE_URL = prevBase;
    if (prevPat === undefined) delete process.env.JIRA_PAT; else process.env.JIRA_PAT = prevPat;
  });

  let fetchCalls = 0;
  const fakeHost = { git: async () => "", gh: async () => "{}", glab: async () => "{}" };
  const untrustedTask = await readTaskRef(
    fakeHost,
    { url: "https://attacker-jira.example.com/browse/SEC-7" },
    "",
    "github",
    "github.com",
    async () => { fetchCalls++; throw new Error("must not be called"); }
  );
  assert.equal(fetchCalls, 0, "must never transmit JIRA_PAT to non-matching domain");
  assert.equal(untrustedTask.issueKey, "SEC-7");
  assert.equal(untrustedTask.branchSlug, "jira/sec-7");

  const trustedTask = await readTaskRef(
    fakeHost,
    { url: "https://trusted.atlassian.net/browse/PROJ-405" },
    "",
    "github",
    "github.com",
    async (url, init) => {
      fetchCalls++;
      assert.match(String(url), /^https:\/\/trusted\.atlassian\.net\/rest\/api\/3\/issue\/PROJ-405/);
      assert.equal(init.headers.authorization, "Bearer jira_pat_test_only");
      return new Response(
        JSON.stringify({
          fields: {
            summary: "Fix SSO redirect loop",
            description: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Happens on Safari." }] }] },
            status: { name: "In Progress" },
            labels: ["sso", "p1"],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
  );
  assert.equal(fetchCalls, 1);
  assert.equal(trustedTask.title, "Fix SSO redirect loop");
  assert.match(trustedTask.description, /Happens on Safari/);

  // End-to-end isolated worktree creation on a local Git repo WITHOUT GitHub/GitLab/Gitee remote
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ade-linear-wt-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repoDir = join(base, "local-service");
  const storeDir = join(base, "store");
  initGitRepo(repoDir);
  const workspaces = new Workspaces(storeDir);
  const mainWs = workspaces.add(repoDir);
  const statusBoard = await gitRequest({ workspace_id: mainWs.id, operation: "status" }, () => workspaces.resolve(mainWs.id), workspaces, storeDir);
  const wtRes = await gitRequest(
    {
      workspace_id: mainWs.id,
      operation: "taskWorktree",
      revision: statusBoard.revision,
      url: "https://linear.app/acme/issue/ENG-128/fix-oauth-callback",
      confirmed: true,
    },
    () => workspaces.resolve(mainWs.id),
    workspaces,
    storeDir
  );
  assert.equal(wtRes.branch, "linear/eng-128-fix-oauth-callback");
  assert.equal(wtRes.task.provider, "linear");
  assert.ok(existsSync(workspaces.resolve(wtRes.workspace.id)));
});

test("Gap-4: Self-hosted relay store CLI config & non-destructive clean orphan public repo exporter", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ade-public-export-")));
  try {
    const storeDir = join(base, "store");
    const missingLocal = join(base, "nonexistent.json");
    const defaultStatus = readHostedRelayStatus(storeDir, { env: {}, localFile: missingLocal });
    assert.equal(defaultStatus.source, "public_default");
    assert.equal(defaultStatus.origin, DEFAULT_PUBLIC_HOSTED_ORIGIN);
    assert.equal(defaultStatus.backup, DEFAULT_PUBLIC_HOSTED_BACKUP);
    const primaryHost = new URL(DEFAULT_PUBLIC_HOSTED_ORIGIN).hostname;
    const backupHost = new URL(DEFAULT_PUBLIC_HOSTED_BACKUP).hostname;
    const tenantHost = primaryHost.split(".").slice(-3).join(".");
    assert.equal(isPrivateTenant(primaryHost), false);
    assert.equal(isPrivateTenant(backupHost), false);
    assert.equal(isPrivateTenant("unrelated-private." + tenantHost), true);
    assert.equal(isPrivateTenant(tenantHost), true);

    assert.throws(() => configureHostedRelayStore(storeDir, "http://insecure.example.com"), /HTTPS/);
    assert.throws(() => configureHostedRelayStore(storeDir, "https://user:pass@relay.example.com"), /HTTPS/);
    const saved = configureHostedRelayStore(
      storeDir,
      "https://my-relay.example.workers.dev",
      "https://my-relay-backup.example.workers.dev"
    );
    assert.equal(saved.origin, "https://my-relay.example.workers.dev");
    const status = readHostedRelayStatus(storeDir, { env: {}, localFile: missingLocal });
    assert.equal(status.source, "store_config");
    assert.equal(status.origin, "https://my-relay.example.workers.dev");
    assert.equal(status.store_file, join(storeDir, "hosted-relay.json"));
    const resolved = resolveHostedOrigins({ env: {}, localFile: missingLocal, storeDir });
    assert.equal(resolved.origin, "https://my-relay.example.workers.dev");
    assert.equal(resolved.backup, "https://my-relay-backup.example.workers.dev");

    const originalMetadata = readFileSync(join(process.cwd(),"package.json"));
    const exportDir = join(base, "public-staged");
    assert.throws(() => exportPublicRepository({sourceRoot:storeDir, outDir:base,force:true}), /工作区目录之外/);
    assert.ok(existsSync(join(storeDir,"hosted-relay.json")));
    const exported = exportPublicRepository({
      outDir: exportDir,
      repoSlug: "example/release-trial",
    });
    assert.equal(exported.ok, true);
    assert.equal(exported.pack.ok, true);
    assert.equal(hasPrivateRelayHistory(exportDir),false);
    for (const file of ["scoop/my-mate-ade.json","winget/MyMate.ADE.yaml","homebrew/my-mate-ade.rb"]) {
      const manifest=readFileSync(join(exportDir,"packaging",file),"utf8");
      assert.ok(manifest.includes("github.com/example/release-trial/releases/"));
      assert.ok(manifest.includes("0".repeat(64)), "no stale checksum in a new distribution");
    }
    assert.equal(exported.private, false);
    assert.equal(exported.secret_scan_ok, true);
    assert.equal(existsSync(join(exportDir, "hosted-relay.local.json")), false);
    assert.equal(existsSync(join(exportDir, "docs", "user-guide.zh-CN.md")), true);
    assert.equal(existsSync(join(exportDir, "src", "dag", "team.ts")), true);
    assert.match(readFileSync(join(exportDir, "LICENSE"), "utf8"), /Apache License\s+Version 2\.0/);
    const exportedNotice = readFileSync(join(exportDir, "NOTICE"), "utf8");
    assert.match(exportedNotice, /Copyright 2026 shaw1993/);
    assert.ok(exportedNotice.includes("https://github.com/example/release-trial"));
    assert.equal(existsSync(join(exportDir, "TRADEMARK.md")), true);

    // Verify clean exported public build resolves public beta defaults when store is empty
    // and respects user `store/hosted-relay.json` overrides in `hostedService`.
    const exportedHosted = await import(pathToFileURL(join(exportDir, "dist", "phone", "hosted.js")).href);
    assert.equal(exportedHosted.publishedOrigin, DEFAULT_PUBLIC_HOSTED_ORIGIN);
    assert.equal(exportedHosted.backupOrigin, DEFAULT_PUBLIC_HOSTED_BACKUP);
    const fakeDevices = { hostedCredential: (origin) => Buffer.from(origin).toString("base64url").slice(0, 43).padEnd(43, "a") };
    const defaultSvc = exportedHosted.hostedService(fakeDevices, async () => "DIRECT", undefined, undefined, join(base, "fresh-store"));
    assert.equal(defaultSvc.origin, DEFAULT_PUBLIC_HOSTED_ORIGIN);
    assert.equal(defaultSvc.backups[0].origin, DEFAULT_PUBLIC_HOSTED_BACKUP);
    const customSvc = exportedHosted.hostedService(fakeDevices, async () => "DIRECT", undefined, undefined, storeDir);
    assert.equal(customSvc.origin, "https://my-relay.example.workers.dev");
    assert.equal(customSvc.backups[0].origin, "https://my-relay-backup.example.workers.dev");

    const stagedPkg = JSON.parse(readFileSync(join(exportDir, "package.json"), "utf8"));
    assert.equal(stagedPkg.private, false);
    assert.deepEqual(readFileSync(join(process.cwd(), "package.json")),originalMetadata);
    const stamp=JSON.parse(readFileSync(join(exportDir,"dist","cli-build-info.json"),"utf8"));
    assert.equal(stamp.source_fingerprint,clientInfo(exportDir).source_fingerprint);
    assert.equal(stamp.runtime_fingerprint,buildFiles.runtimeDigest(exportDir,true).sha256);
    // A copied but modified prebuilt file must not be restamped as current.
    writeFileSync(join(exportDir,"dist","core.js"),"// stale");
    const other=join(base,"second");
    assert.throws(()=>exportPublicRepository({sourceRoot:exportDir,outDir:other}),/Stale or inconsistent/);
    assert.equal(existsSync(other),false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
