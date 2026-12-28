import test from "node:test";
import assert from "node:assert/strict";
import { draftRecommendation, recommendTeam } from "../web/team-recommend.js";

globalThis.window = { mate: {} };
const { planDispatchError, teamGraph, teamNodes } = await import("../web/team.js");

test("recommendations prefer focused work for one agent and split multi-surface delivery", () => {
  for (const text of ["帮我改一个错字", "帮我解释前端和后端接口", "只读检查前端和接口，无需修改",
    "不要并行，请更新前端和后端", "Explain how to update the API and UI", "只改一行 " + "a".repeat(1000),
    "调整这里的措辞\n```\n更新前端和后端接口\n```"])
    assert.equal(recommendTeam(text).mode, "single", text);
  for (const text of ["实现前后端订单筛选", "请并行开发两个模块", "修复桌面端、安卓端的缓存问题",
    "新增搜索功能和回归测试", "Implement the UI and API for filtering orders",
    "完成这些改动\n1. 改时间轴\n2. 改资料库\n3. 改快捷键"])
    assert.equal(recommendTeam(text).mode, "team", text);
});

test("routing only applies to eligible new goals, never to commands or ongoing chat", () => {
  const s = { page: "new", id: "", teamAuto: true, draft: "修复前后端", mode: "single" };
  const workspace = { id: "ws" };
  assert.equal(draftRecommendation(s, workspace).mode, "team");
  for (const override of [{ quickMode: true }, { draft: " " }, { draft: " /team 修复前后端" },
    { draft: "/review 更新前端和后端" }, { id: "ade_session" }, { page: "session" },
    { page: "plan" }, { teamAuto: false }, { mode: "team" }])
    assert.equal(draftRecommendation({ ...s, ...override }, workspace), null);
  for (const scope of [{}, { id: "ws", missing: true }])
    assert.equal(draftRecommendation(s, scope), null);
});

test("the plan card exposes authorization, tests, criteria and review before dispatch", () => {
  const team = {
    phase: "planned", round: 1, test: true, fullAccess: true, reviewer: { provider: "claude" },
    steps: [{ id: "one", kind: "write", provider: "codex", round: 1, title: "修正文件",
      status: "pending", depends_on: [] }],
    criteria: [{ title: "保护 <script> 内容" }],
  };
  const html = teamGraph(team);
  assert.match(html, /1 项实施任务可修改项目文件/);
  assert.match(html, /Full access/);
  assert.match(html, /独立验收/);
  assert.match(html, /项目测试仍需在电脑上确认/);
  assert.match(html, /保护 &lt;script&gt; 内容/);
  assert.doesNotMatch(html, /<script>/);
  const ctx = { workspace: "ws", canTest: true, teamAuto: true,
    agents: ["codex", "claude"].map(id => ({ id, available: true })) };
  const nodes = teamNodes(team);
  const error = overrides => planDispatchError({ ...ctx, ...overrides }, team, nodes);
  assert.equal(error({}), undefined);
  assert.match(error({ workspace: "" }), /授权/);
  assert.match(error({ canTest: false }), /电脑|桌面/);
  assert.match(error({ agents: [] }), /修正文件/);
  assert.match(error({ agents: [ctx.agents[0]] }), /验收者/);
  assert.match(planDispatchError(ctx, team, []), /添加任务/);
});
