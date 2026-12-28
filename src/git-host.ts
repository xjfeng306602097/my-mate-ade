// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { execFile } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { isUtf8 } from "node:buffer";
import { accessSync, constants, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { AdeError } from "./agents/common.js";
import { checkText, safePart } from "./preview.js";
import type { Workspaces } from "./workspaces.js";

export type Input = Record<string,unknown>;
// Async graph tasks outlive the request that launched them. Carry only its
// registry, and resolve both directory identities on each linked Git read.
const context=new AsyncLocalStorage<Workspaces>();
export function withGitWorkspaces<T>(workspaces:Workspaces, run:()=>T):T {
  return context.run(workspaces,run);
}
export const gitWorkspaces=()=>context.getStore();
export function refuse(message:string, status=409):never { throw new AdeError(status,message); }
export function text(value:unknown, max:number, blank=false) {
  if(typeof value!=="string" || value.length>max || (!blank && !value.trim())) refuse("请填写有效的内容。",400);
  checkText(value);
  return value.trim();
}
export function branch(value:unknown) {
  if(typeof value!=="string" || !/^[\p{L}\p{N}_][\p{L}\p{N}._\/-]{0,189}$/u.test(value) ||
    /(?:^HEAD$|^refs\/|\.\.|\.lock(?:\/|$)|\/\.|\/\/|[./]$)/i.test(value)) refuse("请输入有效的 Git 分支名。",400);
  return value;
}
export function allowed(name:string) {
  return name.length>0 && name.length<=2048 && !isAbsolute(name) && name.split("/").every(safePart);
}
export function fileAt(root:string, name:unknown) {
  if(typeof name!=="string" || !allowed(name)) refuse("仅支持项目内的普通文件。",403);
  let current=root;
  for(const part of name.split("/")) {
    current=join(current,part);
    const s=lstatSync(current,{throwIfNoEntry:false});
    if(!s) break;
    if(s.isSymbolicLink() || relative(current,realpathSync.native(current)) ||
       (current===join(root,name) ? !s.isFile() || s.nlink!==1 : !s.isDirectory())) refuse("文件是链接或目录，无法操作。",403);
  }
  return join(root,name);
}
function directory(folder:string) {
  const stat=lstatSync(folder,{throwIfNoEntry:false});
  return !!stat?.isDirectory() && !stat.isSymbolicLink() && !relative(folder,realpathSync.native(folder));
}
function shortFile(path:string) {
  const s=lstatSync(path,{throwIfNoEntry:false});
  if(!s?.isFile() || s.nlink!==1 || s.size>8192 || relative(path,realpathSync.native(path))) refuse("Git 工作树元数据不可用。");
  return readFileSync(path,"utf8").trim();
}
// A linked checkout is accepted only when its registered parent points back
// to this exact checkout. Never follow a project-supplied external gitdir.
export function repository(root:string, workspaces:Workspaces) {
  const dot=join(root,".git");
  if(directory(dot)) return {common:dot,dir:dot};
  if(!lstatSync(dot,{throwIfNoEntry:false})) refuse("请选择包含 .git 的项目根目录。选择子目录不会自动扩展授权范围，请在桌面端另行添加仓库根目录。");
  const pointer=shortFile(dot);
  if(!pointer.startsWith("gitdir: ")) refuse("Git 工作树入口无效。");
  const dir=resolve(root,pointer.slice(8));
  const common=dirname(dirname(dir));
  const owner=workspaces.list().find(item=>!relative(join(item.path,".git"),common));
  if(!owner || relative(join(workspaces.resolve(owner.id),".git"),common) || basename(dirname(dir))!=="worktrees" ||
    !directory(dir) || !directory(common) || relative(resolve(dir,shortFile(join(dir,"commondir"))),common) ||
    relative(resolve(dir,shortFile(join(dir,"gitdir"))),dot)) refuse("请先在桌面添加并授权此工作树的原始仓库。",403);
  return {common,dir};
}
// Only a short, validated HEAD from the local checkout or a registered
// linked tree is eligible. Reading it must not invoke Git hooks or filters.
export function checkoutRef(root:string, registry?: Workspaces) {
  const dot=join(root,".git");
  if (!lstatSync(dot,{throwIfNoEntry:false})) return "plain";
  const dir=directory(dot) ? dot : registry ? repository(root,registry).dir : undefined;
  if (!dir) return;
  const head=shortFile(join(dir,"HEAD"));
  if (/^(?:ref: refs\/heads\/[^\s\x00-\x1f]{1,1024}|[a-f0-9]{40,64})$/.test(head)) return head;
}

export type GitProvider = "github" | "gitlab" | "gitee";
export function executable(root:string, tool:"git"|"gh"|"glab") {
  const windows=process.platform==="win32";
  const dirs=windows ? [join(process.env.ProgramFiles||"C:\\Program Files",tool==="git"?"Git\\cmd":tool==="gh"?"GitHub CLI":"glab")] :
    ["/usr/bin","/usr/local/bin","/opt/homebrew/bin"];
  for(const dir of [...dirs,...(process.env.PATH||"").split(delimiter)]) {
    if(!isAbsolute(dir)) continue;
    try {
      const path=realpathSync.native(join(dir,tool+(windows?".exe":"")));
      const rel=relative(root,path);
      if(!isAbsolute(rel) && !rel.startsWith(".."+sep)) continue;
      accessSync(path,constants.X_OK);
      if(lstatSync(path).isFile()) return path;
    } catch { /* next installation */ }
  }
  refuse(
    tool==="gh" ? "未找到 GitHub CLI，请在电脑安装 gh 并运行 gh auth login。"
    : tool==="glab" ? "未找到 GitLab CLI，请在电脑安装 glab 并运行 glab auth login。"
    : "电脑未安装 Git。"
  );
}
export function diagnosticHint(tool:"git"|"gh"|"glab", diagnostic:string, push=false) {
  if(tool==="gh") {
    if(/gh auth login|not logged into|not logged in|bad credentials|HTTP 401|authentication required/i.test(diagnostic))
      return "GitHub CLI 登录不可用。请在电脑运行 gh auth login 登录 github.com 后刷新。";
    if(/not accessible|HTTP 403|permission denied|not permitted/i.test(diagnostic))
      return "当前 GitHub 账号没有此仓库或操作权限。";
    return "GitHub 请求未确认。请核对仓库权限、网络及 PR 状态，刷新确认后再试。";
  }
  if(tool==="glab") {
    if(/glab auth login|not logged in|401|unauthorized|token/i.test(diagnostic))
      return "GitLab CLI 登录不可用。请在电脑运行 glab auth login 后刷新。";
    if(/403|forbidden|permission/i.test(diagnostic))
      return "当前 GitLab 账号没有此仓库或操作权限。";
    return "GitLab 请求未确认。请核对仓库权限、网络及 MR 状态，刷新确认后再试。";
  }
  if(/identity unknown|empty ident|auto-detect email|auto-detection is disabled|missing author|no email was given/i.test(diagnostic))
    return "缺少 Git 作者信息。请先在电脑为该仓库设置 user.name 和 user.email。";
  if(/dubious ownership/i.test(diagnostic)) return "Git 未信任该目录，请在电脑核对仓库所有者。";
  if(/non-fast-forward|fetch first|rejected/i.test(diagnostic)) return "远端拒绝推送，请先在电脑上核对远端和分支。";
  if(/already checked out|already used by worktree/i.test(diagnostic)) return "目标分支正在其他工作树中使用，请切换到对应工作树。";
  if(/filename too long/i.test(diagnostic)) return "Git 报告文件路径太长，请缩短项目目录或分支名。";
  return push?"推送未确认，请检查远端权限、认证及网络后刷新。":"Git 操作失败，请检查分支、冲突、文件锁和仓库配置后刷新。";
}
export function client(root:string, verify:()=>void) {
  const env:NodeJS.ProcessEnv={...process.env};
  for(const key of Object.keys(env)) if(/^GIT_|^GH_(HOST|REPO|EDITOR|PAGER|BROWSER|DEBUG)$|^SSH_ASKPASS$/i.test(key)) delete env[key];
  Object.assign(env,{GIT_TERMINAL_PROMPT:"0",GCM_INTERACTIVE:"Never",GIT_LITERAL_PATHSPECS:"1",
    GH_PROMPT_DISABLED:"1",GH_NO_UPDATE_NOTIFIER:"1",NO_COLOR:"1",LC_ALL:"C"});
  function invoke(tool:"git"|"gh"|"glab", args:string[], external=false, input?:string) {
    verify();
    return new Promise<string>((ok,bad)=>{
      const child=execFile(executable(root,tool),args,{cwd:root,env,windowsHide:true,encoding:"buffer",
        timeout:external?18000:9500,maxBuffer:4*1024*1024},(error,out,err)=>{
        if(error) {
          const diagnostic=err.toString();
          const hint=error.code==="ERR_CHILD_PROCESS_STDIO_MAXBUFFER"?"输出超过 4 MiB，请在电脑上处理。":
            error.killed?"操作超时，请刷新并核对结果后再试。":
            diagnosticHint(tool,diagnostic,external);
          bad(new AdeError(409,hint)); return;
        }
        if(!isUtf8(out)) {bad(new AdeError(415,"Git 返回了非 UTF-8 数据。"));return;}
        ok(out.toString());
      });
      child.stdin?.on("error",()=>{});
      child.stdin?.end(input);
    });
  }
  return {
    git:(...args:string[])=>invoke("git",["--no-pager","-c","core.fsmonitor=false","-c","core.quotePath=false",
      "-c","maintenance.auto=false","-c","color.ui=false","-c","submodule.recurse=false",
      "-c","user.useConfigOnly=true",...args],args[0]==="push"),
    gh:(args:string[],input?:string)=>invoke("gh",args,true,input),
    glab:(args:string[],input?:string)=>invoke("glab",args,true,input),
  };
}
export type Host = ReturnType<typeof client>;
export function origin(url:string): { target: string; repo?: string; provider?: GitProvider; host?: string } | null {
  const gh=/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/i.exec(url)?.[1];
  if(gh && !gh.split("/").some(p=>p==="."||p==="..")) return {target:"github.com/"+gh,repo:gh,provider:"github",host:"github.com"};
  const gitee=/^(?:https:\/\/gitee\.com\/|git@gitee\.com:|ssh:\/\/git@gitee\.com\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/i.exec(url)?.[1];
  if(gitee && !gitee.split("/").some(p=>p==="."||p==="..")) return {target:"gitee.com/"+gitee,repo:gitee,provider:"gitee",host:"gitee.com"};
  const gl=/^(?:https:\/\/(gitlab\.[A-Za-z0-9.-]+)\/|git@(gitlab\.[A-Za-z0-9.-]+):|ssh:\/\/git@(gitlab\.[A-Za-z0-9.-]+)(?::\d+)?\/)([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+?)(?:\.git)?$/i.exec(url);
  if(gl) {
    const hostName=(gl[1]||gl[2]||gl[3]||"gitlab.com").toLowerCase();
    const repoPath=(gl[4]||"").replace(/\.git$/i,"");
    if(repoPath && !repoPath.split("/").some(p=>p==="."||p==="..")) {
      return {target:`${hostName}/${repoPath}`,repo:repoPath,provider:"gitlab",host:hostName};
    }
  }
  if(/^https:\/\/[\w.-]+(?::\d+)?\/[\w./-]+$/.test(url) || /^git@[\w.-]+:[\w./-]+$/.test(url) ||
    /^ssh:\/\/git@[\w.-]+(?::\d+)?\/[\w./-]+$/.test(url)) return {target:url};
  try {
    const local=/^file:\/\/\/[^?#]+$/.test(url)?fileURLToPath(url):url;
    if(isAbsolute(local) && !/^[\\/]{2}|[\r\n\0]/.test(local) && directory(local) && directory(join(local,"objects"))) return {target:url};
  } catch { /* unsupported local origin */ }
  return null;
}
