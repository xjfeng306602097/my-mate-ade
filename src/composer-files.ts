// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { isUtf8 } from "node:buffer";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import ignore from "ignore";
import { checkText, fileType, safePart } from "./preview.js";

export async function plainDirectory(dir: string) {
  const info = await lstat(dir).catch(() => undefined);
  return !!info?.isDirectory() && !info.isSymbolicLink() &&
    relative(dir, await realpath(dir)) === "";
}

// Only for the fixed metadata filenames and template locations below. File
// mentions themselves are paths, never file contents or general-purpose reads.
export async function metadata(file: string, max: number) {
  const prior = await lstat(file, { bigint: true });
  if (!prior.isFile() || prior.nlink !== 1n || prior.size > max || relative(file, await realpath(file)))
    throw Error("Invalid metadata file");
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.nlink !== 1n || info.ino !== prior.ino || info.birthtimeNs !== prior.birthtimeNs ||
        (info.dev !== prior.dev && !(process.platform === "win32" && prior.dev === 0n)) ||
        info.size > max || relative(file, await realpath(file))) throw Error("Unexpected metadata file");
    const bytes = Buffer.alloc(Number(info.size));
    let offset = 0;
    while (offset < bytes.length) {
      const read = await handle.read(bytes, offset, bytes.length - offset, null);
      if (!read.bytesRead) throw Error("Incomplete metadata");
      offset += read.bytesRead;
    }
    const end = await handle.stat({ bigint: true });
    if (end.ctimeNs !== info.ctimeNs || end.size !== info.size || end.nlink !== 1n || !isUtf8(bytes))
      throw Error("Metadata changed");
    const text = bytes.toString().replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    checkText(text);
    return text;
  } finally {
    await handle.close();
  }
}

type Rules = { prefix: string; matcher: ReturnType<typeof ignore> }[];
async function nestedRules(root: string, prefix: string, inherited: Rules) {
  const matcher = ignore({ ignorecase: process.platform === "win32" });
  let found = false;
  for (const name of [".gitignore", ".ignore"]) {
    try {
      matcher.add(await metadata(join(root, prefix, name), 128 * 1024));
      found = true;
    } catch (e) {
      // If the ignore file exists but isn't safe to parse, don't index that folder.
      if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") throw e;
    }
  }
  return found ? [...inherited, { prefix, matcher }] : inherited;
}
function ignored(rules: Rules, path: string) {
  let skip = false;
  for (const { prefix, matcher } of rules) {
    const result = matcher.test(path.slice(prefix.length));
    if (result.ignored) skip = true;
    else if (result.unignored) skip = false;
  }
  return skip;
}
export function allowedPart(name: string) {
  return safePart(name) && !/[\u0080-\u009f\u200B-\u200F\u202A-\u202E\u2066-\u2069]/.test(name) &&
    !/^(?:dist|build|target|coverage|__pycache__|vendor)$/i.test(name);
}

// Only the hard-coded integration roots may contain a dot directory.
export async function includedTemplate(root: string, path: string) {
  const parts = path.split("/");
  let rules: Rules = [], prefix = "";
  for (const [index, part] of parts.entries()) {
    if (!await plainDirectory(join(root, prefix))) return false;
    rules = await nestedRules(root, prefix, rules);
    prefix += part + (index < parts.length - 1 ? "/" : "");
    if (ignored(rules, prefix)) return false;
  }
  return true;
}

// Check each selected path again, including newly added ignore rules, rather
// than trusting a completion list or the client's earlier permission grant.
export async function validMention(root: string, path: string) {
  const parts = path.split("/");
  if (path.length > 1024 || parts.length > 40 || !parts.every(allowedPart) || !fileType(path)) return false;
  let rules: Rules = [], prefix = "";
  for (const [index, part] of parts.entries()) {
    if (!await plainDirectory(join(root, prefix))) return false;
    rules = await nestedRules(root, prefix, rules);
    const folder = index < parts.length - 1;
    prefix += part + (folder ? "/" : "");
    if (ignored(rules, prefix)) return false;
  }
  const file = join(root, path);
  const stat = await lstat(file);
  return stat.isFile() && stat.nlink === 1 && relative(file, await realpath(file)) === "";
}

export async function indexFiles(root: string) {
  const paths: string[] = [];
  const queue: { prefix: string; rules: Rules }[] = [{ prefix: "", rules: [] }];
  let visited = 0, truncated = false;
  for (const folder of queue) {
    const dir = join(root, folder.prefix);
    try {
      if (!await plainDirectory(dir)) continue;
      const rules = await nestedRules(root, folder.prefix, folder.rules);
      const pending: string[] = [];
      const flush = async () => {
        const accepted = await Promise.all(pending.splice(0).map(async (path) => {
          const info = await lstat(join(root, path)).catch(() => undefined);
          return info?.isFile() && info.nlink === 1 ? path : undefined;
        }));
        for (const path of accepted) if (path) paths.push(path);
      };
      for await (const entry of await opendir(dir)) {
        if (++visited > 40000 || paths.length >= 16000) return { paths, truncated: true };
        const path = folder.prefix + entry.name;
        if (entry.isSymbolicLink() || !allowedPart(entry.name) || path.length > 1024) continue;
        if (entry.isDirectory()) {
          if (queue.length >= 2500 || path.split("/").length >= 40) { truncated = true; continue; }
          if (!ignored(rules, path + "/")) queue.push({ prefix: path + "/", rules });
        } else if (entry.isFile() && fileType(path) && !ignored(rules, path)) {
          pending.push(path);
          if (pending.length >= 32) await flush();
        }
      }
      await flush();
    } catch { truncated = true; }
  }
  return { paths, truncated };
}
