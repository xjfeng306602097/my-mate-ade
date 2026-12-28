// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from "node:child_process";
import { isolateEnvironment, withTemporaryDirectory } from "./agents/temporary-profile.js";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, createWriteStream, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInflateRaw } from "node:zlib";
import { pipeline } from "node:stream/promises";
import { AdeError, clean } from "./agents/index.js";
import { validateModel } from "./agents/catalog.js";
import { AgentFailure, cliStreamFailure, MAX_REPLY_CHARS, replyLimitFailure, type Turn, type TurnImage } from "./agents/native.js";
import type { AllowedMcpServer } from "./mcp-registry.js";
import { acpMcpServers } from "./agents/browser-access.js";
import { isProcessResourceError, launch, object, type FrameOptions } from "./agents/process.js";
import { readCompatReply } from "./compat-stream.js";
import { APP_VERSION, writeAllSync } from "./version.js";
import { assertNotHtmlHead, extractTarFileSafely, extractZipSafely, isRawExecutableBuffer, MAX_MANAGED_DOWNLOAD_BYTES, resolveRawBinaryTarget, zipEntries } from "./adapter-archives.js";
export { extractTarGzSafely, extractTarXzSafely, extractZipSafely, installRawBinarySafely, parseTarVerboseLine, type ParsedTarVerboseLine } from "./adapter-archives.js";

export type AdapterKind = "acp" | "openai_compat" | "anthropic_compat";
export type AdapterCapability = "plan" | "inspect" | "write";

const KINDS = new Set<AdapterKind>(["acp", "openai_compat", "anthropic_compat"]);
const CAPS = new Set<AdapterCapability>(["plan", "inspect", "write"]);
const ID_RE = /^[a-z0-9][a-z0-9._-]{1,47}$/i;
const ENV_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const SAFE_BIN_RE = /^[a-z0-9._-]+$/i;
const ACP_ID_RE = /^[^\0\r\n]{1,512}$/;

export type AdapterReadinessStage = "cataloged" | "launchable" | "handshaked" | "task_verified";
export type AdapterReadinessState = "cataloged" | "discovered" | "authorized" | "handshaked" | "task_verified" | "probe_restricted";
export type AdapterPermissionDecision = "allow_once" | "reject_once" | "cancel";
export type AdapterPermissionRequest = {
  toolCall?: Record<string, unknown>;
  options: Record<string, unknown>[];
  signal?: AbortSignal;
};
export type AdapterPermissionHandler = (req: AdapterPermissionRequest) => Promise<AdapterPermissionDecision> | AdapterPermissionDecision;
export type TarXzProbeResult = {
  supported: boolean | null;
  status: "supported" | "unsupported" | "probe_restricted";
  reason?: string;
};
export type ManagedBinaryMeta = {
  id?: string;
  version?: string;
  binary?: string;
  archive_url?: string;
  archive_sha256?: string;
  installed_at?: string;
  install_seq?: number;
};
export type ArchiveFormat = "zip" | "tar.gz" | "tar.xz" | "tar.bz2" | "dmg" | "msi" | "appimage" | "raw" | "unknown";
export type InstallMode =
  | "managed_binary"
  | "runner_npx"
  | "runner_uvx"
  | "manual_cli"
  | "manual_archive"
  | "api_key_env"
  | "local_service"
  | "platform_unsupported";

export type NetworkTlsDiagnostic = {
  category: "tls_cert" | "dns" | "timeout" | "refused" | "network";
  is_tls: boolean;
  code?: string;
  summary: string;
  guidance: string;
};

export type AdapterCapabilityMatrix = {
  readiness_stage: AdapterReadinessStage;
  readiness_label: string;
  install_detected: boolean;
  runner_available?: boolean;
  runner_command?: string;
  managed_installed?: boolean;
  protocol_verified: boolean;
  task_verified?: boolean;
  can_plan: boolean;
  can_inspect: boolean;
  can_write: boolean;
  can_resume_session: boolean;
  can_switch_model: boolean;
  can_isolated_write: boolean;
  limitations: string[];
};

export type AdapterVerification = {
  adapter_id: string;
  config_version?: string;
  checked_at: string;
  task_verified_at?: string;
  status: "verified" | "partial" | "unavailable" | "error";
  readiness_stage: AdapterReadinessStage;
  readiness_label: string;
  readiness_state?: AdapterReadinessState;
  readiness_state_label?: string;
  probe_restricted?: boolean;
  auth_rejected?: boolean;
  http_status?: number;
  kind: AdapterKind;
  version?: string;
  agent_name?: string;
  latency_ms?: number;
  diagnostic?: NetworkTlsDiagnostic;
  matrix: AdapterCapabilityMatrix;
  summary: string;
};

const READINESS_LABELS: Record<AdapterReadinessStage, string> = {
  cataloged: "已收录",
  launchable: "可启动",
  handshaked: "已握手",
  task_verified: "已完成任务",
};

const READINESS_STATE_LABELS: Record<AdapterReadinessState, string> = {
  cataloged: "未就绪",
  discovered: "已发现",
  authorized: "已授权",
  handshaked: "已握手",
  task_verified: "已完成任务",
  probe_restricted: "探测受限",
};

export function computeReadinessState(input: {
  command_found?: boolean;
  runner_available?: boolean;
  managed_installed?: boolean;
  auth_configured?: boolean;
  auth_rejected?: boolean;
  protocol_verified?: boolean;
  task_verified?: boolean;
  probe_restricted?: boolean;
}): { state: AdapterReadinessState; label: string } {
  if (input.probe_restricted) return { state: "probe_restricted", label: READINESS_STATE_LABELS.probe_restricted };
  if (input.task_verified) return { state: "task_verified", label: READINESS_STATE_LABELS.task_verified };
  if (input.protocol_verified) return { state: "handshaked", label: READINESS_STATE_LABELS.handshaked };
  if (input.auth_configured && !input.auth_rejected) return { state: "authorized", label: READINESS_STATE_LABELS.authorized };
  if (input.command_found || input.managed_installed || input.runner_available) {
    return { state: "discovered", label: READINESS_STATE_LABELS.discovered };
  }
  return { state: "cataloged", label: READINESS_STATE_LABELS.cataloged };
}

export function isAuthRejectedVerification(v?: AdapterVerification): boolean {
  if (!v || v.status !== "error" || v.matrix?.protocol_verified) return false;
  if (v.auth_rejected === true || v.http_status === 401 || v.http_status === 403) return true;
  return v.readiness_state === "cataloged" && /\bHTTP\s*(?:401|403)\b/.test(v.summary || "");
}

function permissionDeniedCode(err: unknown): string {
  let cur: unknown = err;
  for (let i = 0; i < 6 && cur && typeof cur === "object"; i++) {
    const rec = cur as { code?: unknown; cause?: unknown };
    if (rec.code === "EPERM" || rec.code === "EACCES" || rec.code === "ERR_ACCESS_DENIED") return rec.code;
    cur = rec.cause;
  }
  return "";
}

export function computeAdapterConfigVersion(
  spec: {
    kind?: AdapterKind;
    command?: string;
    args?: readonly string[];
    env?: Record<string, string>;
    base_url?: string;
    model?: string;
    api_key_env?: string;
    capabilities?: readonly AdapterCapability[];
  },
  managedMeta?: ManagedBinaryMeta | null
): string {
  const sortedEnv = spec.env
    ? Object.fromEntries(Object.entries(spec.env).sort(([a], [b]) => a.localeCompare(b)))
    : null;
  const canonical = {
    kind: spec.kind ?? "",
    command: spec.command ?? "",
    args: Array.isArray(spec.args) ? [...spec.args] : [],
    env: sortedEnv,
    base_url: spec.base_url ? spec.base_url.replace(/\/+$/, "") : "",
    model: spec.model ?? "",
    api_key_env: spec.api_key_env ?? "",
    capabilities: Array.isArray(spec.capabilities) ? [...spec.capabilities].sort() : [],
    managed: managedMeta
      ? {
          version: managedMeta.version ?? "",
          ...(managedMeta.archive_sha256 && { archive_sha256: managedMeta.archive_sha256 }),
          binary: managedMeta.binary ?? "",
          installed_at: managedMeta.installed_at ?? "",
        }
      : null,
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 16);
}

export function computeReadinessStage(input: {
  install_detected?: boolean;
  runner_available?: boolean;
  managed_installed?: boolean;
  protocol_verified?: boolean;
  task_verified?: boolean;
}): { stage: AdapterReadinessStage; label: string } {
  if (input.task_verified) return { stage: "task_verified", label: READINESS_LABELS.task_verified };
  if (input.protocol_verified) return { stage: "handshaked", label: READINESS_LABELS.handshaked };
  if (input.install_detected || input.managed_installed || input.runner_available) {
    return { stage: "launchable", label: READINESS_LABELS.launchable };
  }
  return { stage: "cataloged", label: READINESS_LABELS.cataloged };
}

export function inspectArchiveFormat(url?: string): ArchiveFormat {
  if (!url) return "unknown";
  let pathname = url;
  try {
    pathname = new URL(url).pathname;
  } catch { /* raw path */ }
  const lower = pathname.toLowerCase();
  if (lower.endsWith(".zip")) return "zip";
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) return "tar.gz";
  if (lower.endsWith(".tar.xz") || lower.endsWith(".txz")) return "tar.xz";
  if (lower.endsWith(".tar.bz2") || lower.endsWith(".tbz2")) return "tar.bz2";
  if (lower.endsWith(".dmg")) return "dmg";
  if (lower.endsWith(".msi")) return "msi";
  if (lower.endsWith(".appimage")) return "appimage";
  if (lower.endsWith(".exe") || lower.endsWith(".bin") || lower.endsWith(".cmd")) return "raw";
  return "unknown";
}

export function diagnoseNetworkOrTlsError(err: unknown, url?: string): NetworkTlsDiagnostic {
  const codes: string[] = [];
  const messages: string[] = [];
  let cur: unknown = err;
  for (let depth = 0; depth < 6 && cur && typeof cur === "object"; depth++) {
    const rec = cur as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown; reason?: unknown };
    if (typeof rec.code === "string" && rec.code) codes.push(rec.code);
    if (typeof rec.name === "string" && rec.name === "AbortError") codes.push("ABORT_ERR");
    if (typeof rec.message === "string" && rec.message) messages.push(rec.message);
    if (typeof rec.reason === "string" && rec.reason) messages.push(rec.reason);
    cur = rec.cause;
  }
  if (typeof err === "string" && err) messages.push(err);
  const joinedCodes = codes.join(" ");
  const joinedMsg = messages.join(" | ");
  const combined = `${joinedCodes} ${joinedMsg}`;
  const primaryCode = codes.find((c) => c !== "UND_ERR_CONNECT_TIMEOUT") || codes[0];
  let hostLabel = "";
  if (url) {
    try { hostLabel = new URL(url).host; } catch { hostLabel = ""; }
  }
  const target = hostLabel ? `（${hostLabel}）` : "";

  if (/\b(?:CERT_HAS_EXPIRED|CERT_NOT_YET_VALID)\b|certificate has expired|not yet valid/i.test(combined)) {
    return {
      category: "tls_cert",
      is_tls: true,
      code: primaryCode || "CERT_HAS_EXPIRED",
      summary: `TLS 证书有效期校验失败${target}（${primaryCode || "CERT_HAS_EXPIRED"}）：证书已过期或尚未生效。`,
      guidance: "请先核对本机系统日期与时区是否正确；若系统时间无误，请联系服务提供方续签 TLS 证书（ADE 不会静默跳过证书校验）。",
    };
  }
  if (/\b(?:ERR_TLS_CERT_ALTNAME_INVALID|HOSTNAME_MISMATCH)\b|altnames|hostname.*does not match/i.test(combined)) {
    return {
      category: "tls_cert",
      is_tls: true,
      code: primaryCode || "ERR_TLS_CERT_ALTNAME_INVALID",
      summary: `TLS 证书域名不匹配${target}（${primaryCode || "ERR_TLS_CERT_ALTNAME_INVALID"}）。`,
      guidance: "请核对配置的 HTTPS 地址与目标服务器证书域名是否一致，或检查 HTTPS 反向代理是否返回了错误站点的证书。",
    };
  }
  if (/\b(?:SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT_LOCALLY|UNABLE_TO_GET_ISSUER_CERT)\b|self[- ]signed certificate|unable to verify the first certificate|unable to get local issuer certificate/i.test(combined)) {
    return {
      category: "tls_cert",
      is_tls: true,
      code: primaryCode || "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
      summary: `TLS 证书链不受信任${target}（${primaryCode || "UNABLE_TO_VERIFY_LEAF_SIGNATURE"}），常见于公司 HTTPS 代理、内网私有 CA 或缺少中间证书。`,
      guidance: "请导出受信任的根证书 PEM 文件并配置环境变量 NODE_EXTRA_CA_CERTS=<证书路径> 后重启 ADE；切勿使用不安全的跳过证书校验开关。",
    };
  }
  if (/\b(?:ERR_TLS_|ERR_SSL_|EPROTO|TLS_HANDSHAKE)\b|ssl routines|tls handshake|wrong version number/i.test(combined)) {
    return {
      category: "tls_cert",
      is_tls: true,
      code: primaryCode || "ERR_TLS_HANDSHAKE",
      summary: `TLS 安全握手失败${target}（${primaryCode || "ERR_TLS_HANDSHAKE"}）。`,
      guidance: "请确认目标端点支持 HTTPS/TLS 1.2+，若经过公司代理请检查代理的 HTTPS 隧道与根证书配置（NODE_EXTRA_CA_CERTS）。",
    };
  }
  if (/\b(?:ABORT_ERR|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT)\b|timed? ?out|aborted/i.test(combined)) {
    return {
      category: "timeout",
      is_tls: false,
      code: primaryCode || "ETIMEDOUT",
      summary: `连接超时${target}。`,
      guidance: "请检查网络连通性、代理设置或服务响应状态后重试。",
    };
  }
  if (/\bECONNREFUSED\b|connection refused/i.test(combined)) {
    return {
      category: "refused",
      is_tls: false,
      code: "ECONNREFUSED",
      summary: `目标端口拒绝连接${target}（ECONNREFUSED）。`,
      guidance: "请确认本地或远端服务已启动并监听在对应地址与端口。",
    };
  }
  if (/\b(?:ENOTFOUND|EAI_AGAIN)\b|getaddrinfo/i.test(combined)) {
    return {
      category: "dns",
      is_tls: false,
      code: primaryCode || "ENOTFOUND",
      summary: `域名解析失败${target}（${primaryCode || "ENOTFOUND"}）。`,
      guidance: "请检查网络连接、DNS 配置或域名拼写是否正确。",
    };
  }
  const detail = clean(messages.find((m) => m && m !== "fetch failed") || messages[0] || "网络连接失败").slice(0, 160);
  return {
    category: "network",
    is_tls: false,
    ...(primaryCode ? { code: primaryCode } : {}),
    summary: `网络连接失败${target}（${detail}）。`,
    guidance: "请检查网络、代理或服务端点可达性；若使用公司 HTTPS 代理，请检查 NODE_EXTRA_CA_CERTS 证书配置。",
  };
}

export type RegistryDistributionKind = "npx" | "uvx" | "binary" | "command" | "none";

export type RegistrySyncEntry = {
  id: string;
  name: string;
  version?: string;
  status: "imported" | "duplicate" | "incompatible" | "skipped";
  distribution: RegistryDistributionKind;
  platform?: string;
  reason: string;
};

export type RegistrySyncReport = {
  synced_at: string;
  source_url: string;
  platform: string;
  total_remote: number;
  synced_count: number;
  duplicate_count: number;
  incompatible_count: number;
  skipped_count: number;
  entries: RegistrySyncEntry[];
};

export const TOP_ADAPTER_IDS: readonly string[] = [
  "opencode",
  "aider-acp",
  "cline-acp",
  "deepseek-chat",
  "ollama-local",
];

const PRESET_ID_ALIASES: Record<string, string> = {
  aider: "aider-acp",
  cline: "cline-acp",
};

export function resolveAdapterPresetId(id: string, exactIds?: Iterable<string>): string {
  const trimmed = id.trim();
  const key = trimmed.toLowerCase();
  if (exactIds) {
    let ciMatch: string | undefined;
    for (const candidate of exactIds) {
      if (candidate === trimmed) return candidate;
      if (!ciMatch && candidate.toLowerCase() === key) ciMatch = candidate;
    }
    if (ciMatch) return ciMatch;
  }
  return PRESET_ID_ALIASES[key] ?? trimmed;
}

export const DEFAULT_ACP_REGISTRY_URL =
  "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";

export function getAcpPlatformCandidates(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string[] {
  if (platform === "win32") {
    return arch === "arm64" ? ["windows-aarch64", "windows-x86_64"] : ["windows-x86_64"];
  }
  if (platform === "darwin") {
    return arch === "arm64" ? ["darwin-aarch64"] : ["darwin-x86_64"];
  }
  if (platform === "linux") {
    return arch === "arm64"
      ? ["linux-aarch64", "linux-aarch64-musl"]
      : ["linux-x86_64", "linux-x86_64-musl"];
  }
  return [`${platform}-${arch}`];
}

export function getAcpPlatformKey(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string {
  return getAcpPlatformCandidates(platform, arch)[0];
}

export type AdapterPreset = {
  id: string;
  name: string;
  kind: AdapterKind;
  description: string;
  capabilities: AdapterCapability[];
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  distribution_kind?: RegistryDistributionKind;
  version?: string;
  base_url?: string;
  model?: string;
  api_key_env?: string;
  install_hint?: string;
  login_hint?: string;
  archive_url?: string;
  archive_sha256?: string;
  archive_cmd?: string;
  archive_format?: ArchiveFormat;
  managed_binary_path?: string;
  can_auto_install?: boolean;
  install_supported?: boolean;
  install_mode?: InstallMode;
  install_platform?: string;
  install_explanation?: string;
  readiness_stage?: AdapterReadinessStage;
  readiness_label?: string;
  readiness_state?: AdapterReadinessState;
  readiness_state_label?: string;
  command_found?: boolean;
  auth_configured?: boolean;
  auth_rejected?: boolean;
  service_reachable?: boolean | null;
  probe_restricted?: boolean;
  verification_stale?: boolean;
  source?: "builtin" | "registry";
  ready: boolean;
  runner_ready?: boolean;
  installed: boolean;
  status_label: string;
  matrix?: AdapterCapabilityMatrix;
  verification?: AdapterVerification;
};

type PresetTemplate = Omit<
  AdapterPreset,
  | "ready"
  | "runner_ready"
  | "installed"
  | "status_label"
  | "matrix"
  | "verification"
  | "managed_binary_path"
  | "install_supported"
  | "install_mode"
  | "install_platform"
  | "install_explanation"
  | "readiness_stage"
  | "readiness_label"
  | "readiness_state"
  | "readiness_state_label"
  | "command_found"
  | "auth_configured"
  | "auth_rejected"
  | "service_reachable"
  | "probe_restricted"
  | "verification_stale"
> & {
  probe_cmd?: string;
  runner_cmd?: string;
};

export const ADAPTER_PRESETS: readonly PresetTemplate[] = [
  {
    id: "opencode",
    name: "OpenCode (ACP)",
    kind: "acp",
    description: "开源终端编程 Agent（支持 ACP 协议、读写与多 Agent 协作）",
    capabilities: ["plan", "inspect", "write"],
    command: "opencode",
    args: ["acp"],
    probe_cmd: "opencode",
    install_hint: "npm install -g opencode-ai",
    login_hint: "opencode auth login",
  },
  {
    id: "copilot-acp",
    name: "GitHub Copilot CLI (ACP)",
    kind: "acp",
    description: "GitHub Copilot 命令行 Agent（通过 ACP 协议接入）",
    capabilities: ["plan", "inspect", "write"],
    command: "copilot",
    args: ["--acp"],
    probe_cmd: "copilot",
    install_hint: "npm install -g @github/copilot",
    login_hint: "copilot auth login",
  },
  {
    id: "goose-acp",
    name: "Block Goose (ACP)",
    kind: "acp",
    description: "Block 开源自主工程 Agent（通过 goose acp 标准协议接入）",
    capabilities: ["plan", "inspect", "write"],
    command: "goose",
    args: ["acp"],
    probe_cmd: "goose",
    install_hint: "pipx install goose-ai",
    login_hint: "goose configure",
  },
  {
    id: "qwen-code-acp",
    name: "Qwen Code CLI (ACP)",
    kind: "acp",
    description: "通义千问终端编程 Agent（支持 ACP 协议读写与协作）",
    capabilities: ["plan", "inspect", "write"],
    command: "qwen",
    args: ["--acp"],
    probe_cmd: "qwen",
    install_hint: "npm install -g @qwen-code/qwen-code",
    login_hint: "qwen",
  },
  {
    id: "kimi-acp",
    name: "Kimi Code CLI (ACP)",
    kind: "acp",
    description: "Moonshot Kimi 终端编程 Agent（通过 kimi acp 协议接入）",
    capabilities: ["plan", "inspect", "write"],
    command: "kimi",
    args: ["acp"],
    probe_cmd: "kimi",
    install_hint: "uv tool install kimi-cli",
    login_hint: "kimi login",
  },
  {
    id: "auggie-acp",
    name: "Augment Auggie (ACP)",
    kind: "acp",
    description: "Augment Code 命令行编程 Agent（通过 auggie --acp 接入）",
    capabilities: ["plan", "inspect", "write"],
    command: "auggie",
    args: ["--acp"],
    probe_cmd: "auggie",
    install_hint: "npm install -g @augmentcode/auggie",
    login_hint: "auggie login",
  },
  {
    id: "aider-acp",
    name: "Aider (ACP)",
    kind: "acp",
    description: "经典开源 Git 结对编程终端 Agent（通过 aider --acp 接入）",
    capabilities: ["plan", "inspect", "write"],
    command: "aider",
    args: ["--acp"],
    probe_cmd: "aider",
    install_hint: "uv tool install aider-chat",
  },
  {
    id: "cline-acp",
    name: "Cline CLI (ACP)",
    kind: "acp",
    description: "Cline 命令行编程 Agent（支持 ACP 协议工具读写与规划）",
    capabilities: ["plan", "inspect", "write"],
    command: "cline",
    args: ["acp"],
    probe_cmd: "cline",
    install_hint: "npm install -g cline",
    login_hint: "cline auth",
  },
  {
    id: "roo-code-acp",
    name: "Roo Code CLI (ACP)",
    kind: "acp",
    description: "Roo Code 多角色编程 Agent（通过 roocode --acp 接入）",
    capabilities: ["plan", "inspect", "write"],
    command: "roocode",
    args: ["--acp"],
    probe_cmd: "roocode",
    install_hint: "npm install -g @roocode/cli",
  },
  {
    id: "kilo-code-acp",
    name: "Kilo Code CLI (ACP)",
    kind: "acp",
    description: "Kilo Code 开源终端 Agent（通过 kilocode acp 接入）",
    capabilities: ["plan", "inspect", "write"],
    command: "kilocode",
    args: ["acp"],
    probe_cmd: "kilocode",
    install_hint: "npm install -g @kilocode/cli",
  },
  {
    id: "crush-acp",
    name: "Charm Crush (ACP)",
    kind: "acp",
    description: "Charmbracelet 终端编程 Agent（原 OpenCode Go 分支，支持 ACP）",
    capabilities: ["plan", "inspect", "write"],
    command: "crush",
    args: ["acp"],
    probe_cmd: "crush",
    install_hint: "npm install -g @charmland/crush",
  },
  {
    id: "amp-acp",
    name: "Sourcegraph Amp (ACP)",
    kind: "acp",
    description: "Sourcegraph 深度代码工程 Agent（通过 amp --acp 接入）",
    capabilities: ["plan", "inspect", "write"],
    command: "amp",
    args: ["--acp"],
    probe_cmd: "amp",
    install_hint: "npm install -g @sourcegraph/amp",
    login_hint: "amp login",
  },
  {
    id: "cody-acp",
    name: "Sourcegraph Cody CLI (ACP)",
    kind: "acp",
    description: "Sourcegraph Cody 命令行代码问答与重构 Agent（支持 ACP）",
    capabilities: ["plan", "inspect", "write"],
    command: "cody",
    args: ["acp"],
    probe_cmd: "cody",
    install_hint: "npm install -g @sourcegraph/cody",
    login_hint: "cody auth login",
  },
  {
    id: "continue-acp",
    name: "Continue CLI (ACP)",
    kind: "acp",
    description: "Continue 开源 AI 编程 CLI（cn --acp 接入）",
    capabilities: ["plan", "inspect", "write"],
    command: "cn",
    args: ["--acp"],
    probe_cmd: "cn",
    install_hint: "npm install -g @continuedev/cli",
    login_hint: "cn login",
  },
  {
    id: "openhands-acp",
    name: "OpenHands CLI (ACP)",
    kind: "acp",
    description: "OpenHands（原 OpenDevin）开源软件工程 Agent（支持 ACP）",
    capabilities: ["plan", "inspect", "write"],
    command: "openhands",
    args: ["acp"],
    probe_cmd: "openhands",
    install_hint: "uv tool install openhands-ai",
  },
  {
    id: "swe-agent-acp",
    name: "SWE-agent (ACP)",
    kind: "acp",
    description: "Princeton SWE-agent 仓库级缺陷定位与修复 Agent（支持 ACP）",
    capabilities: ["plan", "inspect", "write"],
    command: "sweagent",
    args: ["acp"],
    probe_cmd: "sweagent",
    install_hint: "pipx install sweagent",
  },
  {
    id: "plandex-acp",
    name: "Plandex (ACP)",
    kind: "acp",
    description: "长周期大项目规划与多文件实施 Agent（通过 plandex acp 接入）",
    capabilities: ["plan", "inspect", "write"],
    command: "plandex",
    args: ["acp"],
    probe_cmd: "plandex",
    install_hint: "curl -sL https://plandex.ai/install.sh | bash",
  },
  {
    id: "cursor-agent-acp",
    name: "Cursor Agent CLI (ACP)",
    kind: "acp",
    description: "Cursor 命令行 Agent（通过 cursor-agent acp 桥接协议接入）",
    capabilities: ["plan", "inspect", "write"],
    command: "cursor-agent",
    args: ["acp"],
    probe_cmd: "cursor-agent",
    install_hint: "cursor --install-agent-cli",
    login_hint: "cursor-agent login",
  },
  {
    id: "amazon-q-acp",
    name: "Amazon Q Developer CLI (ACP)",
    kind: "acp",
    description: "AWS Amazon Q 终端编程与云架构 Agent（通过 q acp 接入）",
    capabilities: ["plan", "inspect", "write"],
    command: "q",
    args: ["acp"],
    probe_cmd: "q",
    install_hint: "brew install amazon-q",
    login_hint: "q login",
  },
  {
    id: "mistral-vibe-acp",
    name: "Mistral Vibe CLI (ACP)",
    kind: "acp",
    description: "Mistral Devstral 终端编程 Agent（通过 vibe --acp 接入）",
    capabilities: ["plan", "inspect", "write"],
    command: "vibe",
    args: ["--acp"],
    probe_cmd: "vibe",
    install_hint: "uv tool install mistral-vibe",
  },
  {
    id: "zed-agent-acp",
    name: "Zed ACP Agent Bridge",
    kind: "acp",
    description: "Zed Agent Client Protocol 兼容适配器（zed-acp）",
    capabilities: ["plan", "inspect", "write"],
    command: "zed-acp",
    args: [],
    probe_cmd: "zed-acp",
    install_hint: "npm install -g @zed-industries/claude-code-acp",
  },
  {
    id: "fast-agent-acp",
    name: "fast-agent (ACP)",
    kind: "acp",
    description: "支持 MCP 与 ACP 的轻量多步工作流 Agent（fast-agent acp）",
    capabilities: ["plan", "inspect", "write"],
    command: "fast-agent",
    args: ["acp"],
    probe_cmd: "fast-agent",
    install_hint: "uv tool install fast-agent-mcp",
  },
  {
    id: "mentat-acp",
    name: "Mentat CLI (ACP)",
    kind: "acp",
    description: "AbanteAI 仓库上下文辅助编码 Agent（mentat --acp）",
    capabilities: ["plan", "inspect", "write"],
    command: "mentat",
    args: ["--acp"],
    probe_cmd: "mentat",
    install_hint: "pipx install mentat",
  },
  {
    id: "gptme-acp",
    name: "gptme (ACP)",
    kind: "acp",
    description: "开源终端个人工程助手（通过 gptme --acp 接入）",
    capabilities: ["plan", "inspect", "write"],
    command: "gptme",
    args: ["--acp"],
    probe_cmd: "gptme",
    install_hint: "pipx install gptme",
  },
  {
    id: "forge-acp",
    name: "ForgeCode CLI (ACP)",
    kind: "acp",
    description: "终端软件研发 Agent（通过 forge acp 接入）",
    capabilities: ["plan", "inspect", "write"],
    command: "forge",
    args: ["acp"],
    probe_cmd: "forge",
    install_hint: "npm install -g forgecode",
  },
  {
    id: "ra-aid-acp",
    name: "RA.Aid (ACP)",
    kind: "acp",
    description: "研究 → 规划 → 实施三阶段自主编程 Agent（ra-aid --acp）",
    capabilities: ["plan", "inspect", "write"],
    command: "ra-aid",
    args: ["--acp"],
    probe_cmd: "ra-aid",
    install_hint: "uv tool install ra-aid",
  },
  {
    id: "llxprt-acp",
    name: "LLxprt Code (ACP)",
    kind: "acp",
    description: "多模型开源终端编码 CLI（支持原生 --acp 协议）",
    capabilities: ["plan", "inspect", "write"],
    command: "llxprt",
    args: ["--acp"],
    probe_cmd: "llxprt",
    install_hint: "npm install -g @vybestack/llxprt-code",
  },
  {
    id: "nanocode-acp",
    name: "NanoCode ACP",
    kind: "acp",
    description: "极简本地模型 ACP 编程终端适配器（nanocode acp）",
    capabilities: ["plan", "inspect", "write"],
    command: "nanocode",
    args: ["acp"],
    probe_cmd: "nanocode",
    install_hint: "npm install -g nanocode-acp",
  },
  {
    id: "trae-agent-acp",
    name: "Trae Agent CLI (ACP)",
    kind: "acp",
    description: "字节开源软件工程 Agent（trae-cli acp 协议接入）",
    capabilities: ["plan", "inspect", "write"],
    command: "trae-cli",
    args: ["acp"],
    probe_cmd: "trae-cli",
    install_hint: "uv tool install trae-agent",
  },
  {
    id: "pydantic-ai-acp",
    name: "PydanticAI CLI (ACP)",
    kind: "acp",
    description: "PydanticAI 类型安全 Agent CLI（clai --acp 接入）",
    capabilities: ["plan", "inspect"],
    command: "clai",
    args: ["--acp"],
    probe_cmd: "clai",
    install_hint: "uv tool install clai",
  },
  {
    id: "deepseek-chat",
    name: "DeepSeek Chat",
    kind: "openai_compat",
    description: "高性价比规划、总结与只读复核模型（仅读取 DEEPSEEK_API_KEY）",
    capabilities: ["plan", "inspect"],
    base_url: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
    api_key_env: "DEEPSEEK_API_KEY",
    install_hint: "设置系统环境变量 DEEPSEEK_API_KEY 后重启 ADE",
  },
  {
    id: "deepseek-reasoner",
    name: "DeepSeek Reasoner",
    kind: "openai_compat",
    description: "深度推理模型，适合复杂 DAG 拆解与方案评审",
    capabilities: ["plan", "inspect"],
    base_url: "https://api.deepseek.com/v1",
    model: "deepseek-reasoner",
    api_key_env: "DEEPSEEK_API_KEY",
    install_hint: "设置系统环境变量 DEEPSEEK_API_KEY 后重启 ADE",
  },
  {
    id: "qwen-coder",
    name: "通义千问 Qwen Coder",
    kind: "openai_compat",
    description: "阿里云百炼 OpenAI 兼容接口（仅读取 DASHSCOPE_API_KEY）",
    capabilities: ["plan", "inspect"],
    base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen3-coder-plus",
    api_key_env: "DASHSCOPE_API_KEY",
    install_hint: "设置系统环境变量 DASHSCOPE_API_KEY 后重启 ADE",
  },
  {
    id: "ollama-local",
    name: "本机 Ollama（免 Key）",
    kind: "openai_compat",
    description: "连接本机 127.0.0.1:11434，零云端成本、离线可用（可按本机已拉取模型修改名称）",
    capabilities: ["plan", "inspect"],
    base_url: "http://127.0.0.1:11434/v1",
    model: "qwen2.5-coder:7b",
    probe_cmd: "ollama",
    install_hint: "ollama pull qwen2.5-coder:7b",
  },
  {
    id: "openrouter",
    name: "OpenRouter（多模型聚合）",
    kind: "openai_compat",
    description: "一个环境变量接入多家云端模型（仅读取 OPENROUTER_API_KEY）",
    capabilities: ["plan", "inspect"],
    base_url: "https://openrouter.ai/api/v1",
    model: "anthropic/claude-sonnet-4",
    api_key_env: "OPENROUTER_API_KEY",
    install_hint: "设置系统环境变量 OPENROUTER_API_KEY 后重启 ADE",
  },
];

function acpSearchDirs(): string[] {
  const pathVal = process.env.PATH || process.env.Path || "";
  const home = homedir();
  const candidates = [
    ...pathVal.split(delimiter),
    join(home, ".local/bin"),
    ...(process.platform === "win32"
      ? [
          process.env.APPDATA && join(process.env.APPDATA, "npm"),
          process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Microsoft/WinGet/Links"),
        ]
      : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]),
  ];
  return [
    ...new Set(
      candidates
        .map(d => (d || "").trim().replace(/^"|"$/g, ""))
        .filter(d => Boolean(d && isAbsolute(d) && !/[\\/]node_modules[\\/]\.bin[\\/]?$/i.test(d)))
    ),
  ];
}

function resolveWindowsNodeBinary(preferredDir: string): string {
  const sibling = join(preferredDir, "node.exe");
  if (lstatSync(sibling, { throwIfNoEntry: false })?.isFile()) return sibling;
  for (const dir of acpSearchDirs()) {
    const candidate = join(dir, "node.exe");
    if (lstatSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
  }
  return process.execPath;
}

function unwrapWindowsCmdShim(cmdPath: string, args: string[]): { file: string; args: string[] } | null {
  try {
    const st = lstatSync(cmdPath, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size > 16384) return null;
    const body = readFileSync(cmdPath, "utf8");
    const baseDir = dirname(cmdPath);
    const nodeMatch =
      /(?:"%_prog%"|"%NODE_EXE%"|"%~?dp0%?\\node\.exe"|\bnode(?:\.exe)?)\s+"%~?dp0%?\\([^"\r\n]+)"\s+%\*/i.exec(body) ??
      /SET\s+"NP[XM]_CLI_JS=%~?dp0%?\\([^"\r\n]+\.js)"/i.exec(body);
    if (nodeMatch) {
      const entry = resolve(baseDir, nodeMatch[1]);
      if (lstatSync(entry, { throwIfNoEntry: false })?.isFile()) {
        return { file: resolveWindowsNodeBinary(baseDir), args: [entry, ...args] };
      }
    }
    const exeMatch = /"%~?dp0%?\\([^"\r\n]+\.exe)"\s+%\*/i.exec(body);
    if (exeMatch) {
      const exe = resolve(baseDir, exeMatch[1]);
      if (lstatSync(exe, { throwIfNoEntry: false })?.isFile()) {
        return { file: exe, args };
      }
    }
  } catch { /* fall back to direct execution */ }
  return null;
}

export function resolveAcpCommand(rawCmd: string, rawArgs: string[]): { file: string; args: string[] } {
  if (process.platform !== "win32") return { file: rawCmd, args: rawArgs };
  if (/[\\/]/.test(rawCmd)) {
    if (/\.(?:cmd|bat)$/i.test(rawCmd)) return unwrapWindowsCmdShim(rawCmd, rawArgs) ?? { file: rawCmd, args: rawArgs };
    if (!/\.[a-z0-9]+$/i.test(rawCmd)) {
      if (lstatSync(rawCmd + ".exe", { throwIfNoEntry: false })?.isFile()) return { file: rawCmd + ".exe", args: rawArgs };
      if (lstatSync(rawCmd + ".cmd", { throwIfNoEntry: false })?.isFile()) {
        return unwrapWindowsCmdShim(rawCmd + ".cmd", rawArgs) ?? { file: rawCmd + ".cmd", args: rawArgs };
      }
    }
    return { file: rawCmd, args: rawArgs };
  }
  const dirs = acpSearchDirs();
  for (const dir of dirs) {
    if (/\.(?:exe|com)$/i.test(rawCmd)) {
      const exact = join(dir, rawCmd);
      if (lstatSync(exact, { throwIfNoEntry: false })?.isFile()) return { file: exact, args: rawArgs };
      continue;
    }
    for (const ext of [".exe", ".com"]) {
      const candidate = join(dir, rawCmd + ext);
      if (lstatSync(candidate, { throwIfNoEntry: false })?.isFile()) return { file: candidate, args: rawArgs };
    }
  }
  for (const dir of dirs) {
    const shims = /\.(?:cmd|bat)$/i.test(rawCmd) ? [join(dir, rawCmd)] : [join(dir, rawCmd + ".cmd"), join(dir, rawCmd + ".bat")];
    for (const shim of shims) {
      if (lstatSync(shim, { throwIfNoEntry: false })?.isFile()) {
        return unwrapWindowsCmdShim(shim, rawArgs) ?? { file: shim, args: rawArgs };
      }
    }
  }
  return { file: rawCmd, args: rawArgs };
}

export function commandInPath(command: string): boolean {
  if (!command) return false;
  if (isAbsolute(command) || /[\\/]/.test(command)) {
    if (existsSync(command)) return true;
    if (process.platform === "win32" && !/\.[a-z0-9]+$/i.test(command)) {
      const exts = (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean);
      for (const ext of exts) {
        if (existsSync(command + ext)) return true;
      }
    }
    return false;
  }
  const dirs = acpSearchDirs();
  if (!dirs.length) return false;
  const exts = process.platform === "win32"
    ? (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
    : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, command.toLowerCase().endsWith(ext.toLowerCase()) ? command : command + ext);
      if (existsSync(candidate)) return true;
    }
    if (process.platform === "win32" && existsSync(join(dir, command))) return true;
  }
  return false;
}

const BLOCKED_EXTRA_ENV = /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|NODE_OPTIONS|NODE_PATH|ELECTRON_RUN_AS_NODE|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_.*|HTTPS?_PROXY|ALL_PROXY|NO_PROXY)$/i;
const SECRET_VALUE_RE = /(?:sk-[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[A-Za-z0-9._-]{20,}|BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY)/i;

function sanitizeExtraEnv(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= 16) break;
    const key = k.trim();
    if (!ENV_RE.test(key) || BLOCKED_EXTRA_ENV.test(key)) continue;
    if (typeof v !== "string") continue;
    const val = v.trim();
    if (val.length > 256 || /[\r\n\0]/.test(val) || SECRET_VALUE_RE.test(val)) continue;
    out[key] = val;
    count++;
  }
  return count > 0 ? out : undefined;
}

export type AgentAdapter = {
  id: string;
  name: string;
  kind: AdapterKind;
  enabled: boolean;
  capabilities: AdapterCapability[];
  // ACP CLI fields
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  // OpenAI / Anthropic compatible API fields (never stores raw API keys!)
  base_url?: string;
  model?: string;
  api_key_env?: string;
  created_at: string;
};

function validateBaseUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new AdeError(400, "API 基础地址无效。");
  }
  const host = parsed.hostname.toLowerCase();
  const isLocal = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocal)) {
    throw new AdeError(400, "API 地址仅支持 HTTPS，或本机 Ollama/vLLM 回环地址（127.0.0.1 / localhost）。");
  }
  if (parsed.username || parsed.password) throw new AdeError(400, "API 地址不得包含内嵌账号密码。");
  if (/^169\.254\.|^0\./.test(host)) throw new AdeError(400, "禁止使用受限内网元数据地址。");
  return parsed.toString().replace(/\/+$/, "");
}

export function validateAdapter(raw: unknown): AgentAdapter {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new AdeError(400, "适配器配置格式无效。");
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  if (!ID_RE.test(id)) throw new AdeError(400, "适配器 ID 须为 2-48 位字母数字及 . _ -。");
  if (["codex", "claude", "gemini", "antigravity", "host"].includes(id.toLowerCase())) {
    throw new AdeError(400, "适配器 ID 不能与内置 Agent 重名。");
  }
  const name = typeof obj.name === "string" ? clean(obj.name.trim()).slice(0, 80) : "";
  if (!name) throw new AdeError(400, "请填写适配器名称。");
  const kind = obj.kind as AdapterKind;
  if (!KINDS.has(kind)) throw new AdeError(400, "不支持的适配器类型（仅支持 acp / openai_compat / anthropic_compat）。");

  const rawCaps = Array.isArray(obj.capabilities)
    ? [...new Set(obj.capabilities.filter((c): c is AdapterCapability => typeof c === "string" && CAPS.has(c as AdapterCapability)))]
    : (kind === "acp" ? (["plan", "inspect", "write"] as AdapterCapability[]) : (["plan", "inspect"] as AdapterCapability[]));
  // Lightweight HTTP API adapters never gain arbitrary filesystem write authority.
  const capabilities = kind === "acp" ? rawCaps : rawCaps.filter(c => c !== "write");
  if (!capabilities.length) throw new AdeError(400, "请至少为适配器保留一项有效能力。");

  if (kind === "acp") {
    const rawCmd = typeof obj.command === "string" ? obj.command.trim() : "";
    const bin = basename(rawCmd).replace(/\.(?:exe|cmd|bat)$/i, "");
    if (!rawCmd || !SAFE_BIN_RE.test(bin)) throw new AdeError(400, "ACP 命令名无效。");
    const args = Array.isArray(obj.args)
      ? obj.args.filter((a): a is string => typeof a === "string" && a.length <= 256 && !/[\r\n\0]/.test(a)).slice(0, 16)
      : ["acp"];
    const model = obj.model !== undefined ? validateModel(obj.model) : undefined;
    const env = sanitizeExtraEnv(obj.env);
    return {
      id,
      name,
      kind,
      enabled: obj.enabled === true,
      capabilities,
      command: rawCmd.slice(0, 256),
      args,
      ...(env ? { env } : {}),
      ...(model ? { model } : {}),
      created_at: typeof obj.created_at === "string" ? obj.created_at : new Date().toISOString(),
    };
  }

  const base_url = validateBaseUrl(String(obj.base_url ?? ""));
  const model = validateModel(obj.model);
  if (!model) throw new AdeError(400, "请填写有效的模型 ID（例如 deepseek-chat 或 qwen2.5-coder）。");
  const api_key_env = typeof obj.api_key_env === "string" && obj.api_key_env.trim() ? obj.api_key_env.trim() : undefined;
  if (api_key_env && !ENV_RE.test(api_key_env)) {
    throw new AdeError(400, "API Key 环境变量名无效（仅存环境变量名，例如 DEEPSEEK_API_KEY，严禁直接填写密钥）。");
  }
  return {
    id,
    name,
    kind,
    enabled: obj.enabled === true,
    capabilities,
    base_url,
    model,
    ...(api_key_env && { api_key_env }),
    created_at: typeof obj.created_at === "string" ? obj.created_at : new Date().toISOString(),
  };
}

type CompatFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  headers?: {get(name:string):string|null};
  body?: ReadableStream<Uint8Array> | null;
  json(): Promise<unknown>;
}>;

/**
 * Execute a lightweight OpenAI-compatible or Anthropic-compatible text turn
 * (ideal for low-cost planning, summarizing, translation, or read-only inspection/review).
 */
function normalizeAnthropicMessages(
  messages: Array<{ role: "user" | "assistant"; content: string }>
): Array<{ role: "user" | "assistant"; content: string }> {
  const out: Array<{ role: "user" | "assistant"; content: string }> = [];
  for (const m of messages) {
    const content = m.content.trim();
    if (!content) continue;
    if (!out.length && m.role !== "user") continue;
    const prev = out[out.length - 1];
    if (prev && prev.role === m.role) {
      prev.content += "\n\n" + content;
    } else {
      out.push({ role: m.role, content });
    }
  }
  return out;
}

export async function runCompatAdapter(
  adapter: AgentAdapter,
  prompt: string,
  signal?: AbortSignal,
  fetchFn: CompatFetch = (url, init) => fetch(url, init),
  overrideModel?: string,
  messages?: Array<{ role: "user" | "assistant"; content: string }>,
  images?: readonly TurnImage[],
  onText?: (delta: string) => void,
): Promise<{
  text: string;
  inputTokens: number | null;
  outputTokens: number | null;
  reportedModel?: string;
  modelEvidence: { selected?: string; requested?: string; confirmed?: string; switchRejected?: boolean; reason?: string };
}> {
  if (adapter.kind === "acp" || !adapter.base_url || !adapter.model) {
    throw new AdeError(400, "仅 HTTP 兼容适配器支持直接文本请求。");
  }
  const key = adapter.api_key_env ? process.env[adapter.api_key_env] : undefined;
  if (adapter.api_key_env && !key) {
    throw new AdeError(400, `本机未设置环境变量 ${adapter.api_key_env}，请配置后重试。`);
  }
  const chosenModel = overrideModel || adapter.model;
  const chatMessages = messages && messages.length ? messages : [{ role: "user" as const, content: prompt }];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120_000);
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const protocol = adapter.kind;
  async function complete(headers: Record<string, string>, initial: unknown[]) {
    const anthropic = protocol === "anthropic_compat";
    const label = anthropic ? "Anthropic " : "OpenAI ";
    const endpoint = adapter.base_url + (anthropic ? "/messages" : "/chat/completions");
    const res = await fetchFn(endpoint, { method: "POST", headers, signal: combined,
      body: JSON.stringify({ model: chosenModel, ...(anthropic && { max_tokens: 1024 }),
        messages: initial, stream: true }),
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      throw new CompatResponseError(res.status, label, res.headers?.get?.("retry-after"));
    }
    const reply = await readCompatReply(res, protocol, combined, onText);
    return {
      ...reply,
      modelEvidence: {
        selected: chosenModel, requested: chosenModel, confirmed: reply.reportedModel,
        ...(!reply.reportedModel && { reason: label + "兼容接口响应未回报实际执行模型。" }),
      },
    };
  }
  try {
    combined.throwIfAborted();
    if (protocol === "openai_compat") {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (key) headers.authorization = "Bearer " + key;
      const openaiMessages = images?.length
        ? chatMessages.map((m, idx) =>
            idx === chatMessages.length - 1 && m.role === "user"
              ? {
                  role: "user" as const,
                  content: [
                    { type: "text", text: m.content },
                    ...images.map((img) => ({
                      type: "image_url",
                      image_url: { url: `data:${img.mime};base64,${img.base64}` },
                    })),
                  ],
                }
              : m
          )
        : chatMessages;
      return await complete(headers, openaiMessages);
    }

    const headers: Record<string, string> = {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
    };
    if (key) headers["x-api-key"] = key;
    const anthropicMsgs = normalizeAnthropicMessages(chatMessages);
    const baseAnthropic: Array<{ role: "user" | "assistant"; content: unknown }> = anthropicMsgs.length
      ? anthropicMsgs
      : [{ role: "user", content: prompt }];
    const finalAnthropic = images?.length
      ? baseAnthropic.map((m, idx) =>
          idx === baseAnthropic.length - 1 && m.role === "user" && typeof m.content === "string"
            ? {
                role: "user" as const,
                content: [
                  ...images.map((img) => ({
                    type: "image",
                    source: { type: "base64", media_type: img.mime, data: img.base64 },
                  })),
                  { type: "text", text: m.content },
                ],
              }
            : m
        )
      : baseAnthropic;
    return await complete(headers, finalAnthropic);
  } catch (err) {
    if (signal?.aborted) throw new AgentFailure("已取消扩展模型请求。", "execution");
    if (controller.signal.aborted) throw new AgentFailure("扩展模型响应超时，已停止接收。", "connection");
    if (err instanceof AdeError || err instanceof AgentFailure) throw err;
    const diag = diagnoseNetworkOrTlsError(err, adapter.base_url);
    throw new AdeError(502, `${diag.summary} ${diag.guidance}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Execute a real JSON-RPC 2.0 ACP handshake + session/new + session/prompt
 * against an external ACP CLI adapter subprocess.
 */
function extractAcpConfirmedModel(payload: Record<string, unknown> | undefined): string | undefined {
  if (!payload) return undefined;
  const direct = typeof payload.model === "string" && payload.model.trim()
    ? payload.model.trim()
    : typeof payload.currentModelId === "string" && payload.currentModelId.trim()
      ? payload.currentModelId.trim()
      : undefined;
  if (direct) return direct;
  const models = object(payload.models ?? {});
  if (typeof models.currentModelId === "string" && models.currentModelId.trim()) {
    return models.currentModelId.trim();
  }
  const configs = Array.isArray(payload.configOptions) ? payload.configOptions.map(object) : [];
  const modelCfg = configs.find(c => c.category === "model" || c.id === "model");
  if (modelCfg && typeof modelCfg.currentValue === "string" && modelCfg.currentValue.trim()) {
    return modelCfg.currentValue.trim();
  }
  return undefined;
}

const ACP_PASSTHROUGH_ENV_RE = new RegExp(
  "^(?:" +
    "PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|USERPROFILE|HOME|HOMEDRIVE|HOMEPATH|LOCALAPPDATA|APPDATA|TEMP|TMP|TMPDIR|LANG|LC_ALL|NODE_PATH|ELECTRON_RUN_AS_NODE|" +
    "HTTPS?_PROXY|ALL_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE|" +
    "XDG_CONFIG_HOME|XDG_DATA_HOME|XDG_CACHE_HOME|XDG_STATE_HOME|UV_CACHE_DIR|NPM_CONFIG_CACHE|PYTHONIOENCODING|PYTHONUTF8|" +
    "OPENAI_API_KEY|OPENAI_BASE_URL|OPENAI_ORG_ID|ANTHROPIC_API_KEY|ANTHROPIC_BASE_URL|ANTHROPIC_AUTH_TOKEN|" +
    "GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_CLOUD_PROJECT|GOOGLE_CLOUD_LOCATION|DEEPSEEK_API_KEY|OPENROUTER_API_KEY|" +
    "DASHSCOPE_API_KEY|MOONSHOT_API_KEY|ZHIPUAI_API_KEY|MISTRAL_API_KEY|GROQ_API_KEY|XAI_API_KEY|OLLAMA_HOST|" +
    "AZURE_OPENAI_API_KEY|AZURE_OPENAI_ENDPOINT|AZURE_OPENAI_API_VERSION|AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|AWS_REGION|AWS_DEFAULT_REGION|AWS_PROFILE" +
  ")$",
  "i"
);

function buildAcpBaseEnv(resolvedFile: string, extraEnv?: Record<string, string>): Record<string, string> {
  const baseEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string" && ACP_PASSTHROUGH_ENV_RE.test(k)) {
      baseEnv[k] = v;
    }
  }
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (ENV_RE.test(k) && !BLOCKED_EXTRA_ENV.test(k)) baseEnv[k] = v;
    }
  }
  if (process.versions.electron && resolvedFile === process.execPath) {
    baseEnv.ELECTRON_RUN_AS_NODE = "1";
  }
  return baseEnv;
}

/**
 * Shared JSON-RPC 2.0 stdio transport used by BOTH real ACP conversation turns
 * (`runAcpAdapter`) and standalone handshake probes (`probeAcpHandshake`).
 * Guarantees identical command resolution, framing, and frame decoding (`object(value)`).
 */
const PLAN_READ_KINDS = new Set(["read", "search", "list"]);
const DEFAULT_PERMISSION_TIMEOUT_MS = 120_000;

export function extractAcpPermissionPrompt(toolCall?: Record<string, unknown>): { kind: string; title: string } | null {
  if (!toolCall || typeof toolCall !== "object" || Array.isArray(toolCall)) return null;
  const rawKind = typeof toolCall.kind === "string" ? toolCall.kind.trim().toLowerCase() : "";
  const kind = rawKind && /^[a-z0-9_.-]{1,32}$/.test(rawKind) ? rawKind : "other";
  const title = typeof toolCall.title === "string" ? toolCall.title.trim() : "";
  if (!title) return null;
  return { kind, title };
}

function findUniquePermissionOption(
  choices: readonly Record<string, unknown>[],
  kind: "allow_once" | "reject_once"
): { optionId: string } | undefined {
  for (const opt of choices) {
    if (opt.kind !== kind || typeof opt.optionId !== "string") continue;
    const optionId = opt.optionId.trim();
    if (!optionId) continue;
    const matches = choices.filter((c) => typeof c.optionId === "string" && c.optionId.trim() === optionId).length;
    if (matches === 1) return { optionId: opt.optionId };
  }
  return undefined;
}

export function resolveAcpPermissionOutcome(
  decision: AdapterPermissionDecision,
  choices: readonly Record<string, unknown>[]
): { outcome: "selected"; optionId: string } | { outcome: "cancelled" } {
  if (decision === "allow_once") {
    const once = findUniquePermissionOption(choices, "allow_once");
    return once ? { outcome: "selected", optionId: once.optionId } : { outcome: "cancelled" };
  }
  if (decision === "reject_once") {
    const reject = findUniquePermissionOption(choices, "reject_once");
    return reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" };
  }
  return { outcome: "cancelled" };
}

function openAcpClient(opts: {
  temporaryDirectory?: string;
  command: string;
  args: string[];
  cwd: string;
  signal: AbortSignal;
  label: string;
  extraEnv?: Record<string, string>;
  onServerRequest?: (activeMethod: string, msg: Record<string, unknown>, send: (payload: Record<string, unknown>) => void) => Promise<void> | void;
  onNotification?: (method: string, msg: Record<string, unknown>) => void;
  streamOptions?: FrameOptions;
}) {
  const resolved = resolveAcpCommand(opts.command, opts.args);
  const baseEnv = buildAcpBaseEnv(resolved.file, opts.extraEnv);
  if (opts.temporaryDirectory) isolateEnvironment(baseEnv, opts.temporaryDirectory);
  let cli: ReturnType<typeof launch>;
  try {
    cli = launch(resolved, opts.cwd, baseEnv, opts.signal, false, { tolerateNonJson: true, ...opts.streamOptions });
  } catch (error) {
    opts.signal.throwIfAborted();
    if (isProcessResourceError(error)) throw new AgentFailure("本机资源不足，未能启动 ACP 适配器。", "resource", undefined, true);
    throw error;
  }
  let sequence = 0;

  const send = (payload: Record<string, unknown>) => {
    cli.input.write(JSON.stringify({ jsonrpc: "2.0", ...payload }) + "\n");
  };

  async function request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    opts.signal.throwIfAborted();
    const id = ++sequence;
    send({ id, method, params });
    try {
      while (true) {
        const { done, value } = await cli.output.next();
        opts.signal.throwIfAborted();
        if (done) {
          await cli.dispose();
          const startup = await cli.startupFailure();
          opts.signal.throwIfAborted();
          if (cli.resourceExhausted()) throw new AgentFailure("ACP 适配器因内存不足退出，请先核对已有改动。", "resource");
          if (startup === "RESOURCE") throw new AgentFailure("本机资源不足，未能启动 ACP 适配器。", "resource", undefined, true);
          if (startup === "ENOENT") {
            throw new AgentFailure(`无法启动 ACP 适配器「${opts.label}」：未找到可执行程序「${opts.command}」，请确认已安装并加入 PATH。`, "execution");
          }
          if (startup === "EACCES") {
            throw new AgentFailure(`无法启动 ACP 适配器「${opts.label}」：系统拒绝执行「${opts.command}」，请检查可执行权限或安全策略。`, "execution");
          }
          if (startup === "BAD_EXE") {
            throw new AgentFailure(`无法启动 ACP 适配器「${opts.label}」：「${opts.command}」不是可直接运行的可执行文件（Windows 请指向 .exe 或标准 npm CLI）。`, "execution");
          }
          if (startup === "JOB_OBJECT") {
            throw new AgentFailure(`无法启动 ACP 适配器「${opts.label}」：Windows 进程作业容器（Job Object）初始化受限。`, "execution");
          }
          if (startup === "SPAWN_FAILED") {
            throw new AgentFailure(`无法启动 ACP 适配器「${opts.label}」：创建子进程失败，请核对命令与工作目录。`, "execution");
          }
          throw new AgentFailure(`ACP 适配器「${opts.label}」在 ${method} 阶段意外退出。`, "execution");
        }
        const m = object(value);
        if (typeof m.method === "string" && m.id !== undefined) {
          if (opts.onServerRequest) {
            await opts.onServerRequest(method, m, send);
          } else {
            send({ id: m.id, error: { code: -32601, message: "Client tools unavailable" } });
          }
        } else if (m.id === id) {
          if (m.error) {
            const msg = typeof object(m.error).message === "string" ? String(object(m.error).message) : "ACP 请求被拒绝。";
            throw new AgentFailure(`ACP 适配器「${opts.label}」错误：${clean(msg).slice(0, 200)}`, "execution");
          }
          return object(m.result);
        } else if (typeof m.method === "string") {
          opts.onNotification?.(method, m);
        }
      }
    } catch (err) {
      opts.signal.throwIfAborted();
      const streamFailure = cliStreamFailure(err, `ACP 适配器「${opts.label}」`);
      if (streamFailure) throw streamFailure;
      throw err;
    }
  }

  return {
    send,
    request,
    dispose: () => cli.dispose(),
  };
}

export async function runAcpAdapter(
  adapter: AgentAdapter,
  input: {
    temporaryDirectory?: string;
    prompt: string;
    messages?: Turn["messages"];
    cwd: string;
    threadId?: string | null;
    model?: string;
    images?: readonly TurnImage[];
    allowedMcpServers?: readonly AllowedMcpServer[];
    signal: AbortSignal;
    onEvent?: Turn["onEvent"];
    onModel?: Turn["onModel"];
    onModelEvidence?: Turn["onModelEvidence"];
    onCollabRequest?: Turn["onCollabRequest"];
    onCollabPushReady?: Turn["onCollabPushReady"];
    onPermissionRequest?: AdapterPermissionHandler;
    permissionTimeoutMs?: number;
    streamOptions?: FrameOptions;
  }
): Promise<{
  text: string;
  threadId: string;
  inputTokens: number | null;
  outputTokens: number | null;
  modelEvidence?: {
    selected?: string;
    requested?: string;
    confirmed?: string;
    switchRejected?: boolean;
    reason?: string;
  };
}> {
  if (adapter.kind !== "acp" || !adapter.command) {
    throw new AdeError(400, "仅 ACP 适配器支持 ACP 协议执行。");
  }
  let threadId = input.threadId || "";
  let text = "";
  const client = openAcpClient({
    command: adapter.command,
    args: adapter.args ?? ["acp"],
    cwd: input.cwd,
    temporaryDirectory: input.temporaryDirectory,
    signal: input.signal,
    label: adapter.name,
    extraEnv: adapter.env,
    streamOptions: input.streamOptions,
    onServerRequest: async (activeMethod, m, send) => {
      // Strictly match one-shot permission grants and cancel when missing/timed out/out-of-scope.
      if (m.method === "session/request_permission") {
        const paramsObj = object(m.params);
        const choices = Array.isArray(paramsObj.options) ? (paramsObj.options as unknown[]).map(object) : [];
        const toolCall = paramsObj.toolCall && typeof paramsObj.toolCall === "object" && !Array.isArray(paramsObj.toolCall)
          ? object(paramsObj.toolCall)
          : undefined;
        const inScope = activeMethod === "session/prompt" && Boolean(threadId) && paramsObj.sessionId === threadId;
        const once = findUniquePermissionOption(choices, "allow_once");
        let decision: AdapterPermissionDecision = "reject_once";
        let timedOut = false;
        let missingOnce = false;
        const promptInfo = extractAcpPermissionPrompt(toolCall);
        const allowReadTool = Boolean(promptInfo && PLAN_READ_KINDS.has(promptInfo.kind));
        if (!inScope) {
          decision = "cancel";
        } else if (input.onPermissionRequest && (adapter.capabilities.includes("write") || allowReadTool)) {
          if (!once) {
            decision = "cancel";
            missingOnce = true;
          } else {
            const timeoutMs = typeof input.permissionTimeoutMs === "number" && Number.isFinite(input.permissionTimeoutMs) && input.permissionTimeoutMs > 0
              ? input.permissionTimeoutMs
              : DEFAULT_PERMISSION_TIMEOUT_MS;
            const timeoutCtrl = new AbortController();
            const permSignal = AbortSignal.any([input.signal, timeoutCtrl.signal]);
            const timer = setTimeout(() => timeoutCtrl.abort(), timeoutMs);
            let onAbort: (() => void) | undefined;
            try {
              const rawDecision = await new Promise<unknown>((resolveDec, rejectDec) => {
                onAbort = () => resolveDec("cancel");
                if (permSignal.aborted) {
                  resolveDec("cancel");
                  return;
                }
                permSignal.addEventListener("abort", onAbort, { once: true });
                Promise.resolve()
                  .then(() => input.onPermissionRequest!({ toolCall, options: choices, signal: permSignal }))
                  .then(resolveDec, rejectDec);
              });
              if (input.signal.aborted) {
                input.signal.throwIfAborted();
              }
              if (timeoutCtrl.signal.aborted) {
                decision = "cancel";
                timedOut = true;
              } else if (rawDecision === "allow_once" || rawDecision === "reject_once" || rawDecision === "cancel") {
                decision = rawDecision;
              } else {
                decision = "cancel";
              }
            } catch (err) {
              if (input.signal.aborted) throw err;
              if (timeoutCtrl.signal.aborted) {
                decision = "cancel";
                timedOut = true;
              } else {
                decision = "reject_once";
              }
            } finally {
              clearTimeout(timer);
              if (onAbort) permSignal.removeEventListener("abort", onAbort);
            }
          }
        }
        const outcome = resolveAcpPermissionOutcome(decision, choices);
        const approved = decision === "allow_once" && outcome.outcome === "selected";
        input.onEvent?.({
          kind: "activity",
          text: approved
            ? `已确认外部 ACP 单次写入/工具请求（${adapter.name}）`
            : missingOnce
              ? `已取消外部 ACP 权限请求（${adapter.name}：未提供单次授权选项）`
              : timedOut
                ? `已取消外部 ACP 权限请求（${adapter.name}：等待授权超时）`
                : decision === "cancel" || !inScope
                  ? `已取消外部 ACP 权限请求（${adapter.name}）`
                  : `已拒绝外部 ACP 权限请求（${adapter.name}）`,
        });
        send({
          id: m.id,
          result: { outcome },
        });
      } else if (m.method === "ade/collab" && input.onCollabRequest) {
        try {
          const collabRes = await input.onCollabRequest(object(m.params ?? {}));
          send({ id: m.id, result: collabRes });
        } catch (err) {
          const msg = err instanceof Error ? err.message : "协作请求被主机拒绝。";
          send({ id: m.id, error: { code: -32000, message: msg } });
        }
      } else {
        send({ id: m.id, error: { code: -32601, message: "Client tools unavailable" } });
      }
    },
    onNotification: (activeMethod, m) => {
      if (activeMethod === "session/prompt" && m.method === "session/update") {
        const paramsObj = object(m.params);
        if (paramsObj.sessionId && threadId && paramsObj.sessionId !== threadId) return;
        const update = object(paramsObj.update);
        if (update.sessionUpdate === "agent_message_chunk") {
          const content = object(update.content);
          if (content.type === "text" && typeof content.text === "string") {
            if (text.length + content.text.length > MAX_REPLY_CHARS) {
              throw replyLimitFailure(`ACP 适配器「${adapter.name}」`);
            }
            text += content.text;
            input.onEvent?.({ kind: "text", text: content.text });
          }
        }
      }
    },
  });
  const { send, request } = client;

  try {
    const init = await request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "my-mate-ade", version: APP_VERSION },
    });
    const acpMcp = acpMcpServers(input.allowedMcpServers, init.agentCapabilities);
    let session: Record<string, unknown>;
    const canLoad = object(init.agentCapabilities ?? {}).loadSession === true;
    if (threadId && canLoad) {
      session = await request("session/load", { cwd: input.cwd, sessionId: threadId, mcpServers: acpMcp });
      input.onEvent?.({ kind: "thread", text: threadId });
    } else {
      session = await request("session/new", { cwd: input.cwd, mcpServers: acpMcp });
      const sid = session.sessionId;
      if (typeof sid !== "string" || !ACP_ID_RE.test(sid)) {
        throw new AgentFailure(`ACP 适配器「${adapter.name}」未返回有效 sessionId。`, "execution");
      }
      threadId = sid;
      input.onEvent?.({ kind: "thread", text: threadId, ...(!canLoad && {transientThread:true}) });
    }

    // Separate Selected / Requested / Confirmed model identity (P1-1):
    // NEVER copy selectedModel into onModel()/confirmed without server confirmation,
    // and NEVER retain a stale pre-switch model as confirmed after a silent empty switch ack!
    const selectedModel = input.model || adapter.model || undefined;
    const initialConfirmed = extractAcpConfirmedModel(session);
    let confirmedModel: string | undefined = initialConfirmed;
    let requestedModel: string | undefined;
    let switchRejected = false;
    let modelReason: string | undefined;

    if (selectedModel && initialConfirmed !== selectedModel) {
      requestedModel = selectedModel;
      const configs = Array.isArray(session.configOptions) ? session.configOptions.map(object) : [];
      const modelCfg = configs.find(c => c.category === "model" || c.id === "model");
      try {
        const switchRes = modelCfg && typeof modelCfg.id === "string"
          ? await request("session/set_config_option", { sessionId: threadId, configId: modelCfg.id, value: selectedModel })
          : await request("session/set_model", { sessionId: threadId, modelId: selectedModel });
        const afterSwitch = extractAcpConfirmedModel(switchRes);
        if (afterSwitch) {
          confirmedModel = afterSwitch;
          if (confirmedModel !== selectedModel) {
            modelReason = `服务端未切换到所选模型「${selectedModel}」，当前确认模型为「${confirmedModel}」。`;
          }
        } else {
          // Silent empty ack: clear stale pre-switch model so we NEVER misreport engine-default as confirmed!
          confirmedModel = undefined;
          modelReason = initialConfirmed
            ? `服务端接受了模型切换请求但返回空确认，已清除切换前的旧状态（原为「${initialConfirmed}」），当前执行模型未确认。`
            : "服务端接受了切换请求但未回报确认模型标识（未确认）。";
        }
      } catch (err) {
        switchRejected = true;
        confirmedModel = initialConfirmed;
        modelReason = err instanceof Error ? clean(err.message).slice(0, 180) : "ACP 服务端拒绝或不支持切换模型。";
      }
    } else if (!confirmedModel) {
      modelReason = "ACP 服务端未回报当前执行模型（未确认）。";
    }

    input.onCollabPushReady?.((msg) => {
      if (!input.signal.aborted) send({ method: "ade/collab_message", params: msg });
    });

    // A previously resumable adapter can lose session/load after an upgrade.
    // Use only the bounded, project-scoped text history already supplied by
    // the host. Later turns use the normal structured handoff.
    const prior = !canLoad && input.threadId && input.messages?.slice(0,-1);
    const prompt = prior && prior.length
      ? "原 Agent 不支持加载历史会话。以下仅为此前的对话记录，请依据本轮请求继续。\n" +
        JSON.stringify(prior).slice(-16000) + "\n本轮请求\n" + input.prompt
      : input.prompt;
    const promptBlocks: Array<Record<string, unknown>> = [{ type: "text", text: prompt }];
    if (input.images?.length) {
      for (const img of input.images) {
        promptBlocks.push({ type: "image", data: img.base64, mimeType: img.mime });
      }
    }
    const promptRes = await request("session/prompt", {
      sessionId: threadId,
      prompt: promptBlocks,
    });
    const promptConfirmed = extractAcpConfirmedModel(promptRes);
    if (promptConfirmed) confirmedModel = promptConfirmed;

    const modelEvidence = {
      ...(selectedModel ? { selected: selectedModel } : {}),
      ...(requestedModel ? { requested: requestedModel } : {}),
      ...(confirmedModel ? { confirmed: confirmedModel } : {}),
      ...(switchRejected ? { switchRejected: true } : {}),
      ...(modelReason ? { reason: modelReason } : {}),
    };
    input.onModelEvidence?.(modelEvidence);
    // Only invoke onModel when the server genuinely confirmed a model ID!
    if (confirmedModel && !/^(?:sk-|gh[pousr]_|github_pat_|AIza)/i.test(confirmedModel)) {
      input.onModel?.(confirmedModel);
    }

    if (!text.trim() && typeof promptRes.text === "string") {
      text = promptRes.text;
      input.onEvent?.({ kind: "text", text });
    }
    if (!text.trim()) {
      throw new AgentFailure(`ACP 适配器「${adapter.name}」未返回有效回复文本。`, "execution");
    }
    const usage = object(promptRes.usage ?? {});
    const inputTokens = typeof usage.inputTokens === "number" ? usage.inputTokens : null;
    const outputTokens = typeof usage.outputTokens === "number" ? usage.outputTokens : null;
    return { text: text.trim(), threadId, inputTokens, outputTokens, modelEvidence };
  } finally {
    await client.dispose();
  }
}

export function computeStaticMatrix(
  kind: AdapterKind,
  capabilities: AdapterCapability[],
  installDetected: boolean,
  verified?: Partial<AdapterCapabilityMatrix>
): AdapterCapabilityMatrix {
  const isAcp = kind === "acp";
  const canPlan = capabilities.includes("plan");
  const canInspect = capabilities.includes("inspect");
  const canWrite = isAcp && capabilities.includes("write");
  const limitations: string[] = [];
  if (!isAcp) {
    limitations.push("HTTP 兼容适配器仅支持对话、规划与只读复核，不能直接改写项目文件或运行隔离工作树。");
  } else {
    if (!canWrite) limitations.push("当前配置未开启写入能力（仅规划/审查）。");
    limitations.push("文件与网络边界由目标 CLI 自身权限机制约束（不支持 Full access 提权）。");
  }
  if (!installDetected) {
    if (isAcp && verified?.runner_available && verified?.runner_command) {
      limitations.push(`本机未预装独立 CLI，但可通过 ${verified.runner_command} 按需拉取运行（首次握手需下载包，耗时较长）。`);
    } else {
      limitations.push(isAcp ? "本机 PATH 未检测到可执行文件，需先安装并登录。" : "未检测到对应 API Key 环境变量或本机服务。");
    }
  } else if (!verified?.protocol_verified) {
    limitations.push("尚未完成真实协议握手验证，建议点击「深度探测」确认兼容性。");
  }
  const readiness = computeReadinessStage({
    install_detected: installDetected,
    runner_available: verified?.runner_available,
    managed_installed: verified?.managed_installed,
    protocol_verified: verified?.protocol_verified,
    task_verified: verified?.task_verified,
  });
  return {
    readiness_stage: readiness.stage,
    readiness_label: readiness.label,
    install_detected: installDetected,
    ...(verified?.runner_available !== undefined ? { runner_available: Boolean(verified.runner_available) } : {}),
    ...(verified?.runner_command ? { runner_command: verified.runner_command } : {}),
    ...(verified?.managed_installed ? { managed_installed: true } : {}),
    protocol_verified: Boolean(verified?.protocol_verified),
    task_verified: Boolean(verified?.task_verified),
    can_plan: canPlan,
    can_inspect: canInspect,
    can_write: canWrite,
    can_resume_session: verified?.can_resume_session ?? false,
    can_switch_model: verified?.can_switch_model ?? !isAcp,
    can_isolated_write: canWrite,
    limitations: verified?.limitations ? [...verified.limitations] : limitations,
  };
}

export async function probeAcpHandshake(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs = 5000,
  extraEnv?: Record<string, string>
): Promise<{
  ok: boolean;
  agentName?: string;
  version?: string;
  loadSession: boolean;
  switchModel: boolean;
  latencyMs: number;
  error?: string;
  restricted?: boolean;
}> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const client = openAcpClient({
    command,
    args,
    cwd,
    signal: controller.signal,
    label: command,
    extraEnv,
  });
  try {
    const res = await client.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "my-mate-ade", version: APP_VERSION },
    });
    const info = res.agentInfo && typeof res.agentInfo === "object" && !Array.isArray(res.agentInfo)
      ? object(res.agentInfo)
      : {};
    const caps = res.agentCapabilities && typeof res.agentCapabilities === "object" && !Array.isArray(res.agentCapabilities)
      ? object(res.agentCapabilities)
      : {};
    return {
      ok: true,
      agentName: typeof info.name === "string" ? info.name : undefined,
      version: typeof info.version === "string" ? info.version : undefined,
      loadSession: caps.loadSession === true,
      switchModel: Boolean(caps.setModel || caps.configOptions),
      latencyMs: Date.now() - started,
    };
  } catch (err) {
    if (controller.signal.aborted) {
      return {
        ok: false,
        loadSession: false,
        switchModel: false,
        latencyMs: Date.now() - started,
        error: "ACP initialize 握手超时",
      };
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    const deniedCode = permissionDeniedCode(err);
    const restricted = Boolean(deniedCode || /系统拒绝执行|Job Object|\b(?:EPERM|EACCES|ERR_ACCESS_DENIED)\b/i.test(errMsg));
    return {
      ok: false,
      loadSession: false,
      switchModel: false,
      latencyMs: Date.now() - started,
      error: errMsg,
      ...(restricted ? { restricted: true } : {}),
    };
  } finally {
    clearTimeout(timer);
    await client.dispose().catch(() => {});
  }
}

// The built-in OpenCode preset wins over registry aliases. Only supplement
// it with official release metadata, never registry arguments or environment.
function openCodeWindowsRelease(value: unknown, source: string, platform: string) {
  if (source !== DEFAULT_ACP_REGISTRY_URL || platform !== "windows-x86_64" ||
      !value || typeof value !== "object" || Array.isArray(value)) return;
  const {archive, sha256, version, cmd} = object(value);
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version) ||
      archive !== "https://github.com/anomalyco/opencode/releases/download/v" + version + "/opencode-windows-x64.zip" ||
      cmd !== "./opencode.exe" || typeof sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(sha256)) return;
  return {version, archive, sha256:sha256.toLowerCase(), cmd};
}

// The official 2.6.6 executable is 261 MiB. Stream just the verified single
// executable to disk, leaving the generic ZIP limits and all path checks intact.
async function extractOpenCode(buf:Buffer, destDir:string) {
  const entries = [...zipEntries(buf,destDir)];
  const limit = 320 * 1024 * 1024;
  if (entries.length !== 1 || entries[0].rawName !== "opencode.exe" || entries[0].method !== 8 ||
      !entries[0].uncompressedSize || entries[0].uncompressedSize > limit)
    throw new AdeError(400,"OpenCode 归档结构或大小与预期不符。");
  const {slice, targetPath, uncompressedSize} = entries[0];
  let written = 0;
  await pipeline([slice], createInflateRaw(), async function* (chunks) {
    for await (const chunk of chunks) {
      written += chunk.length;
      if (written > uncompressedSize) throw new AdeError(400,"OpenCode 解压超过声明大小。");
      yield chunk;
    }
  }, createWriteStream(targetPath,{flags:"wx",mode:0o700}));
  if (written !== uncompressedSize) throw new AdeError(400,"OpenCode 解压长度不一致。");
}

let cachedTarXzProbe: TarXzProbeResult | undefined;

export function probeTarXzSupport(opts?: {
  execFn?: typeof execFileSync;
  hasCommand?: (name: string) => boolean;
  bypassCache?: boolean;
}): TarXzProbeResult {
  const custom = Boolean(opts?.execFn || opts?.hasCommand || opts?.bypassCache);
  if (!custom && cachedTarXzProbe !== undefined) return { ...cachedTarXzProbe };
  const hasCmd = opts?.hasCommand ?? commandInPath;
  const execFn = opts?.execFn ?? execFileSync;
  let result: TarXzProbeResult;
  if (!hasCmd("tar")) {
    result = { supported: false, status: "unsupported", reason: "tar_not_found" };
  } else {
    try {
      const out = String(execFn("tar", ["--version"], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "pipe"] }));
      if (/liblzma|bsdtar/i.test(out)) {
        result = { supported: true, status: "supported" };
      } else if (hasCmd("xz")) {
        result = { supported: true, status: "supported" };
      } else {
        result = { supported: false, status: "unsupported", reason: "xz_not_found" };
      }
    } catch (err) {
      const denied = permissionDeniedCode(err);
      if (denied) {
        result = { supported: null, status: "probe_restricted", reason: denied };
      } else if (hasCmd("xz")) {
        result = { supported: true, status: "supported" };
      } else {
        result = { supported: false, status: "unsupported", reason: "probe_failed" };
      }
    }
  }
  if (!custom) cachedTarXzProbe = result;
  return { ...result };
}

export function supportsTarXz(): boolean {
  return probeTarXzSupport().supported === true;
}

export function isAutoInstallFormatSupported(
  fmt: ArchiveFormat | undefined,
  caps: { hasTar: boolean; hasTarXz: boolean } = { hasTar: commandInPath("tar"), hasTarXz: supportsTarXz() }
): boolean {
  if (fmt === "zip" || fmt === "raw") return true;
  if (fmt === "tar.gz") return caps.hasTar;
  if (fmt === "tar.xz") return caps.hasTarXz;
  return false;
}

class CompatResponseError extends AdeError {
  readonly retryAfterMs?: number;
  constructor(readonly httpStatus: number, label = "", retry?:string|null) {
    super(502, label + "兼容接口返回错误 HTTP " + httpStatus);
    if (retry && httpStatus===429) {
      const ms = /^\d+$/.test(retry) ? Number(retry)*1000 : Date.parse(retry)-Date.now();
      if (Number.isFinite(ms) && ms>0) this.retryAfterMs=Math.min(ms,86_400_000);
    }
  }
}

export class AdapterStore {
  private readonly file: string;
  private readonly verificationsFile: string;
  private readonly registryCacheFile: string;
  private adapters: AgentAdapter[] = [];
  private verifications = new Map<string, AdapterVerification>();
  private registryPresets: PresetTemplate[] = [];
  private openCodeRelease?: ReturnType<typeof openCodeWindowsRelease>;
  private lastSyncReport?: RegistrySyncReport;

  constructor(
    private readonly dir: string,
    private readonly fetchFn?: CompatFetch
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = join(dir, "adapters.json");
    this.verificationsFile = join(dir, "adapter-verifications.json");
    this.registryCacheFile = join(dir, "acp-registry-cache.json");
    this.load();
  }

  private load() {
    try {
      const info = lstatSync(this.file, { throwIfNoEntry: false });
      if (info && info.isFile() && info.nlink === 1 && info.size <= 256 * 1024) {
        const raw = JSON.parse(readFileSync(this.file, "utf8"));
        if (Array.isArray(raw)) {
          for (const item of raw) {
            try { this.adapters.push(validateAdapter(item)); } catch { /* skip */ }
          }
        }
      }
    } catch { /* start empty */ }
    try {
      const info = lstatSync(this.verificationsFile, { throwIfNoEntry: false });
      if (info && info.isFile() && info.nlink === 1 && info.size <= 256 * 1024) {
        const raw = JSON.parse(readFileSync(this.verificationsFile, "utf8"));
        if (Array.isArray(raw)) {
          for (const item of raw) {
            if (item && typeof item.adapter_id === "string" && item.matrix) {
              this.verifications.set(item.adapter_id, item as AdapterVerification);
            }
          }
        }
      }
    } catch { /* ignore */ }
    try {
      const info = lstatSync(this.registryCacheFile, { throwIfNoEntry: false });
      if (info && info.isFile() && info.nlink === 1 && info.size <= 1024 * 1024) {
        const raw = JSON.parse(readFileSync(this.registryCacheFile, "utf8"));
        this.openCodeRelease = openCodeWindowsRelease(raw?.openCodeRelease, raw?.source_url, getAcpPlatformKey());
        if (Array.isArray(raw?.presets)) {
          this.registryPresets = this.parseRegistryAgents(raw.presets).presets;
        }
        if (raw?.report && typeof raw.report === "object" && Array.isArray(raw.report.entries)) {
          this.lastSyncReport = raw.report as RegistrySyncReport;
        }
      }
    } catch { /* ignore */ }
  }

  private save() {
    const tmp = this.file + ".tmp";
    writeFileSync(tmp, JSON.stringify(this.adapters, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  private saveVerifications() {
    const tmp = this.verificationsFile + ".tmp";
    writeFileSync(tmp, JSON.stringify([...this.verifications.values()], null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, this.verificationsFile);
  }

  private parseRegistryAgents(
    rawList: unknown[],
    platformCandidates: readonly string[] = getAcpPlatformCandidates()
  ): {
    presets: PresetTemplate[];
    entries: RegistrySyncEntry[];
    duplicate_count: number;
    incompatible_count: number;
    skipped_count: number;
  } {
    const trimStr = (v: unknown, max: number) => (typeof v === "string" ? clean(v).trim().slice(0, max) : "");
    const sanitizeArgs = (rawArgs: unknown): string[] =>
      Array.isArray(rawArgs)
        ? rawArgs.map((a) => trimStr(a, 128)).filter((a) => a && !/[|&;<>`$\r\n\0]/.test(a)).slice(0, 16)
        : [];
    const safeUrl = (v: unknown): string | undefined => {
      const s = trimStr(v, 300);
      if (!s) return undefined;
      try {
        const u = new URL(s);
        return u.protocol === "https:" ? u.toString() : undefined;
      } catch {
        return undefined;
      }
    };
    const inferBinFromNpmPkg = (pkg: string): string | undefined => {
      const withoutScope = pkg.startsWith("@") ? pkg.slice(pkg.indexOf("/") + 1) : pkg;
      const base = withoutScope.split("@")[0].trim();
      return SAFE_BIN_RE.test(base) ? base : undefined;
    };
    const inferBinFromPyPkg = (pkg: string): string | undefined => {
      const base = pkg.split(/(?:==|>=|<=|~=|[!<>]=?|@)/)[0].trim();
      return SAFE_BIN_RE.test(base) ? base : undefined;
    };

    const nativeIds = new Set(["codex", "claude", "gemini", "antigravity", "host"]);
    const builtinIds = new Set(ADAPTER_PRESETS.map((p) => p.id.toLowerCase()));
    const seen = new Set<string>();
    const presets: PresetTemplate[] = [];
    const entries: RegistrySyncEntry[] = [];
    let duplicate_count = 0;
    let incompatible_count = 0;
    let skipped_count = 0;
    const primaryPlatform = platformCandidates[0] || getAcpPlatformKey();

    for (const item of rawList) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        skipped_count++;
        entries.push({
          id: "unknown",
          name: "未知条目",
          status: "skipped",
          distribution: "none",
          reason: "目录项不是有效的 JSON 对象。",
        });
        continue;
      }
      const r = item as Record<string, unknown>;
      const id = trimStr(r.id, 48).toLowerCase();
      const name = trimStr(r.name, 80) || id || "未命名 Agent";
      const version = trimStr(r.version, 48) || undefined;
      if (!id || !ID_RE.test(id)) {
        skipped_count++;
        entries.push({
          id: id || "invalid",
          name,
          ...(version ? { version } : {}),
          status: "skipped",
          distribution: "none",
          reason: "条目 ID 缺失或不符合规范。",
        });
        continue;
      }
      if (nativeIds.has(id)) {
        duplicate_count++;
        entries.push({
          id,
          name,
          ...(version ? { version } : {}),
          status: "duplicate",
          distribution: "none",
          reason: "ADE 已原生内置该 Agent，无需作为扩展重复导入。",
        });
        continue;
      }
      if (builtinIds.has(id)) {
        duplicate_count++;
        entries.push({
          id,
          name,
          ...(version ? { version } : {}),
          status: "duplicate",
          distribution: "none",
          reason: "已被 ADE 内置预设覆盖。",
        });
        continue;
      }
      if (seen.has(id)) {
        duplicate_count++;
        entries.push({
          id,
          name,
          ...(version ? { version } : {}),
          status: "duplicate",
          distribution: "none",
          reason: "远程目录中存在重复 ID。",
        });
        continue;
      }

      const description = trimStr(r.description, 200) || "来自官方 ACP 目录的兼容 Agent。";
      const repoUrl = safeUrl(r.repository) || safeUrl(r.website);
      const dist = r.distribution && typeof r.distribution === "object" && !Array.isArray(r.distribution)
        ? (r.distribution as Record<string, unknown>)
        : undefined;

      let resolvedPreset: PresetTemplate | undefined;
      let syncEntry: RegistrySyncEntry | undefined;

      // 1. Official ACP Registry `distribution.npx`
      if (dist?.npx && typeof dist.npx === "object" && !Array.isArray(dist.npx)) {
        const npx = dist.npx as Record<string, unknown>;
        const pkg = trimStr(npx.package, 160);
        if (pkg && /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+(?:@[a-z0-9._+-]+)?$/i.test(pkg)) {
          const distArgs = sanitizeArgs(npx.args);
          const env = sanitizeExtraEnv(npx.env);
          const localBin = inferBinFromNpmPkg(pkg);
          const fullArgs = ["-y", pkg, ...distArgs];
          resolvedPreset = {
            id,
            name,
            kind: "acp",
            description,
            capabilities: ["plan", "inspect", "write"],
            command: "npx",
            args: fullArgs,
            ...(env ? { env } : {}),
            ...(version ? { version } : {}),
            distribution_kind: "npx",
            probe_cmd: localBin,
            runner_cmd: "npx",
            install_hint: `npx -y ${pkg}${distArgs.length ? " " + distArgs.join(" ") : ""}`.slice(0, 200),
            login_hint: trimStr(r.login_hint ?? r.login, 120) || (repoUrl ? `说明：${repoUrl}` : undefined),
            source: "registry",
          };
          syncEntry = {
            id,
            name,
            ...(version ? { version } : {}),
            status: "imported",
            distribution: "npx",
            platform: primaryPlatform,
            reason: `兼容（官方 npx 分发：${pkg}）`,
          };
        }
      }

      // 2. Official ACP Registry `distribution.uvx`
      if (!resolvedPreset && dist?.uvx && typeof dist.uvx === "object" && !Array.isArray(dist.uvx)) {
        const uvx = dist.uvx as Record<string, unknown>;
        const pkg = trimStr(uvx.package, 160);
        if (pkg && /^[a-z0-9._-]+(?:(?:==|>=|<=|~=|[!<>]=?|@)[a-z0-9._+-]+)?$/i.test(pkg)) {
          const distArgs = sanitizeArgs(uvx.args);
          const env = sanitizeExtraEnv(uvx.env);
          const localBin = inferBinFromPyPkg(pkg);
          resolvedPreset = {
            id,
            name,
            kind: "acp",
            description,
            capabilities: ["plan", "inspect", "write"],
            command: "uvx",
            args: [pkg, ...distArgs],
            ...(env ? { env } : {}),
            ...(version ? { version } : {}),
            distribution_kind: "uvx",
            probe_cmd: localBin,
            runner_cmd: "uvx",
            install_hint: `uvx ${pkg}${distArgs.length ? " " + distArgs.join(" ") : ""}`.slice(0, 200),
            login_hint: trimStr(r.login_hint ?? r.login, 120) || (repoUrl ? `说明：${repoUrl}` : undefined),
            source: "registry",
          };
          syncEntry = {
            id,
            name,
            ...(version ? { version } : {}),
            status: "imported",
            distribution: "uvx",
            platform: primaryPlatform,
            reason: `兼容（官方 uvx 分发：${pkg}）`,
          };
        }
      }

      // 3. Official ACP Registry `distribution.binary` (platform-specific)
      if (!resolvedPreset && dist?.binary && typeof dist.binary === "object" && !Array.isArray(dist.binary)) {
        const binMap = dist.binary as Record<string, unknown>;
        const matchedPlatform = platformCandidates.find((k) => binMap[k] && typeof binMap[k] === "object" && !Array.isArray(binMap[k]));
        if (!matchedPlatform) {
          incompatible_count++;
          const supported = Object.keys(binMap).slice(0, 6).join(", ");
          entries.push({
            id,
            name,
            ...(version ? { version } : {}),
            status: "incompatible",
            distribution: "binary",
            platform: primaryPlatform,
            reason: `当前平台（${primaryPlatform}）无可用二进制分发${supported ? `（目录仅提供：${supported}）` : ""}。`,
          });
          continue;
        }
        const entry = binMap[matchedPlatform] as Record<string, unknown>;
        if (entry.sha256 !== undefined && (typeof entry.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(entry.sha256))) {
          skipped_count++;
          entries.push({id, name, status:"skipped", distribution:"binary", platform:matchedPlatform,
            reason:"分发目录中的 SHA-256 无效，已跳过此安装包。"});
          continue;
        }
        const rawBinCmd = trimStr(entry.cmd, 180);
        const binBase = rawBinCmd.replace(/^.*[\\/]/, "");
        const binStem = binBase.replace(/\.(?:exe|cmd|bat)$/i, "");
        if (!binBase || !SAFE_BIN_RE.test(binStem)) {
          skipped_count++;
          entries.push({
            id,
            name,
            ...(version ? { version } : {}),
            status: "skipped",
            distribution: "binary",
            platform: matchedPlatform,
            reason: "二进制分发项缺少有效的可执行文件名。",
          });
          continue;
        }
        const distArgs = sanitizeArgs(entry.args);
        const env = sanitizeExtraEnv(entry.env);
        const archiveUrl = safeUrl(entry.archive);
        const archiveFormat = archiveUrl ? inspectArchiveFormat(archiveUrl) : undefined;
        const canAuto = Boolean(archiveUrl && isAutoInstallFormatSupported(archiveFormat));
        const safeRelCmd = rawBinCmd.replace(/^\.[\\/]+/, "").replace(/\\/g, "/");
        resolvedPreset = {
          id,
          name,
          kind: "acp",
          description,
          capabilities: ["plan", "inspect", "write"],
          command: binBase,
          args: distArgs,
          ...(env ? { env } : {}),
          ...(version ? { version } : {}),
          distribution_kind: "binary",
          probe_cmd: binBase,
          ...(archiveUrl ? { archive_url: archiveUrl, archive_format: archiveFormat, can_auto_install: canAuto } : {}),
          ...(typeof entry.sha256 === "string" ? { archive_sha256: entry.sha256.toLowerCase() } : {}),
          ...(safeRelCmd ? { archive_cmd: safeRelCmd } : {}),
          login_hint: trimStr(r.login_hint ?? r.login, 120) || (repoUrl ? `说明：${repoUrl}` : undefined),
          source: "registry",
        };
        const fmtNote = archiveFormat && archiveFormat !== "unknown" ? `（${archiveFormat}）` : "";
        syncEntry = {
          id,
          name,
          ...(version ? { version } : {}),
          status: "imported",
          distribution: "binary",
          platform: matchedPlatform,
          reason: canAuto
            ? `兼容（提供 ${matchedPlatform} 二进制归档${fmtNote}：${binBase}，支持桌面端一键安装）`
            : archiveUrl
              ? `已收录（${matchedPlatform} 提供 ${archiveFormat || "未知"} 格式归档：${binBase}，需手动下载解压后配置）`
              : `已收录（${matchedPlatform} 命令入口：${binBase}，无自动下载链接，需手动安装）`,
        };
      }

      // 4. Legacy/cached top-level `command` format
      if (!resolvedPreset) {
        const command = trimStr(r.command, 64);
        const cmdStem = command.replace(/^.*[\\/]/, "").replace(/\.(?:exe|cmd|bat)$/i, "");
        if (command && SAFE_BIN_RE.test(cmdStem)) {
          const legacyArgs = Array.isArray(r.args) ? sanitizeArgs(r.args) : ["acp"];
          const env = sanitizeExtraEnv(r.env);
          const distKind = (r.distribution_kind === "npx" || r.distribution_kind === "uvx" || r.distribution_kind === "binary" || r.distribution_kind === "command")
            ? r.distribution_kind
            : "command";
          const cachedProbe = trimStr(r.probe_cmd, 64);
          const cachedRunner = trimStr(r.runner_cmd, 64);
          const cachedArchiveUrl = safeUrl(r.archive_url);
          if (r.archive_sha256 !== undefined && (typeof r.archive_sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(r.archive_sha256))) {
            skipped_count++;
            entries.push({id, name, status:"skipped", distribution:"binary", platform:primaryPlatform,
              reason:"缓存中的 SHA-256 无效，请重新同步目录。"});
            continue;
          }
          const cachedArchiveFormat = cachedArchiveUrl ? inspectArchiveFormat(cachedArchiveUrl) : undefined;
          const cachedCanAuto = Boolean(
            cachedArchiveUrl && isAutoInstallFormatSupported(cachedArchiveFormat)
          );
          const cachedArchiveCmd = trimStr(r.archive_cmd, 180);
          const rawInstallHint = trimStr(r.install_hint ?? r.install, 260);
          const cleanInstallHint = rawInstallHint && !/^下载\s+\S+\s+二进制包：/.test(rawInstallHint) ? rawInstallHint : undefined;
          resolvedPreset = {
            id,
            name,
            kind: "acp",
            description,
            capabilities: ["plan", "inspect", "write"],
            command,
            args: legacyArgs,
            ...(env ? { env } : {}),
            ...(version ? { version } : {}),
            distribution_kind: distKind,
            probe_cmd: cachedProbe && SAFE_BIN_RE.test(cachedProbe.replace(/\.(?:exe|cmd|bat)$/i, "")) ? cachedProbe : (distKind === "npx" || distKind === "uvx" ? undefined : command),
            ...(cachedRunner && SAFE_BIN_RE.test(cachedRunner) ? { runner_cmd: cachedRunner } : distKind === "npx" || distKind === "uvx" ? { runner_cmd: command } : {}),
            ...(cachedArchiveUrl ? { archive_url: cachedArchiveUrl, archive_format: cachedArchiveFormat, can_auto_install: cachedCanAuto } : {}),
            ...(typeof r.archive_sha256 === "string" ? { archive_sha256:r.archive_sha256.toLowerCase() } : {}),
            ...(cachedArchiveCmd ? { archive_cmd: cachedArchiveCmd } : {}),
            install_hint: cleanInstallHint,
            login_hint: trimStr(r.login_hint ?? r.login, 120) || undefined,
            source: "registry",
          };
          syncEntry = {
            id,
            name,
            ...(version ? { version } : {}),
            status: "imported",
            distribution: distKind,
            platform: primaryPlatform,
            reason: `兼容（命令入口：${command}）`,
          };
        }
      }

      if (!resolvedPreset || !syncEntry) {
        skipped_count++;
        entries.push({
          id,
          name,
          ...(version ? { version } : {}),
          status: "skipped",
          distribution: "none",
          platform: primaryPlatform,
          reason: "缺少可识别的 distribution（npx/uvx/binary）或 command 字段。",
        });
        continue;
      }

      if (presets.length >= 128) {
        skipped_count++;
        entries.push({
          id,
          name,
          ...(version ? { version } : {}),
          status: "skipped",
          distribution: syncEntry.distribution,
          platform: primaryPlatform,
          reason: "超过本地目录导入上限（128 项）。",
        });
        continue;
      }

      seen.add(id);
      presets.push(resolvedPreset);
      entries.push(syncEntry);
    }

    return { presets, entries, duplicate_count, incompatible_count, skipped_count };
  }

  private allPresetTemplates(): PresetTemplate[] {
    const release = this.openCodeRelease;
    return [
      ...ADAPTER_PRESETS.map((p) => ({ ...p, source: "builtin" as const,
        ...(release && p.id === "opencode" && {
          version:release.version, distribution_kind:"binary" as const, archive_format:"zip" as const,
          archive_url:release.archive, archive_sha256:release.sha256, archive_cmd:"opencode.exe",
        }),
      })),
      ...this.registryPresets,
    ];
  }

  async syncOfficialRegistry(
    fetchOverride?: CompatFetch,
    registryUrl?: string,
    opts?: { platform?: NodeJS.Platform; arch?: string }
  ): Promise<{
    ok: boolean;
    synced_count: number;
    duplicate_count: number;
    incompatible_count: number;
    skipped_count: number;
    total_remote: number;
    total_presets: number;
    source_url: string;
    platform: string;
    entries: RegistrySyncEntry[];
    diagnostic?: NetworkTlsDiagnostic;
    message: string;
  }> {
    const url = typeof registryUrl === "string" && registryUrl.trim()
      ? validateBaseUrl(registryUrl)
      : process.env.MY_MATE_ADE_ACP_REGISTRY_URL?.trim()
        ? validateBaseUrl(process.env.MY_MATE_ADE_ACP_REGISTRY_URL)
        : DEFAULT_ACP_REGISTRY_URL;
    const platformCandidates = getAcpPlatformCandidates(opts?.platform, opts?.arch);
    const platform = platformCandidates[0];
    const fn = fetchOverride ?? this.fetchFn ?? fetch;
    try {
      const res = await fn(url, {
        method: "GET",
        headers: { accept: "application/json", "user-agent": `my-mate-ade/${APP_VERSION}` },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) {
        return {
          ok: false,
          synced_count: 0,
          duplicate_count: 0,
          incompatible_count: 0,
          skipped_count: 0,
          total_remote: 0,
          total_presets: this.allPresetTemplates().length,
          source_url: url,
          platform,
          entries: [],
          message: `官方 ACP 目录暂不可达（HTTP ${res.status}），已保留内置与本地缓存目录。`,
        };
      }
      const data = await res.json();
      const rawAgents = Array.isArray(data)
        ? data
        : Array.isArray(data?.agents)
          ? data.agents
          : Array.isArray(data?.presets)
            ? data.presets
            : [];
      const parsed = this.parseRegistryAgents(rawAgents, platformCandidates);
      const opencode = rawAgents.find((item:unknown) => item && typeof item === "object" && "id" in item && item.id === "opencode");
      const win = opencode?.distribution?.binary?.[platform];
      this.openCodeRelease = openCodeWindowsRelease({archive:win?.archive, cmd:win?.cmd, sha256:win?.sha256,
        version:opencode?.version}, url, platform);
      this.registryPresets = parsed.presets;
      const report: RegistrySyncReport = {
        synced_at: new Date().toISOString(),
        source_url: url,
        platform,
        total_remote: rawAgents.length,
        synced_count: parsed.presets.length,
        duplicate_count: parsed.duplicate_count,
        incompatible_count: parsed.incompatible_count,
        skipped_count: parsed.skipped_count,
        entries: parsed.entries,
      };
      this.lastSyncReport = report;
      const tmp = this.registryCacheFile + ".tmp";
      writeFileSync(
        tmp,
        JSON.stringify({ synced_at: report.synced_at, source_url: url, platform, report, presets: parsed.presets,
          openCodeRelease:this.openCodeRelease }, null, 2) + "\n",
        { mode: 0o600 }
      );
      renameSync(tmp, this.registryCacheFile);
      const totalPresets = this.allPresetTemplates().length;
      const allCovered = rawAgents.length > 0 && parsed.presets.length === 0 && parsed.incompatible_count === 0 && parsed.skipped_count === 0 && parsed.duplicate_count === rawAgents.length;
      const detailParts = [
        `新增 ${parsed.presets.length}`,
        parsed.duplicate_count ? `内置已覆盖 ${parsed.duplicate_count}` : "",
        parsed.incompatible_count ? `平台不兼容 ${parsed.incompatible_count}` : "",
        parsed.skipped_count ? `跳过 ${parsed.skipped_count}` : "",
      ].filter(Boolean).join("，");
      const message = parsed.presets.length
        ? `已从官方 ACP 目录同步 ${parsed.presets.length} 项扩展 Agent（远程 ${rawAgents.length} 项：${detailParts}；目录总计 ${totalPresets} 项）。`
        : allCovered
          ? `已连通官方 ACP 目录（共 ${rawAgents.length} 项），当前内置预设已全部覆盖。`
          : rawAgents.length === 0
            ? `已连通官方 ACP 目录，但远程未返回任何 Agent 条目。`
            : `已连通官方 ACP 目录（远程 ${rawAgents.length} 项），本次新增 0 项（${detailParts}）。`;
      return {
        ok: true,
        synced_count: parsed.presets.length,
        duplicate_count: parsed.duplicate_count,
        incompatible_count: parsed.incompatible_count,
        skipped_count: parsed.skipped_count,
        total_remote: rawAgents.length,
        total_presets: totalPresets,
        source_url: url,
        platform,
        entries: parsed.entries,
        message,
      };
    } catch (err) {
      const diag = diagnoseNetworkOrTlsError(err, url);
      return {
        ok: false,
        synced_count: 0,
        duplicate_count: 0,
        incompatible_count: 0,
        skipped_count: 0,
        total_remote: 0,
        total_presets: this.allPresetTemplates().length,
        source_url: url,
        platform,
        entries: [],
        diagnostic: diag,
        message: diag.is_tls
          ? `${diag.summary} ${diag.guidance} 已继续使用本地 ${this.allPresetTemplates().length} 项目录。`
          : `${diag.summary} 已继续使用本地 ${this.allPresetTemplates().length} 项目录。`,
      };
    }
  }

  private resolveId(rawId: string): string {
    const exactIds = [
      ...this.adapters.map((a) => a.id),
      ...this.allPresetTemplates().map((p) => p.id),
    ];
    return resolveAdapterPresetId(rawId, exactIds);
  }

  private evaluateInstallability(
    tpl: PresetTemplate,
    opts: { localFound: boolean; runnerReady: boolean; managedPath?: string; hasTar: boolean; hasTarXz?: boolean; platformKey: string }
  ): {
    can_auto_install: boolean;
    install_supported: boolean;
    install_mode: InstallMode;
    archive_format?: ArchiveFormat;
    install_platform: string;
    install_explanation: string;
  } {
    const { localFound, runnerReady, managedPath, hasTar, platformKey } = opts;
    const hasTarXz = opts.hasTarXz ?? supportsTarXz();
    if (tpl.kind !== "acp") {
      if (tpl.api_key_env) {
        const hasKey = Boolean(process.env[tpl.api_key_env]);
        return {
          can_auto_install: false,
          install_supported: true,
          install_mode: "api_key_env",
          install_platform: platformKey,
          install_explanation: hasKey
            ? `HTTP API 模式（${platformKey} 通用，免安装二进制）：已检测到环境变量 ${tpl.api_key_env}，可直接启用并握手验证（仅只读对话与规划）。`
            : `HTTP API 模式（${platformKey} 通用，免安装二进制）：需先设置环境变量 ${tpl.api_key_env} 即可启动（仅只读对话与规划）。`,
        };
      }
      return {
        can_auto_install: false,
        install_supported: true,
        install_mode: "local_service",
        install_platform: platformKey,
        install_explanation: localFound
          ? `本机 HTTP 服务模式（${platformKey}）：已检测到本机命令，启动服务后即可免 Key 接入（仅只读对话与规划）。`
          : `本机 HTTP 服务模式（${platformKey}）：需先在本机安装并启动服务${tpl.install_hint ? `（${tpl.install_hint}）` : ""}，无需 API Key（仅只读对话与规划）。`,
      };
    }

    if (tpl.distribution_kind === "binary" && tpl.archive_url) {
      const fmt = tpl.archive_format || inspectArchiveFormat(tpl.archive_url);
      const formatAutoSupported = isAutoInstallFormatSupported(fmt, { hasTar, hasTarXz });
      const fmtDisplay = fmt === "raw" ? "裸单文件二进制" : `.${fmt}`;
      if (managedPath) {
        return {
          can_auto_install: formatAutoSupported,
          install_supported: true,
          install_mode: "managed_binary",
          archive_format: fmt,
          install_platform: platformKey,
          install_explanation: `已自动安装到托管目录（${platformKey} · 格式 ${fmtDisplay}），可直接深度探测或覆盖升级。`,
        };
      }
      if (formatAutoSupported) {
        return {
          can_auto_install: true,
          install_supported: true,
          install_mode: "managed_binary",
          archive_format: fmt,
          install_platform: platformKey,
          install_explanation: fmt === "raw"
            ? `支持桌面端一键下载安装（${platformKey} · 裸单文件二进制，下载后自动落盘至托管目录并赋予执行权限）。`
            : `支持桌面端一键下载安装（${platformKey} · 真实格式 .${fmt}，下载后自动安全解压至托管目录）。`,
        };
      }
      const why = fmt === "tar.gz" && !hasTar
        ? `当前系统缺少 tar 命令，无法自动解压 .tar.gz 归档`
        : fmt === "tar.xz" && !hasTarXz
          ? `当前系统缺少 tar/xz 解压支持，无法自动解压 .tar.xz 归档`
          : `归档格式为 ${fmt === "unknown" ? "未识别格式" : "." + fmt}（桌面端一键托管安装支持 .zip、.tar.gz、.tar.xz 与裸单文件二进制）`;
      return {
        can_auto_install: false,
        install_supported: true,
        install_mode: "manual_archive",
        archive_format: fmt,
        install_platform: platformKey,
        install_explanation: `不可一键自动安装（${platformKey}）：${why}。请手动下载解压后在「自定义」中指定可执行路径。`,
      };
    }

    if (tpl.distribution_kind === "npx" || tpl.distribution_kind === "uvx") {
      const runner = tpl.runner_cmd || tpl.command || tpl.distribution_kind;
      const runtimeName = runner === "npx" ? "Node.js (npx)" : "uv (uvx)";
      return {
        can_auto_install: false,
        install_supported: true,
        install_mode: tpl.distribution_kind === "npx" ? "runner_npx" : "runner_uvx",
        install_platform: platformKey,
        install_explanation: runnerReady
          ? `可通过 ${runtimeName} 按需启动（${platformKey} · ${tpl.distribution_kind} 包分发）：无需全局安装，首次握手将自动拉取包。`
          : `不可直接启动（${platformKey} · ${tpl.distribution_kind} 包分发）：本机未检测到 ${runner}，请先安装 ${runtimeName} 后即可按需启动。`,
      };
    }

    const hint = tpl.install_hint ? `，安装命令：${tpl.install_hint}` : "";
    return {
      can_auto_install: false,
      install_supported: true,
      install_mode: "manual_cli",
      install_platform: platformKey,
      install_explanation: localFound
        ? `本机 CLI 分发（${platformKey}）：已在 PATH 检测到命令「${tpl.command}」，可直接启用并深度探测。`
        : `需在终端手动安装 CLI（${platformKey}）：本机 PATH 未找到「${tpl.command}」${hint}。`,
    };
  }

  private managedDir(id: string): string {
    return join(this.dir, "adapters", "bin", id);
  }

  private backupDir(id: string): string {
    return join(this.dir, "adapters", "bin", `${id}.prev`);
  }

  private inspectManagedBackup(full: string): { validity: number; seq: number; installedAtMs: number; mtimeMs: number } | null {
    let st;
    try {
      st = lstatSync(full);
    } catch {
      return null;
    }
    if (!st.isDirectory()) return null;
    const metaPath = join(full, ".managed.json");
    const metaStat = lstatSync(metaPath, { throwIfNoEntry: false });
    if (metaStat) {
      if (!metaStat.isFile()) return null;
      try {
        const meta = JSON.parse(readFileSync(metaPath, "utf8")) as ManagedBinaryMeta;
        if (!meta || typeof meta !== "object" || Array.isArray(meta) || typeof meta.binary !== "string" || !meta.binary) {
          return null;
        }
        const rootResolved = resolve(full);
        const binFull = resolve(rootResolved, meta.binary);
        if (!binFull.startsWith(rootResolved + sep) || !lstatSync(binFull, { throwIfNoEntry: false })?.isFile()) {
          return null;
        }
        const seq = typeof meta.install_seq === "number" && Number.isFinite(meta.install_seq) && meta.install_seq > 0 ? meta.install_seq : 0;
        const parsedAt = typeof meta.installed_at === "string" ? Date.parse(meta.installed_at) : NaN;
        return { validity: 2, seq, installedAtMs: Number.isFinite(parsedAt) ? parsedAt : 0, mtimeMs: st.mtimeMs };
      } catch {
        return null;
      }
    }
    try {
      if (!readdirSync(full).length) return null;
    } catch {
      return null;
    }
    return { validity: 1, seq: 0, installedAtMs: 0, mtimeMs: st.mtimeMs };
  }

  private nextInstallSeq(id: string): number {
    const dir = this.managedDir(id);
    const parent = dirname(dir);
    let maxSeq = 0;
    const names = [id, `${id}.prev`];
    try {
      const prefix = `${id}.bak-`;
      for (const name of readdirSync(parent)) {
        if (name.startsWith(prefix)) names.push(name);
      }
    } catch { /* ignore */ }
    for (const name of names) {
      const info = this.inspectManagedBackup(join(parent, name));
      if (info && info.seq > maxSeq) maxSeq = info.seq;
    }
    return maxSeq + 1;
  }

  private recoverManagedDir(id: string): boolean {
    const dir = this.managedDir(id);
    if (lstatSync(dir, { throwIfNoEntry: false })) return false;
    const parent = dirname(dir);
    let entries: string[];
    try {
      entries = readdirSync(parent);
    } catch {
      return false;
    }
    const prevName = `${id}.prev`;
    const bakPrefix = `${id}.bak-`;
    const candidates: Array<{ name: string; full: string; isBak: number; validity: number; seq: number; installedAtMs: number; mtimeMs: number }> = [];
    for (const name of entries) {
      const isBak = name.startsWith(bakPrefix) ? 1 : name === prevName ? 0 : -1;
      if (isBak < 0) continue;
      const full = join(parent, name);
      const info = this.inspectManagedBackup(full);
      if (info) candidates.push({ name, full, isBak, ...info });
    }
    candidates.sort(
      (a, b) =>
        (b.validity - a.validity) ||
        (b.seq - a.seq) ||
        (b.installedAtMs - a.installedAtMs) ||
        (b.isBak - a.isBak) ||
        (b.mtimeMs - a.mtimeMs) ||
        b.name.localeCompare(a.name)
    );
    for (const candidate of candidates) {
      try {
        renameSync(candidate.full, dir);
        return true;
      } catch (err) {
        if (lstatSync(dir, { throwIfNoEntry: false })) return false;
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
        return false;
      }
    }
    return false;
  }

  private readManagedMeta(id: string): ManagedBinaryMeta | null {
    this.recoverManagedDir(id);
    const metaPath = join(this.managedDir(id), ".managed.json");
    if (!existsSync(metaPath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(metaPath, "utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as ManagedBinaryMeta) : null;
    } catch {
      return null;
    }
  }

  private getValidVerification(
    id: string,
    configVersion: string
  ): { verification?: AdapterVerification; stale: boolean } {
    const raw = this.verifications.get(id);
    if (!raw) return { verification: undefined, stale: false };
    if (!raw.config_version || raw.config_version !== configVersion) {
      return { verification: undefined, stale: true };
    }
    return { verification: raw, stale: false };
  }

  private findManagedBinary(id: string, preferredCmd?: string): string | undefined {
    this.recoverManagedDir(id);
    const dir = this.managedDir(id);
    if (!existsSync(dir)) return undefined;
    try {
      const metaPath = join(dir, ".managed.json");
      if (existsSync(metaPath)) {
        const meta = JSON.parse(readFileSync(metaPath, "utf8")) as { binary?: string };
        if (typeof meta.binary === "string" && meta.binary) {
          const full = resolve(dir, meta.binary);
          if (full.startsWith(resolve(dir) + sep) && lstatSync(full, { throwIfNoEntry: false })?.isFile()) {
            return full;
          }
        }
      }
    } catch { /* fall through */ }
    if (preferredCmd) {
      const cleanRel = preferredCmd.replace(/^\.[\\/]+/, "");
      const direct = resolve(dir, cleanRel);
      if (direct.startsWith(resolve(dir) + sep) && lstatSync(direct, { throwIfNoEntry: false })?.isFile()) {
        return direct;
      }
      const targetBase = basename(cleanRel).toLowerCase();
      const stack = [dir];
      while (stack.length) {
        const cur = stack.pop()!;
        for (const ent of readdirSync(cur, { withFileTypes: true })) {
          const p = join(cur, ent.name);
          if (ent.isDirectory()) stack.push(p);
          else if (ent.isFile() && ent.name.toLowerCase() === targetBase) return p;
        }
      }
    }
    return undefined;
  }

  listPresets(): AdapterPreset[] {
    const installedById = new Map(this.adapters.map(a => [a.id, a]));
    const platformKey = getAcpPlatformKey();
    const hasTar = commandInPath("tar");
    const hasTarXz = supportsTarXz();
    return this.allPresetTemplates().map((rawTpl) => {
      const { probe_cmd, runner_cmd, ...tpl } = rawTpl;
      const saved = installedById.get(tpl.id);
      const installed = Boolean(saved);
      const managedMeta = tpl.kind === "acp" ? this.readManagedMeta(tpl.id) : null;
      const cfgVersion = computeAdapterConfigVersion(saved ?? rawTpl, managedMeta);
      const verLookup = this.getValidVerification(tpl.id, cfgVersion);
      let verification = verLookup.verification;
      let verificationStale = verLookup.stale;
      if (tpl.kind === "acp") {
        const managedPath = this.findManagedBinary(tpl.id, tpl.archive_cmd || probe_cmd || tpl.command);
        const localFound = Boolean(managedPath || (probe_cmd && commandInPath(probe_cmd)));
        const runnerReady = Boolean(runner_cmd && commandInPath(runner_cmd));
        if (!localFound && !runnerReady && verification && (verification.status !== "unavailable" || verification.probe_restricted)) {
          verification = undefined;
          verificationStale = true;
        }
        const installInfo = this.evaluateInstallability(rawTpl, {
          localFound,
          runnerReady,
          managedPath,
          hasTar,
          hasTarXz,
          platformKey,
        });
        const baseMatrix = verification?.matrix
          ? {
              ...verification.matrix,
              install_detected: localFound,
              ...(runner_cmd ? { runner_available: runnerReady, runner_command: runner_cmd } : {}),
              ...(managedPath ? { managed_installed: true } : {}),
            }
          : computeStaticMatrix(tpl.kind, tpl.capabilities, localFound, {
              ...(runner_cmd ? { runner_available: runnerReady, runner_command: runner_cmd } : {}),
              ...(managedPath ? { managed_installed: true } : {}),
            });
        const readiness = computeReadinessStage(baseMatrix);
        const stateInfo = computeReadinessState({
          command_found: localFound,
          managed_installed: Boolean(managedPath),
          runner_available: runnerReady,
          protocol_verified: baseMatrix.protocol_verified,
          task_verified: baseMatrix.task_verified,
          probe_restricted: verification?.probe_restricted,
        });
        const matrix: AdapterCapabilityMatrix = {
          ...baseMatrix,
          readiness_stage: readiness.stage,
          readiness_label: readiness.label,
        };
        const label = stateInfo.state === "probe_restricted"
          ? "探测受限（当前环境限制子进程探测）"
          : readiness.stage === "task_verified"
            ? `已完成任务${verification?.version ? " v" + verification.version : ""}`
            : readiness.stage === "handshaked"
              ? `已握手${verification?.version ? " v" + verification.version : ""}`
              : managedPath
                ? "可启动（已自动安装）"
                : localFound
                  ? "可启动（已发现本机 CLI）"
                  : runnerReady && runner_cmd
                    ? `可启动（${runner_cmd} 按需运行）`
                    : installInfo.can_auto_install
                      ? `已收录（支持一键下载 ${installInfo.archive_format === "raw" ? "裸二进制" : "." + installInfo.archive_format}）`
                      : tpl.archive_url
                        ? `已收录（${installInfo.archive_format || "归档"}需手动安装）`
                        : "已收录（未检测到本机命令）";
        return {
          ...tpl,
          ...(managedPath ? { command: managedPath, managed_binary_path: managedPath } : {}),
          ...installInfo,
          readiness_stage: readiness.stage,
          readiness_label: readiness.label,
          readiness_state: stateInfo.state,
          readiness_state_label: stateInfo.label,
          command_found: localFound,
          ...(verification?.probe_restricted ? { probe_restricted: true } : {}),
          ...(verificationStale ? { verification_stale: true } : {}),
          installed,
          ready: localFound,
          ...(runner_cmd ? { runner_ready: runnerReady } : {}),
          status_label: label,
          matrix,
          verification,
        };
      }
      if (tpl.api_key_env) {
        const hasKey = Boolean(process.env[tpl.api_key_env]);
        if (!hasKey && verification && (verification.status !== "unavailable" || verification.probe_restricted)) {
          verification = undefined;
          verificationStale = true;
        }
        const authRejected = hasKey && isAuthRejectedVerification(verification);
        const authEffective = hasKey && !authRejected;
        const installInfo = this.evaluateInstallability(rawTpl, {
          localFound: hasKey,
          runnerReady: false,
          hasTar,
          platformKey,
        });
        const baseMatrix = verification?.matrix
          ? { ...verification.matrix, install_detected: authEffective }
          : computeStaticMatrix(tpl.kind, tpl.capabilities, authEffective);
        const readiness = computeReadinessStage(baseMatrix);
        const stateInfo = computeReadinessState({
          auth_configured: authEffective,
          auth_rejected: authRejected,
          protocol_verified: baseMatrix.protocol_verified,
          task_verified: baseMatrix.task_verified,
          probe_restricted: verification?.probe_restricted,
        });
        const matrix: AdapterCapabilityMatrix = {
          ...baseMatrix,
          readiness_stage: readiness.stage,
          readiness_label: readiness.label,
        };
        return {
          ...tpl,
          ...installInfo,
          readiness_stage: readiness.stage,
          readiness_label: readiness.label,
          readiness_state: stateInfo.state,
          readiness_state_label: stateInfo.label,
          auth_configured: authEffective,
          ...(authRejected ? { auth_rejected: true } : {}),
          ...(verification?.probe_restricted ? { probe_restricted: true } : {}),
          ...(verificationStale ? { verification_stale: true } : {}),
          installed,
          ready: authEffective,
          status_label: stateInfo.state === "probe_restricted"
            ? "探测受限（网络探测被当前环境拒绝）"
            : readiness.stage === "task_verified"
              ? "已完成任务（只读对话）"
              : readiness.stage === "handshaked"
                ? "已握手（只读对话）"
                : authRejected
                  ? `鉴权失败（${tpl.api_key_env} 被拒绝${verification?.http_status ? ` · HTTP ${verification.http_status}` : ""}）`
                  : hasKey ? `已授权（已发现 ${tpl.api_key_env}）` : `已收录（需配置 ${tpl.api_key_env}）`,
          matrix,
          verification,
        };
      }
      const foundLocal = Boolean(probe_cmd && commandInPath(probe_cmd));
      const serviceVerified = Boolean(verification?.matrix?.protocol_verified);
      const serviceReachable = verification ? (verification.probe_restricted ? null : serviceVerified) : null;
      const installInfo = this.evaluateInstallability(rawTpl, {
        localFound: foundLocal,
        runnerReady: false,
        hasTar,
        platformKey,
      });
      const baseMatrix = verification?.matrix
        ? { ...verification.matrix, install_detected: serviceVerified }
        : computeStaticMatrix(tpl.kind, tpl.capabilities, serviceVerified);
      const readiness = computeReadinessStage(baseMatrix);
      const stateInfo = computeReadinessState({
        command_found: foundLocal,
        protocol_verified: baseMatrix.protocol_verified,
        task_verified: baseMatrix.task_verified,
        probe_restricted: verification?.probe_restricted,
      });
      const matrix: AdapterCapabilityMatrix = {
        ...baseMatrix,
        readiness_stage: readiness.stage,
        readiness_label: readiness.label,
      };
      return {
        ...tpl,
        ...installInfo,
        readiness_stage: readiness.stage,
        readiness_label: readiness.label,
        readiness_state: stateInfo.state,
        readiness_state_label: stateInfo.label,
        command_found: foundLocal,
        service_reachable: serviceReachable,
        ...(verification?.probe_restricted ? { probe_restricted: true } : {}),
        ...(verificationStale ? { verification_stale: true } : {}),
        installed,
        ready: serviceVerified,
        status_label: stateInfo.state === "probe_restricted"
          ? "探测受限（本机服务探测被拒绝）"
          : readiness.stage === "task_verified"
            ? "已完成任务（本机 Ollama）"
            : readiness.stage === "handshaked"
              ? "已握手（本机 Ollama 只读对话）"
              : foundLocal ? "已发现命令（需启动并验证本机 Ollama 服务）" : "已收录（本机免 Key · 需安装并启动 Ollama）",
        matrix,
        verification,
      };
    });
  }

  private readinessItems(onlyId?:string) {
    const presetById = new Map(this.allPresetTemplates().map((p) => [p.id, p]));
    return this.adapters.filter(a => !onlyId || a.id === onlyId).map(a => {
        const linkedTpl = presetById.get(a.id);
        const apiKeyPresent = a.api_key_env ? Boolean(process.env[a.api_key_env]) : undefined;
        const isRunner = a.kind === "acp" && (a.command === "npx" || a.command === "uvx");
        const managedMeta = a.kind === "acp" ? this.readManagedMeta(a.id) : null;
        const binaryPresent = a.kind === "acp" && a.command ? commandInPath(a.command) : undefined;
        const commandFound = a.kind === "acp"
          ? Boolean(!isRunner && binaryPresent)
          : !a.api_key_env && linkedTpl?.probe_cmd
            ? commandInPath(linkedTpl.probe_cmd)
            : undefined;
        const cfgVersion = computeAdapterConfigVersion(a, managedMeta);
        const verLookup = this.getValidVerification(a.id, cfgVersion);
        let verification = verLookup.verification;
        let verificationStale = verLookup.stale;
        const liveMissing = (a.kind === "acp" && !binaryPresent) || (Boolean(a.api_key_env) && !apiKeyPresent);
        if (liveMissing && verification && (verification.status !== "unavailable" || verification.probe_restricted)) {
          verification = undefined;
          verificationStale = true;
        }
        const authRejected = isAuthRejectedVerification(verification);
        const authEffective = Boolean(a.api_key_env && apiKeyPresent) && !authRejected;
        const serviceVerified = a.kind !== "acp" && !a.api_key_env ? Boolean(verification?.matrix?.protocol_verified) : false;
        const detected = a.kind === "acp"
          ? Boolean(!isRunner && binaryPresent)
          : a.api_key_env
            ? authEffective
            : serviceVerified;
        const rawMatrix = verification?.matrix
          ? { ...verification.matrix, install_detected: detected }
          : computeStaticMatrix(a.kind, a.capabilities, detected, {
              ...(isRunner ? { runner_available: Boolean(binaryPresent), runner_command: a.command } : {}),
            });
        const readiness = computeReadinessStage(rawMatrix);
        const stateInfo = computeReadinessState({
          command_found: commandFound,
          managed_installed: Boolean(managedMeta),
          runner_available: isRunner ? Boolean(binaryPresent) : false,
          auth_configured: authEffective,
          auth_rejected: authRejected,
          protocol_verified: rawMatrix.protocol_verified,
          task_verified: rawMatrix.task_verified,
          probe_restricted: verification?.probe_restricted,
        });
        const matrix: AdapterCapabilityMatrix = {
          ...rawMatrix,
          readiness_stage: readiness.stage,
          readiness_label: readiness.label,
        };
        const serviceReachable = a.kind !== "acp" && !a.api_key_env
          ? (verification ? (verification.probe_restricted ? null : serviceVerified) : null)
          : undefined;
        const blocked = !a.enabled ? "扩展适配器已停用。" :
          a.kind === "acp" && !binaryPresent ? "未找到 ACP 启动命令，请安装后重新检测。" :
          a.api_key_env && !apiKeyPresent ? "未配置 API 密钥，请在主机上配置并重新验证。" :
          authRejected ? "鉴权被拒绝，请在主机上修复密钥或权限并重新验证。" :
          verification?.probe_restricted ? "系统限制了探测，请检查主机执行权限并重新验证。" : "";
        return {
          ...a,
          available: !blocked,
          ...(blocked && { reason: blocked }),
          auto_eligible: !blocked && verification?.status !== "error" && (!isRunner || !!rawMatrix.protocol_verified),
          api_key_present: apiKeyPresent,
          binary_present: binaryPresent,
          ...(commandFound !== undefined ? { command_found: commandFound } : {}),
          ...(serviceReachable !== undefined ? { service_reachable: serviceReachable } : {}),
          readiness_stage: readiness.stage,
          readiness_label: readiness.label,
          readiness_state: stateInfo.state,
          readiness_state_label: stateInfo.label,
          ...(authRejected ? { auth_rejected: true } : {}),
          ...(verification?.probe_restricted ? { probe_restricted: true } : {}),
          ...(verificationStale ? { verification_stale: true } : {}),
          config_version: cfgVersion,
          matrix,
          verification,
        };
      });
  }

  enabledReadiness(id?: string) {
    return this.readinessItems(id).filter(a => a.enabled);
  }

  dispatchable(id: string) {
    const item = this.enabledReadiness(id)[0];
    if (!item?.available) throw new AdeError(409, item?.reason || "扩展适配器已停用或不存在，无法发起新派发。");
    return this.getEnabled(id)!;
  }

  list() {
    return {
      items: this.readinessItems(),
      presets: this.listPresets(),
      top_ids: [...TOP_ADAPTER_IDS],
      platform: getAcpPlatformKey(),
      ...(this.lastSyncReport ? { last_sync: this.lastSyncReport } : {}),
    };
  }

  private recordTaskVerified(adapter: AgentAdapter, detail: { summary?: string; latencyMs?: number }) {
    const managedMeta = adapter.kind === "acp" ? this.readManagedMeta(adapter.id) : null;
    const cfgVersion = computeAdapterConfigVersion(adapter, managedMeta);
    const existing = this.getValidVerification(adapter.id, cfgVersion).verification;
    const nowIso = new Date().toISOString();
    const matrix = computeStaticMatrix(adapter.kind, adapter.capabilities, true, {
      ...(existing?.matrix ?? {}),
      install_detected: true,
      protocol_verified: true,
      task_verified: true,
      limitations: existing?.matrix?.limitations,
    });
    const rec: AdapterVerification = {
      ...(existing ?? { adapter_id: adapter.id, kind: adapter.kind }),
      adapter_id: adapter.id,
      config_version: cfgVersion,
      checked_at: existing?.checked_at ?? nowIso,
      task_verified_at: nowIso,
      status: "verified",
      readiness_stage: matrix.readiness_stage,
      readiness_label: matrix.readiness_label,
      readiness_state: "task_verified",
      readiness_state_label: READINESS_STATE_LABELS.task_verified,
      ...(detail.latencyMs !== undefined ? { latency_ms: detail.latencyMs } : {}),
      matrix,
      summary: detail.summary || "已完成真实对话/任务验证。",
    };
    delete rec.auth_rejected;
    delete rec.http_status;
    delete rec.probe_restricted;
    delete rec.diagnostic;
    this.verifications.set(adapter.id, rec);
    this.saveVerifications();
  }

  async installPreset(
    rawId: string,
    opts?: {
      fetchBinary?: (url: string, init: { method: string; headers: Record<string, string>; signal: AbortSignal }) => Promise<{
        ok: boolean;
        status: number;
        url?: string;
        headers?: { get(name: string): string | null };
        body?: ReadableStream<Uint8Array> | null;
        arrayBuffer?(): Promise<ArrayBuffer>;
      }>;
      allowLocalhostUrl?: boolean;
      maxDownloadBytes?: number;
      fsOps?: { renameSync?: typeof renameSync };
    }
  ): Promise<{
    ok: boolean;
    id: string;
    mode: RegistryDistributionKind;
    binary_path?: string;
    previous_version_preserved?: boolean;
    adapter: AgentAdapter;
    message: string;
  }> {
    const id = this.resolveId(rawId);
    const tpl = this.allPresetTemplates().find((p) => p.id === id);
    if (!tpl) throw new AdeError(404, `找不到可安装的适配器预设：${rawId}`);
    if (tpl.kind !== "acp") {
      const adapter = this.saveAdapter({
        id: tpl.id,
        name: tpl.name,
        kind: tpl.kind,
        enabled: true,
        capabilities: tpl.capabilities,
        base_url: tpl.base_url,
        model: tpl.model,
        ...(tpl.api_key_env ? { api_key_env: tpl.api_key_env } : {}),
      });
      return { ok: true, id: tpl.id, mode: "none", adapter, message: `已添加 HTTP 适配器「${tpl.name}」。` };
    }

    if (tpl.distribution_kind === "binary" && tpl.archive_url) {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(tpl.archive_url);
      } catch {
        throw new AdeError(400, "二进制分发下载地址无效。");
      }
      const isLocal = parsedUrl.hostname === "127.0.0.1" || parsedUrl.hostname === "localhost" || parsedUrl.hostname === "::1" || parsedUrl.hostname === "[::1]";
      if (parsedUrl.protocol !== "https:" && !(opts?.allowLocalhostUrl && parsedUrl.protocol === "http:" && isLocal)) {
        throw new AdeError(400, "出于安全限制，仅允许从 HTTPS 地址下载 ACP 二进制归档。");
      }
      const archiveFmt = inspectArchiveFormat(parsedUrl.toString());
      if (archiveFmt !== "unknown" && !isAutoInstallFormatSupported(archiveFmt)) {
        throw new AdeError(
          400,
          `当前平台（${getAcpPlatformKey()}）不支持一键安装 .${archiveFmt} 格式分发（仅支持 .zip、.tar.gz、.tar.xz 与裸单文件二进制），请手动下载解压后通过「自定义」指定可执行路径。`
        );
      }
      const fetcher = opts?.fetchBinary ?? (fetch as unknown as NonNullable<typeof opts>["fetchBinary"]);
      const verifiedOpenCode = tpl.id === "opencode" && !!tpl.archive_sha256 && tpl.archive_sha256 === this.openCodeRelease?.sha256;
      const idle = new AbortController();
      const idleTimer = setTimeout(() => idle.abort(), 120_000);
      idleTimer.unref();
      let res: {
        ok: boolean;
        status: number;
        url?: string;
        headers?: { get(name: string): string | null };
        body?: ReadableStream<Uint8Array> | null;
        arrayBuffer?(): Promise<ArrayBuffer>;
      };
      try {
        res = await fetcher!(parsedUrl.toString(), {
          method: "GET",
          headers: { "user-agent": `my-mate-ade/${APP_VERSION}` },
          signal: AbortSignal.any([idle.signal, AbortSignal.timeout(verifiedOpenCode ? 900_000 : 120_000)]),
        });
      } catch (err) {
        const diag = diagnoseNetworkOrTlsError(err, parsedUrl.toString());
        throw new AdeError(502, `下载「${tpl.name}」二进制归档失败：${diag.summary} ${diag.guidance}`);
      } finally {
        clearTimeout(idleTimer);
      }
      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        throw new AdeError(502, `下载「${tpl.name}」二进制归档失败（HTTP ${res.status}）。`);
      }
      if (res.url) {
        let finalUrl: URL;
        try {
          finalUrl = new URL(res.url);
        } catch {
          await res.body?.cancel?.().catch(() => {});
          throw new AdeError(400, "二进制分发重定向地址无效。");
        }
        const finalLocal = finalUrl.hostname === "127.0.0.1" || finalUrl.hostname === "localhost" || finalUrl.hostname === "::1" || finalUrl.hostname === "[::1]";
        if (finalUrl.protocol !== "https:" && !(opts?.allowLocalhostUrl && finalUrl.protocol === "http:" && finalLocal)) {
          await res.body?.cancel?.().catch(() => {});
          throw new AdeError(400, "出于安全限制，拒绝从降级后的非 HTTPS 重定向地址下载二进制归档。");
        }
      }
      const maxDownloadBytes = typeof opts?.maxDownloadBytes === "number" && Number.isFinite(opts.maxDownloadBytes) && opts.maxDownloadBytes > 0
        ? Math.min(Math.floor(opts.maxDownloadBytes), MAX_MANAGED_DOWNLOAD_BYTES)
        : MAX_MANAGED_DOWNLOAD_BYTES;
      const rawContentLen = res.headers?.get?.("content-length") || "";
      const contentLen = /^\d+$/.test(rawContentLen.trim()) ? Number.parseInt(rawContentLen.trim(), 10) : NaN;
      if (Number.isFinite(contentLen) && contentLen > maxDownloadBytes) {
        await res.body?.cancel?.().catch(() => {});
        throw new AdeError(400, "下载的归档体积超出安全上限。");
      }

      const targetDir = this.managedDir(tpl.id);
      const stagingDir = `${targetDir}.stage-${randomUUID().slice(0, 8)}`;
      const pendingBackup = `${targetDir}.bak-${Date.now()}-${randomUUID().slice(0, 8)}`;
      const downloadFile = join(stagingDir, ".download.part");
      mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
      let movedOldToBackup = false;
      let promotedNew = false;
      let fd: number | null = null;
      let prevAdapters = this.adapters;
      let prevVerification = this.verifications.get(tpl.id);
      try {
        const hash = createHash("sha256");
        let totalBytes = 0;
        fd = openSync(downloadFile, "wx", 0o600);
        const reader = res.body?.getReader?.();
        if (reader) {
          const stalled = setTimeout(() => idle.abort(), 120_000);
          stalled.unref();
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (!value?.byteLength) continue;
              stalled.refresh();
              totalBytes += value.byteLength;
              if (totalBytes > maxDownloadBytes) {
                await reader.cancel().catch(() => {});
                throw new AdeError(400, "下载的归档体积超出安全上限。");
              }
              hash.update(value);
              writeAllSync(fd, value);
            }
          } finally {
            clearTimeout(stalled);
            reader.releaseLock();
          }
        } else if (typeof res.arrayBuffer === "function") {
          const bytes = Buffer.from(await res.arrayBuffer());
          totalBytes = bytes.length;
          if (totalBytes > maxDownloadBytes) {
            throw new AdeError(400, "下载的归档体积超出安全上限。");
          }
          hash.update(bytes);
          if (totalBytes) writeAllSync(fd, bytes);
        } else {
          throw new AdeError(502, "下载响应体不可读取。");
        }
        closeSync(fd);
        fd = null;
        if (!totalBytes) {
          throw new AdeError(400, "下载的归档体积无效或为空。");
        }
        if (Number.isFinite(contentLen) && contentLen > 0 && totalBytes !== contentLen) {
          throw new AdeError(502, `下载「${tpl.name}」归档不完整（期望 ${contentLen} 字节，实际接收 ${totalBytes} 字节）。`);
        }

        const archiveDigest = hash.digest("hex");
        if (tpl.archive_sha256 && archiveDigest !== tpl.archive_sha256)
          throw new AdeError(502, "下载的安装包与目录 SHA-256 不一致，已停止安装并保留现有版本。");
        const headBuf = Buffer.alloc(Math.min(256, totalBytes));
        const headFd = openSync(downloadFile, "r");
        try {
          readSync(headFd, headBuf, 0, headBuf.length, 0);
        } finally {
          closeSync(headFd);
        }

        const lowerPath = parsedUrl.pathname.toLowerCase();
        const isZip = lowerPath.endsWith(".zip") || (headBuf.length >= 4 && headBuf[0] === 0x50 && headBuf[1] === 0x4b && headBuf[2] === 0x03 && headBuf[3] === 0x04);
        const isTarGz = lowerPath.endsWith(".tar.gz") || lowerPath.endsWith(".tgz") || (headBuf.length >= 2 && headBuf[0] === 0x1f && headBuf[1] === 0x8b);
        const isTarXz =
          lowerPath.endsWith(".tar.xz") ||
          lowerPath.endsWith(".txz") ||
          (headBuf.length >= 6 && headBuf[0] === 0xfd && headBuf[1] === 0x37 && headBuf[2] === 0x7a && headBuf[3] === 0x58 && headBuf[4] === 0x5a && headBuf[5] === 0x00);
        const isRaw = archiveFmt === "raw" || (!isZip && !isTarGz && !isTarXz && archiveFmt === "unknown" && isRawExecutableBuffer(headBuf));

        const expectedRel = (tpl.archive_cmd || tpl.command || "").replace(/^\.[\\/]+/, "");
        const expectedBase = basename(expectedRel).toLowerCase();
        let foundBin = "";

        if (isZip) {
          if (verifiedOpenCode) await extractOpenCode(readFileSync(downloadFile),stagingDir);
          else extractZipSafely(readFileSync(downloadFile), stagingDir);
        } else if (isTarGz) {
          extractTarFileSafely(downloadFile, stagingDir, "gz", downloadFile);
        } else if (isTarXz) {
          if (!supportsTarXz()) {
            throw new AdeError(400, "当前系统缺少 tar/xz 解压支持，无法自动解压 .tar.xz 归档。");
          }
          extractTarFileSafely(downloadFile, stagingDir, "xz", downloadFile);
        } else if (isRaw) {
          assertNotHtmlHead(headBuf);
          const fallbackName = basename(parsedUrl.pathname) || tpl.command || tpl.id;
          const targetFileName = basename(expectedRel) || fallbackName;
          const { fullPath } = resolveRawBinaryTarget(stagingDir, targetFileName);
          renameSync(downloadFile, fullPath);
          if (process.platform !== "win32") {
            try { chmodSync(fullPath, 0o755); } catch { /* ignore */ }
          }
          foundBin = fullPath;
        } else {
          throw new AdeError(400, `暂不支持的二进制分发格式（仅支持 .zip、.tar.gz、.tar.xz 与裸单文件二进制）：${basename(parsedUrl.pathname)}`);
        }
        rmSync(downloadFile, { force: true });

        if (!foundBin) {
          const directCandidate = expectedRel ? resolve(stagingDir, expectedRel) : "";
          if (directCandidate && directCandidate.startsWith(resolve(stagingDir) + sep) && lstatSync(directCandidate, { throwIfNoEntry: false })?.isFile()) {
            foundBin = directCandidate;
          } else if (expectedBase) {
            const stack = [stagingDir];
            while (stack.length && !foundBin) {
              const cur = stack.pop()!;
              for (const ent of readdirSync(cur, { withFileTypes: true })) {
                const p = join(cur, ent.name);
                if (ent.isDirectory()) stack.push(p);
                else if (ent.isFile() && ent.name.toLowerCase() === expectedBase) {
                  foundBin = p;
                  break;
                }
              }
            }
          }
        }
        if (!foundBin) {
          throw new AdeError(400, `归档已解压，但未找到声明的可执行文件「${expectedBase || tpl.command}」。`);
        }
        if (process.platform !== "win32") {
          try { chmodSync(foundBin, 0o755); } catch { /* ignore */ }
        }
        const relBin = relative(stagingDir, foundBin);
        mkdirSync(dirname(targetDir), { recursive: true, mode: 0o700 });
        this.recoverManagedDir(tpl.id);
        const installSeq = this.nextInstallSeq(tpl.id);
        writeFileSync(
          join(stagingDir, ".managed.json"),
          JSON.stringify({
            id: tpl.id,
            version: tpl.version || "",
            binary: relBin,
            archive_url: tpl.archive_url,
            archive_sha256: archiveDigest,
            installed_at: new Date().toISOString(),
            install_seq: installSeq,
          }, null, 2) + "\n",
          { mode: 0o600 }
        );
        const doRename = opts?.fsOps?.renameSync ?? renameSync;
        if (existsSync(targetDir)) {
          doRename(targetDir, pendingBackup);
          movedOldToBackup = true;
        }
        doRename(stagingDir, targetDir);
        promotedNew = true;
        const finalBinary = join(targetDir, relBin);
        prevAdapters = this.adapters;
        prevVerification = this.verifications.get(tpl.id);
        const adapter = this.saveAdapter({
          id: tpl.id,
          name: tpl.name,
          kind: "acp",
          enabled: true,
          capabilities: tpl.capabilities,
          command: finalBinary,
          args: Array.isArray(tpl.args) ? tpl.args : [],
          ...(tpl.env ? { env: tpl.env } : {}),
        });
        if (this.verifications.delete(tpl.id)) {
          this.saveVerifications();
        }
        let previousVersionPreserved = false;
        if (movedOldToBackup) {
          const prevDir = this.backupDir(tpl.id);
          try {
            rmSync(prevDir, { recursive: true, force: true });
            renameSync(pendingBackup, prevDir);
            previousVersionPreserved = true;
          } catch {
            try { rmSync(pendingBackup, { recursive: true, force: true }); } catch { /* ignore */ }
          }
        }
        try {
          const bakPrefix = `${tpl.id}.bak-`;
          for (const name of readdirSync(dirname(targetDir))) {
            if (name.startsWith(bakPrefix)) {
              try { rmSync(join(dirname(targetDir), name), { recursive: true, force: true }); } catch { /* ignore */ }
            }
          }
        } catch { /* ignore */ }
        return {
          ok: true,
          id: tpl.id,
          mode: "binary",
          binary_path: finalBinary,
          ...(previousVersionPreserved ? { previous_version_preserved: true } : {}),
          adapter,
          message: `已自动下载并安装「${tpl.name}」到托管目录，可直接点击「深度探测」验证握手。`,
        };
      } catch (err) {
        if (fd !== null) {
          try { closeSync(fd); } catch { /* ignore */ }
        }
        if (promotedNew) {
          try { rmSync(targetDir, { recursive: true, force: true }); } catch { /* ignore */ }
        }
        let restoredOld = false;
        if (movedOldToBackup && existsSync(pendingBackup) && !existsSync(targetDir)) {
          try {
            renameSync(pendingBackup, targetDir);
            restoredOld = true;
          } catch { /* ignore */ }
        }
        if (this.adapters !== prevAdapters && (restoredOld || !existsSync(targetDir))) {
          this.adapters = prevAdapters;
          try { this.save(); } catch { /* ignore */ }
          if (prevVerification && !this.verifications.has(tpl.id)) {
            this.verifications.set(tpl.id, prevVerification);
            try { this.saveVerifications(); } catch { /* ignore */ }
          }
        }
        try { rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
        throw err;
      }
    }

    if (tpl.distribution_kind === "npx" || tpl.distribution_kind === "uvx") {
      const runner = tpl.runner_cmd || tpl.command || tpl.distribution_kind;
      if (!commandInPath(runner)) {
        throw new AdeError(400, `未检测到 ${runner} 运行环境，请先安装 ${runner === "npx" ? "Node.js" : "uv"} 后重试。`);
      }
      const adapter = this.saveAdapter({
        id: tpl.id,
        name: tpl.name,
        kind: "acp",
        enabled: true,
        capabilities: tpl.capabilities,
        command: tpl.command,
        args: Array.isArray(tpl.args) ? tpl.args : [],
        ...(tpl.env ? { env: tpl.env } : {}),
      });
      return {
        ok: true,
        id: tpl.id,
        mode: tpl.distribution_kind,
        adapter,
        message: `已启用「${tpl.name}」（通过 ${runner} 按需拉取执行），建议点击「深度探测」完成首次冷启动握手。`,
      };
    }

    throw new AdeError(400, `「${tpl.name}」为本机 CLI 分发，请先按安装提示在终端安装${tpl.install_hint ? `：${tpl.install_hint}` : ""}。`);
  }

  async probeAdapter(
    rawId: string,
    opts?: { cwd?: string; timeoutMs?: number; handshakeFn?: typeof probeAcpHandshake }
  ): Promise<AdapterVerification> {
    const id = this.resolveId(rawId);
    const saved = this.adapters.find((a) => a.id === id);
    const tpl = this.allPresetTemplates().find((p) => p.id === id);
    if (!saved && !tpl) throw new AdeError(404, `找不到适配器或预设：${rawId}`);
    const kind = saved?.kind ?? tpl!.kind;
    const capabilities = saved?.capabilities ?? tpl!.capabilities;
    const checked_at = new Date().toISOString();
    const managedMeta = kind === "acp" ? this.readManagedMeta(id) : null;
    const cfgVersion = computeAdapterConfigVersion(saved ?? tpl!, managedMeta);
    const validPrev = this.getValidVerification(id, cfgVersion).verification;

    if (kind === "acp") {
      const managedPath = this.findManagedBinary(id, tpl?.archive_cmd || tpl?.probe_cmd || tpl?.command);
      const cmd = saved?.command ?? managedPath ?? tpl?.command ?? "";
      const args = saved?.args ?? tpl?.args ?? ["acp"];
      const extraEnv = saved?.env ?? tpl?.env;
      const isRunner = tpl?.distribution_kind === "npx" || tpl?.distribution_kind === "uvx" || cmd === "npx" || cmd === "uvx";
      const runnerCmd = isRunner ? (tpl?.runner_cmd || cmd) : undefined;
      const localFound = Boolean(managedPath || (!isRunner && cmd && commandInPath(cmd)) || (isRunner && tpl?.probe_cmd && commandInPath(tpl.probe_cmd)));
      const runnerReady = isRunner ? Boolean(cmd && commandInPath(cmd)) : false;
      const canLaunch = localFound || runnerReady;
      const prevTaskVerified = Boolean(validPrev?.matrix?.task_verified);
      const prevTaskVerifiedAt = validPrev?.task_verified_at;
      if (!canLaunch) {
        const matrix = computeStaticMatrix(kind, capabilities, false, {
          ...(runnerCmd ? { runner_available: false, runner_command: runnerCmd } : {}),
        });
        const archiveFmt = tpl?.archive_url ? inspectArchiveFormat(tpl.archive_url) : undefined;
        const canAuto = Boolean(tpl?.archive_url && isAutoInstallFormatSupported(archiveFmt));
        const rec: AdapterVerification = {
          adapter_id: id,
          config_version: cfgVersion,
          checked_at,
          status: "unavailable",
          readiness_stage: matrix.readiness_stage,
          readiness_label: matrix.readiness_label,
          readiness_state: "cataloged",
          readiness_state_label: READINESS_STATE_LABELS.cataloged,
          kind,
          matrix,
          summary: canAuto
            ? `已收录，尚未安装「${tpl!.name}」可执行文件，可点击「下载并安装」（${archiveFmt === "raw" ? "裸二进制" : "." + archiveFmt}）。`
            : tpl?.archive_url
              ? `已收录，尚未安装「${tpl.name}」（归档格式 .${archiveFmt}，需手动下载解压后配置）。`
              : `已收录，未在 PATH 中找到命令「${cmd}」${tpl?.install_hint ? `，安装参考：${tpl.install_hint}` : ""}。`,
        };
        this.verifications.set(id, rec);
        this.saveVerifications();
        return rec;
      }
      const effectiveTimeout = opts?.timeoutMs ?? (isRunner ? 25_000 : 5000);
      const handshake = (cwd:string) => (opts?.handshakeFn ?? probeAcpHandshake)(cmd, args, cwd, effectiveTimeout, extraEnv);
      const hs = opts?.cwd ? await handshake(opts.cwd) : await withTemporaryDirectory(handshake);
      if (hs.ok) {
        const limitations = [
          "文件与网络边界由目标 CLI 自身权限机制约束（不支持 Full access 提权）。",
        ];
        if (isRunner && !localFound && runnerCmd) {
          limitations.push(`通过 ${runnerCmd} 按需运行，首次或缓存过期启动耗时可能较长。`);
        }
        if (!hs.loadSession) limitations.push("该 ACP 实现未声明 session/load，长会话续聊将回退为新建上下文。");
        if (!capabilities.includes("write")) limitations.push("当前配置未开启写入能力。");
        const matrix = computeStaticMatrix(kind, capabilities, localFound, {
          ...(runnerCmd ? { runner_available: true, runner_command: runnerCmd } : {}),
          ...(managedPath ? { managed_installed: true } : {}),
          protocol_verified: true,
          task_verified: prevTaskVerified,
          can_resume_session: hs.loadSession,
          can_switch_model: hs.switchModel,
          limitations,
        });
        const stateInfo = computeReadinessState({
          command_found: localFound,
          managed_installed: Boolean(managedPath),
          runner_available: Boolean(runnerCmd),
          protocol_verified: true,
          task_verified: prevTaskVerified,
        });
        const rec: AdapterVerification = {
          adapter_id: id,
          config_version: cfgVersion,
          checked_at,
          ...(prevTaskVerifiedAt ? { task_verified_at: prevTaskVerifiedAt } : {}),
          status: "verified",
          readiness_stage: matrix.readiness_stage,
          readiness_label: matrix.readiness_label,
          readiness_state: stateInfo.state,
          readiness_state_label: stateInfo.label,
          kind,
          agent_name: hs.agentName,
          version: hs.version,
          latency_ms: hs.latencyMs,
          matrix,
          summary: `ACP 握手通过（${hs.agentName || id}${hs.version ? " v" + hs.version : ""}，${hs.latencyMs}ms，${hs.loadSession ? "支持续聊" : "单轮会话"}）。`,
        };
        this.verifications.set(id, rec);
        this.saveVerifications();
        return rec;
      }
      const restricted = Boolean(hs.restricted || /\b(?:EPERM|EACCES|ERR_ACCESS_DENIED)\b|系统拒绝执行|Job Object/i.test(hs.error || ""));
      const matrix = computeStaticMatrix(kind, capabilities, localFound, {
        ...(runnerCmd ? { runner_available: runnerReady, runner_command: runnerCmd } : {}),
        ...(managedPath ? { managed_installed: true } : {}),
        protocol_verified: false,
        limitations: restricted
          ? [`当前环境限制执行子进程探测「${cmd}」：${hs.error || "权限受限"}。`]
          : [
              `${localFound ? `已检测到可执行程序「${cmd}」` : `通过 ${runnerCmd || cmd} 尝试启动`}，但 ACP initialize 握手未通过：${hs.error || "未知原因"}。`,
              "请确认该 CLI 已完成登录、网络可达并支持 ACP 子命令/参数。",
            ],
      });
      const stateInfo = computeReadinessState({
        command_found: localFound,
        managed_installed: Boolean(managedPath),
        runner_available: runnerReady,
        probe_restricted: restricted,
      });
      const rec: AdapterVerification = {
        adapter_id: id,
        config_version: cfgVersion,
        checked_at,
        status: "partial",
        readiness_stage: matrix.readiness_stage,
        readiness_label: matrix.readiness_label,
        readiness_state: stateInfo.state,
        readiness_state_label: stateInfo.label,
        ...(restricted ? { probe_restricted: true } : {}),
        kind,
        latency_ms: hs.latencyMs,
        matrix,
        summary: restricted
          ? `探测受限：当前环境禁止启动「${cmd}」进行 ACP 握手（${hs.error || "EPERM"}）。`
          : `${localFound ? `已找到「${cmd}」` : `通过「${cmd}」启动`}，但 ACP 握手未通过（${hs.error || "需登录或版本不支持"}）。`,
      };
      this.verifications.set(id, rec);
      this.saveVerifications();
      return rec;
    }

    // HTTP openai_compat / anthropic_compat probe
    const baseUrl = saved?.base_url ?? tpl?.base_url ?? "";
    const apiKeyEnv = saved?.api_key_env ?? tpl?.api_key_env;
    const apiKey = apiKeyEnv ? process.env[apiKeyEnv] || "" : "";
    const commandFound = !apiKeyEnv && tpl?.probe_cmd ? commandInPath(tpl.probe_cmd) : false;
    const prevTaskVerified = Boolean(validPrev?.matrix?.task_verified);
    const prevTaskVerifiedAt = validPrev?.task_verified_at;
    if (apiKeyEnv && !apiKey) {
      const matrix = computeStaticMatrix(kind, capabilities, false);
      const rec: AdapterVerification = {
        adapter_id: id,
        config_version: cfgVersion,
        checked_at,
        status: "unavailable",
        readiness_stage: matrix.readiness_stage,
        readiness_label: matrix.readiness_label,
        readiness_state: "cataloged",
        readiness_state_label: READINESS_STATE_LABELS.cataloged,
        kind,
        matrix,
        summary: `缺少环境变量 ${apiKeyEnv}（HTTP 适配器仅支持只读对话与规划）。`,
      };
      this.verifications.set(id, rec);
      this.saveVerifications();
      return rec;
    }
    const started = Date.now();
    const fn = this.fetchFn ?? fetch;
    try {
      const endpoint = baseUrl.replace(/\/+$/, "") + "/models";
      const headers: Record<string, string> = { accept: "application/json" };
      if (apiKey) {
        if (kind === "anthropic_compat") {
          headers["x-api-key"] = apiKey;
          headers["anthropic-version"] = "2023-06-01";
        } else {
          headers["authorization"] = `Bearer ${apiKey}`;
        }
      }
      const res = await fn(endpoint, { method: "GET", headers, signal: AbortSignal.timeout(opts?.timeoutMs ?? 5000) });
      const latencyMs = Date.now() - started;
      if (res.ok) {
        const matrix = computeStaticMatrix(kind, capabilities, true, {
          protocol_verified: true,
          task_verified: prevTaskVerified,
          can_switch_model: true,
          can_resume_session: false,
          limitations: ["HTTP 兼容适配器仅支持对话、规划与只读复核，不能直接改写项目文件或运行隔离工作树。"],
        });
        const stateInfo = computeReadinessState({
          command_found: commandFound,
          auth_configured: Boolean(apiKeyEnv && apiKey),
          protocol_verified: true,
          task_verified: prevTaskVerified,
        });
        const rec: AdapterVerification = {
          adapter_id: id,
          config_version: cfgVersion,
          checked_at,
          ...(prevTaskVerifiedAt ? { task_verified_at: prevTaskVerifiedAt } : {}),
          status: "verified",
          readiness_stage: matrix.readiness_stage,
          readiness_label: matrix.readiness_label,
          readiness_state: stateInfo.state,
          readiness_state_label: stateInfo.label,
          kind,
          latency_ms: latencyMs,
          matrix,
          summary: `HTTP API 连通验证通过（${latencyMs}ms · 仅只读对话/规划）。`,
        };
        this.verifications.set(id, rec);
        this.saveVerifications();
        return rec;
      }
      const authRejected = Boolean(apiKeyEnv && apiKey) && (res.status === 401 || res.status === 403);
      const authEffective = Boolean(apiKeyEnv && apiKey) && !authRejected;
      const matrix = computeStaticMatrix(kind, capabilities, authEffective, {
        protocol_verified: false,
        limitations: [`端点返回 HTTP ${res.status}，请检查 Base URL 与鉴权 Key。`, "HTTP 兼容适配器不支持直接写文件。"],
      });
      const stateInfo = computeReadinessState({
        command_found: commandFound,
        auth_configured: authEffective,
        auth_rejected: authRejected,
      });
      const rec: AdapterVerification = {
        adapter_id: id,
        config_version: cfgVersion,
        checked_at,
        status: "error",
        readiness_stage: matrix.readiness_stage,
        readiness_label: matrix.readiness_label,
        readiness_state: stateInfo.state,
        readiness_state_label: stateInfo.label,
        ...(authRejected ? { auth_rejected: true } : {}),
        http_status: res.status,
        kind,
        latency_ms: latencyMs,
        matrix,
        summary: `API 探测失败（HTTP ${res.status}）。`,
      };
      this.verifications.set(id, rec);
      this.saveVerifications();
      return rec;
    } catch (err) {
      const latencyMs = Date.now() - started;
      const deniedCode = permissionDeniedCode(err);
      const diag = diagnoseNetworkOrTlsError(err, baseUrl);
      const restricted = Boolean(deniedCode || diag.code === "EPERM" || diag.code === "EACCES" || diag.code === "ERR_ACCESS_DENIED");
      const matrix = computeStaticMatrix(kind, capabilities, false, {
        protocol_verified: false,
        limitations: [
          restricted ? `当前环境限制访问 ${baseUrl || "目标端点"}（${deniedCode || diag.code}）。` : `${diag.summary} ${diag.guidance}`,
          "HTTP 兼容适配器不支持直接写文件。",
        ],
      });
      const stateInfo = computeReadinessState({
        command_found: commandFound,
        auth_configured: Boolean(apiKeyEnv && apiKey),
        probe_restricted: restricted,
      });
      const rec: AdapterVerification = {
        adapter_id: id,
        config_version: cfgVersion,
        checked_at,
        status: diag.is_tls ? "error" : "unavailable",
        readiness_stage: matrix.readiness_stage,
        readiness_label: matrix.readiness_label,
        readiness_state: stateInfo.state,
        readiness_state_label: stateInfo.label,
        ...(restricted ? { probe_restricted: true } : {}),
        kind,
        latency_ms: latencyMs,
        diagnostic: diag,
        matrix,
        summary: restricted
          ? `探测受限：当前环境禁止访问 ${baseUrl || "目标端点"}（${deniedCode || diag.code}）。`
          : diag.is_tls ? `${diag.summary} ${diag.guidance}` : `${diag.summary}`,
      };
      this.verifications.set(id, rec);
      this.saveVerifications();
      return rec;
    }
  }

  async probeTop5(opts?: { cwd?: string; timeoutMs?: number; handshakeFn?: typeof probeAcpHandshake }): Promise<AdapterVerification[]> {
    const out: AdapterVerification[] = [];
    for (const id of TOP_ADAPTER_IDS) {
      out.push(await this.probeAdapter(id, opts));
    }
    return out;
  }

  get(id: string): AgentAdapter | undefined {
    const item = this.adapters.find(a => a.id === id);
    return item ? structuredClone(item) : undefined;
  }

  getEnabled(id: string): AgentAdapter | undefined {
    const item = this.adapters.find(a => a.id === id && a.enabled);
    return item ? structuredClone(item) : undefined;
  }

  listEnabled(): AgentAdapter[] {
    return this.adapters.filter(a => a.enabled).map(a => structuredClone(a));
  }

  saveAdapter(raw: unknown): AgentAdapter {
    const next = validateAdapter(raw);
    const prev = this.adapters.find(a => a.id === next.id);
    const managedMeta = next.kind === "acp" ? this.readManagedMeta(next.id) : null;
    const prevVer = prev ? computeAdapterConfigVersion(prev, prev.kind === "acp" ? managedMeta : null) : undefined;
    const nextVer = computeAdapterConfigVersion(next, managedMeta);
    const prevList = this.adapters;
    this.adapters = [...this.adapters.filter(a => a.id !== next.id), next];
    try {
      this.save();
    } catch (err) {
      this.adapters = prevList;
      throw err;
    }
    if (prevVer !== undefined && prevVer !== nextVer) {
      if (this.verifications.delete(next.id)) this.saveVerifications();
    }
    return structuredClone(next);
  }

  toggle(id: string, enabled: boolean): AgentAdapter {
    const item = this.adapters.find(a => a.id === id);
    if (!item) throw new AdeError(404, "找不到该扩展 Agent 适配器。");
    item.enabled = Boolean(enabled);
    this.save();
    return structuredClone(item);
  }

  remove(id: string) {
    const before = this.adapters.length;
    this.adapters = this.adapters.filter(a => a.id !== id);
    if (this.adapters.length === before) throw new AdeError(404, "找不到该扩展 Agent 适配器。");
    this.save();
    if (this.verifications.delete(id)) this.saveVerifications();
    return { deleted: true, id };
  }

  /**
   * Execute a formal session or DAG turn against an enabled external adapter.
   * Enforces strict capability boundaries: HTTP compat adapters never get write/full/isolated rights.
   */
  private async compatRequest(adapter: AgentAdapter, prompt:string, turn?:Turn) {
    try {
      return await runCompatAdapter(adapter, prompt, turn?.signal, this.fetchFn, turn?.model, turn?.messages, turn?.images,
        turn ? text => turn.onEvent({ kind: "text", text }) : undefined);
    } catch (error) {
      if (error instanceof CompatResponseError) {
        const code = error.httpStatus;
        if (code === 401 || code === 403) {
          const matrix = computeStaticMatrix(adapter.kind, adapter.capabilities, false);
          const current = this.getEnabled(adapter.id);
          const version = computeAdapterConfigVersion(adapter,null);
          if (current && computeAdapterConfigVersion(current,null) === version) {
            this.verifications.set(adapter.id, {
              adapter_id:adapter.id, kind:adapter.kind, config_version:version, checked_at:new Date().toISOString(),
              status:"error", http_status:code, auth_rejected:true, matrix,
              readiness_stage:matrix.readiness_stage, readiness_label:matrix.readiness_label,
              readiness_state:"cataloged", readiness_state_label:READINESS_STATE_LABELS.cataloged,
              summary:"请求被拒绝（HTTP " + code + "），请检查密钥或模型访问权限。",
            });
            this.saveVerifications();
          }
          if (turn) throw new AgentFailure("扩展接口鉴权被拒绝（HTTP " + code + "）。","auth","请核对密钥与模型权限，在扩展目录重新验证后续作。");
        }
        if (turn && code === 429) throw new AgentFailure("扩展接口限流（HTTP 429）。","quota","请稍后续作或更换模型。",false,error.retryAfterMs);
        if (turn && code >= 500) throw new AgentFailure("扩展服务暂时不可用（HTTP " + code + "）。","connection","请检查服务可用性后续作。");
      }
      throw error;
    }
  }

  async runTurn(
    adapter: AgentAdapter,
    turn: Turn,
    opts?: { onPermissionRequest?: AdapterPermissionHandler; permissionTimeoutMs?: number }
  ): Promise<{
    text: string;
    threadId: string;
    inputTokens: number | null;
    outputTokens: number | null;
    modelEvidence?: { selected?: string; requested?: string; confirmed?: string; switchRejected?: boolean; reason?: string };
  }> {
    if (!adapter.enabled) {
      throw new AgentFailure(`扩展适配器「${adapter.name}」已停用，无法发起新派发。`, "permission");
    }
    if (turn.mode === "full" || turn.allowElevated) {
      throw new AdeError(403, `扩展适配器「${adapter.name}」不支持完全访问（Full access）权限。`);
    }
    if (adapter.kind !== "acp" && (turn.isolated || !adapter.capabilities.includes("inspect") && !adapter.capabilities.includes("plan"))) {
      throw new AdeError(403, `HTTP 兼容适配器「${adapter.name}」仅支持文本对话、规划与只读复核，不授予写入或隔离副本权限。`);
    }
    if (adapter.kind === "acp") {
      const baseHandler: AdapterPermissionHandler | undefined = opts?.onPermissionRequest
        ?? (turn.askPermission && turn.workspacePath
          ? async (req) => {
              const info = extractAcpPermissionPrompt(req.toolCall);
              if (!info) return "cancel";
              const sig = req.signal ?? turn.signal;
              try {
                const allowed = await turn.askPermission!(info, sig);
                if (sig.aborted) return "cancel";
                return allowed === true ? "allow_once" : "reject_once";
              } catch {
                return sig.aborted ? "cancel" : "reject_once";
              }
            }
          : undefined);
      const isReadOnlyTurn = turn.mode === "read-only" || turn.mode === "plan";
      const onPermissionRequest: AdapterPermissionHandler | undefined = baseHandler
        ? async (req) => {
            const info = extractAcpPermissionPrompt(req.toolCall);
            if (!info) return "cancel";
            if (isReadOnlyTurn && !PLAN_READ_KINDS.has(info.kind)) return "reject_once";
            return baseHandler(req);
          }
        : undefined;
      const res = await runAcpAdapter(adapter, {
        prompt: turn.prompt,
        messages: turn.messages,
        cwd: turn.workspacePath || turn.directory,
        temporaryDirectory: turn.temporaryProfile ? turn.directory : undefined,
        threadId: turn.threadId,
        model: turn.model,
        images: turn.images,
        allowedMcpServers: turn.allowedMcpServers,
        signal: turn.signal,
        onEvent: turn.onEvent,
        onModel: turn.onModel,
        onModelEvidence: turn.onModelEvidence,
        onCollabRequest: turn.onCollabRequest,
        onCollabPushReady: turn.onCollabPushReady,
        onPermissionRequest,
        permissionTimeoutMs: opts?.permissionTimeoutMs,
      });
      this.recordTaskVerified(adapter, {});
      return res;
    }
    const threadId = turn.threadId || "ext_" + randomUUID();
    turn.onEvent({ kind: "thread", text: threadId });
    const result = await this.compatRequest(adapter, turn.prompt, turn);
    turn.onModelEvidence?.(result.modelEvidence);
    if (result.reportedModel) turn.onModel?.(result.reportedModel);
    this.recordTaskVerified(adapter, {});
    return {
      text: result.text,
      threadId,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      modelEvidence: result.modelEvidence,
    };
  }

  async testAdapter(id: string) {
    const item = this.adapters.find(a => a.id === id);
    if (!item) throw new AdeError(404, "找不到该扩展 Agent 适配器。");
    const started = Date.now();
    if (item.kind === "acp") {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15_000);
      try {
        const res = await withTemporaryDirectory(cwd => runAcpAdapter(item, {
          prompt: "Reply with OK only.",
          cwd,
          signal: controller.signal,
        }));
        const latencyMs = Date.now() - started;
        this.recordTaskVerified(item, {
          latencyMs,
          summary: `真实 ACP 对话验证通过（${latencyMs}ms · 已确认首答与会话创建）。`,
        });
        return {
          ok: true,
          kind: "acp",
          session_id: res.threadId,
          summary: res.text.slice(0, 120),
          inputTokens: res.inputTokens,
          outputTokens: res.outputTokens,
        };
      } finally {
        clearTimeout(timer);
      }
    }
    const result = await this.compatRequest(item, "Reply with OK only.");
    const latencyMs = Date.now() - started;
    this.recordTaskVerified(item, {
      latencyMs,
      summary: `真实 HTTP 对话验证通过（${latencyMs}ms · 仅只读对话/规划）。`,
    });
    return {
      ok: true,
      kind: item.kind,
      model: result.reportedModel,
      summary: result.text.slice(0, 120),
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
    };
  }
}
