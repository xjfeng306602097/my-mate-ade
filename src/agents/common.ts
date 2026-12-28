// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { validateModel } from "./catalog.js";
import type { Entry } from "./lifecycle.js";

export type SessionUpdate =
  | { id: string; revision: number; entry: Entry }
  | { id: string; revision: number; node_id: string; step_id?: string; preview: string }
  | {
      id: string;
      revision: number;
      done: true;
      deleted?: true;
      reviewPending?: boolean;
      reviewRevision?: number;
      completedNodes?: string[];
      replyCompleted?: true;
    }
  | { id: string; permissionsChanged: true };

export class AdeError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export function clean(text: string) {
  return text
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|AIza)[\w.-]{8,}/g, "[已隐藏]")
    .replace(
      /\b(Bearer\s+|(?:[\w-]{0,64}(?:api[_-]?key|token|password|secret))["']?\s*[:=]\s*["']?)[^\s"',}]+/gi,
      "$1[已隐藏]"
    );
}

export function modelSelection(value: unknown) {
  try {
    const model = validateModel(value);
    if (model && clean(model) !== model) throw new Error();
    return model;
  } catch {
    throw new AdeError(400, "模型 ID 无效，请重新选择模型。");
  }
}

export function directory(root: string, name: string) {
  if (!/^[a-z0-9_-]+$/i.test(name)) throw new AdeError(400, "无效的目录名。");
  const path = join(root, name);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (lstatSync(path).isSymbolicLink() || realpathSync(path) !== path)
    throw new AdeError(409, "会话目录已改变。");
  return path;
}
