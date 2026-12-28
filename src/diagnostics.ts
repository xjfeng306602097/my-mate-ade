// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import type { Provider } from "./agents/discovery.js";
import type { ClaudeRoute } from "./agents/claude-route.js";
import type { Budget } from "./orchestrator-spi.js";

export type ErrorCategory =
  | "auth"
  | "quota"
  | "model_route"
  | "idle_timeout"
  | "permission"
  | "connection"
  | "resource"
  | "isolation"
  | "merge_conflict"
  | "budget"
  | "validation"
  | "execution"
  | "unknown";

export type ErrorStage =
  | "plan"
  | "dispatch"
  | "execute"
  | "isolate"
  | "merge"
  | "review"
  | "test"
  | "connect"
  | "recovery";

export type BackendEvidence = "verified" | "proxy_unknown" | "unknown";
export type ModelIdentityStatus = "confirmed" | "mismatch" | "unconfirmed" | "switch_rejected";

export type ModelIdentityDetail = {
  selected?: string;
  requested?: string;
  confirmed?: string;
  switchRejected?: boolean;
  reason?: string;
};

export type RouteEvidence = {
  provider: Provider | "host";
  requested?: string;
  alias?: string;
  cli_reported?: string;
  /** User or plan-selected model name. */
  selected_model?: string;
  /** Model actually sent to the harness/adapter (omitted if no switch/selection was requested). */
  requested_model?: string;
  /** Model explicitly confirmed by the harness/adapter (never copied from selected_model). */
  confirmed_model?: string;
  /** Explicit confirmation status so UI never mistakes selected model for actual execution model. */
  model_status?: ModelIdentityStatus;
  model_note?: string;
  gateway_configured?: boolean;
  actual_backend: BackendEvidence;
};

export type Diagnostic = {
  category: ErrorCategory;
  stage: ErrorStage;
  retryable: boolean;
  summary: string;
  next_action: string;
  provider?: Provider | "host";
  route?: RouteEvidence;
  affected_nodes?: string[];
  at: string;
};

const categoryMeta: Record<ErrorCategory, { retryable: boolean; next_action: string }> = {
  auth: {
    retryable: false,
    next_action: "请先在本机 CLI 重新登录，然后在「Agent 用量」重新检测后再重试。",
  },
  quota: {
    retryable: true,
    next_action: "服务限流或额度不足，请稍后重试或改派到其他可用模型。",
  },
  model_route: {
    retryable: true,
    next_action: "请刷新模型列表，改用当前账号支持的模型，或对 Claude Code 选择「跟随本机配置」。",
  },
  idle_timeout: {
    retryable: true,
    next_action: "长时间无有效进度，请先检查项目改动和模型状态，再决定重试或改派。",
  },
  permission: {
    retryable: false,
    next_action: "请核对桌面端项目授权、手机权限等级或完全访问授权后再继续。",
  },
  connection: {
    retryable: true,
    next_action: "请检查网络、系统代理、证书或中继线路状态后重试。",
  },
  resource: {
    retryable: true,
    next_action: "主机已暂时降低并发。请等其他任务结束，检查可用内存后继续。",
  },
  isolation: {
    retryable: true,
    next_action: "请核对项目规模、受保护路径或 Git 根目录状态，必要时改为串行重试。",
  },
  merge_conflict: {
    retryable: false,
    next_action: "请先在「节点变更」核对冲突候选并完成合并，再逐项重试。",
  },
  budget: {
    retryable: true,
    next_action: "已达到协作预算上限，请在协作卡片点击「调整预算」提高限额后继续。",
  },
  validation: {
    retryable: true,
    next_action: "模型未返回完整有效的结构化结果，可重试此步骤或改派其他模型。",
  },
  execution: {
    retryable: true,
    next_action: "请先核对项目现状和最近工具记录，再决定重试、纠偏或改派。",
  },
  unknown: {
    retryable: true,
    next_action: "缺少明确的故障证据，请先核对当前状态、项目变更与 CLI 登录状态后再试。",
  },
};

const claudeAliases = new Set(["opus", "sonnet", "haiku", "default"]);

export function routeEvidence(
  provider: Provider | "host",
  requested?: string,
  reported?: string,
  claudeInfo?: ClaudeRoute,
  detail?: ModelIdentityDetail
): RouteEvidence {
  if (provider === "host") {
    return { provider, actual_backend: "verified" };
  }
  const gateway = provider === "claude" ? Boolean(claudeInfo?.gateway) : false;
  let alias: string | undefined;
  const selectedModel = detail?.selected ?? requested;
  let effectiveRequested = detail ? detail.requested : requested;
  if (provider === "claude") {
    if (!requested) {
      alias = claudeInfo?.selectedAlias ?? "default";
      effectiveRequested = claudeInfo?.selected ?? undefined;
    } else if (claudeAliases.has(requested.toLowerCase())) {
      alias = requested.toLowerCase();
      effectiveRequested = claudeInfo?.aliases?.[alias] ?? requested;
    } else if (claudeInfo?.aliases) {
      const matched = Object.entries(claudeInfo.aliases).find(([, target]) => target === requested);
      if (matched) alias = matched[0];
    }
  }
  const confirmedModel = detail ? detail.confirmed : reported;
  let model_status: ModelIdentityStatus;
  if (detail?.switchRejected) {
    model_status = "switch_rejected";
  } else if (!confirmedModel) {
    model_status = "unconfirmed";
  } else if (selectedModel && confirmedModel !== selectedModel && effectiveRequested !== confirmedModel) {
    model_status = "mismatch";
  } else {
    model_status = "confirmed";
  }

  let actual_backend: BackendEvidence = "unknown";
  if (provider === "claude" && gateway) {
    // A custom ANTHROPIC_BASE_URL proxy can forward to any backend model; CLI output cannot prove actual backend.
    actual_backend = "proxy_unknown";
  } else if (confirmedModel && model_status === "confirmed") {
    actual_backend = "verified";
  } else if (confirmedModel && (model_status === "mismatch" || model_status === "switch_rejected")) {
    actual_backend = "unknown";
  }
  return {
    provider,
    ...(effectiveRequested ? { requested: effectiveRequested, requested_model: effectiveRequested } : {}),
    ...(selectedModel ? { selected_model: selectedModel } : {}),
    ...(alias ? { alias } : {}),
    ...(confirmedModel ? { cli_reported: confirmedModel, confirmed_model: confirmedModel } : {}),
    model_status,
    ...(detail?.reason ? { model_note: detail.reason } : {}),
    ...(provider === "claude" ? { gateway_configured: gateway } : {}),
    actual_backend,
  };
}

export type FailureTagged = Error & {
  category?: ErrorCategory;
  nextAction?: string;
  status?: number;
};

export function inferCategory(error: unknown, text: string, opts: {
  isTimeout?: boolean;
  isConflict?: boolean;
  isBudget?: keyof Budget;
  isIsolation?: boolean;
  isStructured?: boolean;
} = {}): ErrorCategory {
  if (opts.isBudget) return "budget";
  if (opts.isConflict) return "merge_conflict";
  if (opts.isIsolation) return "isolation";
  if (opts.isTimeout) return "idle_timeout";
  if (opts.isStructured) return "validation";
  const tagged = error as FailureTagged | undefined;
  if (tagged?.category && tagged.category !== "execution" && Object.hasOwn(categoryMeta, tagged.category)) return tagged.category;
  if (tagged?.status === 403) return "permission";
  if (/ENOMEM|EAGAIN|EMFILE|ENFILE|out of memory|memory allocation|内存不足|资源不足/i.test(text)) return "resource";
  if (/登录|API Key 无效|unauthenticated|401|credentials|authentication|invalid_grant/i.test(text)) return "auth";
  if (/限流|额度|quota|429|rate.limit|overloaded|usage limit/i.test(text)) return "quota";
  if (/不支持所选模型|模型.*不可用|model.*(?:not found|not supported|invalid|unavailable)|别名|路由|gateway/i.test(text))
    return "model_route";
  if (/超时|无有效进度|timed?\s*out/i.test(text)) return "idle_timeout";
  if (/权限|授权|拒绝请求（403）|forbidden|未获确认|完全访问|终端权限/i.test(text)) return "permission";
  if (/连接|网络|代理|证书|中继|socket|tls|ECONN|fetch failed|断线/i.test(text)) return "connection";
  if (/隔离|副本|工作树|超出隔离容量|不可复制/i.test(text)) return "isolation";
  if (/冲突|未确认合并|已有改动/i.test(text)) return "merge_conflict";
  if (/预算|(?:调用|次数|返工|轮次|时长|成本|协作|并发).*上限/i.test(text)) return "budget";
  if (/JSON|校验|验收项数量|缺少验收/i.test(text)) return "validation";
  if (text.trim()) return "execution";
  return "unknown";
}

export function classifyError(error: unknown, ctx: {
  provider?: Provider | "host";
  stage: ErrorStage;
  requestedModel?: string;
  reportedModel?: string;
  claudeRoute?: ClaudeRoute;
  affectedNodes?: string[];
  summary: string;
  isTimeout?: boolean;
  isConflict?: boolean;
  isBudget?: keyof Budget;
  isIsolation?: boolean;
  isStructured?: boolean;
}): Diagnostic {
  const category = inferCategory(error, ctx.summary, ctx);
  const meta = categoryMeta[category];
  const tagged = error as FailureTagged | undefined;
  const route = ctx.provider && ctx.provider !== "host"
    ? routeEvidence(ctx.provider, ctx.requestedModel, ctx.reportedModel, ctx.claudeRoute)
    : undefined;
  let next_action = tagged?.nextAction || meta.next_action;
  if (ctx.provider === "claude" && route?.actual_backend === "proxy_unknown" &&
      (category === "model_route" || category === "execution" || category === "validation")) {
    next_action = "检测到自定义代理（实际后端未知）。请核对本机 Claude 配置与代理映射，或改用「跟随本机配置」后重试。";
  }
  return {
    category,
    stage: ctx.stage,
    retryable: meta.retryable,
    summary: ctx.summary,
    next_action,
    ...(ctx.provider ? { provider: ctx.provider } : {}),
    ...(route ? { route } : {}),
    ...(ctx.affectedNodes?.length ? { affected_nodes: [...new Set(ctx.affectedNodes)] } : {}),
    at: new Date().toISOString(),
  };
}
