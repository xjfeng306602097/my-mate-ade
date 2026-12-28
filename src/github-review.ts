// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { type Host, type Input, refuse, text } from "./git-host.js";
import { checkText } from "./preview.js";

export const reviewReads = ["prLines", "prThreads"];
export const reviewWrites = ["prLineComment", "prReply", "prResolve"];
const pageSize = 8;
const oid = /^[a-f0-9]{40}$/;
const stale = () => refuse("PR 提交或讨论已更新，请刷新并重新核对。");
const unknown = () => refuse("未收到 GitHub 的完整确认。请先刷新讨论核对结果，不要重复提交。");

function parse(raw: string) {
  try { return JSON.parse(raw); } catch { return unknown(); }
}
function visible(value: unknown, limit: number) {
  if (typeof value !== "string") return "";
  try { checkText(value); } catch { return "（敏感内容已隐藏）"; }
  return value.length > limit ? value.slice(0,limit) + "…" : value;
}
function pathOf(value: unknown) {
  if (typeof value !== "string" || !value || value.length > 2048 || /[\u0000-\u001f]/.test(value))
    refuse("文件路径不适合行级审阅。");
  checkText(value);
  return value;
}

// GitHub uses the old line number for deletions and the new line number
// for additions and unchanged context. Never anchor against display offsets.
export function reviewLines(patch: string) {
  const rows: {text:string; side?:"LEFT"|"RIGHT"; line?:number}[] = [];
  let old = 0, next = 0, left = 0, right = 0;
  for (const value of patch.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(value);
    if (hunk) {
      if (left || right) return [];
      [old, left, next, right] = [hunk[1],hunk[2] ?? "1",hunk[3],hunk[4] ?? "1"].map(Number);
      if (![old,left,next,right].every(Number.isSafeInteger)) return [];
      rows.push({text:value});
    } else if (value.startsWith("-") && left && old) {
      rows.push({text:value, side:"LEFT", line:old++});
      left--;
    } else if (value.startsWith("+") && right && next) {
      rows.push({text:value, side:"RIGHT", line:next++});
      right--;
    } else if (value.startsWith(" ") && left && right && old && next) {
      rows.push({text:value, side:"RIGHT", line:next++});
      left--; right--; old++;
    } else if (value !== "\\ No newline at end of file" && value !== "") return [];
  }
  return left || right ? [] : rows;
}

const commentFields = "fullDatabaseId body updatedAt createdAt author { login } originalCommit { oid }";
const commentQuery = (history: boolean) => `query ${history ? "AdeThreadHistory" : "AdeThreadPage"}($thread:ID!, $after:String!) {
  node(id:$thread) { ... on PullRequestReviewThread {
    id isOutdated isResolved repository { nameWithOwner } pullRequest { number state headRefOid baseRefOid }
    comments(first:${history ? 100 : 12}, after:$after) {
      totalCount pageInfo { hasNextPage endCursor } nodes { ${history ? "fullDatabaseId updatedAt" : commentFields} }
    }
  } }
}`;
function comments(connection: any) {
  if (!Array.isArray(connection?.nodes) || !Number.isSafeInteger(connection.totalCount) ||
      connection.nodes.length > 12 || connection.totalCount < connection.nodes.length) return unknown();
  return {
    next_comment: connection.pageInfo?.hasNextPage ? connection.pageInfo.endCursor : null,
    comments: connection.nodes.map((comment:any) => ({
      author:visible(comment?.author?.login,80), at:visible(comment?.createdAt,32), body:visible(comment?.body,1600),
    })),
  };
}
const validCursor = (cursor: unknown) => typeof cursor === "string" && cursor.length <= 1024 && /^[A-Za-z0-9=+/_-]+$/.test(cursor);

const query = `query AdeThreads($owner:String!, $repo:String!, $number:Int!, $after:String) {
  repository(owner:$owner, name:$repo) {
    pullRequest(number:$number) {
      number state headRefOid baseRefOid
      reviewThreads(first:12, after:$after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id path diffSide line originalLine isOutdated isResolved viewerCanResolve viewerCanUnresolve
          viewerCanReply
          comments(first:12) { totalCount pageInfo { hasNextPage endCursor } nodes { ${commentFields} } }
        }
      }
    }
  }
}`;

export async function githubReview(host: Host, body: Input, repo: string, id: string) {
  const op = String(body.operation);
  const write = reviewWrites.includes(op);
  if (write && body.confirmed !== true) refuse("请确认后再提交到 GitHub。",400);
  const api = (endpoint: string, payload?: object) => host.gh(["api","--hostname","github.com",
    ...(payload ? ["--method","POST"] : []),endpoint,...(payload ? ["--input","-"] : [])],
    payload ? JSON.stringify(payload) : undefined).then(parse);
  const target = "repos/" + repo + "/pulls/" + id;
  const snapshot = (item: any) => {
    if (String(item?.number) !== id || !oid.test(item?.headRefOid) || !oid.test(item?.baseRefOid) ||
        item.headRefOid !== body.sha || ((write || body.base_sha != null) && item.baseRefOid !== body.base_sha) ||
        (write && item.state !== "OPEN")) stale();
    return {sha:item.headRefOid as string, base_sha:item.baseRefOid as string, open:item.state === "OPEN"};
  };
  const current = async () => snapshot(parse(await host.gh(["pr","view",id,"--repo","github.com/"+repo,
    "--json","number,state,headRefOid,baseRefOid"])));

  if (op === "prLines" || op === "prLineComment") {
    const page = body.page ?? 1;
    if (typeof page !== "number" || !Number.isSafeInteger(page) || page < 1 || page > 375) refuse("页码无效。",400);
    const before = await current();
    const list = await api(target + "/files?per_page=" + pageSize + "&page=" + page);
    if (!Array.isArray(list) || list.length > pageSize) return unknown();
    const files = list.map(file => {
      const path = pathOf(file.filename);
      const patch = typeof file.patch === "string" ? file.patch : "";
      checkText(patch);
      const rows = patch.length <= 80000 ? reviewLines(patch) : [];
      const truncated = rows.length > 800 || patch.length > 80000;
      return {path, rows:rows.slice(0,800), truncated};
    });
    const after = await current();
    if (before.base_sha !== after.base_sha) stale();
    if (!write) return {...after, files, page, next: list.length === pageSize && page < 375};
    const path = pathOf(body.path);
    const {line, side} = body;
    if (!files.find(file => file.path === path)?.rows.some(row => row.line && row.line === line && row.side === side))
      refuse("所选行不在当前差异内，请重新选择。",400);
    const result = await api(target + "/comments", {
      commit_id: after.sha, path, side, line, body: text(body.feedback,4000),
    });
    if (!result?.id || result.path !== path || result.commit_id !== after.sha || result.side !== side || result.line !== line)
      return unknown();
    return {message:"已发布行级评论。", comment_id:result.id};
  }

  const cursor = body.cursor ?? null;
  if (cursor !== null && !validCursor(cursor))
    refuse("讨论分页标记无效。",400);
  const [owner,name] = repo.split("/");
  const res = await api("graphql", {query,variables:{owner,repo:name,number:Number(id),after:cursor}});
  if (res?.errors?.length) refuse("无法读取此仓库的行级讨论，请检查 GitHub 权限。");
  const pr = res?.data?.repository?.pullRequest;
  const state = snapshot(pr);
  const connection = pr?.reviewThreads;
  if (!Array.isArray(connection?.nodes)) return unknown();
  // Resolve a global node only after finding it in the requested PR. Each
  // additional page must still belong to the same repository and commits.
  const readPage = async (thread: any, after: string, history: boolean) => {
    const response = await api("graphql",{query:commentQuery(history),variables:{thread:thread.id, after}});
    const item = response?.data?.node;
    if (response?.errors?.length || item?.id !== thread.id || item.repository?.nameWithOwner?.toLowerCase() !== repo.toLowerCase() ||
        item.comments?.totalCount !== thread.count || item.isResolved !== thread.resolved ||
        item.pullRequest?.baseRefOid !== state.base_sha || (item.isOutdated && !thread.outdated)) return stale();
    snapshot(item.pullRequest);
    return item.comments;
  };
  const threads = [];
  for (const item of connection.nodes) {
    if (!item?.id || !Array.isArray(item.comments?.nodes)) return unknown();
    if ((write || body.comment_cursor != null) && item.id !== body.thread_id) continue;
    const first = item.comments.nodes[0];
    const original = first?.originalCommit?.oid;
    // GitHub returns BigInt as a string. Never round an ID when building a REST endpoint.
    const raw = String(first?.fullDatabaseId ?? "");
    const rootId = /^[1-9]\d{0,15}$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : undefined;
    const outdated = !!item.isOutdated || !item.line;
    const thread = {
      id: item.id, path: pathOf(item.path), line: item.line || item.originalLine, side: item.diffSide,
      resolved: !!item.isResolved, outdated, can_toggle: !!(item.isResolved ? item.viewerCanUnresolve : item.viewerCanResolve),
      original_sha: oid.test(original) ? original : "", root_id:rootId, count: item.comments.totalCount,
      can_reply: item.viewerCanReply === true && rootId != null,
      ...comments(item.comments),
    };
    // Editing a middle reply need not change the count, first page or last
    // reply. Include all remaining IDs and edit times, without loading bodies.
    const hash = createHash("sha256").update(JSON.stringify(item.comments.nodes));
    const seen = new Set<string>();
    let after = thread.next_comment;
    let count = thread.comments.length;
    while (after != null) {
      if (!validCursor(after) || seen.has(after) || count >= thread.count) return stale();
      seen.add(after);
      const more = await readPage(thread, after, true);
      if (!Array.isArray(more.nodes) || !more.nodes.length || more.nodes.length > 100) return stale();
      for (const node of more.nodes) {
        if (!node?.fullDatabaseId || !node.updatedAt) return stale();
        hash.update(JSON.stringify([String(node.fullDatabaseId),node.updatedAt]));
      }
      count += more.nodes.length;
      after = more.pageInfo?.hasNextPage ? more.pageInfo.endCursor : null;
    }
    if (count !== thread.count) return stale();
    threads.push({...thread,revision:hash.digest("hex")});
  }
  if (op === "prThreads" && body.comment_cursor == null)
    return {...state, threads, next:connection.pageInfo?.hasNextPage ? connection.pageInfo.endCursor : null};
  const thread = threads.find((t: any) => t.id === body.thread_id);
  if (!thread || (write && thread.outdated) || thread.resolved !== body.was_resolved || thread.count !== body.comment_count ||
      thread.revision !== body.thread_revision || thread.path !== body.path || thread.line !== body.line || thread.side !== body.side)
    return stale();
  if (op === "prThreads") {
    if (!validCursor(body.comment_cursor)) refuse("评论分页标记无效。",400);
    const page = comments(await readPage(thread, String(body.comment_cursor), false));
    if (page.next_comment === body.comment_cursor) return unknown();
    return {...state, thread_id:thread.id, ...page};
  }
  if (op === "prReply") {
    if (!thread.can_reply) refuse("当前账号无权回复此讨论，或评论编号无效。",403);
    const result = await api(target + "/comments/" + thread.root_id + "/replies", {body:text(body.feedback,4000)});
    if (!result?.id || result.in_reply_to_id !== thread.root_id) return unknown();
    return {message:"已回复讨论。", comment_id:result.id};
  }
  if (op !== "prResolve" || !thread.can_toggle || body.resolve !== !thread.resolved)
    refuse("无法更改此讨论状态，请刷新并检查权限。",403);
  const mutation = body.resolve ? "resolveReviewThread" : "unresolveReviewThread";
  const response = await api("graphql", {variables:{id:thread.id}, query:
    "mutation AdeState($id:ID!) { "+mutation+"(input:{threadId:$id}) { thread { id isResolved } } }"});
  const updated = response?.data?.[mutation]?.thread;
  if (response?.errors?.length || updated?.id !== thread.id || updated.isResolved !== body.resolve) return unknown();
  return {message:body.resolve ? "讨论已解决。" : "讨论已重新打开。"};
}
