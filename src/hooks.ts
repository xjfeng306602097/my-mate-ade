// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AdeError, clean } from "./agents/index.js";

export type HookChannel = "feishu" | "dingtalk" | "wecom" | "webhook";
export type HookEventKind = "plan_ready" | "review_waiting" | "step_failed" | "team_ready" | "ci_failed";

const CHANNELS = new Set<HookChannel>(["feishu", "dingtalk", "wecom", "webhook"]);
const EVENTS = new Set<HookEventKind>(["plan_ready", "review_waiting", "step_failed", "team_ready", "ci_failed"]);
const EVENT_LABELS: Record<HookEventKind, string> = {
  plan_ready: "协作计划已生成，等待确认",
  review_waiting: "关键节点完成，等待人工审核",
  step_failed: "协作任务执行受阻，需要处理",
  team_ready: "协作全部完成，等待最终验收",
  ci_failed: "CI 检查失败，待分析返工",
};

export type HookConfig = {
  id: string;
  name: string;
  channel: HookChannel;
  url: string;
  events: HookEventKind[];
  workspace_id?: string;
  enabled: boolean;
  source: "user" | "plugin";
  plugin_id?: string;
  created_at: string;
};

export type PublicHookConfig = Omit<HookConfig, "url"> & {
  masked_url: string;
  has_url: boolean;
};

export type HookEventPayload = {
  event: HookEventKind;
  session_id: string;
  title: string;
  workspace_id?: string;
  project?: string;
  round?: number;
  node_title?: string;
  summary?: string;
  at?: string;
};

export type HookDelivery = {
  id: string;
  hook_id: string;
  hook_name: string;
  channel: HookChannel;
  event: HookEventKind;
  ok: boolean;
  status?: number;
  error?: string;
  at: string;
};

export function validateHookUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new AdeError(400, "Webhook 通知地址无效。");
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new AdeError(400, "Webhook 通知地址仅支持 HTTPS（测试允许本机回环）。");
  }
  if (parsed.username || parsed.password) throw new AdeError(400, "通知地址不得包含账号或密码。");
  if (/^169\.254\.|^0\.|^100\.64\./.test(host)) throw new AdeError(400, "禁止使用受限内网元数据地址。");
  return parsed.toString();
}

export function maskHookUrl(raw: string): string {
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    const tail = parsed.pathname.length > 16 ? parsed.pathname.slice(0, 12) + "…" + parsed.pathname.slice(-4) : parsed.pathname;
    return parsed.origin + tail + (parsed.search ? "?***" : "");
  } catch {
    return "***";
  }
}

/**
 * Build channel-native privacy-safe notification payload.
 * Never includes raw prompts, code diffs, file contents, or credentials.
 */
export function formatHookPayload(channel: HookChannel, payload: HookEventPayload): Record<string, unknown> {
  const headline = `My Mate ADE · ${EVENT_LABELS[payload.event]}`;
  const safeTitle = clean(payload.title || "协作任务").slice(0, 80);
  const details = [
    `任务：${safeTitle}`,
    payload.project ? `项目：${clean(payload.project).slice(0, 60)}` : "",
    payload.round ? `轮次：第 ${payload.round} 轮` : "",
    payload.node_title ? `节点：${clean(payload.node_title).slice(0, 80)}` : "",
    payload.summary ? `状态：${clean(payload.summary).slice(0, 140)}` : "",
    "（已自动隐藏代码正文与提示词，请在桌面端或 Android App 处理）",
  ].filter(Boolean);
  const bodyText = details.join("\n");

  if (channel === "feishu") {
    return {
      msg_type: "interactive",
      card: {
        header: {
          title: { tag: "plain_text", content: headline },
          template: payload.event === "step_failed" || payload.event === "ci_failed" ? "red" : payload.event === "team_ready" ? "green" : "blue",
        },
        elements: [{ tag: "markdown", content: bodyText }],
      },
    };
  }
  if (channel === "dingtalk") {
    return {
      msgtype: "markdown",
      markdown: {
        title: headline,
        text: `### ${headline}\n\n${details.map(d => `- ${d}`).join("\n")}`,
      },
    };
  }
  if (channel === "wecom") {
    return {
      msgtype: "markdown",
      markdown: {
        content: `**${headline}**\n${details.map(d => `> ${d}`).join("\n")}`,
      },
    };
  }
  return {
    source: "my-mate-ade",
    event: payload.event,
    label: EVENT_LABELS[payload.event],
    session_id: payload.session_id,
    title: safeTitle,
    ...(payload.project ? { project: clean(payload.project).slice(0, 60) } : {}),
    ...(payload.round ? { round: payload.round } : {}),
    ...(payload.node_title ? { node_title: clean(payload.node_title).slice(0, 80) } : {}),
    ...(payload.summary ? { summary: clean(payload.summary).slice(0, 140) } : {}),
    at: payload.at ?? new Date().toISOString(),
  };
}

type HookFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number }>;

export class HookManager {
  private readonly file: string;
  private hooks: HookConfig[] = [];
  private deliveries: HookDelivery[] = [];

  constructor(
    private readonly dir: string,
    private readonly fetchFn: HookFetch = (url, init) => fetch(url, init)
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = join(dir, "hooks.json");
    this.load();
  }

  private load() {
    try {
      const info = lstatSync(this.file, { throwIfNoEntry: false });
      if (!info || !info.isFile() || info.nlink !== 1 || info.size > 256 * 1024) return;
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as { hooks?: HookConfig[]; deliveries?: HookDelivery[] };
      if (Array.isArray(parsed.hooks)) this.hooks = parsed.hooks.filter(h => h && typeof h.id === "string" && CHANNELS.has(h.channel));
      if (Array.isArray(parsed.deliveries)) this.deliveries = parsed.deliveries.slice(-50);
    } catch { /* start empty */ }
  }

  private save() {
    const tmp = this.file + ".tmp";
    writeFileSync(tmp, JSON.stringify({ hooks: this.hooks, deliveries: this.deliveries.slice(-50) }, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  private publicView(h: HookConfig): PublicHookConfig {
    const { url, ...rest } = h;
    return { ...rest, masked_url: maskHookUrl(url), has_url: Boolean(url) };
  }

  list() {
    return {
      items: this.hooks.map(h => this.publicView(h)),
      deliveries: this.deliveries.slice(-20).reverse(),
    };
  }

  saveHook(raw: unknown): PublicHookConfig {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new AdeError(400, "通知 Hook 配置无效。");
    const obj = raw as Record<string, unknown>;
    const name = typeof obj.name === "string" ? clean(obj.name.trim()).slice(0, 80) : "";
    if (!name) throw new AdeError(400, "请填写通知名称。");
    const channel = obj.channel as HookChannel;
    if (!CHANNELS.has(channel)) throw new AdeError(400, "不支持的通知通道，请选择飞书、钉钉、企业微信或 Webhook。");
    const existing = typeof obj.id === "string" ? this.hooks.find(h => h.id === obj.id) : undefined;
    const rawUrl = typeof obj.url === "string" && obj.url.trim() ? validateHookUrl(obj.url) : existing?.url ?? "";
    if (!rawUrl) throw new AdeError(400, "请填写有效的 HTTPS 通知地址。");
    const events = Array.isArray(obj.events)
      ? [...new Set(obj.events.filter((e): e is HookEventKind => typeof e === "string" && EVENTS.has(e as HookEventKind)))]
      : (["review_waiting", "step_failed", "team_ready"] as HookEventKind[]);
    if (!events.length) throw new AdeError(400, "请至少选择一个触发事件。");
    const workspace_id = typeof obj.workspace_id === "string" && obj.workspace_id.trim() ? obj.workspace_id.trim().slice(0, 64) : undefined;
    const next: HookConfig = {
      id: existing?.id ?? "hook-" + randomUUID().slice(0, 12),
      name,
      channel,
      url: rawUrl,
      events,
      ...(workspace_id && { workspace_id }),
      enabled: obj.enabled !== false,
      source: obj.source === "plugin" ? "plugin" : "user",
      ...(typeof obj.plugin_id === "string" && { plugin_id: obj.plugin_id }),
      created_at: existing?.created_at ?? new Date().toISOString(),
    };
    this.hooks = [...this.hooks.filter(h => h.id !== next.id), next];
    this.save();
    return this.publicView(next);
  }

  toggle(id: string, enabled: boolean): PublicHookConfig {
    const hook = this.hooks.find(h => h.id === id);
    if (!hook) throw new AdeError(404, "找不到该通知 Hook。");
    hook.enabled = Boolean(enabled);
    this.save();
    return this.publicView(hook);
  }

  remove(id: string) {
    const before = this.hooks.length;
    this.hooks = this.hooks.filter(h => h.id !== id);
    if (this.hooks.length === before) throw new AdeError(404, "找不到该通知 Hook。");
    this.save();
    return { deleted: true, id };
  }

  private async deliver(hook: HookConfig, payload: HookEventPayload): Promise<HookDelivery> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const body = JSON.stringify(formatHookPayload(hook.channel, payload));
    let record: HookDelivery;
    try {
      const res = await this.fetchFn(hook.url, {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body,
        signal: controller.signal,
      });
      record = {
        id: randomUUID().slice(0, 12),
        hook_id: hook.id,
        hook_name: hook.name,
        channel: hook.channel,
        event: payload.event,
        ok: res.ok,
        status: res.status,
        ...(!res.ok && { error: "HTTP " + res.status }),
        at: new Date().toISOString(),
      };
    } catch (err) {
      record = {
        id: randomUUID().slice(0, 12),
        hook_id: hook.id,
        hook_name: hook.name,
        channel: hook.channel,
        event: payload.event,
        ok: false,
        error: err instanceof Error && err.name === "AbortError" ? "请求超时" : "发送失败，请检查网络或地址。",
        at: new Date().toISOString(),
      };
    } finally {
      clearTimeout(timer);
    }
    this.deliveries.push(record);
    if (this.deliveries.length > 50) this.deliveries.splice(0, this.deliveries.length - 50);
    this.save();
    return record;
  }

  async testHook(id: string): Promise<HookDelivery> {
    const hook = this.hooks.find(h => h.id === id);
    if (!hook) throw new AdeError(404, "找不到该通知 Hook。");
    return this.deliver(hook, {
      event: hook.events[0] ?? "review_waiting",
      session_id: "test-session",
      title: "连通性测试通知",
      summary: "My Mate ADE 通知通道配置正常。",
    });
  }

  async notify(payload: HookEventPayload): Promise<HookDelivery[]> {
    const targets = this.hooks.filter(
      h => h.enabled && h.url && h.events.includes(payload.event) && (!h.workspace_id || h.workspace_id === payload.workspace_id)
    );
    if (!targets.length) return [];
    return Promise.all(targets.map(h => this.deliver(h, payload)));
  }
}
