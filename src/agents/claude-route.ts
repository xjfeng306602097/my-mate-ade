// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";
import { validateModel } from "./catalog.js";

type Choice = {id:string; name:string};
export type ClaudeRoute = {
  choices: Choice[];
  version: string;
  gateway?: boolean;
  selected?: string;
  selectedAlias?: string;
  aliases?: Record<string, string>;
};

function model(raw:unknown) {
  if (typeof raw !== "string" || /^(?:default$|sk-|gh[pousr]_|github_pat_|AIza|https?:|[A-Za-z0-9]{32,}$)/i.test(raw)) return;
  try { return validateModel(raw); } catch { return; }
}

// Read only the user-level settings honored by --setting-sources user.
// Never read a switcher's credentials database or expose URLs or env values.
export function claudeRoute(home = process.env.CLAUDE_CONFIG_DIR || join(homedir(),".claude")) {
  const file = join(home,"settings.json");
  let stamp = "", current: ClaudeRoute | undefined;
  return () => {
    try {
      if (!isAbsolute(home)) return;
      const info = lstatSync(file,{bigint:true});
      if (!info.isFile() || info.size > 512n * 1024n) return;
      const key = [info.ino,info.size,info.mtimeNs,info.ctimeNs].join("/");
      if (key === stamp) return current;
      const config = JSON.parse(readFileSync(file,"utf8").replace(/^\uFEFF/,""));
      const env = config?.env ?? {};
      const defaults = new Map<string,string>();
      for (const alias of ["opus","sonnet","haiku"]) {
        const mapped = model(env["ANTHROPIC_DEFAULT_"+alias.toUpperCase()+"_MODEL"]);
        if (mapped) defaults.set(alias,mapped);
      }
      const chosen = model(env.ANTHROPIC_MODEL) ?? model(config?.model);
      const selectedAlias = chosen && defaults.has(chosen) ? chosen : undefined;
      const selected = chosen && (defaults.get(chosen) || chosen);
      const ids = new Set([...(selected ? [selected] : []), ...defaults.values()]);
      const gateway = typeof env.ANTHROPIC_BASE_URL === "string" && !!env.ANTHROPIC_BASE_URL &&
        !/^https:\/\/api\.anthropic\.com\/?$/i.test(env.ANTHROPIC_BASE_URL);
      const choices = [...ids].map(id=>({id,name:id+(id===selected ? " · 本机配置" : " · 本机映射")}));
      const aliases = defaults.size ? Object.fromEntries(defaults) : undefined;
      current = gateway || choices.length ? {
        choices, version:randomUUID(), gateway,
        ...(selected ? { selected } : {}),
        ...(selectedAlias ? { selectedAlias } : {}),
        ...(aliases ? { aliases } : {}),
      } : undefined;
      stamp = key;
      return current;
    } catch {
      stamp = "";
      current = undefined;
      return;
    }
  };
}

export function claudeMenu(rows:Choice[], route?:ClaudeRoute) {
  if (!route) return rows;
  const ids = new Set(route.choices.map(c=>c.id));
  return [...route.choices,...rows.filter(row=>!ids.has(row.id))];
}
