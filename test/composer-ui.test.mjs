import assert from "node:assert/strict";
import test from "node:test";

// The shared view modules inspect the environment at import. Exercise the
// projections in Node without starting a renderer or a real desktop service.
globalThis.window = { mate: {} };
const { carryChoice, modelFamilies, modelVariants, triggerAt } = await import("../web/composer.js");
const { notifyStatus, prefs, validPreferences } = await import("../web/settings.js");

test("model changes keep read-only guarantees without carrying full access or unrelated effort", () => {
  const read = Object.freeze({ mode: "read-only", effort: "xhigh" });
  const plan = Object.freeze({ mode: "plan", effort: "high" });
  assert.deepEqual(carryChoice(read, "codex", "codex"), read);
  assert.deepEqual(carryChoice(plan, "claude", "claude"), plan);
  for (const provider of ["gemini", "claude"]) {
    assert.deepEqual(carryChoice(read, "codex", provider), { mode: "plan", effort: "default" });
    assert.deepEqual(carryChoice(plan, provider, "codex"), { mode: "read-only", effort: "default" });
  }
  assert.deepEqual(carryChoice(plan, "claude", "gemini"), { mode: "plan", effort: "default" });
  assert.equal(carryChoice(read, "codex", "antigravity"), null);
  assert.equal(carryChoice(plan, "claude", "antigravity"), null);
  const elevated = { mode: "full", effort: "high" };
  assert.deepEqual(carryChoice(elevated, "codex", "codex"), { mode: "default", effort: "high" });
  for (const source of [elevated, { mode: "auto", effort: "high" }])
    assert.deepEqual(carryChoice(source, "claude", "codex"), { mode: "default", effort: "default" });
});

const models = [
  { id: "gemini-4-neon-high", name: "Neon (High)" },
  { id: "other-high", name: "Other (High)" },
  { id: "gemini-4-neon-extra-high", name: "Neon (Extra High)" },
  { id: "gemini-4-neon-low", name: "Neon (Low)" },
  { id: "gemini-4-neon_medium", name: "Neon (Medium)" },
  { id: "plain", name: "Plain" },
];

test("only multiple published Antigravity variants become efforts, with exact native IDs in level order", () => {
  const variants = modelVariants("antigravity", models[0].id, models);
  assert.deepEqual(variants.map(item => [item.level, item.id]), [
    ["low", models[3].id], ["medium", models[4].id], ["high", models[0].id], ["xhigh", models[2].id],
  ]);
  assert.ok(variants.every(v => v.base === "gemini-4-neon" && v.description === v.id));
  for (const id of ["", "plain", "other-high", "gemini-4-neon-max", "gemini-4-neon"])
    assert.deepEqual(modelVariants("antigravity", id, models), []);
  assert.deepEqual(modelVariants("antigravity", models[0].id, undefined), []);
  for (const provider of ["gemini", "claude", "codex"])
    assert.deepEqual(modelVariants(provider, models[0].id, models), []);
});

test("families preserve the selected native variant, otherwise prefer a published middle level", () => {
  const groups = [{ provider: "antigravity", models, source: "cache" }, { provider: "codex", models }];
  const prior = structuredClone(groups);
  const active = modelFamilies(groups, { provider: "antigravity", model: models[2].id });
  assert.deepEqual(active[0], {
    provider: "antigravity", source: "cache",
    models: [{ id: models[2].id, name: "Neon" }, models[1], models[5]],
  });
  assert.deepEqual(active[1], groups[1]);
  assert.equal(modelFamilies(groups, { provider: "codex", model: models[0].id })[0].models[0].id, models[4].id);
  const sparse = [{ provider: "antigravity", models: [models[0], models[3]] }];
  assert.equal(modelFamilies(sparse, {})[0].models[0].id, models[3].id);
  assert.deepEqual(groups, prior);
});

test("completion triggers preserve replacement offsets, surrounding text and IME-friendly punctuation", () => {
  const files = ["@", "参照：@src/入口.ts", "代码（@资料/一", "📎 看看，@src/main.ts"];
  for (const text of files) {
    const start = text.lastIndexOf("@");
    assert.deepEqual(triggerAt(text + " 保留后文", text.length), {
      kind: "file", query: text.slice(start + 1), start, end: text.length,
    });
  }
  for (const [text, kind, query] of [
    ["/", "all", ""], ["  /mo", "all", "mo"], ["/commands ", "command", ""],
    [" /COMMANDS\tdebug", "command", "debug"], ["/skills  build", "skill", "build"],
    ["\n/skills ", "skill", ""], ["/skills", "skill", ""], ["/commands", "command", ""],
  ]) assert.deepEqual(triggerAt(text, text.length), { kind, query, start: text.indexOf("/"), end: text.length });
  for (const text of ["me@example.com", "https://example.com/a", "before /command",
    "C:/work", "/src/main.ts", "/skills run now", "@a b", "@@a", "@foo\\bar"])
    assert.equal(triggerAt(text, text.length), undefined);
  assert.equal(triggerAt("@abc", 1, 4), undefined);
  assert.equal(triggerAt("@abc", -1), undefined);
  assert.equal(triggerAt("/", 2), undefined);
});

test("device preferences validate types and allow only provider and model in the saved profile", () => {
  const defaults = validPreferences(null);
  const profile = { provider: "claude", model: "claude-opus-4-8[1m]" };
  const selected = { theme: "system", submit: "ctrl", size: "large", links: "copy", motion: false,
    compact: true, shortcuts: false, profile };
  const actual = validPreferences({
    ...selected, mode: "full", token: "PRIVATE",
    profile: { ...profile, mode: "full", effort: "max", workspace_id: "PRIVATE", prompt: "PRIVATE", allowElevated: true },
  });
  assert.deepEqual(actual, { ...defaults, ...selected });
  assert.deepEqual(validPreferences({
    theme: "constructor", links: "javascript:", motion: "false", compact: 1, submit: "other", size: ["large"],
  }), defaults);
  for (const provider of ["codex", "claude", "gemini", "antigravity"]) {
    const profile = { provider, model: "" };
    assert.deepEqual(validPreferences({ profile }).profile, profile);
  }
  for (const provider of ["__proto__", "constructor", "other", null])
    assert.equal(validPreferences({ profile: { provider, model: "x" } }).profile, null);
  for (const model of ["--unsafe", "../model", "a//b", "abc def", "a".repeat(129), null, ["valid"]])
    assert.equal(validPreferences({ profile: { provider: "codex", model } }).profile, null);
});

test("notifications only report enabled transitions of known, active sessions and workflows", t => {
  const oldDocument = globalThis.document, original = { ...prefs() };
  let blocked = false;
  globalThis.document = { querySelector: selector => selector === "dialog[open]" && blocked };
  t.after(() => {
    if (oldDocument === undefined) delete globalThis.document;
    else globalThis.document = oldDocument;
    Object.assign(prefs(), original);
  });
  const chat = { session_id: "chat", title: "会话", status: "running" };
  const flow = { id: "flow", title: "工作流", status: "running" };
  const failed = { ...chat, status: "failed" }, approval = { ...flow, approval: true };
  const idle = { ...chat, status: "idle" }, completed = { ...flow, status: "completed" };
  const notices = (before, after) => {
    const shown = [];
    notifyStatus(before, after, label => shown.push(label));
    return shown;
  };
  assert.deepEqual(notices([], [failed]), []);
  assert.deepEqual(notices([chat], [approval]), []);
  assert.deepEqual(notices([chat], [{ ...failed, archived: true }]), []);
  assert.deepEqual(notices([chat, flow], [approval, failed]), ["等待授权 · 工作流"]);
  assert.deepEqual(notices([chat], [failed]), ["执行失败 · 会话"]);
  const checkpoint = {...idle,team_phase:"awaiting_review"};
  assert.deepEqual(notices([chat], [checkpoint]), ["等待你审核任务 · 会话"]);
  assert.deepEqual(notices([checkpoint], [checkpoint]), []);
  assert.deepEqual(notices([failed, approval], [failed, approval]), []);
  assert.deepEqual(notices([chat, flow], [idle, completed]), []);
  prefs().attention = false;
  prefs().finished = true;
  assert.deepEqual(notices([chat], [checkpoint]), []);
  assert.deepEqual(notices([chat, flow], [failed, approval]), []);
  assert.deepEqual(notices([chat], [idle]), ["处理完成 · 会话"]);
  assert.deepEqual(notices([flow], [completed]), ["处理完成 · 工作流"]);
  assert.deepEqual(notices([completed], [completed]), []);
  blocked = true;
  assert.deepEqual(notices([chat], [idle]), []);
});
