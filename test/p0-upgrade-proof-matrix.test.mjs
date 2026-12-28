import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createCore } from "../dist/core.js";
import { SettingsDatabase } from "../dist/settings-database.js";

globalThis.window ??= {};
const { teamCard } = await import("../web/team.js");

function git(root, ...args) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
}

function makeGitProject(dir) {
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "shared.txt"), "initial\n", "utf8");
  writeFileSync(join(dir, "src", "other.txt"), "other-initial\n", "utf8");
  writeFileSync(join(dir, "src", "extra.txt"), "extra-initial\n", "utf8");
  git(dir, "init", "-q");
  git(dir, "config", "core.autocrlf", "false");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "init");
}

// A gate can include a full Git worktree and merge on a shared Windows runner.
async function waitFor(fn, label, timeoutMs = process.platform === "win32" ? 30_000 : 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

const MATRIX = [
  { version: "new", mode: "serial", manualEdit: false },
  { version: "new", mode: "serial", manualEdit: true },
  { version: "new", mode: "parallel", manualEdit: false },
  { version: "new", mode: "parallel", manualEdit: true },
  { version: "legacy", mode: "serial", manualEdit: false },
  { version: "legacy", mode: "serial", manualEdit: true },
  { version: "legacy", mode: "parallel", manualEdit: false },
  { version: "legacy", mode: "parallel", manualEdit: true },
];

for (const combo of MATRIX) {
  test(`P0 8-combo matrix: version=${combo.version} mode=${combo.mode} manualEdit=${combo.manualEdit}`, async (t) => {
    const base = mkdtempSync(join(tmpdir(), `ade-p0-${combo.version}-${combo.mode}-`));
    const dataDir = join(base, "data");
    const root = join(base, "repo");
    makeGitProject(root);

    let wave2TouchShared = true;
    const makeRunner = () => async (turn) => {
      const workDir = turn.workspacePath || root;
      const nodeId = turn.nodeId || "";
      if (nodeId === "r1-task-w1") {
        writeFileSync(join(workDir, "src", "shared.txt"), "wave1-output\n", "utf8");
        return { threadId: randomUUID(), text: "w1 updated src/shared.txt", inputTokens: 10, outputTokens: 10 };
      }
      if (nodeId === "r1-task-w2") {
        if (wave2TouchShared) {
          const cur = readFileSync(join(workDir, "src", "shared.txt"), "utf8");
          writeFileSync(join(workDir, "src", "shared.txt"), cur + "wave2-append\n", "utf8");
        } else {
          writeFileSync(join(workDir, "src", "other.txt"), "wave2-other\n", "utf8");
        }
        return { threadId: randomUUID(), text: "w2 done", inputTokens: 10, outputTokens: 10 };
      }
      if (nodeId === "r1-task-w3") {
        writeFileSync(join(workDir, "src", "extra.txt"), "wave3-extra\n", "utf8");
        return { threadId: randomUUID(), text: "w3 done", inputTokens: 10, outputTokens: 10 };
      }
      if (nodeId === "r1-task-w4") {
        const cur = readFileSync(join(workDir, "src", "shared.txt"), "utf8");
        writeFileSync(join(workDir, "src", "shared.txt"), cur + "wave4-followup\n", "utf8");
        return { threadId: randomUUID(), text: "w4 done", inputTokens: 10, outputTokens: 10 };
      }
      if (turn.responseFormat === "json") {
        return {
          threadId: randomUUID(),
          text: JSON.stringify({
            summary: "verified",
            checks: [{ id: "c1", status: "passed", evidence: "ok" }],
          }),
          inputTokens: 5,
          outputTokens: 5,
        };
      }
      return { threadId: randomUUID(), text: "ok", inputTokens: 2, outputTokens: 2 };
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

    const desktop = { clientId: "desktop", confirmTeamTest: async () => true };
    const wsId = app.core.workspaces.add(root).id;
    const isParallel = combo.mode === "parallel";
    const nodes = isParallel
      ? [
          { id: "w1", title: "Wave 1 write", kind: "write", provider: "codex", depends_on: [], review_after: true, instruction: "edit shared" },
          { id: "w2", title: "Wave 2A write", kind: "write", provider: "codex", depends_on: ["w1"], review_after: true, instruction: "edit shared or other" },
          { id: "w3", title: "Wave 2B write", kind: "write", provider: "claude", depends_on: ["w1"], instruction: "edit extra" },
          { id: "w4", title: "Wave 3 write", kind: "write", provider: "codex", depends_on: ["w2", "w3"], instruction: "final append" },
        ]
      : [
          { id: "w1", title: "Wave 1 write", kind: "write", provider: "codex", depends_on: [], review_after: true, instruction: "edit shared" },
          { id: "w2", title: "Wave 2 write", kind: "write", provider: "codex", depends_on: ["w1"], review_after: true, instruction: "edit shared or other" },
          { id: "w4", title: "Wave 3 write", kind: "write", provider: "codex", depends_on: ["w2"], instruction: "final append" },
        ];

    const created = await app.core.dispatch(
      "session.create",
      {
        request_id: randomUUID(),
        provider: "codex",
        workspace_id: wsId,
        prompt: "8-combo proof protection test",
        team: {
          orchestration: "dag",
          agents: [{ provider: "codex" }, { provider: "claude" }],
          writer: { provider: "codex" },
          reviewer: { provider: "claude" },
          auto: false,
          test: false,
          reviewPolicy: "key",
          parallelWrites: isParallel,
          isolate: false,
          blueprintMode: "strict",
          blueprint: {
            id: "proof-matrix",
            name: "Proof Matrix",
            nodes,
            criteria: [{ id: "c1", title: "all writes complete" }],
          },
        },
      },
      desktop
    );
    const sid = created.session.session_id;
    const get = async () => (await app.core.dispatch("session.get", { id: sid }, desktop)).session;
    const cmd = async (operation, extra = {}) => {
      const cur = await get();
      return (
        await app.core.dispatch(
          "session.command",
          {
            request_id: randomUUID(),
            id: sid,
            action: "team",
            operation,
            revision: cur.revision,
            ...extra,
          },
          desktop
        )
      ).session;
    };

    // Wait for Wave 1 review gate
    await waitFor(async () => (await get()).team.reviewId === "r1-task-w1", "w1 review gate");
    const proofFile = join(dataDir, "team-proofs", `${sid}.json`);
    assert.equal(existsSync(proofFile), true, "new runtime persists proof file at review gate");

    // Simulate desktop shutdown/upgrade boundary
    app.core.stop();
    app.db.close();

    if (combo.version === "legacy") {
      // Simulate a legacy pre-proof task (e.g. upgraded from v0.8.14) where team-proofs/<sid>.json does not exist
      rmSync(proofFile, { force: true });
      assert.equal(existsSync(proofFile), false);
    }

    if (combo.manualEdit) {
      writeFileSync(join(root, "src", "shared.txt"), "wave1-output\nHUMAN-EDIT\n", "utf8");
    }

    app = await openApp();
    await cmd("approve_step", { node_id: "r1-task-w1" });

    if (combo.version === "new" && !combo.manualEdit) {
      // New session without manual edits continues smoothly without pausing or false blocks
      const gate2 = await waitFor(async () => {
        const cur = await get();
        if (cur.team.phase === "blocked" || cur.team.phase === "paused") {
          assert.fail(`Unexpected ${cur.team.phase}: ${cur.team.error}`);
        }
        return cur.team.reviewId === "r1-task-w2" ? cur : null;
      }, "w2 review gate");
      assert.equal(gate2.team.proofConfirmation, undefined);
      await cmd("approve_step", { node_id: "r1-task-w2" });
      const ready = await waitFor(async () => ((await get()).team.phase === "ready" ? await get() : null), "ready");
      assert.equal(ready.team.phase, "ready");
      const content = readFileSync(join(root, "src", "shared.txt"), "utf8");
      assert.ok(content.includes("wave1-output") && content.includes("wave2-append") && content.includes("wave4-followup"));
      return;
    }

    if (combo.version === "new" && combo.manualEdit) {
      // New session WITH manual edits blocks before overwriting user's edit
      const blocked = await waitFor(async () => {
        const cur = await get();
        return cur.team.phase === "blocked" ? cur : null;
      }, "blocked on manual edit");
      assert.match(blocked.team.error || "", /检测到原项目|外部修改|冲突/);
      assert.equal(readFileSync(join(root, "src", "shared.txt"), "utf8"), "wave1-output\nHUMAN-EDIT\n");
      return;
    }

    // Legacy task missing file version records: MUST pause writing first and list pending files
    const paused = await waitFor(async () => {
      const cur = await get();
      return cur.team.phase === "paused" && cur.team.proofConfirmation ? cur : null;
    }, "paused for legacy proof confirmation");
    assert.equal(paused.team.proofConfirmation.mode, combo.mode);
    assert.ok(
      paused.team.proofConfirmation.files.some((f) => f.path === "src/shared.txt"),
      `Expected src/shared.txt in confirmation list: ${JSON.stringify(paused.team.proofConfirmation.files)}`
    );
    // Verify nothing was overwritten while paused
    assert.equal(
      readFileSync(join(root, "src", "shared.txt"), "utf8"),
      combo.manualEdit ? "wave1-output\nHUMAN-EDIT\n" : "wave1-output\n"
    );
    // Plain resume without explicit choice must be rejected
    await assert.rejects(() => cmd("resume"), /缺少文件版本记录|核对待确认文件/);

    // Verify UI card renders pending files + all 3 choices
    const html = teamCard(paused.team);
    assert.match(html, /旧待审任务缺少文件版本记录/);
    assert.match(html, /src\/shared\.txt/);
    assert.match(html, /confirm-proof-keep/);
    assert.match(html, /confirm-proof-rebuild/);
    assert.match(html, /取消协作/);

    // User confirms rebuild_baseline -> persists proof file, continues Wave 2 AND Wave 3 across another restart without false blocking!
    await cmd("confirm_proof", { choice: "rebuild_baseline" });
    const gate2 = await waitFor(async () => {
      const cur = await get();
      if (cur.team.phase === "blocked" || cur.team.phase === "paused") {
        assert.fail(`Should not re-block after rebuild_baseline: ${cur.team.phase} ${cur.team.error}`);
      }
      return cur.team.reviewId === "r1-task-w2" ? cur : null;
    }, "w2 review gate after rebuild_baseline");
    assert.equal(existsSync(proofFile), true, "rebuild_baseline persists new team-proofs file");
    assert.equal(gate2.team.proofConfirmation.resolved.choice, "rebuild_baseline");

    // Restart AGAIN to prove no repeated false blocks!
    app.core.stop();
    app.db.close();
    app = await openApp();
    await cmd("approve_step", { node_id: "r1-task-w2" });
    const ready = await waitFor(async () => {
      const cur = await get();
      if (cur.team.phase === "blocked" || cur.team.phase === "paused") {
        assert.fail(`Repeated false block on subsequent wave: ${cur.team.phase} ${cur.team.error}`);
      }
      return cur.team.phase === "ready" ? cur : null;
    }, "ready after second restart");
    assert.equal(ready.team.phase, "ready");
    const finalShared = readFileSync(join(root, "src", "shared.txt"), "utf8");
    if (combo.manualEdit) assert.ok(finalShared.includes("HUMAN-EDIT"), "manual edit preserved in rebuilt baseline");
    assert.ok(finalShared.includes("wave2-append") && finalShared.includes("wave4-followup"));
  });
}

for (const mode of ["serial", "parallel"]) {
  test(`P0 legacy keep_current locks manual edits (allows non-conflicting writes, blocks/restores conflicting writes) [${mode}]`, async (t) => {
    const base = mkdtempSync(join(tmpdir(), `ade-p0-keep-${mode}-`));
    const dataDir = join(base, "data");
    const root = join(base, "repo");
    makeGitProject(root);

    let attemptConflict = false;
    const makeRunner = () => async (turn) => {
      const workDir = turn.workspacePath || root;
      const nodeId = turn.nodeId || "";
      if (nodeId === "r1-task-w1") {
        writeFileSync(join(workDir, "src", "shared.txt"), "wave1-output\n", "utf8");
        return { threadId: randomUUID(), text: "w1 done", inputTokens: 5, outputTokens: 5 };
      }
      if (nodeId === "r1-task-w2") {
        if (attemptConflict) {
          writeFileSync(join(workDir, "src", "shared.txt"), "CLOBBERED\n", "utf8");
        } else {
          writeFileSync(join(workDir, "src", "other.txt"), "safe-other-update\n", "utf8");
        }
        return { threadId: randomUUID(), text: "w2 done", inputTokens: 5, outputTokens: 5 };
      }
      if (nodeId === "r1-task-w3") {
        writeFileSync(join(workDir, "src", "extra.txt"), "safe-extra-update\n", "utf8");
        return { threadId: randomUUID(), text: "w3 done", inputTokens: 5, outputTokens: 5 };
      }
      return {
        threadId: randomUUID(),
        text: JSON.stringify({ summary: "ok", checks: [{ id: "c1", status: "passed", evidence: "ok" }] }),
        inputTokens: 5,
        outputTokens: 5,
      };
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

    const desktop = { clientId: "desktop", confirmTeamTest: async () => true };
    const wsId = app.core.workspaces.add(root).id;
    const isParallel = mode === "parallel";

    // Subcase A: keep_current allows writing OTHER files while preserving locked src/shared.txt
    const nodes = isParallel
      ? [
          { id: "w1", title: "W1", kind: "write", provider: "codex", depends_on: [], review_after: true, instruction: "edit shared" },
          { id: "w2", title: "W2", kind: "write", provider: "codex", depends_on: ["w1"], instruction: "edit other" },
          { id: "w3", title: "W3", kind: "write", provider: "claude", depends_on: ["w1"], instruction: "edit extra" },
        ]
      : [
          { id: "w1", title: "W1", kind: "write", provider: "codex", depends_on: [], review_after: true, instruction: "edit shared" },
          { id: "w2", title: "W2", kind: "write", provider: "codex", depends_on: ["w1"], instruction: "edit other" },
        ];
    const runFlow = async () => {
      const created = await app.core.dispatch(
        "session.create",
        {
          request_id: randomUUID(),
          provider: "codex",
          workspace_id: wsId,
          prompt: "keep_current test",
          team: {
            orchestration: "dag",
            agents: [{ provider: "codex" }, { provider: "claude" }],
            writer: { provider: "codex" },
            reviewer: { provider: "claude" },
            auto: false,
            test: false,
            reviewPolicy: "key",
            parallelWrites: isParallel,
            blueprintMode: "strict",
            blueprint: { id: "keep-test", name: "Keep", nodes, criteria: [{ id: "c1", title: "ok" }] },
          },
        },
        desktop
      );
      const sid = created.session.session_id;
      const get = async () => (await app.core.dispatch("session.get", { id: sid }, desktop)).session;
      const cmd = async (operation, extra = {}) => {
        const cur = await get();
        return (
          await app.core.dispatch(
            "session.command",
            { request_id: randomUUID(), id: sid, action: "team", operation, revision: cur.revision, ...extra },
            desktop
          )
        ).session;
      };
      await waitFor(async () => {
        const cur = await get();
        if (cur.team.phase === "blocked") assert.fail(`Unexpected blocked before w1 gate: ${cur.team.error}`);
        return cur.team.reviewId === "r1-task-w1" ? cur : null;
      }, "w1 gate");
      app.core.stop();
      app.db.close();
      rmSync(join(dataDir, "team-proofs", `${sid}.json`), { force: true });
      writeFileSync(join(root, "src", "shared.txt"), "HUMAN-LOCKED-CONTENT\n", "utf8");
      app = await openApp();
      await cmd("approve_step", { node_id: "r1-task-w1" });
      await waitFor(async () => (await get()).team.phase === "paused" && (await get()).team.proofConfirmation, "paused gate");
      return { sid, get, cmd };
    };

    attemptConflict = false;
    const flowSafe = await runFlow();
    await flowSafe.cmd("confirm_proof", { choice: "keep_current" });
    const ready = await waitFor(async () => ((await flowSafe.get()).team.phase === "ready" ? await flowSafe.get() : null), "ready safe keep_current");
    assert.equal(ready.team.phase, "ready");
    assert.equal(readFileSync(join(root, "src", "shared.txt"), "utf8"), "HUMAN-LOCKED-CONTENT\n");
    assert.equal(readFileSync(join(root, "src", "other.txt"), "utf8"), "safe-other-update\n");

    // Reset repo for Subcase B: writer tries to clobber locked file -> blocked & HUMAN-LOCKED-CONTENT preserved!
    git(root, "checkout", "--", ".");
    attemptConflict = true;
    const flowConflict = await runFlow();
    await flowConflict.cmd("confirm_proof", { choice: "keep_current" });
    const blocked = await waitFor(async () => ((await flowConflict.get()).team.phase === "blocked" ? await flowConflict.get() : null), "blocked clobber");
    assert.match(blocked.team.error || "", /保留当前内容|检测到原项目已有改动|冲突/);
    assert.equal(readFileSync(join(root, "src", "shared.txt"), "utf8"), "HUMAN-LOCKED-CONTENT\n");

    // Subcase C: cancel choice stops cleanly and preserves manual edit
    git(root, "checkout", "--", ".");
    attemptConflict = false;
    const flowCancel = await runFlow();
    const cancelled = await flowCancel.cmd("confirm_proof", { choice: "cancel" });
    assert.equal(cancelled.team.phase, "cancelled");
    assert.equal(readFileSync(join(root, "src", "shared.txt"), "utf8"), "HUMAN-LOCKED-CONTENT\n");
  });
}
