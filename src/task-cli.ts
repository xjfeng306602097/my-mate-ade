// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { taskLimit } from "../web/limits.js";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { taskClient, taskOrigin, type Payload } from "./task-client.js";

const help = [
  "ade pair [--code 8位配对码]      建议通过标准输入传入配对码",
  "ade status --url <主机地址>       查看运行版本、构建状态和并发使用情况",
  "ade unpair | projects | agents | ls [--all] [--project 名称或编号]",
  "ade run <任务> [--project 名称或编号] [--branch 新分支] [--temporary] [--account 独立账号编号]",
  "  同时用 --account 和 --branch 时，需加 --authorize-account 明确授权该账号用于本次工作树任务。",
  "ade send <会话> <消息>           run 和 send 支持 --agent、--model、--mode、--effort，send 切换 Agent 时支持 --context-budget compact|standard|extended，消息 - 从标准输入读取",
  "ade handoff <会话> [--budget compact|standard|extended]   导出跨 Agent/模型可移植上下文交接摘要",
  "ade show <会话> | wait <会话> [--timeout 秒] | resume <会话> [--fresh]",
  "原生会话失效时，resume --fresh 在同一 ADE 任务下交接近期上下文，不沿用失效线程。",
  "ade diff <会话> [路径] [--staged]     查看会话当前项目的 Git 差异，需主机终端权限",
  "ade diff <会话> --since-start          对比首轮前的文件清单，标出可能的外部编辑，需浏览权限",
  "ade approve <会话> <节点> --revision 版本     仅限当前等待审核的 DAG 步骤",
  "ade receipt <请求编号> [会话]    查询主机回执，新建任务时省略会话",
  "修改任务可指定 --request-id，--wait 等待完成或进入待处理状态。超时后用 receipt 核对，不会自动重发。",
  "通用参数 --url http://127.0.0.1:6385（或 MATE_ADE_URL） --store 客户端目录 --json",
  "独立分支基于已提交的 HEAD，不带入未提交内容。临时配置每轮隔离个人目录，可能需要重新认证。",
].join("\n");
const str = {type:"string"} as const, yes = {type:"boolean"} as const;
const writes = ["run","send","resume","approve"];
const params:Record<string,string[]> = {
  pair:["code"], unpair:[], status:[], projects:[], agents:[], ls:["all","project"],
  run:["project","branch","temporary","account","authorize-account","agent","model","mode","effort"],
  send:["agent","model","mode","effort","revision","context-budget"], resume:["revision","fresh"], approve:["revision"],
  show:[], handoff:["budget"], wait:["timeout"], receipt:[], diff:["staged","since-start"],
};
const counts:Record<string,number[]> = {run:[1],send:[2],resume:[1],approve:[2],show:[1],handoff:[1],wait:[1],receipt:[1,2],diff:[1,2]};
const clean = (s:string) => stripVTControlCharacters(s).replace(/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,"");
function describe(data:Payload):string {
  if (data.origin && data.version) return [
    data.origin + "  ADE " + data.version,
    "主机构建 " + (data.build?.source_fingerprint?.slice(0,12) || "未标记") + " · " + (data.build?.built_at || "时间未知") + " · " + (data.build?.status || "未知"),
    data.agent_slots && "运行 " + data.agent_slots.running + "/" + data.agent_slots.limit + "  排队 " + data.agent_slots.waiting,
    "项目 " + data.workspaces + "  会话 " + data.sessions + "  工作流 " + data.workflows,
    "能力 " + data.capabilities.join("、"),
  ].filter(Boolean).join("\n");
  if (data.scope==="since_start") return ["首轮前至今 " + data.total + " 个文件（可能包含其他任务和手工编辑）",
    ...data.entries.map((e:Payload)=>[e.status,e.path,e.external ? "末轮后变化" : ""].filter(Boolean).join("  ")),
    data.truncated && "仅展示前 1000 项"].filter(Boolean).join("\n");
  if (data.items) return data.items.map((row:Payload)=>[row.session_id || row.id,row.team_phase || row.status,row.title || row.name,row.project,row.available === false ? row.reason || row.readiness_state_label || "不可用" : ""].filter(Boolean).join("  ")).join("\n") || "暂无记录";
  if (data.paired !== undefined) return (data.paired ? "已配对 " : "已解除配对 ") + data.origin;
  if (data.diffs) return [data.branch + "  " + data.head, ...data.diffs.map((d:Payload) =>
    [d.path + (d.staged ? "（暂存）" : ""),d.diff,d.truncated ? "内容已截断" : ""].filter(Boolean).join("\n")),
    data.omitted ? "部分文件无法展示，详见 Git 工作台。" : ""].filter(Boolean).join("\n");
  if (data.handoff?.markdown) return data.handoff.markdown;
  if (data.accepted !== undefined) return data.accepted ? "主机已接收 " + data.session_id : data.deleted ? "原会话已删除" : "尚未找到回执";
  const s = data.session;
  if (!s) return JSON.stringify(data,null,2);
  return [s.session_id + "  " + (s.team_phase || s.status) + "  r" + s.revision, s.title, s.project,
    data.replayed && "主机已接收原请求（未重复执行）",
    s.observation, s.team?.phase === "awaiting_review" && "待审核节点 " + s.team.reviewId,
    ...(data.permissions || []).map((p:Payload)=>"等待权限确认 " + p.title),
    s.events?.findLast((e:Payload)=>e.kind === "assistant")?.text, s.recovery?.diagnostic?.next_action,
    data.request_id && "请求编号 " + data.request_id, data.timed_out && "等待超时，任务仍由主机管理。"].filter(Boolean).join("\n");
}
function stdin() {
  if (process.stdin.isTTY) throw new Error("请使用管道传入内容，或显式提供参数。");
  return readFileSync(0,"utf8").trim();
}
function project(board:Payload, name?:string) {
  if (name === undefined) return;
  const matches = board.workspaces.filter((w:Payload)=>w.id===name || w.name===name);
  if (!name || matches.length!==1) throw new Error("项目不存在或同名，请用 ade projects 查询并指定唯一编号。");
  return matches[0];
}
function revision(raw:string|undefined, fallback?:number) {
  if (raw === undefined && fallback !== undefined) return fallback;
  if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Error("请指定有效的 --revision 版本号。");
  return Number(raw);
}

// The queue can advance between a lightweight poll and the detail read.
// Return undefined until the task really stops or needs a decision.
export function waitExit(session:Payload, pendingPermissions = 0) {
  if (pendingPermissions) return 3;
  if (["running","reviewing"].includes(session.status) || (session.queued && !session.queue_paused)) return;
  if (["planned","awaiting_review","needs_fix","paused"].includes(session.team_phase)) return 3;
  if (["failed","interrupted"].includes(session.status) || ["blocked","cancelled"].includes(session.team_phase)) return 2;
  if (session.team?.tournament) {
    if (session.team.phase==="ready") return 3;
    if (session.team.phase==="accepted") {
      const receipt=session.team.winnerTest;
      if (receipt?.status==="failed") return 2;
      if (receipt?.status!=="passed" || !receipt.deliveredAt ||
          receipt.current?.status!=="passed" || receipt.original?.status!=="passed") return 3;
    }
  }
  return session.queue_paused ? 3 : 0;
}

export async function taskCli(argv:string[],defaultStore:string) {
  let requestId:string|undefined, sessionId:string|undefined;
  const json = argv.includes("--json");
  try {
    const [command,...args] = argv;
    const {values:v,positionals} = parseArgs({args,allowPositionals:true,options:{
      url:str,store:str,json:yes,help:{type:"boolean",short:"h"},code:str,all:yes,project:str,branch:str,temporary:yes,account:str,"authorize-account":yes,fresh:yes,
      agent:str,model:str,mode:str,effort:str,budget:str,"context-budget":str,wait:yes,timeout:str,revision:str,"request-id":str,staged:yes,"since-start":yes,
    }});
    if (v.help) return console.log(help);
    const allowed = ["url","store","json",...params[command],...(writes.includes(command) ? ["wait","timeout","request-id"] : [])];
    for (const key of Object.keys(v)) {
      if (!allowed.includes(key)) throw new Error(command + " 不支持 --" + key);
      if (v[key as keyof typeof v] === "") throw new Error("--" + key + " 不能为空。");
    }
    if (!(counts[command] || [0]).includes(positionals.length)) throw new Error("参数数量不正确，请运行 ade " + command + " --help。");
    if (v["authorize-account"] && (!v.account || !v.branch))
      throw Error("--authorize-account 需要同时指定 --account 和 --branch。");
    if (v.account && v.branch && !v["authorize-account"])
      throw Error("请使用 --authorize-account 明确授权此账号用于本次新工作树任务。");
    if (v.mode === "full") throw new Error("CLI 不授予完全访问，请在主机上逐次确认。");
    const timeout = Number(v.timeout ?? 300);
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 86400 || (v.timeout && command !== "wait" && !v.wait))
      throw new Error("等待时间应为 1 至 86400 秒，仅适用于 wait 或 --wait。");
    if (v["request-id"] && !/^[\w-]{1,128}$/.test(v["request-id"])) throw new Error("请求编号只能使用 1 至 128 个字母、数字、下划线或短横线。");
    const origin = taskOrigin(v.url || process.env.MATE_ADE_URL || "http://127.0.0.1:6385");
    const client = taskClient(v.store || defaultStore,origin);
    const {rpc} = client;
    const [id,arg] = positionals;
    const print = (data:Payload) => console.log(json ? JSON.stringify(data) : clean(describe(data)));
    if (command === "pair") return print(await client.pair(v.code || stdin()));
    if (command === "unpair") return print(await client.unpair());
    await client.connect();
    const get = async (key:string) => rpc("session.get",{id:key});
    if (command === "receipt") return print(await rpc("session.receipt",{id:arg,request_id:id}));
    if (command === "show") return print(await get(id));
    if (command === "handoff") {
      const budgetArg = v.budget?.trim();
      const handoffBody: Payload = { id };
      if (budgetArg) {
        if (/^\d+$/.test(budgetArg)) handoffBody.max_chars = Number(budgetArg);
        else handoffBody.budget = budgetArg;
      }
      return print(await rpc("session.handoff_summary", handoffBody));
    }
    if (command === "diff") {
      const {session} = await get(id);
      const workspace_id = session.workspace_id;
      if (!workspace_id) throw new Error("此会话未关联项目。");
      if (v["since-start"]) {
        if (arg || v.staged) throw new Error("--since-start 仅用于会话开始后的完整文件清单。");
        if (!session.initial_rewind) throw new Error("此会话缺少首轮前基线。");
        return print(await rpc("session.changes",{id,workspace_id,revision:session.revision}));
      }
      const status = await rpc("git.request",{workspace_id,operation:"status"});
      const items = status.entries.filter((entry:Payload)=>(arg === undefined || entry.path===arg) && (v.staged ? entry.staged : entry.unstaged));
      if (arg && !items.length) throw new Error("没有匹配的可见变更，请核对路径和暂存状态。");
      const diffs:Payload[] = [];
      let size = 0;
      for (const entry of items) {
        if (size >= 1000000 || diffs.length>=50) break;
        const change = await rpc("git.request",{workspace_id,revision:status.revision,operation:"diff",path:entry.path,staged:!!v.staged});
        size += change.diff.length;
        diffs.push({path:entry.path,staged:!!v.staged,...change});
      }
      return print({branch:status.branch,head:status.head,diffs,omitted:status.omitted+items.length-diffs.length});
    }
    const board = await rpc("overview");
    if (command === "status") return print({
      origin, version:board.version, build:board.build, agent_slots:board.agent_slots,
      workspaces:board.workspaces.length, sessions:board.sessions.length, workflows:board.workflows.length,
      task_limit:board.task_limit,
      capabilities:["account_profiles","account_branch","node_accounts","tournament_verification","workbench_checks","chat_recovery","session_changes","temporary_profile","branch_task","team_dag","tournament_dedup","send_receipts"].filter(key=>board[key]===true),
    });
    const ws = project(board,v.project);
    if (command === "projects") return print({items:board.workspaces});
    if (command === "agents") return print({items:board.agents,scanning:board.scanning});
    if (command === "ls") return print({items:board.sessions.filter((s:Payload)=>(v.all || !s.archived) && (!ws || ws.id===s.workspace_id))});
    let result:Payload = {};
    if (writes.includes(command)) {
      const body:Payload = {};
      if (["send","run"].includes(command)) {
        const text = command==="run" ? id : arg;
        body.prompt = text === "-" ? stdin() : text;
        if (body.prompt.length > 8000) body.prompt_sha256 = createHash("sha256").update(body.prompt).digest("hex");
        if (!body.prompt.trim() || body.prompt.length > taskLimit) throw new Error("请输入 1 至 24,000 字的任务。");
        if (v.agent) body.provider = v.agent;
        if (v.model) body.model = v.model;
        if (v.mode) body.mode = v.mode;
        if (v.effort) body.effort = v.effort;
        if (v["context-budget"]) {
          const cb = v["context-budget"].trim();
          body.context_budget = /^\d+$/.test(cb) ? Number(cb) : cb;
        }
      }
      if (command==="run") {
        if (v.account) {
          if (!board.account_profiles || v.temporary || (v.branch && board.account_branch!==true))
            throw Error("主机需具有相应的账号管理能力，独立账号不能使用临时配置。");
          const {accounts}=await rpc("account.list");
          const match=accounts.find((a:Payload)=>a.id===v.account);
          if (!match?.enabled || (v.agent && v.agent!==match.provider)) throw Error("请检查账号和 Agent。");
          body.provider=match.provider;
          body.account_id=v.account;
        }
        body.provider ??= board.agents.find((a:Payload)=>a.available && (!a.extension || a.auto_eligible))?.id;
        if (!body.provider) throw new Error(board.scanning ? "主机仍在检测 Agent，请稍后重试。" : "没有可用 Agent，请运行 ade agents。");
        if (ws) body.workspace_id = ws.id;
        if (v.temporary) {
          if (board.temporary_profile!==true) throw new Error("主机不支持临时配置，请先升级并重启主机。");
          body.temporary_profile = true;
        }
        if (v.branch) {
          if (!ws || board.branch_task!==true) throw new Error("独立分支需要 --project、支持该功能的主机和终端权限。");
          const status = await rpc("git.request",{workspace_id:ws.id,operation:"status"});
          if (!status.head || !status.revision) throw new Error("所选项目需要至少一次 Git 提交。");
          body.branch_task = {name:v.branch,revision:status.revision,confirmed:true,...(v.account && {authorize_account:true})};
        }
      } else {
        const {session} = await get(id);
        body.id = sessionId = id;
        body.revision = revision(v.revision,command==="approve" ? undefined : session.revision);
        if (v.revision === undefined && (command === "send" || command === "resume")) body.revision_auto = true;
        if (command==="approve") {
          if (session.team?.phase!=="awaiting_review" || session.team.reviewId!==arg || session.revision!==body.revision)
            throw new Error("审核节点或会话版本已变化，请先用 show 核对当前任务。");
          Object.assign(body,{action:"team",operation:"approve_step",node_id:arg});
        } else if (command==="resume" && session.team?.phase==="paused") {
          if (v.fresh) throw new Error("--fresh 仅用于中断的普通会话。");
          Object.assign(body,{action:"team",operation:"resume"});
        } else {
          body.action = "send";
          if (command==="resume") {
            if (!session.recovery || !board.chat_recovery) throw new Error("当前没有可续作的中断任务。请先查询任务状态。");
            body.recover = true;
            if (v.fresh) {
              if (!session.recovery.can_start_fresh) throw new Error("当前任务没有可替换的原生会话，或主机版本过旧。");
              body.fresh_context = true;
            }
          }
          if (!body.mode && ["read-only","plan"].includes(session.mode)) body.mode = session.mode;
        }
      }
      requestId = body.request_id = v["request-id"] || randomUUID();
      const prior = v["request-id"]
        ? await rpc("session.receipt", { id: command === "run" ? "" : id, request_id: requestId }).catch(() => null)
        : null;
      result = await rpc(command === "run" ? "session.create" : "session.command",body,90000);
      if (prior?.accepted) result = { ...result, replayed: true };
      sessionId = result.session.session_id;
    }
    if (command==="wait" || v.wait) {
      const key = sessionId = sessionId || id;
      const end = Date.now() + timeout*1000;
      for (;;) {
        const remaining = end-Date.now();
        if (remaining<=0) {
          result = {...result,session:result.session || {session_id:key,status:"unknown"},timed_out:true};
          process.exitCode = 124;
          break;
        }
        try {
          result = board.session_status ? await rpc("session.status",{id:key},Math.min(remaining,15000)) :
            await rpc("session.get",{id:key,tail_turns:1},Math.min(remaining,15000));
          let code = waitExit(result.session,result.permissions?.length);
          if (code !== undefined) {
            const left = end-Date.now();
            if (left<=0) continue;
            const {session} = await rpc("session.get",{id:key},Math.min(left,30000));
            // Ignore permission prompts that were answered on another client
            // while fetching details. A new running turn needs another poll.
            if (result.permissions?.length && (session.revision!==result.session.revision ||
                session.status!==result.session.status)) continue;
            code = waitExit(session,result.permissions?.length);
            if (code !== undefined) {
              result.session = session;
              process.exitCode = code;
              break;
            }
          }
        } catch (error) {
          if (Date.now() >= end) continue;
          throw error;
        }
        await delay(Math.min(750,Math.max(0,end-Date.now())));
      }
    }
    return print({...result,request_id:requestId});
  } catch (error) {
    const message = clean(error instanceof Error ? error.message : "任务请求失败");
    console.error(json ? JSON.stringify({error:message,status:(error as {status?:number}).status,request_id:requestId,session_id:sessionId}) :
      [message,requestId && "请核对请求回执  ade receipt " + requestId + (sessionId && argv[0]!=="run" ? " " + clean(sessionId) : "")].filter(Boolean).join("\n"));
    process.exitCode = 1;
  }
}
