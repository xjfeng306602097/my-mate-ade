// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { branch, type GitProvider, type Host, type Input, refuse, text } from "./git-host.js";
import { githubReview, reviewReads, reviewWrites } from "./github-review.js";
import { ciLogExcerpt } from "./ci-log.js";
import { checkText } from "./preview.js";

function number(value:unknown) {
  if(typeof value!=="number" || !Number.isSafeInteger(value) || value<1) refuse("PR 编号无效。",400);
  return String(value);
}
function parse(raw:string) {
  try { return JSON.parse(raw); } catch { refuse("GitHub 响应无效，请刷新。"); }
}
function clean(value:unknown,limit=140) {
  if(typeof value!=="string") return "";
  try { checkText(value); } catch { return "（敏感内容已隐藏）"; }
  return value.slice(0,limit)+(value.length>limit?"…":"");
}
function rows(value:unknown) { return Array.isArray(value)?value.slice(0,100):[]; }
const failedCheck = /^(failure|failed|error|timed_out|cancell?ed|startup_failure)$/i;
const actionId = /^[1-9]\d{0,19}$/;

// A status may link to another service or repository. Only extract IDs from the
// exact GitHub Actions path for this PR's origin, never from a query parameter.
function checks(item:any, repo:string): Array<{name:string; state:string; run_id?:string; job_id?:string}> {
  return rows(item.statusCheckRollup).map(row=>{
    const name=clean(row?.name||row?.context);
    const state=clean(row?.conclusion||row?.state||row?.status);
    const url=row?.detailsUrl || row?.targetUrl;
    const match=typeof url==="string" && /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/actions\/runs\/([1-9]\d{0,19})(?:\/job\/([1-9]\d{0,19}))?\/?(?:[?#].*)?$/i.exec(url);
    if(!match || match[1].toLowerCase()!==repo.toLowerCase()) return {name,state};
    return {name,state,run_id:match[2],...(match[3] && {job_id:match[3]})};
  });
}
function selectedCheck(item:any, repo:string, input:Input) {
  const {run_id:run, job_id:job, check_name:name}=input;
  for(const id of [run,job]) {
    if(id!==undefined && (typeof id!=="string" || !actionId.test(id))) refuse("无效的 GitHub Actions 编号。",400);
  }
  const matches=checks(item,repo).filter(c=>failedCheck.test(c.state)
    && (run===undefined || c.run_id===run) && (job===undefined || c.job_id===job)
    && (name===undefined || c.name===name));
  if(matches.length>1) refuse("存在多个匹配的失败检查，请刷新后选择指定的检查项。");
  const check=matches[0];
  if(!check?.run_id) refuse("该检查未关联当前 PR 的失败运行，请刷新检查列表或手动粘贴日志。");
  return {...check,run_id:check.run_id};
}
async function failedLog(host:Host,repo:string,body:Input,item:any,read:(id:string)=>Promise<any>) {
  const check=selectedCheck(item,repo,body);
  const args=["--repo","github.com/"+repo];
  const fields="databaseId,headSha,attempt,status,conclusion"+(check.job_id?",jobs":"");
  const run=parse(await host.gh(["run","view",check.run_id,"--json",fields,...args]));
  if(String(run?.databaseId)!==check.run_id || !/^[a-f\d]{40}$/.test(run?.headSha) ||
     run.status!=="completed" || !Number.isSafeInteger(run.attempt) || run.attempt<1 ||
     (body.run_attempt!==undefined && body.run_attempt!==run.attempt))
    refuse("无法核对当前运行或运行已重试，请刷新 CI。");
  if(check.job_id) {
    const job=Array.isArray(run.jobs) && run.jobs.find((j:any)=>String(j?.databaseId)===check.job_id);
    if(!job || !failedCheck.test(job.conclusion)) refuse("该任务不属于当前失败运行，请刷新 CI。");
  } else if(!failedCheck.test(run.conclusion)) {
    refuse("当前运行没有失败日志，请刷新 CI。");
  }

  const id=number(item.number);
  // GitHub can test a synthetic merge commit rather than the PR head. Its
  // identity is server-owned and can change when the base branch advances.
  const verifyCommit=async()=>{
    if(run.headSha===item.headRefOid) return;
    const pr=parse(await host.gh(["api","--hostname","github.com","repos/"+repo+"/pulls/"+id]));
    if(pr?.number!==item.number || pr.state!=="open" || pr.head?.sha!==item.headRefOid ||
       pr.mergeable!==true || pr.merge_commit_sha!==run.headSha)
      refuse("CI 运行与当前 PR 的提交或合并测试版本不匹配，请刷新。");
  };
  await verifyCommit();
  const target=check.job_id ? ["--job",check.job_id] : [check.run_id,"--attempt",String(run.attempt)];
  const rawLog=await host.gh(["run","view",...target,"--log-failed",...args]);
  const latest=await read(id);
  if(latest?.number!==item.number || latest.headRefOid!==item.headRefOid)
    refuse("读取日志期间 PR 已更新，请刷新 CI。");
  const current=selectedCheck(latest,repo,body);
  if(current.run_id!==check.run_id || current.job_id!==check.job_id || current.name!==check.name)
    refuse("读取日志期间 CI 检查已变化，请刷新。");
  await verifyCommit();
  // A rerun retains its run URL and SHA. A job-specific URL identifies one
  // execution, but a run-only link can silently advance to a new attempt.
  if(!check.job_id) {
    const after=parse(await host.gh(["run","view",check.run_id,"--json",fields,...args]));
    if(String(after?.databaseId)!==check.run_id || after.headSha!==run.headSha ||
       after.status!=="completed" || after.attempt!==run.attempt || !failedCheck.test(after.conclusion))
      refuse("读取日志期间 CI 运行已重试或状态发生变化，请刷新。");
  }
  const sanitized=rawLog.replace(/(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._-]{20,})/g,"[REDACTED]");
  const truncated=sanitized.length>24000;
  return {run_id:check.run_id,run_attempt:run.attempt,log:ciLogExcerpt(sanitized,24000),truncated};
}
function summary(item:any) {
  return {number:Number(number(item.number)),title:clean(item.title),head:clean(item.headRefName),base:clean(item.baseRefName),
    sha:clean(item.headRefOid),author:clean(item.author?.login),draft:!!item.isDraft,state:clean(item.state),
    decision:clean(item.reviewDecision),merge:clean(item.mergeStateStatus)};
}
export type TaskTrackerProvider = GitProvider | "linear" | "jira";

export type ParsedTaskRef = {
  kind: "issue" | "pr";
  number: number;
  issueKey?: string;
  slug?: string;
  workspace?: string;
  repo?: string;
  provider?: TaskTrackerProvider;
  host?: string;
};

export function parseTaskRef(
  input: Input,
  expectedRepo?: string,
  expectedProvider?: GitProvider,
  expectedHost?: string
): ParsedTaskRef {
  const assertExpectedProvider = (actual: GitProvider) => {
    if (expectedProvider && actual !== expectedProvider) {
      refuse(`链接所属平台（${actual}）与当前项目远端平台（${expectedProvider}）不一致。`, 400);
    }
  };
  const rawUrl = typeof input.url === "string" ? input.url.trim() : "";
  if (rawUrl) {
    const linearUrl = /^https:\/\/linear\.app\/([\w-]+)\/issue\/([A-Za-z][A-Za-z0-9]{0,11}-([1-9]\d{0,7}))(?:\/([\w-]+))?\/?(?:[?#].*)?$/i.exec(rawUrl);
    if (linearUrl) {
      return {
        kind: "issue",
        number: Number(linearUrl[3]),
        issueKey: linearUrl[2].toUpperCase(),
        workspace: linearUrl[1],
        ...(linearUrl[4] ? { slug: linearUrl[4].toLowerCase() } : {}),
        provider: "linear",
        host: "linear.app",
      };
    }
    const linearShort = /^linear[:\s]+#?([A-Za-z][A-Za-z0-9]{0,11}-([1-9]\d{0,7}))$/i.exec(rawUrl);
    if (linearShort) {
      return {
        kind: "issue",
        number: Number(linearShort[2]),
        issueKey: linearShort[1].toUpperCase(),
        provider: "linear",
        host: "linear.app",
      };
    }
    const jiraBrowse = /^https:\/\/([\w.-]+)\/(?:browse|jira\/software\/(?:c\/)?projects\/[\w-]+\/(?:boards\/\d+\/)?issues)\/([A-Za-z][A-Za-z0-9_]{0,15}-([1-9]\d{0,7}))\/?(?:[?#].*)?$/i.exec(rawUrl);
    const jiraQuery = !jiraBrowse
      ? /^https:\/\/([\w.-]+)\/jira\/[^\s?#]*?[?&]selectedIssue=([A-Za-z][A-Za-z0-9_]{0,15}-([1-9]\d{0,7}))(?:&[^\s#]*)?(?:#.*)?$/i.exec(rawUrl)
      : null;
    const jiraHit = jiraBrowse || jiraQuery;
    if (jiraHit) {
      const hostDomain = jiraHit[1].toLowerCase();
      if (hostDomain === "github.com" || hostDomain === "gitee.com" || hostDomain === "linear.app") {
        refuse("请输入有效的 Jira 工单链接。", 400);
      }
      return {
        kind: "issue",
        number: Number(jiraHit[3]),
        issueKey: jiraHit[2].toUpperCase(),
        provider: "jira",
        host: hostDomain,
      };
    }
    const jiraShort = /^jira[:\s]+#?([A-Za-z][A-Za-z0-9_]{0,15}-([1-9]\d{0,7}))$/i.exec(rawUrl);
    if (jiraShort) {
      let configuredHost = "";
      try {
        const base = process.env.JIRA_BASE_URL?.trim();
        if (base) configuredHost = new URL(base).host.toLowerCase();
      } catch { /* ignore malformed env */ }
      return {
        kind: "issue",
        number: Number(jiraShort[2]),
        issueKey: jiraShort[1].toUpperCase(),
        provider: "jira",
        ...(configuredHost ? { host: configuredHost } : {}),
      };
    }
    const ghMatch = /^https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(issues|pull)\/([1-9]\d{0,8})(?:\/[^\s?#]*)?(?:[?#].*)?$/i.exec(rawUrl);
    if (ghMatch) {
      assertExpectedProvider("github");
      const repoFromUrl = ghMatch[1].replace(/\.git$/i, "");
      if (expectedRepo && repoFromUrl.toLowerCase() !== expectedRepo.toLowerCase()) {
        refuse(`链接所属仓库（${repoFromUrl}）与当前项目远端（${expectedRepo}）不一致。`, 400);
      }
      return {
        kind: ghMatch[2].toLowerCase() === "pull" ? "pr" : "issue",
        number: Number(ghMatch[3]),
        repo: repoFromUrl,
        provider: "github",
        host: "github.com",
      };
    }
    const glMatch = /^https?:\/\/([\w.-]+)\/([\w.-]+(?:\/[\w.-]+)+)\/-\/(issues|merge_requests)\/([1-9]\d{0,8})(?:\/[^\s?#]*)?(?:[?#].*)?$/i.exec(rawUrl);
    if (glMatch) {
      assertExpectedProvider("gitlab");
      const hostDomain = glMatch[1].toLowerCase();
      const targetGlHost = (expectedHost || "gitlab.com").toLowerCase();
      if (hostDomain !== targetGlHost) {
        refuse(`GitLab 链接域名（${hostDomain}）与当前项目远端域名（${targetGlHost}）不一致，已拦截以防凭据外泄。`, 400);
      }
      const repoFromUrl = glMatch[2].replace(/\.git$/i, "");
      if (expectedRepo && repoFromUrl.toLowerCase() !== expectedRepo.toLowerCase()) {
        refuse(`链接所属仓库（${repoFromUrl}）与当前项目远端（${expectedRepo}）不一致。`, 400);
      }
      return {
        kind: glMatch[3].toLowerCase() === "merge_requests" ? "pr" : "issue",
        number: Number(glMatch[4]),
        repo: repoFromUrl,
        provider: "gitlab",
        host: hostDomain,
      };
    }
    const giteeMatch = /^https?:\/\/gitee\.com\/([\w.-]+\/[\w.-]+)\/(issues|pulls)\/([A-Za-z0-9]+)(?:\/[^\s?#]*)?(?:[?#].*)?$/i.exec(rawUrl);
    if (giteeMatch) {
      assertExpectedProvider("gitee");
      const repoFromUrl = giteeMatch[1].replace(/\.git$/i, "");
      if (expectedRepo && repoFromUrl.toLowerCase() !== expectedRepo.toLowerCase()) {
        refuse(`链接所属仓库（${repoFromUrl}）与当前项目远端（${expectedRepo}）不一致。`, 400);
      }
      const isPr = giteeMatch[2].toLowerCase() === "pulls";
      const token = giteeMatch[3];
      const numeric = /^[1-9]\d{0,8}$/.test(token) ? Number(token) : 0;
      if (isPr && !numeric) refuse("请输入有效的 Gitee PR 编号。", 400);
      return {
        kind: isPr ? "pr" : "issue",
        number: numeric || Number.parseInt(token, 36) % 1000000 || 1,
        issueKey: token,
        repo: repoFromUrl,
        provider: "gitee",
        host: "gitee.com",
      };
    }
    const shortGiteeIssue = expectedProvider === "gitee" ? /^(?:issue\s*)?#?([A-Za-z][A-Za-z0-9]{3,15})$/i.exec(rawUrl) : null;
    if (shortGiteeIssue) {
      const token = shortGiteeIssue[1];
      return {
        kind: "issue",
        number: Number.parseInt(token, 36) % 1000000 || 1,
        issueKey: token,
        provider: "gitee",
      };
    }
    const shortMatch = /^(?:(issue|pr|mr)\s*)?#?([1-9]\d{0,8})$/i.exec(rawUrl);
    if (shortMatch) {
      const tag = shortMatch[1]?.toLowerCase();
      return {
        kind: tag === "pr" || tag === "mr" ? "pr" : "issue",
        number: Number(shortMatch[2]),
        provider: expectedProvider,
      };
    }
    refuse("请输入有效的 GitHub / GitLab / Gitee / Linear / Jira 工单或 PR/MR 链接（如 https://github.com/owner/repo/issues/123、https://linear.app/team/issue/ENG-12 或 https://org.atlassian.net/browse/PROJ-12）。", 400);
  }
  const kind = input.kind === "pr" || input.kind === "mr" ? "pr" : input.kind === "issue" ? "issue" : null;
  if (!kind) refuse("请指定有效的任务来源类型（issue 或 pr/mr）。", 400);
  const rawIssueKey = kind === "issue"
    ? (typeof input.issue_key === "string" && input.issue_key.trim()
        ? input.issue_key.trim()
        : expectedProvider === "gitee" && typeof input.number === "string" && /^[A-Za-z0-9]{2,16}$/.test(input.number.trim())
          ? input.number.trim()
          : "")
    : "";
  if (rawIssueKey) {
    if (!/^[A-Za-z0-9]{1,16}$/.test(rawIssueKey)) refuse("Issue 编号格式无效。", 400);
    const numeric = /^[1-9]\d{0,8}$/.test(rawIssueKey) ? Number(rawIssueKey) : 0;
    return {
      kind: "issue",
      number: numeric || Number.parseInt(rawIssueKey, 36) % 1000000 || 1,
      issueKey: rawIssueKey,
      provider: expectedProvider,
    };
  }
  const num = Number(number(input.number));
  return { kind, number: num, provider: expectedProvider };
}

export function parseGithubTaskRef(
  input: Input,
  expectedRepo?: string
): { kind: "issue" | "pr"; number: number; repo?: string } {
  const parsed = parseTaskRef(input, expectedRepo, "github");
  return { kind: parsed.kind, number: parsed.number, ...(parsed.repo ? { repo: parsed.repo } : {}) };
}

const SECRET_LOG_RE = /(?:glpat-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._-]{20,})/g;

async function giteeApi(path: string, method = "GET", payload?: Record<string, unknown>, fetchImpl: typeof fetch = fetch) {
  const token = process.env.GITEE_TOKEN?.trim() || "";
  const url = `https://gitee.com/api/v5/${path}` + (token && method === "GET" ? `${path.includes("?") ? "&" : "?"}access_token=${encodeURIComponent(token)}` : "");
  const init: RequestInit = {
    method,
    headers: { accept: "application/json", ...(payload ? { "content-type": "application/json" } : {}) },
    signal: AbortSignal.timeout(12000),
    ...(payload ? { body: JSON.stringify(token ? { access_token: token, ...payload } : payload) } : {}),
  };
  const res = await fetchImpl(url, init);
  if (!res.ok) refuse(`Gitee API 请求失败（HTTP ${res.status}）${!token ? "，私有仓库请配置 GITEE_TOKEN 环境变量" : ""}。`);
  return await res.json();
}

function humanizeSlug(slug?: string): string {
  if (!slug) return "";
  const words = slug.replace(/[-_]+/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : "";
}

function sanitizeBranchSlug(prefix: string, issueKey: string, extraSlug?: string): string {
  const tail = extraSlug ? "-" + extraSlug.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28) : "";
  return `${prefix}/${issueKey.toLowerCase()}${tail}`.replace(/-+$/g, "");
}

function extractJiraAdfText(node: unknown): string {
  if (!node) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(extractJiraAdfText).filter(Boolean).join(" ");
  if (typeof node === "object") {
    const rec = node as Record<string, unknown>;
    if (typeof rec.text === "string") return rec.text;
    if (Array.isArray(rec.content)) {
      const sep = rec.type === "paragraph" || rec.type === "heading" || rec.type === "listItem" ? "\n" : "";
      return rec.content.map(extractJiraAdfText).join("") + sep;
    }
  }
  return "";
}

export async function readTaskRef(
  host: Host,
  body: Input,
  repo: string,
  provider: GitProvider = "github",
  hostDomain = provider === "gitlab" ? "gitlab.com" : provider === "gitee" ? "gitee.com" : "github.com",
  fetchImpl: typeof fetch = fetch
) {
  const ref = parseTaskRef(body, repo || undefined, repo ? provider : undefined, repo ? hostDomain : undefined);
  const effectiveProvider = ref.provider ?? provider;
  const effectiveHost = ref.host ?? hostDomain;

  if (effectiveProvider === "linear") {
    const key = ref.issueKey || `ISSUE-${ref.number}`;
    let title = humanizeSlug(ref.slug) || `Linear 工单 ${key}`;
    let description = "";
    let state = "Todo";
    let labels: string[] = [];
    let url = ref.workspace
      ? `https://linear.app/${ref.workspace}/issue/${key}${ref.slug ? "/" + ref.slug : ""}`
      : `https://linear.app/issue/${key}`;
    const apiKey = process.env.LINEAR_API_KEY?.trim() || "";
    if (apiKey) {
      try {
        const res = await fetchImpl("https://api.linear.app/graphql", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            authorization: apiKey,
          },
          body: JSON.stringify({
            query: "query AdeIssue($id: String!) { issue(id: $id) { identifier title description url state { name } labels { nodes { name } } } }",
            variables: { id: key },
          }),
          signal: AbortSignal.timeout(8000),
        });
        if (res.ok) {
          const data = (await res.json()) as any;
          const it = data?.data?.issue;
          if (it) {
            if (it.title) title = clean(it.title, 180) || title;
            if (it.description) description = clean(it.description, 3200);
            if (it.state?.name) state = clean(it.state.name, 32) || state;
            if (typeof it.url === "string" && /^https:\/\/linear\.app\//i.test(it.url)) url = it.url;
            if (Array.isArray(it.labels?.nodes)) {
              labels = it.labels.nodes.map((l: any) => clean(l?.name, 40)).filter(Boolean).slice(0, 8);
            }
          }
        }
      } catch { /* Graceful zero-config fallback when offline or token lacks scope */ }
    }
    const prompt = [
      `请解决 Linear 工单 ${key}：${title}`,
      labels.length ? `标签：${labels.join(", ")}` : "",
      description ? `工单描述：\n${description}` : "",
      `参考链接：${url}`,
      "要求：定位根因、在当前隔离工作树内完成最小化实现，并补充或运行相关测试验证。",
    ].filter(Boolean).join("\n\n");
    return {
      kind: "issue" as const,
      provider: "linear" as const,
      number: ref.number,
      issueKey: key,
      branchSlug: sanitizeBranchSlug("linear", key, ref.slug),
      title,
      description,
      labels,
      state,
      author: "",
      url,
      prompt,
    };
  }

  if (effectiveProvider === "jira") {
    const key = ref.issueKey || `JIRA-${ref.number}`;
    const jiraHost = ref.host || "";
    let configuredHost = "";
    try {
      const envBase = process.env.JIRA_BASE_URL?.trim();
      if (envBase) configuredHost = new URL(envBase).host.toLowerCase();
    } catch { /* ignore */ }
    if (!configuredHost && process.env.JIRA_HOST?.trim()) {
      configuredHost = process.env.JIRA_HOST.trim().toLowerCase();
    }
    const targetHost = jiraHost || configuredHost;
    let title = `Jira 工单 ${key}`;
    let description = "";
    let state = "Open";
    let labels: string[] = [];
    let author = "";
    const url = targetHost ? `https://${targetHost}/browse/${key}` : `jira:${key}`;
    // Security: ONLY transmit Jira credentials when the ticket host matches the configured trusted JIRA_BASE_URL / JIRA_HOST.
    const pat = process.env.JIRA_PAT?.trim() || "";
    const apiToken = process.env.JIRA_API_TOKEN?.trim() || "";
    const email = process.env.JIRA_USER_EMAIL?.trim() || "";
    const canAuth = Boolean(targetHost && configuredHost && targetHost.toLowerCase() === configuredHost && (pat || (apiToken && email)));
    if (canAuth) {
      try {
        const authHeader = pat
          ? `Bearer ${pat}`
          : `Basic ${Buffer.from(`${email}:${apiToken}`, "utf8").toString("base64")}`;
        const res = await fetchImpl(`https://${targetHost}/rest/api/3/issue/${encodeURIComponent(key)}?fields=summary,description,status,labels,reporter`, {
          method: "GET",
          headers: { accept: "application/json", authorization: authHeader },
          redirect: "error",
          signal: AbortSignal.timeout(8000),
        });
        if (res.ok) {
          const it = (await res.json()) as any;
          const fields = it?.fields;
          if (fields?.summary) title = clean(fields.summary, 180) || title;
          const rawDesc = typeof fields?.description === "string" ? fields.description : extractJiraAdfText(fields?.description);
          if (rawDesc) description = clean(rawDesc.trim(), 3200);
          if (fields?.status?.name) state = clean(fields.status.name, 32) || state;
          if (fields?.reporter?.displayName) author = clean(fields.reporter.displayName, 64);
          if (Array.isArray(fields?.labels)) {
            labels = fields.labels.map((l: any) => clean(String(l), 40)).filter(Boolean).slice(0, 8);
          }
        }
      } catch { /* Graceful zero-config fallback */ }
    }
    const prompt = [
      `请解决 Jira 工单 ${key}：${title}`,
      labels.length ? `标签：${labels.join(", ")}` : "",
      description ? `工单描述：\n${description}` : "",
      targetHost ? `参考链接：${url}` : "",
      "要求：定位根因、在当前隔离工作树内完成最小化实现，并补充或运行相关测试验证。",
    ].filter(Boolean).join("\n\n");
    return {
      kind: "issue" as const,
      provider: "jira" as const,
      number: ref.number,
      issueKey: key,
      branchSlug: sanitizeBranchSlug("jira", key),
      title,
      description,
      labels,
      state,
      author,
      url,
      prompt,
    };
  }

  if (!repo) {
    refuse("GitHub / GitLab / Gitee 任务需要配置对应的 origin 远端仓库地址；Linear 或 Jira 工单可直接粘贴工单链接。", 400);
  }

  if (effectiveProvider === "gitlab") {
    const sub = ref.kind === "pr" ? "mr" : "issue";
    const it = parse(await host.glab([sub, "view", String(ref.number), "--output", "json", "-R", `${effectiveHost}/${repo}`]));
    const num = Number(number(it.iid ?? it.number ?? ref.number));
    const title = clean(it.title, 180);
    const description = clean(it.description, 3200);
    const headRef = clean(it.source_branch, 100);
    const baseRef = clean(it.target_branch, 100);
    const labels = Array.isArray(it.labels) ? it.labels.map((l: any) => clean(typeof l === "string" ? l : l?.name, 40)).filter(Boolean).slice(0, 8) : [];
    const prompt = ref.kind === "pr"
      ? [`请审阅并跟进 GitLab MR !${num}（${headRef} → ${baseRef}）：${title}`, description ? `MR 说明：\n${description}` : "", "要求：在当前检出的隔离工作树中核对变更并完善代码与测试。"].filter(Boolean).join("\n\n")
      : [`请解决 GitLab Issue #${num}：${title}`, labels.length ? `标签：${labels.join(", ")}` : "", description ? `问题描述：\n${description}` : "", "要求：定位根因、在当前隔离工作树内完成最小化实现并验证测试。"].filter(Boolean).join("\n\n");
    return {
      kind: ref.kind,
      provider: "gitlab" as const,
      number: num,
      title,
      description,
      ...(ref.kind === "pr" ? { head: headRef, base: baseRef, sha: clean(it.sha ?? it.diff_refs?.head_sha, 64) } : { labels }),
      state: clean(it.state, 32),
      author: clean(it.author?.username ?? it.author?.name, 64),
      url: `https://${effectiveHost}/${repo}/-/${ref.kind === "pr" ? "merge_requests" : "issues"}/${num}`,
      prompt,
    };
  }

  if (effectiveProvider === "gitee") {
    const key = ref.issueKey || String(ref.number);
    const it = (await giteeApi(`repos/${repo}/${ref.kind === "pr" ? "pulls" : "issues"}/${encodeURIComponent(key)}`, "GET", undefined, fetchImpl)) as any;
    const title = clean(it?.title, 180);
    const description = clean(it?.body, 3200);
    const headRef = clean(it?.head?.ref, 100);
    const baseRef = clean(it?.base?.ref, 100);
    const prompt = ref.kind === "pr"
      ? [`请审阅并跟进 Gitee PR !${ref.number}（${headRef} → ${baseRef}）：${title}`, description ? `PR 说明：\n${description}` : "", "要求：在当前检出的隔离工作树中核对变更并完善代码与测试。"].filter(Boolean).join("\n\n")
      : [`请解决 Gitee Issue #${key}：${title}`, description ? `问题描述：\n${description}` : "", "要求：定位根因、在当前隔离工作树内完成最小化实现并验证测试。"].filter(Boolean).join("\n\n");
    return {
      kind: ref.kind,
      provider: "gitee" as const,
      number: ref.number,
      title,
      description,
      ...(ref.kind === "pr" ? { head: headRef, base: baseRef, sha: clean(it?.head?.sha, 64) } : {}),
      state: clean(it?.state, 32),
      author: clean(it?.user?.login ?? it?.user?.name, 64),
      url: `https://gitee.com/${repo}/${ref.kind === "pr" ? "pulls" : "issues"}/${key}`,
      prompt,
    };
  }

  if (ref.kind === "issue") {
    const it = parse(
      await host.gh([
        "issue", "view", String(ref.number),
        "--json", "number,title,body,author,labels,state,url",
        "--repo", "github.com/" + repo,
      ])
    );
    const num = Number(number(it.number));
    const title = clean(it.title, 180);
    const description = clean(it.body, 3200);
    const labels = Array.isArray(it.labels) ? it.labels.map((l: any) => clean(l?.name, 40)).filter(Boolean).slice(0, 8) : [];
    const prompt = [
      `请解决 GitHub Issue #${num}：${title}`,
      labels.length ? `标签：${labels.join(", ")}` : "",
      description ? `问题描述：\n${description}` : "",
      "要求：定位根因、在当前隔离工作树内完成最小化实现，并补充或运行相关测试验证。",
    ].filter(Boolean).join("\n\n");
    return {
      kind: "issue" as const,
      provider: "github" as const,
      number: num,
      title,
      description,
      state: clean(it.state, 32),
      author: clean(it.author?.login, 64),
      labels,
      url: `https://github.com/${repo}/issues/${num}`,
      prompt,
    };
  }
  const it = parse(
    await host.gh([
      "pr", "view", String(ref.number),
      "--json", "number,title,body,headRefName,baseRefName,headRefOid,author,state,url",
      "--repo", "github.com/" + repo,
    ])
  );
  const num = Number(number(it.number));
  const title = clean(it.title, 180);
  const description = clean(it.body, 3200);
  const headRef = clean(it.headRefName, 100);
  const baseRef = clean(it.baseRefName, 100);
  const prompt = [
    `请审阅并跟进 GitHub PR #${num}（${headRef} → ${baseRef}）：${title}`,
    description ? `PR 说明：\n${description}` : "",
    "要求：在当前检出的隔离工作树中核对变更、排查潜在边界问题，并按需完善代码与测试。",
  ].filter(Boolean).join("\n\n");
  return {
    kind: "pr" as const,
    provider: "github" as const,
    number: num,
    title,
    description,
    head: headRef,
    base: baseRef,
    sha: clean(it.headRefOid, 64),
    state: clean(it.state, 32),
    author: clean(it.author?.login, 64),
    url: `https://github.com/${repo}/pull/${num}`,
    prompt,
  };
}

export async function pullRequest(
  host:Host,
  body:Input,
  repo:string,
  current:string,
  head:string,
  provider: GitProvider = "github",
  hostDomain = provider === "gitlab" ? "gitlab.com" : provider === "gitee" ? "gitee.com" : "github.com",
  fetchImpl: typeof fetch = fetch
) {
  if ([...reviewReads, ...reviewWrites].includes(String(body.operation))) {
    if (provider !== "github" || hostDomain !== "github.com") refuse("行级讨论目前仅支持 GitHub。",400);
    return githubReview(host, body, repo, number(body.number));
  }
  if (provider === "gitlab") {
    const repoArg = ["-R", `${hostDomain}/${repo}`];
    const encodedRepo = encodeURIComponent(repo);
    const readMr = async (mrId: string) => parse(await host.glab(["mr", "view", mrId, "--output", "json", ...repoArg]));
    if (body.operation === "prs") {
      const list = parse(await host.glab(["mr", "list", "--output", "json", "--per-page", "40", ...repoArg]));
      const pulls = rows(list).map((it) => ({
        number: Number(number(it.iid)),
        title: clean(it.title),
        head: clean(it.source_branch),
        base: clean(it.target_branch),
        sha: clean(it.sha ?? it.diff_refs?.head_sha),
        author: clean(it.author?.username ?? it.author?.name),
        draft: Boolean(it.draft || it.work_in_progress),
        state: clean(it.state).toUpperCase(),
        decision: "",
        merge: clean(it.merge_status),
      }));
      return { pulls };
    }
    if (body.operation === "issues") {
      const raw = parse(await host.glab(["issue", "list", "--output", "json", "--per-page", "30", ...repoArg]));
      const issues = rows(raw).map((it) => ({
        number: Number(number(it.iid)),
        title: clean(it.title, 160),
        body: clean(it.description, 2400),
        author: clean(it.author?.username ?? it.author?.name, 64),
        labels: Array.isArray(it.labels) ? it.labels.map((l: any) => clean(typeof l === "string" ? l : l?.name, 40)).filter(Boolean).slice(0, 8) : [],
        updated_at: clean(it.updated_at, 40),
      }));
      return { issues };
    }
    if (body.operation === "createPr") {
      const base = branch(body.base), source = branch(current);
      if (base === source || !head) refuse("请先推送待合并的独立分支。");
      const title = text(body.title, 190), description = text(body.description ?? "", 6000, true);
      const remote = (await host.git("ls-remote", "--heads", "origin", "refs/heads/" + source)).split(/\s+/)[0];
      if (remote !== head) refuse("远端分支与本地提交不同。请先核对并推送，再创建 MR。");
      const output = await host.glab([
        "mr", "create", "--source-branch", source, "--target-branch", base,
        "--title", body.draft === true && !/^draft:/i.test(title) ? `Draft: ${title}` : title,
        "--description", description, "--yes", ...repoArg,
      ]);
      const id = output.trim().match(/\/merge_requests\/(\d+)/)?.[1];
      return { message: "已创建 GitLab MR，请刷新列表。", number: id ? Number(id) : undefined };
    }
    const id = number(body.number);
    const it = await readMr(id);
    const mrSha = clean(it.sha ?? it.diff_refs?.head_sha, 64);
    const isOpen = /^(open|opened)$/i.test(String(it.state || ""));
    if (body.operation === "pr") {
      let rawNotes: any[] = Array.isArray(it.notes) ? it.notes : [];
      if (!rawNotes.length) {
        try {
          const notesOut = await host.glab(["api", "--hostname", hostDomain, `projects/${encodedRepo}/merge_requests/${id}/notes?per_page=35`]);
          const parsedNotes = JSON.parse(notesOut);
          if (Array.isArray(parsedNotes)) rawNotes = parsedNotes;
        } catch { /* Optional when older glab or mock omits notes API */ }
      }
      const replies = rows(rawNotes)
        .filter((n) => n && !n.system)
        .map((n) => ({
          author: clean(n.author?.username ?? n.author?.name),
          body: clean(n.body, 1600),
          state: "COMMENTED",
          at: clean(n.created_at || n.updated_at),
        }))
        .sort((a, b) => a.at.localeCompare(b.at))
        .slice(-35);
      return {
        pull: {
          number: Number(number(it.iid)),
          title: clean(it.title),
          head: clean(it.source_branch),
          base: clean(it.target_branch),
          sha: mrSha,
          author: clean(it.author?.username ?? it.author?.name),
          draft: Boolean(it.draft),
          state: isOpen ? "OPEN" : clean(it.state).toUpperCase(),
          decision: it.approved ? "APPROVED" : "",
          merge: clean(it.merge_status),
          description: clean(it.description, 6000),
          ci: it.head_pipeline ? [{ name: "GitLab Pipeline", state: clean(it.head_pipeline.status), run_id: String(it.head_pipeline.id || "") }] : [],
          replies,
        },
      };
    }
    if (body.sha !== undefined && (!mrSha || body.sha !== mrSha)) refuse("MR 已更新，请刷新后重新查看。");
    if (body.operation === "prDiff") {
      const raw = await host.glab(["mr", "diff", id, "--color", "never", ...repoArg]);
      if (body.sha !== undefined) {
        const after = await readMr(id);
        if (clean(after.sha ?? after.diff_refs?.head_sha, 64) !== mrSha) refuse("MR 已更新，请刷新。");
      }
      checkText(raw);
      return { diff: raw.slice(0, 150000), truncated: raw.length > 150000 };
    }
    if (body.operation === "prCiLog") {
      if (!/^[a-f0-9]{40}$/i.test(mrSha)) refuse("无法验证 MR 提交版本。");
      const pipelineId = String(body.run_id ?? it.head_pipeline?.id ?? "");
      if (!actionId.test(pipelineId) || String(it.head_pipeline?.id ?? "") !== pipelineId) {
        refuse("该检查未关联当前 MR 的失败流水线，请刷新检查列表或手动粘贴日志。");
      }
      const jobs = rows(parse(await host.glab(["api", "--hostname", hostDomain, `projects/${encodedRepo}/pipelines/${pipelineId}/jobs?scope[]=failed`])));
      const reqJob = body.job_id !== undefined ? String(body.job_id) : "";
      if (reqJob && !actionId.test(reqJob)) refuse("无效的 GitLab Job 编号。", 400);
      const candidates = jobs.filter((j) => failedCheck.test(String(j?.status || "")) && (!reqJob || String(j?.id) === reqJob));
      if (!candidates.length) refuse("当前 GitLab Pipeline 没有匹配的失败 Job，请刷新 CI。");
      if (candidates.length > 1 && !reqJob) refuse("流水线存在多个失败 Job，请指定检查项或手动粘贴日志。");
      const chosen = candidates[0];
      if (chosen.commit?.id && chosen.commit.id !== mrSha) refuse("CI 运行与当前 MR 提交不匹配，请刷新。");
      const jobId = String(chosen.id);
      if (!actionId.test(jobId)) refuse("无效的 GitLab Job 编号。");
      const rawLog = await host.glab(["api", "--hostname", hostDomain, `projects/${encodedRepo}/jobs/${jobId}/trace`]);
      const latest = await readMr(id);
      if (clean(latest.sha ?? latest.diff_refs?.head_sha, 64) !== mrSha) refuse("读取日志期间 MR 已更新，请刷新 CI。");
      const sanitized = rawLog.replace(SECRET_LOG_RE, "[REDACTED]");
      return { run_id: pipelineId, job_id: jobId, run_attempt: 1, log: ciLogExcerpt(sanitized, 24000), truncated: sanitized.length > 24000 };
    }
    if (body.operation === "review") {
      if (!isOpen) refuse("请选择开放的 MR。");
      const event = body.event;
      if (event !== "COMMENT" && event !== "APPROVE" && event !== "REQUEST_CHANGES") refuse("请选择有效的审核结论。");
      const feedback = text(body.feedback ?? "", 5000, event === "APPROVE");
      if (event === "APPROVE") {
        await host.glab(["mr", "approve", id, ...repoArg]);
        if (feedback) await host.glab(["mr", "note", id, "-m", feedback, ...repoArg]);
      } else {
        const noteText = event === "REQUEST_CHANGES" ? `[要求修改] ${feedback}` : feedback;
        await host.glab(["mr", "note", id, "-m", noteText, ...repoArg]);
      }
      return { message: "已提交对 GitLab MR !" + id + " 的审核。", number: Number(id) };
    }
    refuse("不支持此 GitLab MR 操作。", 400);
  }

  if (provider === "gitee") {
    if (body.operation === "prs") {
      const list = (await giteeApi(`repos/${repo}/pulls?state=open&per_page=40`, "GET", undefined, fetchImpl)) as any[];
      const pulls = rows(list).map((it) => ({
        number: Number(number(it.number)),
        title: clean(it.title),
        head: clean(it.head?.ref),
        base: clean(it.base?.ref),
        sha: clean(it.head?.sha),
        author: clean(it.user?.login),
        draft: Boolean(it.draft),
        state: clean(it.state).toUpperCase(),
        decision: "",
        merge: it.mergeable ? "MERGEABLE" : "",
      }));
      return { pulls };
    }
    if (body.operation === "issues") {
      const list = (await giteeApi(`repos/${repo}/issues?state=open&per_page=30`, "GET", undefined, fetchImpl)) as any[];
      const issues = rows(list).map((it) => {
        const rawKey = String(it.number || "").trim();
        const isNumeric = /^[1-9]\d*$/.test(rawKey);
        return {
          number: isNumeric ? Number(rawKey) : (rawKey || Number(it.id || 1)),
          ...(rawKey ? { issue_key: rawKey } : {}),
          title: clean(it.title, 160),
          body: clean(it.body, 2400),
          author: clean(it.user?.login, 64),
          labels: Array.isArray(it.labels) ? it.labels.map((l: any) => clean(l?.name, 40)).filter(Boolean).slice(0, 8) : [],
          updated_at: clean(it.updated_at, 40),
        };
      });
      return { issues };
    }
    if (body.operation === "createPr") {
      const base = branch(body.base), source = branch(current);
      if (base === source || !head) refuse("请先推送待合并的独立分支。");
      const title = text(body.title, 190), description = text(body.description ?? "", 6000, true);
      const remote = (await host.git("ls-remote", "--heads", "origin", "refs/heads/" + source)).split(/\s+/)[0];
      if (remote !== head) refuse("远端分支与本地提交不同。请先核对并推送，再创建 Gitee PR。");
      const created = (await giteeApi(`repos/${repo}/pulls`, "POST", { title, head: source, base, body: description, draft: body.draft === true }, fetchImpl)) as any;
      return { message: "已创建 Gitee PR，请刷新列表。", number: created?.number ? Number(created.number) : undefined };
    }
    const id = number(body.number);
    const it = (await giteeApi(`repos/${repo}/pulls/${id}`, "GET", undefined, fetchImpl)) as any;
    const prSha = clean(it?.head?.sha, 64);
    if (body.operation === "pr") {
      const rawComments = await giteeApi(`repos/${repo}/pulls/${id}/comments?per_page=35`, "GET", undefined, fetchImpl).catch(() => []);
      const replies = rows(rawComments)
        .map((c) => ({
          author: clean(c?.user?.login ?? c?.user?.name),
          body: clean(c?.body, 1600),
          state: "COMMENTED",
          at: clean(c?.created_at || c?.updated_at),
        }))
        .sort((a, b) => a.at.localeCompare(b.at))
        .slice(-35);
      return {
        pull: {
          number: Number(number(it.number)),
          title: clean(it.title),
          head: clean(it.head?.ref),
          base: clean(it.base?.ref),
          sha: prSha,
          author: clean(it.user?.login),
          draft: Boolean(it.draft),
          state: clean(it.state).toUpperCase(),
          decision: "",
          merge: it.mergeable ? "MERGEABLE" : "",
          description: clean(it.body, 6000),
          ci: [],
          replies,
        },
      };
    }
    if (!prSha || (body.sha !== undefined && body.sha !== prSha)) refuse("PR 已更新，请刷新后重新查看。");
    if (body.operation === "prDiff") {
      const files = rows(await giteeApi(`repos/${repo}/pulls/${id}/files`, "GET", undefined, fetchImpl));
      const after = (await giteeApi(`repos/${repo}/pulls/${id}`, "GET", undefined, fetchImpl)) as any;
      if (clean(after?.head?.sha, 64) !== prSha) refuse("PR 已更新，请刷新。");
      const chunks = files.map((f) => {
        const fname = String(f?.filename || "").replace(/[\r\n\0]/g, "");
        const patchText = typeof f?.patch?.diff === "string" ? f.patch.diff : typeof f?.patch === "string" ? f.patch : "";
        return `diff --git a/${fname} b/${fname}\n--- a/${fname}\n+++ b/${fname}\n${patchText}`;
      });
      const raw = chunks.join("\n");
      checkText(raw);
      return { diff: raw.slice(0, 150000), truncated: raw.length > 150000 };
    }
    if (body.operation === "review") {
      if (String(it?.state || "").toUpperCase() !== "OPEN") refuse("请选择开放的 PR。");
      const event = body.event;
      if (event !== "COMMENT" && event !== "APPROVE" && event !== "REQUEST_CHANGES") refuse("请选择有效的审核结论。");
      const feedback = text(body.feedback ?? "", 5000, event === "APPROVE");
      const commentBody = event === "REQUEST_CHANGES"
        ? `[要求修改] ${feedback}`
        : event === "APPROVE"
          ? (feedback ? `[批准] ${feedback}` : "LGTM (Approved)")
          : feedback;
      const created = (await giteeApi(`repos/${repo}/pulls/${id}/comments`, "POST", { body: commentBody }, fetchImpl)) as any;
      if (!created?.id) refuse("未收到 Gitee 审核评论确认，请先核对远端仓库。");
      return { message: "已提交对 Gitee PR !" + id + " 的审核。", number: Number(id) };
    }
    refuse("当前 Gitee 模式暂不支持拉取远端 CI 日志，可手动粘贴失败日志进行归因返工。");
  }
  const fields="number,title,headRefName,baseRefName,headRefOid,author,isDraft,state,reviewDecision,mergeStateStatus";
  const pr=(args:string[])=>host.gh(["pr",...args,"--repo","github.com/"+repo]);
  const read=async(id:string)=>parse(await pr(["view",id,"--json",fields+",body,statusCheckRollup,comments,reviews"]));
  if(body.operation==="prs") {
    const list=parse(await pr(["list","--state","open","--limit","40","--json",fields]));
    return {pulls:rows(list).map(summary)};
  }
  if(body.operation==="issues") {
    const raw=parse(await host.gh(["issue","list","--state","open","--limit","30","--json","number,title,body,author,labels,updatedAt","--repo","github.com/"+repo]));
    const issues=rows(raw).map(it=>({
      number:Number(number(it.number)),
      title:clean(it.title,160),
      body:clean(it.body,2400),
      author:clean(it.author?.login,64),
      labels:Array.isArray(it.labels)?it.labels.map((l:any)=>clean(l?.name,40)).filter(Boolean).slice(0,8):[],
      updated_at:clean(it.updatedAt,40),
    }));
    return {issues};
  }
  if(body.operation==="createPr") {
    const base=branch(body.base), source=branch(current);
    if(base===source || !head) refuse("请先推送待合并的独立分支。");
    const title=text(body.title,190), description=text(body.description??"",6000,true);
    if(title.includes("\n")||title.includes("\r")) refuse("标题只允许一行。");
    const remote=(await host.git("ls-remote","--heads","origin","refs/heads/"+source)).split(/\s+/)[0];
    if(remote!==head) refuse("远端分支与本地提交不同。请先核对并推送，再创建 PR。");
    const output=await pr(["create","--base",base,"--head",source,"--title",title,"--body",description,
      ...(body.draft===true?["--draft"]:[])]);
    const id=output.trim().match(/\/pull\/(\d+)$/)?.[1];
    return {message:"创建请求已发送，请刷新 PR 列表。",number:id?Number(id):undefined};
  }
  const id=number(body.number);
  const item=await read(id);
  if(String(item.number)!==id || !/^[a-f0-9]{40}$/.test(item.headRefOid)) refuse("无法验证 PR 版本。");
  if(body.operation==="pr") {
    const ci=checks(item,repo);
    const replies=[...rows(item.comments),...rows(item.reviews)].map(row=>({author:clean(row.author?.login),
      body:clean(row.body,1600),state:clean(row.state),at:clean(row.submittedAt||row.createdAt)}));
    return {pull:{...summary(item),description:clean(item.body,6000),ci,replies:replies.sort((a,b)=>a.at.localeCompare(b.at)).slice(-35)}};
  }
  if(body.sha!==item.headRefOid) refuse("PR 已更新，请刷新后重新查看。");
  if(body.operation==="prCiLog") return failedLog(host,repo,body,item,read);
  if(body.operation==="prDiff") {
    const raw=await pr(["diff",id,"--color","never"]);
    if((await read(id)).headRefOid!==item.headRefOid) refuse("PR 已更新，请刷新。");
    checkText(raw);
    return {diff:raw.slice(0,150000),truncated:raw.length>150000};
  }
  if(body.operation!=="review" || item.state!=="OPEN") refuse("请选择开放的 PR。");
  const event=body.event;
  if(event!=="COMMENT" && event!=="APPROVE" && event!=="REQUEST_CHANGES") refuse("请选择有效的审核结论。");
  const feedback=text(body.feedback??"",5000,event==="APPROVE");
  const answer=parse(await host.gh(["api","--hostname","github.com","--method","POST",
    "repos/"+repo+"/pulls/"+id+"/reviews","--input","-"],JSON.stringify({commit_id:item.headRefOid,event,body:feedback})));
  if(!answer?.id) refuse("未收到审核确认，请先核对 GitHub。");
  return {message:"已提交对 PR #"+id+" 的审核。",number:Number(id)};
}
