// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import type { Step, Team, TeamTarget } from "./team.js";
import { childMessage, reopen, work } from "./team-graph.js";
import { fail, required } from "./graph.js";
import { clean } from "../agents/common.js";

export type ReviewPolicy = "auto" | "key" | "all";
export type Decision = {
  action: "approve_step" | "return_step" | "reassign_step";
  at: string;
  feedback?: string;
  to?: TeamTarget;
};

export function reviewInstructions(team: Team) {
  if (team.reviewPolicy === "all") return "用户要求逐步审核。主机会在每个任务完成后暂停，不要再生成审核任务。";
  if (team.reviewPolicy !== "key") return "全自动执行。人工审核不属于可调度的任务。";
  return [
    "采用关键节点人工审核。理解用户自然语言指定的审核位置，逐项输出布尔字段 review_after。true 表示任务完成后必须等用户亲自通过，才能继续。",
    "例如用户说 Codex 出方案给我 review，通过再交给其他人，把方案拆成 Codex 的 inspect，设置 review_after:true，后续实施必须依赖它。要求执行某任务前审核时标在直接上游。用户指定多处时逐个标记。",
    "若要求先审整个执行计划或第一项执行前先确认，在顶层设置 review_plan:true。审核本身不是 Agent 任务。不能用模型验收替代用户同意。",
    "没有明确要求时可全部设为 false，不要为了凑审核点而强行暂停。不要把工具授权、代码审查任务当作人工审核。",
  ].join("\n");
}

// The planner understands open-ended requests. A local check also protects
// obvious human handoffs if a model forgets the flag, without false-triggering
// on ordinary product copy like "用户确认" or "帮我检查".
const human = /(?:让我|给我|交给我|待我|由我|我来|交我|我先|人工|本人).{0,12}(?:审核|审批|复核|过目|批准|签字|review|approve)|(?:先|待|等)(?:让我|给我|由我|我来|我)\s*(?:确认|同意|通过|验收)(?:后|再|之后|$)|等我(?:先)?\s*(?:review|审核|审批|批准|确认|同意|通过)|我(?:的)?\s*(?:review|审核|审批|批准|签字|过目)|(?:human|manual|my)\s+(?:approval|review|sign.off)|(?:let|ask|wait for)\s+me\s+(?:to\s+)?(?:review|approve)\b|(?:i|i'll)\s+(?:review|approve)\b|pause for (?:my )?(?:review|approval)/i;
const planOnly = /(?:执行|开工|开始|第一步|第1步)(?:之)?前.{0,12}(?:审核|审查|确认|看|review)|先(?:让我|给我|由我|人工)(?:审查|确认|审核|看)(?:一下)?(?:执行|协作)?计划|review (?:the )?plan/i;

function numbered(text: string) {
  const indices = new Set<number>();
  for (const match of text.matchAll(/第\s*(\d+|[一二三四五六七八九十两]{1,3})\s*(?:个)?(?:步|项|任务|节点)|\bstep\s*#?(\d+)/gi)) {
    const token = (match[1] ?? match[2]).replace("两","二");
    const digit = (s: string) => "零一二三四五六七八九".indexOf(s);
    const [tens, units] = token.split("十");
    indices.add(/^\d+$/.test(token) ? Number(token) : units === undefined ? digit(token) :
      10 * (tens ? digit(tens) : 1) + (units ? digit(units) : 0));
  }
  return indices;
}

export function applyReviewPlan(team: Team, tasks: Step[], proposal: Record<string, unknown>, corrections: string[] = []) {
  if (team.reviewPolicy !== "key") return false;
  const request = team.replanRound === team.round
    ? [team.goal, ...team.amendments.map(a => a.prompt)].join("\n") : team.amendments.at(-1)?.prompt ?? team.goal;
  const clauses = [request,...corrections].join("\n").split(/[，,。；;！!\n]/);
  let hold = proposal.review_plan === true;
  let needsStep = false;
  let unclear = proposal.review_plan !== undefined && typeof proposal.review_plan !== "boolean";
  const rows = proposal.nodes as Record<string, unknown>[];
  if (rows.some(r => r.review_after !== undefined && typeof r.review_after !== "boolean")) unclear = true;
  for (const [i,clause] of clauses.entries()) {
    if (planOnly.test(clause)) { hold = true; continue; }
    if (!human.test(clause)) continue;
    const prior = clauses[i-1] ?? "";
    const prefix = clause.slice(0, clause.search(human)).trim();
    const usePrior = /^(?:先|再|然后|之后|请|先交|再交)?$/.test(prefix) && !human.test(prior);
    const left = usePrior ? prior : prefix;
    const reference = usePrior ? prior + " " + clause : clause;
    const before = /第.{1,5}(?:步|项|任务|节点)(?:开始|执行)?(?:之)?前|before step/i.test(reference);
    const positions = numbered(reference);
    needsStep = true;
    // Respect an explicit ordinal even if the planner marked a different task.
    for (const n of positions) {
      const index = n - (before ? 2 : 1);
      if (before && n === 1) { hold = true; needsStep = false; }
      else if (tasks[n-1] && tasks[index]) tasks[index].review_after = true;
      else unclear = true;
    }
    // A specifically named producer must not be silently replaced by a
    // later checkpoint, even when the planner returned a well-formed DAG.
    const named = [...left.matchAll(/codex|claude|antigravity|gemini/gi)];
    if (!positions.size && named.length === 1 && /完成|做完|产出|给出|出方案|分析完|结束|后|finish|after/i.test(left)) {
      const candidates = tasks.filter(s => s.provider === named[0][0].toLowerCase());
      if (candidates.length === 1) candidates[0].review_after = true;
      else if (!candidates.some(s => s.review_after)) unclear = true;
    }
  }
  if (needsStep && !tasks.some(t => t.review_after)) unclear = true;
  if (unclear) {
    team.routingNote = [team.routingNote, "审核位置不明确，已暂停执行。请在「调整分工」按需勾选审核节点，或直接确认执行。"].filter(Boolean).join(" ");
    return true;
  }
  return hold;
}

export const waitingForReview = (node: Step) => node.review_after && node.status === "completed" &&
  node.attempts.at(-1)?.decision?.action !== "approve_step";

export function decide(team: Team, body: Record<string, unknown>, target: (value:unknown) => TeamTarget) {
  const step = team.steps.find(s => s.round === team.round && s.id === team.reviewId && work(s));
  const attempt = step?.attempts.at(-1);
  const action = body.action;
  if (team.phase !== "awaiting_review" || !step || step.id !== body.node_id || !waitingForReview(step) ||
      !attempt || attempt.status !== "completed" || attempt.decision ||
      (action !== "approve_step" && action !== "return_step" && action !== "reassign_step"))
    fail(409, "此任务已不在等待审核，请刷新后核对。");
  const decision: Decision = { action, at:new Date().toISOString() };
  if (action === "return_step" || body.prompt !== undefined) {
    decision.feedback = clean(required(body.prompt, "审核意见", 4000));
    if (!decision.feedback.trim()) fail(400, "请填写具体修改意见。");
  }
  if (action === "reassign_step") {
    const to = target(body);
    if (!team.agents?.some(a => a.provider === to.provider)) fail(400, "请改派给本次协作成员。");
    if (to.provider === step.provider && to.model === step.model) fail(400, "请选择不同的执行者或模型。");
    decision.to = to;
    delete step.model;
    delete step.effort;
    delete step.reason;
    Object.assign(step, to);
  }
  attempt.decision = decision;
  delete team.reviewId;
  if (action !== "approve_step") {
    childMessage(step, "user", decision.feedback || "请接手并重新核对已有成果，完成任务后再交我审核。");
    reopen(team, step);
  } else {
    team.phase = "implementing";
  }
}
