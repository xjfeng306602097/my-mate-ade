// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { opendir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { Provider } from "./agents/discovery.js";
import { allowedPart, includedTemplate, metadata, plainDirectory } from "./composer-files.js";

type Kind = "command" | "skill";
type Source = "user" | "project" | "builtin";
type Location = { source: Source; base: string; kind: Kind; namespace: string };
export type Template = {
  kind: Kind;
  id: string;
  name: string;
  source: Source;
  description: string;
  file?: string;
  sharedFrom?: string;
};

const builtins = [
  ["review", "审阅变更，列出风险、位置及验证建议，不改动文件。"],
  ["explain", "解释所选代码或问题，说明关键步骤与依赖。"],
  ["test", "根据任务和项目现有约定设计测试，并在权限允许时运行验证。"],
  ["summarize", "整理当前会话的已完成工作、未解决问题与下一步。"],
].map(([name, description]): Template => ({
  kind: "command", id: "builtin:" + name, name, source: "builtin", description,
}));

// The renderer may only specify a known provider and an opaque workspace ID.
// It cannot choose a config directory, an absolute filename, or arbitrary text
// to load into a turn. Catalogs and invocation share the same fixed locations.
export function locations(provider: Provider, root?: string, pluginSkillDirs: Array<{ pluginId: string; dir: string }> = []) {
  const out: Location[] = [];
  const home = homedir();
  for (const source of ["project", "user"] as const) {
    if (source === "project" && !root) continue;
    const user = source === "user";
    const base = user ? home : root!;
    const add = (dir: string, namespace: string, skill = "skills", command = "commands") => {
      if (!isAbsolute(dir)) return;
      if (skill) out.push({ source, base: join(dir, skill), kind: "skill", namespace });
      if (command) out.push({ source, base: join(dir, command), kind: "command", namespace });
    };
    // Cross-agent ADE shared skills & commands (.ade/skills, .ade/commands)
    add(join(base, ".ade"), "ade");
    if (provider === "codex") {
      const dir = (user && process.env.CODEX_HOME) || join(base, ".codex");
      add(dir, "codex", "skills", "prompts");
      add(dir, "codex-commands", "", "commands");
    } else if (provider === "claude") {
      add((user && process.env.CLAUDE_CONFIG_DIR) || join(base, ".claude"), "claude");
    } else if (provider === "gemini") {
      add(join((user && process.env.GEMINI_CLI_HOME) || base, ".gemini"), "gemini");
    } else if (provider === "antigravity") {
      if (user) {
        add(join(home, ".gemini/antigravity"), "antigravity", "skills", "global_workflows");
        add(join(home, ".gemini/antigravity-cli"), "agy");
        add(join(home, ".gemini/antigravity-cli/builtin"), "agy-builtin", "skills", "");
      }
      add(join(base, ".agent"), "agent", "skills", "workflows");
    }
    add(join(base, ".agents"), "agents", "skills", provider === "antigravity" ? "workflows" : "");
  }
  for (const { pluginId, dir } of pluginSkillDirs) {
    if (isAbsolute(dir)) out.push({ source: "user", base: dir, kind: "skill", namespace: "plugin-" + pluginId });
  }
  return out;
}

const namePattern = /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,95}$/u;
const identifier = (value: string) => namePattern.test(value) && allowedPart(value);
const normalize = (value: string) => value.trim().replace(/^(['"])(.*)\1$/, "$2");
function markdown(text: string) {
  if (!text.startsWith("---\n")) return { name: "", description: "", prompt: text };
  const end = text.indexOf("\n---", 4);
  if (end < 0 || end > 8192) return;
  const head = text.slice(4, end);
  if (/^\s*user-invocable:\s*['"]?false\b/im.test(head)) return;
  const name = normalize(head.match(/^name:[ \t]*(.+)$/m)?.[1] ?? "");
  let description = normalize(head.match(/^description:[ \t]*(.+)$/m)?.[1] ?? "");
  if (/^[|>][-+]?$/.test(description))
    description = head.match(/^description:.*\n((?:[ \t]+[^\n]+(?:\n|$))+)/m)?.[1]?.trim() || "";
  return { name, description, prompt: text.slice(end + 4).trim() };
}

// Gemini commands use TOML. Accept plain and multiline quoted strings only.
// Unknown fields are ignored, executable substitutions are never evaluated.
function toml(text: string) {
  const props = new Map<string, string>();
  const line = /\s*(?:(?:#[^\n]*)|(?:(description|prompt)[ \t]*=[ \t]*("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'[^'\n]*')[ \t]*(?:#[^\n]*)?))(?=\n|$)/y;
  let i = 0;
  while (i < text.trimEnd().length) {
    line.lastIndex = i;
    const m = line.exec(text);
    if (!m) return;
    i = line.lastIndex;
    if (!m[1]) continue;
    if (props.has(m[1])) return;
    const raw = m[2], n = raw.startsWith('"""') || raw.startsWith("'''") ? 3 : 1;
    const value = raw.slice(n, -n);
    props.set(m[1], raw.startsWith("'") ? value :
      JSON.parse('"' + value.replaceAll("\n", "\\n").replace(/(?<!\\)"/g, '\\"') + '"'));
  }
  return { name: "", description: props.get("description") || "", prompt: props.get("prompt") || "" };
}

async function load(file: string, root?: string) {
  if (root && !await includedTemplate(root, relative(root, file).split(sep).join("/"))) return;
  const text = await metadata(file, 48000);
  const data = file.endsWith(".toml") ? toml(text) : markdown(text);
  if (!data?.prompt.trim() || /!(?:\x60|\{)|@\{/.test(data.prompt)) return;
  // Don't partially load a template that's too large for a single turn.
  if (Buffer.byteLength(JSON.stringify(data.prompt).replaceAll("@", "\\u0040")) > 44000) return;
  return data;
}

// Known user CLI directories can share skills by a junction. Resolve only
// the root, and only to another fixed, non-linked user skill directory.
async function sharedSkills(base: string) {
  const home = homedir();
  const candidate = await realpath(base).catch(() => undefined);
  if (!candidate) return;
  for (const name of [".codex", ".gemini", ".claude", ".agents"]) {
    const target = join(home, name, "skills");
    if (relative(base, target) && !relative(target, candidate) && await plainDirectory(target)) return target;
  }
}

export async function library(places: Location[], root?: string) {
  const items: Template[] = [...builtins];
  const known = new Set<string>();
  let scanned = 0, truncated = false;
  for (const loc of places) {
    const { kind, source, namespace } = loc;
    const shared = source === "user" && kind === "skill" && !await plainDirectory(loc.base)
      ? await sharedSkills(loc.base) : undefined;
    const dirs: string[][] = [[]];
    for (const parts of dirs) {
      const dir = join(shared || loc.base, ...parts);
      try {
        if (!await plainDirectory(dir)) continue;
        for await (const entry of await opendir(dir)) {
          if (++scanned > 1800 || items.length >= 320) return { items, truncated: true };
          if (entry.isSymbolicLink() || !allowedPart(entry.name)) continue;
          if (entry.isDirectory()) {
            if (parts.length < (kind === "skill" ? 1 : 4) && identifier(entry.name))
              dirs.push([...parts, entry.name]);
            continue;
          }
          const skill = kind === "skill";
          if (!entry.isFile() || (skill ? !parts.length || entry.name !== "SKILL.md"
            : !entry.name.endsWith(".md") && !(namespace === "gemini" && entry.name.endsWith(".toml")))) continue;
          const stem = entry.name.replace(/\.(?:md|toml)$/, "");
          if (!identifier(stem)) continue;
          const file = join(dir, entry.name);
          const data = await load(file, source === "project" ? root : undefined).catch(() => undefined);
          if (!data) continue;
          const name = skill ? (identifier(data.name) ? data.name : parts[0]) : [...parts, stem].join(":");
          const id = [source, namespace, ...parts, ...(skill ? [] : [stem])].join(":");
          const key = kind + ":" + id.toLowerCase();
          if (known.has(key)) continue;
          known.add(key);
          const description = data.description.replace(/\s+/g, " ").trim().slice(0, 180);
          items.push({ kind, id, name, source, description, file, ...(shared ? { sharedFrom:loc.base } : {}) });
        }
      } catch { truncated = true; }
    }
  }
  return { items, truncated };
}

export async function expand(item: Template, args: string, root?: string) {
  if (!item.file) return item.description;
  if (item.sharedFrom) {
    const live = await sharedSkills(item.sharedFrom);
    if (!live || relative(live, dirname(dirname(item.file)))) return;
  }
  const data = await load(item.file, item.source === "project" ? root : undefined);
  if (!data) return;
  const values = args.match(/"[^"]*"|'[^']*'|\S+/g)?.map(normalize) || [];
  let size = 0;
  return data.prompt.replace(/\$ARGUMENTS\b|\{\{args\}\}|\$(\d+)\b/g, (token: string, number?: string) => {
    const value = number ? (values[Number(number) - 1] || "") : args;
    size += value.length;
    if (size > 48000) throw Error("Template too large");
    return value;
  });
}
