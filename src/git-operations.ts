// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { createHash,randomUUID } from "node:crypto";
import { basename,dirname,join,relative } from "node:path";
import { lstatSync, readFileSync } from "node:fs";
import { AdeError } from "./agents/index.js";
import { checkText } from "./preview.js";
import { type Workspaces } from "./workspaces.js";
import { allowed,branch,client,fileAt,type Host,type Input,origin,refuse,repository,text } from "./git-host.js";
import { checkpoints } from "./git-checkpoint.js";
import { reviewReads, reviewWrites } from "./github-review.js";
import { pullRequest, readTaskRef } from "./git-pr.js";

const writes=new Set([...reviewWrites,"stage","unstage","switch","worktree","taskWorktree","commit","push","createPr","review","checkpoint","dropPoint","restore"]);
const reads=new Set([...reviewReads,"status","diff","prs","pr","prDiff","prCiLog","issues","issue","compare","point"]);
const busy=new Set<string>();
const hex=/^[a-f0-9]{40,64}$/;
const altered=()=>refuse("项目、提交或文件已变化。请刷新后重新确认。");
const confirmation=()=>refuse("请核对目标后明确确认此操作。",400);
function stateOf(root:string,name:string) {
  try {
    const file=fileAt(root,name);
    const stat=lstatSync(file,{bigint:true,throwIfNoEntry:false});
    return stat?[stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(":"):"deleted";
  } catch { return null; }
}
async function status(host:Host,root:string,workspaces:Workspaces) {
  const git=host.git;
  const [porcelain,branches,trees,fetch,push,stage]=await Promise.all([
    git("status","--porcelain=v2","-z","--branch","--no-renames","--untracked-files=all","--ignore-submodules=all"),
    git("for-each-ref","--format=%(refname:short)","refs/heads"),
    git("worktree","list","--porcelain","-z"),
    git("remote","get-url","--all","origin").catch(()=>""),git("remote","get-url","--push","--all","origin").catch(()=>""),
    git("ls-files","--stage","-z"),
  ]);
  const lines=porcelain.split("\0").filter(Boolean);
  const current=lines.find(s=>s.startsWith("# branch.head "))?.slice(14)||"";
  const oid=lines.find(s=>s.startsWith("# branch.oid "))?.slice(13)||"";
  const head=hex.test(oid)?oid:"";
  const entries:Array<{path:string;staged:boolean;unstaged:boolean;status:string;conflict:boolean}>=[];
  let omitted=0,blocked=false;
  const version=createHash("sha256").update(JSON.stringify([root,porcelain,stage,fetch,push,branches]));
  for(const line of lines) {
    if(line.startsWith("# ")) continue;
    const raw=line.startsWith("? ")?line.slice(2):line.split(" ").slice(line.startsWith("u ")?10:8).join(" ");
    const code=line.startsWith("? ")?"??":line.slice(2,4);
    const staged=code[0]!=="."&&code[0]!=="?";
    const stamp=allowed(raw)?stateOf(root,raw):null;
    if(!stamp || entries.length>=1000 || raw.trim()!==raw) {
      omitted++;
      if(staged) blocked=true;
      continue;
    }
    version.update(stamp);
    entries.push({path:raw,status:code,staged,unstaged:code[1]!==".",conflict:line.startsWith("u ")});
  }
  const url=push.trim();
  const destination=url && !url.includes("\n")?origin(url):null;
  const remote=destination?.target||"";
  const repo=url===fetch.trim()?destination?.repo||"":"";
  const host_provider=repo ? (destination?.provider||"github") : undefined;
  const host_domain=repo ? (destination?.host||"github.com") : undefined;
  const registered=workspaces.list();
  const linked=trees.split("\0\0").flatMap(group=>{
    const fields=group.split("\0");
    const folder=fields[0]?.startsWith("worktree ")?fields[0].slice(9):"";
    const item=folder && registered.find(w=>!relative(w.path,folder));
    if(!item) return [];
    return [{id:item.id,name:item.name,branch:fields.find(f=>f.startsWith("branch refs/heads/"))?.slice(18)||"HEAD"}];
  });
  const allBranches=branches.split(/\r?\n/).filter(s=>{ try {return !!branch(s);} catch {return false;} });
  return {revision:version.digest("hex"),head,branch:current,branches:allBranches.slice(0,300),trees:linked,
    remote,repo,host_provider,host_domain,entries,omitted,blocked};
}
async function run(input:Input, resolveRoot:()=>string, workspaces:Workspaces, store:string, op:string, taskKey?:string) {
  const root=resolveRoot(), id=text(input.workspace_id,64);
  if(workspaces.resolve(id)!==root) refuse("请求的项目与当前项目不符。",403);
  const {common,dir}=repository(root,workspaces);
  const verify=()=>{
    if(resolveRoot()!==root || repository(root,workspaces).dir!==dir) altered();
  };
  if(busy.has(common)) refuse("该仓库正在处理其他操作，请稍后刷新。");
  const writing=writes.has(op);
  if(writing) busy.add(common);
  try {
    const host=client(root,verify), git=host.git;
    const board=await status(host,root,workspaces);
    const {head,branch:current,entries,repo,remote}=board;
    const points=checkpoints(store,id,root,host,verify);
    verify();
    if(op==="status") return {...board,points:points.list(),linked_worktree:dir!==common};
    if(input.revision!==board.revision) altered();
    if(writing && !["stage","unstage","checkpoint"].includes(op) && input.confirmed!==true) confirmation();
    if(["checkpoint","point","dropPoint","restore","compare"].includes(op)) {
      if(op==="checkpoint" && entries.length>=1000 && board.omitted) refuse("文件超过上限，无法保存完整检查点。请先分批提交。");
      return await points.request(input,head,current,entries.map(entry=>entry.path));
    }
    if(op==="stage"||op==="unstage"||op==="diff") {
      const path=text(input.path,2048);
      const file=fileAt(root,path);
      const entry=entries.find(item=>item.path===path);
      if(!entry) altered();
      if(op==="stage") {
        await git("add","--",path);
        return {message:"已暂存 "+path};
      }
      if(op==="unstage") {
        if(head) await git("restore","--staged","--source="+head,"--",path);
        else await git("rm","--cached","--",path);
        return {message:"已取消暂存，保留工作区文件。"};
      }
      let diff:string;
      if(entry!.status==="??" && !input.staged) {
        if(lstatSync(file).size>1024*1024) refuse("文件过大，请在电脑上查看。");
        diff=readFileSync(file,"utf8").split("\n").map(line=>"+"+line).join("\n");
      } else diff=await git("diff","--no-ext-diff","--no-textconv",...(input.staged===true?["--cached"]:[]),"--",path);
      checkText(diff);
      return {diff:diff.slice(0,150000),truncated:diff.length>150000};
    }
    if(op==="worktree") {
      const next=branch(input.branch);
      if(!head||board.branches.includes(next)) refuse("需要已有提交和未使用的新分支名称。");
      const parent=dirname(dirname(common));
      const name=next.replaceAll("/","-").slice(0,48).replace(/[. ]+$/,"");
      const folder=join(parent,"ade-"+name+"-"+randomUUID().slice(0,8));
      if(lstatSync(folder,{throwIfNoEntry:false})) altered();
      await git("worktree","add","-b",next,folder,head);
      verify();
      if(relative(repository(folder,workspaces).common,common)) altered();
      const ws=workspaces.add(folder,undefined,taskKey);
      return {workspace:{id:ws.id,name:ws.name},message:"工作树已创建。它拥有独立项目目录和手机权限。"};
    }
    if(op==="switch") {
      if(entries.length||board.omitted) refuse("当前目录有未提交内容，请先提交或另开工作树。");
      const next=branch(input.branch);
      if(!board.branches.includes(next) && input.create!==true) refuse("该分支不存在。");
      await git("switch","--no-guess",...(input.create===true?["-c"]:[]),next);
      return {message:"已切换到 "+next};
    }
    if(op==="commit") {
      if(board.blocked||entries.some(entry=>entry.conflict)) refuse("存在冲突或未显示的暂存内容，请先在电脑上核对。");
      if(!entries.some(entry=>entry.staged)) refuse("先暂存需要提交的文件。");
      if(["MERGE_HEAD","REBASE_HEAD","CHERRY_PICK_HEAD","REVERT_HEAD","rebase-merge","rebase-apply","sequencer"]
          .some(name=>lstatSync(join(dir,name),{throwIfNoEntry:false}))) refuse("当前有未完成的 Git 操作，请先在电脑上处理。");
      const identities=await Promise.all(["user.name","user.email"].map(name=>git("config","--get",name).catch(()=>"")));
      if(identities.some(value=>!value.trim())) refuse("请先在电脑为该仓库设置 Git user.name 和 user.email。");
      await git("commit","-m",text(input.message,4000));
      return {message:"已提交暂存内容。"};
    }
    if(op==="push") {
      if(!head||!remote||input.target!==remote) confirmation();
      const ref="refs/heads/"+branch(current);
      await git("push","--porcelain","--no-follow-tags","--recurse-submodules=no","origin",head+":"+ref);
      return {message:"已推送到 "+remote+" · "+current};
    }
    const provider = board.host_provider || "github";
    const hostDomain = board.host_domain || "github.com";
    if(op==="issue" || op==="taskWorktree") {
      if(remote && input.target!==remote) confirmation();
      const task = await readTaskRef(host, input, repo || "", provider, hostDomain);
      if(op==="issue") return { task };
      const customBranch = typeof input.branch === "string" && input.branch.trim() ? branch(input.branch.trim()) : "";
      const suffix = randomUUID().slice(0, 6);
      const autoName = "branchSlug" in task && task.branchSlug ? branch(task.branchSlug) : `${task.kind}-${task.number}`;
      const next = customBranch || (board.branches.includes(autoName) ? `${autoName}-${suffix}` : autoName);
      if (board.branches.includes(next)) refuse("目标分支已存在，请换用新的分支名称。");
      const parent = dirname(dirname(common));
      const folderSlug = next.replaceAll("/", "-").slice(0, 48).replace(/[. ]+$/, "");
      const folder = join(parent, "ade-" + folderSlug + "-" + suffix);
      if (lstatSync(folder, { throwIfNoEntry: false })) altered();
      if (task.kind === "pr") {
        const fetchRef = provider === "gitlab" ? `merge-requests/${task.number}/head` : `pull/${task.number}/head`;
        await git("fetch", "--no-tags", "--recurse-submodules=no", "origin", fetchRef);
        await git("worktree", "add", "-b", next, folder, "FETCH_HEAD");
      } else {
        if (!head) refuse("当前仓库尚无提交，无法基于 HEAD 创建隔离工作树。");
        await git("worktree", "add", "-b", next, folder, head);
      }
      verify();
      if (relative(repository(folder, workspaces).common, common)) altered();
      const ws = workspaces.add(folder);
      const labelProvider = String(task.provider || provider).toUpperCase();
      const labelRef = "issueKey" in task && task.issueKey ? task.issueKey : `#${task.number}`;
      return {
        workspace: { id: ws.id, name: ws.name },
        branch: next,
        task,
        message: `已为 ${labelProvider} ${task.kind === "pr" ? (provider === "gitlab" ? "MR" : "PR") : "工单"} ${labelRef} 创建隔离工作树 ${ws.name}（分支 ${next}）。`,
      };
    }
    if(!repo) refuse("PR/MR 和 Issue 需要指向同一 GitHub / GitLab / Gitee 仓库的 origin 拉取与推送地址。");
    if(input.target!==remote) confirmation();
    return await pullRequest(host,input,repo,current,head,provider,hostDomain);
  } finally {
    if(writing) busy.delete(common);
    verify();
  }
}
// The caller must use the same shell-level project grant as a terminal.
// A Git operation may invoke the user's hooks, credentials and filters.
export async function gitRequest(body:Input, resolveRoot:()=>string, workspaces:Workspaces, store:string, taskKey?:string) {
  const op=body.operation;
  if(typeof op!=="string"||(!writes.has(op)&&!reads.has(op))) refuse("不支持的 Git 操作。",400);
  try { return await run(body,resolveRoot,workspaces,store,op,taskKey); }
  catch(error) {
    if(error instanceof AdeError) throw error;
    throw new AdeError(409,"无法完成 Git 操作。请检查仓库权限和文件状态，刷新后再试。");
  }
}
