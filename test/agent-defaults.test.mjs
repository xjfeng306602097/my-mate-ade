import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCore } from "../dist/core.js";
import { phoneMethods } from "../dist/phone/index.js";
import { teamCatalog, routingPrompt } from "../dist/dag/team-routing.js";

const desktopAccess = { clientId: "desktop" };

async function waitFor(predicate, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for " + label);
}

test("Host agent.defaults.get/set persists across restarts, validates inputs, and is exposed to mobile", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-agent-def-")));
  const data = join(base, "data");
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

  const makeCore = () =>
    createCore(
      data,
      async () => ({ text: "ok", threadId: "t", inputTokens: 1, outputTokens: 1 }),
      async () => [{ id: "codex", available: true }, { id: "antigravity", available: true }],
      async () => ({ models: [], source: "none" })
    );

  let core = makeCore();
  const initial = await core.dispatch("agent.defaults.get", {}, desktopAccess);
  assert.deepEqual(initial.defaults, { lock_in_dag: true, models: {} });

  // Save per-agent defaults including specific model + CLI default ("")
  const saved = await core.dispatch(
    "agent.defaults.set",
    { lock_in_dag: true, models: { antigravity: "gemini-3-flash", codex: "", claude: "claude-sonnet-5-5" } },
    desktopAccess
  );
  assert.deepEqual(saved.defaults, {
    lock_in_dag: true,
    models: { antigravity: "gemini-3-flash", codex: "", claude: "claude-sonnet-5-5" },
  });

  // Invalid provider or malformed model rejected
  await assert.rejects(core.dispatch("agent.defaults.set", { models: { unknown_bot: "m1" } }, desktopAccess), { status: 400 });
  await assert.rejects(core.dispatch("agent.defaults.set", { models: { codex: "../bad model" } }, desktopAccess), { status: 400 });

  // Clear one provider back to unrestricted via null
  const cleared = await core.dispatch("agent.defaults.set", { models: { codex: null } }, desktopAccess);
  assert.deepEqual(cleared.defaults.models, { antigravity: "gemini-3-flash", claude: "claude-sonnet-5-5" });
  core.stop();

  // Persists across restart and appears in overview
  core = makeCore();
  const ov = await core.dispatch("overview", {}, desktopAccess);
  assert.deepEqual(ov.agent_defaults, {
    lock_in_dag: true,
    models: { antigravity: "gemini-3-flash", claude: "claude-sonnet-5-5" },
  });
  core.stop();

  assert.equal(phoneMethods.has("agent.defaults.get"), true);
  assert.equal(phoneMethods.has("agent.defaults.set"), true);
});

test("teamCatalog respects lock_in_dag to prevent high-cost model selection, and supports soft preference when unlocked", async () => {
  const fakeCache = {
    async list(provider) {
      if (provider === "antigravity") {
        return {
          models: [
            { id: "gemini-4-carbon-high", name: "Gemini 4 Carbon High" },
            { id: "gemini-3-flash", name: "Gemini 3 Flash" },
          ],
        };
      }
      if (provider === "codex") {
        return {
          models: [
            { id: "gpt-6.3-astra", name: "GPT 6.3 Astra" },
            { id: "gpt-6.2-sol", name: "GPT 6.2 Sol" },
          ],
        };
      }
      return { models: [] };
    },
  };

  // Locked mode: antigravity locked to flash, codex locked to CLI default ("")
  const locked = await teamCatalog(["codex", "antigravity"], fakeCache, new AbortController().signal, undefined, {
    lock_in_dag: true,
    models: { antigravity: "gemini-3-flash", codex: "" },
  });
  assert.deepEqual(
    locked.map((c) => [c.provider, c.model ?? ""]),
    [
      ["codex", ""],
      ["antigravity", "gemini-3-flash"],
    ]
  );
  const promptText = routingPrompt(locked);
  assert.match(promptText, /全局默认/);
  assert.doesNotMatch(promptText, /gemini-4-carbon-high/);
  assert.doesNotMatch(promptText, /gpt-6\.3-astra/);

  // Unlocked mode: all models kept, default ranked first and annotated
  const unlocked = await teamCatalog(["antigravity"], fakeCache, new AbortController().signal, undefined, {
    lock_in_dag: false,
    models: { antigravity: "gemini-3-flash" },
  });
  assert.equal(unlocked.length, 2);
  assert.equal(unlocked[0].model, "gemini-3-flash");
  assert.match(unlocked[0].label, /全局默认/);
  assert.equal(unlocked[1].model, "gemini-4-carbon-high");
});

test("DAG auto-routing enforces global per-agent defaults and supports single-run useAgentDefaults: false override", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-dag-def-")));
  const root = join(base, "proj");
  const data = join(base, "data");
  mkdirSync(root, { recursive: true });

  const plannerPrompts = [];
  const core = createCore(
    data,
    async (turn) => {
      const native = turn.threadId || randomUUID();
      turn.onEvent({ kind: "thread", text: native });
      plannerPrompts.push(turn.prompt);
      // Even if planner tries to pick the heavy model gemini-4-carbon-high, host routing enforces locked default!
      return {
        threadId: native,
        text: JSON.stringify({
          criteria: [{ id: "c1", title: "完成页面" }],
          reviewer: { provider: "codex", model: "gpt-6.2-sol", reason: "复核" },
          nodes: [
            {
              id: "ui",
              name: "写页面",
              kind: "write",
              agent: "antigravity",
              model: "gemini-4-carbon-high",
              reason: "高配模型",
              depends_on: [],
              instruction: "写页面",
            },
          ],
        }),
        inputTokens: 10,
        outputTokens: 10,
      };
    },
    async () => [
      { id: "codex", available: true },
      { id: "antigravity", available: true },
    ],
    async (provider) =>
      provider === "antigravity"
        ? { models: [{ id: "gemini-4-carbon-high", name: "Heavy" }, { id: "gemini-3-flash", name: "Flash" }], source: "cli" }
        : { models: [{ id: "gpt-6.3-astra", name: "Heavy" }, { id: "gpt-6.2-sol", name: "Sol" }], source: "cli" }
  );
  t.after(() => {
    core.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });
  await core.scan();
  const ws = core.workspaces.add(root).id;

  // Configure global defaults to keep token cost low
  await core.dispatch(
    "agent.defaults.set",
    { lock_in_dag: true, models: { codex: "gpt-6.2-sol", antigravity: "gemini-3-flash" } },
    desktopAccess
  );

  // Run 1: Default (respects global lock)
  const s1 = await core.dispatch(
    "session.create",
    {
      request_id: randomUUID(),
      provider: "codex",
      workspace_id: ws,
      prompt: "开发页面",
      team: { orchestration: "dag", routing: "auto", confirmPlan: true, auto: false },
    },
    desktopAccess
  );
  const planned1 = await waitFor(
    async () => {
      const d = (await core.dispatch("session.get", { id: s1.session.session_id }, desktopAccess)).session;
      return d.team.phase === "planned" ? d : null;
    },
    "planned1"
  );
  assert.doesNotMatch(plannerPrompts[0], /gemini-4-carbon-high/, "heavy model is excluded from planner catalog");
  const uiStep1 = planned1.team.steps.find((st) => st.title === "写页面");
  assert.equal(uiStep1.model, "gemini-3-flash", "host overrides planner attempt with locked default model");

  // Run 2: Single-run opt-out (useAgentDefaults: false) lets heavy model be chosen without changing global config
  const s2 = await core.dispatch(
    "session.create",
    {
      request_id: randomUUID(),
      provider: "codex",
      workspace_id: ws,
      prompt: "复杂架构任务",
      team: { orchestration: "dag", routing: "auto", confirmPlan: true, auto: false, useAgentDefaults: false },
    },
    desktopAccess
  );
  const planned2 = await waitFor(
    async () => {
      const d = (await core.dispatch("session.get", { id: s2.session.session_id }, desktopAccess)).session;
      return d.team.phase === "planned" ? d : null;
    },
    "planned2"
  );
  assert.match(plannerPrompts[1], /gemini-4-carbon-high/, "opt-out run exposes full model catalog");
  const uiStep2 = planned2.team.steps.find((st) => st.title === "写页面");
  assert.equal(uiStep2.model, "gemini-4-carbon-high");
});

test("Team setup UI displays global per-agent defaults and wires manual fallback & opt-out flag", async () => {
  globalThis.window ??= { location: { href: "http://127.0.0.1/" } };
  globalThis.document ??= { body: { dataset: {} } };
  const { teamSetup, teamOptions } = await import("../web/team.js");

  const ctx = {
    teamAuto: true,
    teamReview: true,
    parallel: true,
    limits: true,
    advanced: true,
    canTest: true,
    workspace: "ws1",
    workspaceName: "Demo",
    lead: { provider: "codex" },
    agents: [
      { id: "codex", available: true },
      { id: "antigravity", available: true },
    ],
    agentDefaults: { lock_in_dag: true, models: { codex: "gpt-6.2-sol", antigravity: "gemini-3-flash" } },
  };
  const html = teamSetup(ctx, "做一个页面");
  assert.match(html, /本轮遵循各 Agent 全局默认模型/);
  assert.match(html, /gpt-6\.2-sol/);
  assert.match(html, /gemini-3-flash/);
  assert.match(html, /data-do="open-agent-defaults"/);

  const optedOut = teamOptions(ctx, { useAgentDefaults: false });
  assert.equal(optedOut.useAgentDefaults, false);

  const manualOpts = teamOptions(
    ctx,
    { manual: true, useAgentDefaults: true },
    { writer: { provider: "antigravity" }, reviewer: { provider: "codex" } }
  );
  assert.equal(manualOpts.agents.find((a) => a.provider === "antigravity")?.model, "gemini-3-flash");
  assert.equal(manualOpts.agents.find((a) => a.provider === "codex")?.model, "gpt-6.2-sol");
});
