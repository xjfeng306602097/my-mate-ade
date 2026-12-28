// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { AdeError } from "./agents/common.js";
import { checkText, fileType, readGrantedFileChunk } from "./preview.js";

type Cursor = { offset: number, fingerprint?: string };
const pageBytes = 80 * 1024;
const guard = 4096;
const invalid = () => new AdeError(400, "分页位置无效，请从第一页重新打开。");
const stale = () => new AdeError(409, "内容已变化，请从第一页重新打开。");

export function pageCursor(body: Record<string, unknown>): Cursor {
  const offset = body.offset ?? 0;
  const fingerprint = body.fingerprint;
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 ||
      (fingerprint !== undefined && (typeof fingerprint !== "string" || !fingerprint || fingerprint.length > 256)) ||
      (offset && !fingerprint)) throw invalid();
  return {offset, fingerprint};
}

// Limit both bytes and rendered rows. Break at a line where possible, and
// never split a UTF-8 character, even for a minified single line.
function slice(bytes: Buffer, start: number, offset: number, size: number, fingerprint: string) {
  if (offset > size || (offset && offset === size) || (bytes[start] & 0xc0) === 0x80) throw invalid();
  let end = Math.min(bytes.length, start + pageBytes);
  let lines = 0, last = start;
  for (let i = start; i < end; i++) {
    if (bytes[i] === 10) {
      last = i + 1;
      if (++lines >= 800) { end = last; break; }
    }
  }
  if (end < bytes.length && last > start) end = last;
  while (end > start && (bytes[end] & 0xc0) === 0x80) end--;
  const page = bytes.subarray(start, end);
  if (!isUtf8(page)) throw new AdeError(415,"此文件不是 UTF-8 文本。");
  const next = offset + page.length;
  return {
    text:page.toString("utf8"), offset, next, size, fingerprint, truncated:next < size,
    continuation:offset > 0 && bytes[start-1] !== 10,
  };
}

export async function readTextPage(root: string, path: string, cursor: Cursor) {
  if (fileType(path)?.binary !== false) throw new AdeError(415, "仅支持分页查看 UTF-8 文本。");
  const {offset,fingerprint} = cursor;
  const from = Math.max(0,offset - guard);
  const chunk = await readGrantedFileChunk(root, resolve(root,path), from, pageBytes+guard*2, fingerprint);
  if (offset > chunk.size) throw invalid();
  const bytes = Buffer.from(chunk.chunk,"base64");
  // Inspect adjacent bytes as well, including across page boundaries.
  checkText(bytes.toString("utf8"));
  const page = slice(bytes, offset-from, offset, chunk.size, chunk.fingerprint);
  return {path, editable:false, ...page};
}

export function diffPage(root: string, path: string, scope: string | undefined, diff: string, cursor: Cursor) {
  const bytes = Buffer.from(diff);
  const fingerprint = createHash("sha256").update(JSON.stringify([root,path,scope])).update(bytes).digest("hex");
  if (cursor.fingerprint && cursor.fingerprint !== fingerprint) throw stale();
  const {text,...meta} = slice(bytes,cursor.offset,cursor.offset,bytes.length,fingerprint);
  return {path, diff:text, ...meta};
}
