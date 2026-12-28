import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createCore } from "../dist/core.js";
import { monitorTasks, encodeCopy, readCopy } from "../web/mobile-continuity.js";

globalThis.window ??= {};
const { teamCard } = await import("../web/team.js");

async function waitFor(check, reason) {
  const limit = Date.now() + 15_000;
  while (!await check()) {
    if (Date.now() >= limit) assert.fail(reason);
    await delay(15);
  }
}

test("P0-07 Mobile background reliability: event-ID deduplication, reconnect compensation, and offline draft retention", () => {
  const sid1 = "ade_" + "1".repeat(64);
  const sid2 = "ade_" + "2".repeat(64);
  const alerts = [];
  const pendingUpdates = [];
  const bridge = {
    taskAlert: (id, kind) => alerts.push({ id, kind }),
    pendingReviewAt: (count, target) => pendingUpdates.push({ count, target }),
  };
  const prefs = () => ({ reviewAlerts: true, attention: true, finished: true });
  const monitor = monitorTasks({ connection: true, lastSeen: Date.now(), wake() {} }, bridge, prefs, true);

  // Initial board: sid1 is running
  monitor.observe({ sessions: [{ session_id: sid1, revision: 1, status: "running", team_phase: "implementing" }], workflows: [], permissions: [] }, false);
  assert.equal(alerts.length, 0);

  // Phone goes offline/sleeps -> sid1 enters awaiting_review, sid2 enters planned -> reconnect triggers reconcile()
  const boardAfterReconnect = {
    sessions: [
      { session_id: sid1, revision: 2, status: "idle", team_phase: "awaiting_review" },
      { session_id: sid2, revision: 3, status: "idle", team_phase: "planned" },
    ],
    workflows: [],
    permissions: [],
  };
  monitor.reconcile(boardAfterReconnect);
  assert.equal(alerts.length, 2, "both missed reviews compensated on reconnect");
  assert.deepEqual(alerts[0], { id: sid1, kind: "review" });
  assert.deepEqual(alerts[1], { id: sid2, kind: "review" });
  assert.equal(monitor.seenCount(), 2);

  // Re-running reconcile after another route switch or host reconnect must NOT emit duplicates for the same revision!
  monitor.reconcile(boardAfterReconnect);
  monitor.observe(boardAfterReconnect, true);
  assert.equal(alerts.length, 2, "event-ID dedup prevents duplicate notifications");

  // New revision on sid1 (e.g., Review B at revision 5) DOES alert!
  monitor.reconcile({
    sessions: [
      { session_id: sid1, revision: 5, status: "idle", team_phase: "awaiting_review" },
      { session_id: sid2, revision: 3, status: "idle", team_phase: "planned" },
    ],
    workflows: [],
    permissions: [],
  });
  assert.equal(alerts.length, 3);
  assert.deepEqual(alerts[2], { id: sid1, kind: "review" });
  assert.equal(monitor.seenCount(), 3);

  // Offline encrypted cache preserves unread drafts and recent readable records across disconnect
  const now = Date.now();
  const encoded = encodeCopy({
    records: new Map([[sid1, { id: sid1, title: "看板任务", at: now, lines: [{ kind: "user", text: "制作看板" }, { kind: "assistant", text: "方案已出" }] }]]),
    drafts: new Map([[sid1, { id: sid1, value: "请调整移动端边距", at: now }]]),
  });
  const restored = readCopy(encoded);
  assert.equal(restored.records.get(sid1).lines.length, 2);
  assert.equal(restored.drafts.get(sid1).value, "请调整移动端边距");
});

test("P0-09 Centralized artifact management: groups by node/round/version, distinguishes duplicate names, disk changes, moved, unsaved, unauthorized, and links from review card", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-batch-d-")));
  const root = join(base, "proj");
  const data = join(base, "data");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "dist"), { recursive: true });
  writeFileSync(join(root, "src", "index.html"), "<html><body>src v1</body></html>");
  writeFileSync(join(root, "dist", "index.html"), "<html><body>dist v1</body></html>");
  writeFileSync(join(root, "moved.txt"), "will be moved");
  writeFileSync(join(root, "styles.css"), "body {color:navy}");
  writeFileSync(join(root, "task card.ts"), "export const card = 1;");
  writeFileSync(join(root, ".env"), "SECRET_TOKEN=123456");
  writeFileSync(join(base, "outside-secret.txt"), "DO-NOT-READ");

  const core = createCore(
    data,
    async (turn) => {
      const native = turn.threadId || randomUUID();
      turn.onEvent({ kind: "thread", text: native });
      if (turn.responseFormat === "json") {
        return {
          threadId: native,
          text: JSON.stringify({
            criteria: [{ id: "c1", title: "交付产物" }],
            nodes: [{ id: "build", name: "构建页面", kind: "write", agent: "codex", depends_on: [], review_after: true, instruction: "生成产物" }],
          }),
          inputTokens: 5, outputTokens: 5,
        };
      }
      return {
        threadId: native,
        text: "已生成 [src/index.html](src/index.html)、[dist/index.html](dist/index.html)、[moved.txt](moved.txt)、[配色](styles.css)、[任务](task%20card.ts)，另引用 [unsaved.md](unsaved.md)、[.env](.env) 与越界 [../outside-secret.txt](../outside-secret.txt)。",
        inputTokens: 5, outputTokens: 5,
      };
    },
    async () => [{ id: "codex", available: true }, { id: "claude", available: true }],
    async () => ({ models: [], source: "none" })
  );
  t.after(() => {
    core.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  });
  await core.scan();
  const ws = core.workspaces.add(root).id;
  const created = await core.dispatch("session.create", {
    request_id: randomUUID(), provider: "codex", workspace_id: ws, prompt: "生成产物",
    team: { orchestration: "dag", agents: [{ provider: "codex" }, { provider: "claude" }], writer: { provider: "codex" }, reviewer: { provider: "claude" }, auto: false, reviewPolicy: "key" },
  });
  const id = created.session.session_id;
  await waitFor(async () => (await core.dispatch("session.get", { id })).session.team.phase === "planned", "planned");
  const planned = (await core.dispatch("session.get", { id })).session;
  await core.dispatch("session.command", { id, action: "team", operation: "dispatch", revision: planned.revision, request_id: randomUUID() });
  await waitFor(async () => (await core.dispatch("session.get", { id })).session.team.phase === "awaiting_review", "awaiting_review");
  const atReview = (await core.dispatch("session.get", { id })).session;

  // Review card links directly to artifacts
  const cardHtml = teamCard(atReview.team);
  assert.match(cardHtml, /data-do="artifacts"/);
  assert.match(cardHtml, /产物与版本/);

  // Initial list collects saved artifacts
  const list1 = await core.dispatch("artifact.list", { id });
  const srcHtml = list1.items.find(i => i.path === "src/index.html");
  const distHtml = list1.items.find(i => i.path === "dist/index.html");
  assert.ok(srcHtml && distHtml);
  assert.equal(srcHtml.duplicate_name, true, "duplicate index.html basenames are flagged and distinguished by path");
  assert.equal(distHtml.duplicate_name, true);
  assert.equal(srcHtml.category, "html");
  assert.equal(srcHtml.round, 1);
  assert.equal(srcHtml.status, "current");
  assert.equal(srcHtml.version_num, 1);
  assert.equal(list1.items.find(i=>i.path==="styles.css")?.status,"current");
  assert.equal(list1.items.find(i=>i.path==="task card.ts")?.status,"current");
  writeFileSync(join(root, "styles.css"), "body {color:green}");
  writeFileSync(join(root, "task card.ts"), "password = 'RESTRICTED_PLACEHOLDER'");

  // Unsaved & out-of-bounds/hidden citations cannot be read and have distinct status hints
  const unsaved = list1.unresolved?.find(u => u.path === "unsaved.md");
  assert.equal(unsaved?.status, "unsaved");
  assert.equal(list1.items.some(i => i.path.includes("outside-secret") || i.path === ".env"), false);
  await assert.rejects(core.dispatch("artifact.preview", { id, team_step: atReview.team.reviewId, path: "../outside-secret.txt" }), { status: 403 });
  await assert.rejects(core.dispatch("artifact.preview", { id, team_step: atReview.team.reviewId, path: ".env" }), { status: 403 });

  // Modify src/index.html on disk and remove moved.txt -> distinct status "changed" vs "moved_or_missing"!
  writeFileSync(join(root, "src", "index.html"), "<html><body>src v2 modified</body></html>");
  unlinkSync(join(root, "moved.txt"));
  const list2 = await core.dispatch("artifact.list", { id });
  assert.equal(list2.items.find(i=>i.path==="styles.css")?.status,"changed");
  assert.equal(list2.items.find(i=>i.path==="task card.ts")?.status,"unauthorized");
  assert.equal(list2.items.find(i => i.path === "src/index.html").status, "changed");
  assert.equal(list2.items.find(i => i.path === "moved.txt").status, "moved_or_missing");

  // Refresh captures v2 alongside v1; historical snapshot v1 remains readable even after disk change!
  const list3 = await core.dispatch("artifact.list", { id, refresh: true });
  const srcVersions = list3.items.filter(i => i.path === "src/index.html");
  assert.equal(srcVersions.length, 2);
  assert.deepEqual(srcVersions.map(v => v.version_num), [2, 1]);
  const openedOld = await core.dispatch("artifact.preview", { id, version: srcHtml.version });
  assert.match(openedOld.content, /src v1/);
});
