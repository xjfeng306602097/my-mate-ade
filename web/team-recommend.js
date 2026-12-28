// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
// Local text rules only. A team result always goes through setup before
// any work is dispatched. Ignore fenced code when inferring user intent.
const areas = [
  /前端|界面|交互|\b(?:front[- ]?end|ui|ux)\b/i,
  /后端|服务端|接口|\b(?:back[- ]?end|server|api)\b/i,
  /数据库|数据迁移|\b(?:database|schema|migration|sql)\b/i,
  /移动端|安卓|手机端|android|\bios\b/i,
  /桌面端|桌面版|electron|\bdesktop\b/i,
  /测试|回归|\b(?:tests?|testing|e2e)\b/i,
  /文档|使用说明|\b(?:docs?|documentation|readme)\b/i,
  /部署|流水线|\b(?:deploy\w*|ci|cd)\b/i,
];

export function recommendTeam(goal) {
  const text = goal.replace(/~~~[\s\S]*?~~~|```[\s\S]*?```/g, " ").trim();
  const single = reason => ({ mode: "single", reason });
  const team = reason => ({ mode: "team", reason });
  if (/不要(?:使用)?(?:并行|分工|协作|多\s*agent)|单\s*agent|一个人完成|\b(?:single agent|no parallelism|do not delegate)\b/i.test(text))
    return single("已指定单独处理");
  if (/^(?:(?:请|帮我|请帮我)\s*)?(?:解释|分析一下|介绍|为什么|如何|怎么|对比|比较|说明|看看|what|why|how|explain|compare)|只(?:读|需解释|做分析)|无需修改/i.test(text))
    return single("先由一个 Agent 分析");
  if (/并行(?:实现|开发|处理|完成|修复|分工)|多\s*(?:agent|harness)\s*(?:协作|并行|分工)|分工(?:处理|开发|实现)|独立验收|\b(?:in parallel|split between agents|independent review)\b/i.test(text))
    return team("需要分工或独立核验");
  const count = areas.filter(pattern => pattern.test(text)).length;
  const changes = /开发|实现|更新|增加|新增|修复|重构|调整|修改|改造|优化|接入|补齐|完成|构建|编译|\b(?:add|build|change|fix|implement|update|refactor|create)\b/i.test(text);
  if (changes && (count >= 2 || /前后端|全栈|full[- ]?stack|(?:功能|逻辑|feature)\s*(?:和|并|及|and).{0,10}(?:文档|测试|tests?|docs?)/i.test(text)))
    return team("涉及多个模块，可拆分任务");
  if (changes && text.split(/\n/).filter(line => /^\s*(?:[-*•]|\d+[、.)])\s*\S/.test(line)).length >= 3)
    return team("有多项交付，可分别跟进");
  return single("目标集中，可省去规划");
}

// Never reinterpret an established conversation, command, queue or workflow.
export function draftRecommendation(s, workspace) {
  if (s.page !== "new" || s.id || s.mode !== "single" || s.quickMode || !s.teamAuto ||
      workspace.missing || !workspace.id || !s.draft.trim() || s.draft.trimStart().startsWith("/")) return null;
  return recommendTeam(s.draft);
}
