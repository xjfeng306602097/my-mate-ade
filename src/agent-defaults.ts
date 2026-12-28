// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AdeError, type Provider } from "./agents/index.js";
import { validateModel } from "./agents/catalog.js";

const PROVIDERS = new Set<Provider>(["codex", "claude", "gemini", "antigravity"]);

export type AgentDefaults = {
  /** When true, DAG auto-routing restricts each configured agent to its default model to avoid high-cost upgrades. */
  lock_in_dag: boolean;
  /** Per-provider default model. Undefined = unrestricted auto-pick; "" = lock to CLI default; string = specific model ID. */
  models: Partial<Record<Provider, string>>;
};

export function emptyAgentDefaults(): AgentDefaults {
  return { lock_in_dag: true, models: {} };
}

export function sanitizeAgentDefaults(raw: unknown, strict = false): AgentDefaults {
  const base = emptyAgentDefaults();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    if (strict) throw new AdeError(400, "无效的默认模型配置。");
    return base;
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.lock_in_dag === "boolean") base.lock_in_dag = obj.lock_in_dag;
  else if (strict && obj.lock_in_dag !== undefined) throw new AdeError(400, "锁定开关必须为布尔值。");

  if (obj.models !== undefined) {
    if (!obj.models || typeof obj.models !== "object" || Array.isArray(obj.models)) {
      if (strict) throw new AdeError(400, "各 Agent 默认模型配置格式无效。");
      return base;
    }
    for (const [key, value] of Object.entries(obj.models as Record<string, unknown>)) {
      if (!PROVIDERS.has(key as Provider)) {
        if (strict) throw new AdeError(400, "不支持的 Agent：" + key);
        continue;
      }
      if (value === null || value === undefined) continue;
      if (typeof value !== "string") {
        if (strict) throw new AdeError(400, "默认模型 ID 必须为字符串。");
        continue;
      }
      const trimmed = value.trim();
      if (!trimmed) {
        base.models[key as Provider] = "";
        continue;
      }
      try {
        const valid = validateModel(trimmed);
        if (valid) base.models[key as Provider] = valid;
        else if (strict) throw new AdeError(400, "无效的模型 ID：" + trimmed);
      } catch {
        if (strict) throw new AdeError(400, "无效的模型 ID：" + trimmed);
      }
    }
  }
  return base;
}

export class AgentDefaultsStore {
  private readonly file: string;
  private state: AgentDefaults;

  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = join(dir, "agent-defaults.json");
    this.state = this.load();
  }

  private load(): AgentDefaults {
    try {
      const info = lstatSync(this.file, { throwIfNoEntry: false });
      if (!info || !info.isFile() || info.nlink !== 1 || info.size > 64 * 1024) return emptyAgentDefaults();
      return sanitizeAgentDefaults(JSON.parse(readFileSync(this.file, "utf8")), false);
    } catch {
      return emptyAgentDefaults();
    }
  }

  private save() {
    const tmp = this.file + ".tmp";
    writeFileSync(tmp, JSON.stringify(this.state, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  get(): AgentDefaults {
    return structuredClone(this.state);
  }

  update(patch: unknown): AgentDefaults {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new AdeError(400, "无效的默认模型配置。");
    }
    const body = patch as Record<string, unknown>;
    const mergedModels: Record<string, unknown> = { ...this.state.models };
    if (body.models !== undefined) {
      if (!body.models || typeof body.models !== "object" || Array.isArray(body.models)) {
        throw new AdeError(400, "各 Agent 默认模型配置格式无效。");
      }
      for (const [k, v] of Object.entries(body.models as Record<string, unknown>)) {
        if (!PROVIDERS.has(k as Provider)) throw new AdeError(400, "不支持的 Agent：" + k);
        if (v === null) delete mergedModels[k];
        else mergedModels[k] = v;
      }
    }
    const next = sanitizeAgentDefaults(
      {
        lock_in_dag: body.lock_in_dag !== undefined ? body.lock_in_dag : this.state.lock_in_dag,
        models: mergedModels,
      },
      true
    );
    this.state = next;
    this.save();
    return this.get();
  }
}
