// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { randomUUID,createHash } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { lstatSync,mkdirSync,readFileSync,readdirSync,realpathSync,renameSync,unlinkSync,writeFileSync,chmodSync } from "node:fs";
import { join,dirname,relative } from "node:path";
import { checkText } from "./preview.js";
import { type Host, type Input, allowed, fileAt, refuse, text } from "./git-host.js";

const uuid=/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;
const digest=(input:string)=>createHash("sha256").update(input).digest("hex");
type Snapshot={id:string; at:string; title:string; branch:string; head:string; single:boolean; files:[string,string|null][]; skipped:string[]};
const limit=1024*1024;
function inspect(file:string) {
  const stat=lstatSync(file,{throwIfNoEntry:false});
  if(!stat) return null;
  if(!stat.isFile() || stat.nlink!==1 || stat.size>limit) refuse("仅支持回退不超过 1 MiB 的普通文本文件。");
  const bytes=readFileSync(file);
  if(!isUtf8(bytes)) refuse("仅支持 UTF-8 文本文件。");
  const result=bytes.toString();
  checkText(result);
  return result;
}
export function checkpoints(store:string, workspace:string, root:string, host:Host, verify:()=>void) {
  if(!uuid.test(workspace)) refuse("项目无效。");
  const base=join(store,"git-checkpoints",workspace);
  function folder() {
    const parent=dirname(base);
    for(const path of [parent,base]) {
      if(!lstatSync(path,{throwIfNoEntry:false})) mkdirSync(path,{mode:0o700});
      if(!lstatSync(path).isDirectory()||relative(path,realpathSync.native(path))) refuse("检查点目录不可用。");
    }
    return base;
  }
  function load(id:unknown) {
    if(typeof id!=="string"||!uuid.test(id)) refuse("检查点编号无效。");
    const file=join(folder(),id+".json"), stat=lstatSync(file,{throwIfNoEntry:false});
    if(!stat?.isFile()||stat.nlink!==1||stat.size>12*limit) refuse("找不到此检查点。");
    const result:Snapshot=JSON.parse(readFileSync(file,"utf8"));
    if(result.id!==id || !/^(?:[a-f0-9]{40,64})?$/.test(result.head)) refuse("检查点数据不可用。");
    return result;
  }
  function list() {
    return readdirSync(folder()).filter(name=>name.endsWith(".json")&&uuid.test(name.slice(0,-5)))
      .map(name=>{const {id,at,title,files,skipped,branch}=load(name.slice(0,-5));return {id,at,title,count:files.length,skipped:skipped.length,branch};})
      .sort((a,b)=>b.at.localeCompare(a.at));
  }
  function save(title:string, head:string, branch:string, paths:string[], exact=false) {
    const id=randomUUID(), at=new Date().toISOString();
    const point:Snapshot={id,title,at,head,branch,single:exact,files:[],skipped:[]};
    if(paths.length>1000) refuse("变更文件超过 1000 项，请先在电脑上分批提交。");
    let size=0;
    for(const path of paths) {
      try {
        const data=inspect(fileAt(root,path));
        point.files.push([path,data]);
        size+=Buffer.byteLength(data||"");
      } catch(err) {
        if(exact) throw err;
        point.skipped.push(path);
      }
      if(size>8*limit) refuse("检查点变更内容超过 8 MiB，请先分批提交。");
    }
    const raw=JSON.stringify(point);
    if(Buffer.byteLength(raw)>12*limit) refuse("检查点过大。");
    const old=list();
    if(old.length>=16) refuse("每个工作区最多保留 16 个检查点，请先移除不再需要的记录。");
    verify();
    writeFileSync(join(folder(),id+".json"),raw,{flag:"wx",mode:0o600,flush:true});
    return point;
  }
  // Checkpoints store only overrides. Unchanged tracked text is read from
  // the recorded commit, never from another folder or a caller-provided ref.
  async function compare(point:Snapshot,path:string) {
    const location=fileAt(root,path);
    if(point.skipped.includes(path)) refuse("创建检查点时未保存该文件。");
    let before=new Map(point.files).get(path);
    if(before===undefined) {
      if(point.single) refuse("此恢复点只保存了回退前的单个文件。");
      before=null;
      if(point.head) {
        const info=await host.git("ls-tree","-z",point.head,"--",path);
        if(info) {
          const blob=/^100(?:644|755) blob ([a-f0-9]{40,64})\t/.exec(info)?.[1];
          if(!blob || info.split("\t")[1]!==path+"\0" || Number(await host.git("cat-file","-s",blob))>limit) refuse("此文件不支持回退。");
          before=await host.git("cat-file","blob",blob);
        }
      }
      // Never infer deletion from a missing object or a caller-provided path.
      if(before===null) refuse("此检查点没有该文件。");
    }
    if(before!==null) checkText(before);
    const current=inspect(fileAt(root,path));
    const version=digest(JSON.stringify([point.id,path,before,current]));
    return {before,current,version,location};
  }
  async function request(input:Input, head:string, branch:string, changed:string[]) {
    if(input.operation==="checkpoint") {
      const point=save(text(input.title,100),head,branch,changed);
      return {message:"已记录当前提交与 "+point.files.length+" 项文件变更"+(point.skipped.length?"，跳过 "+point.skipped.length+" 项不支持的文件。":"。")};
    }
    const point=load(input.point);
    if(input.operation==="dropPoint") {
      verify();
      unlinkSync(join(folder(),point.id+".json"));
      return {message:"已移除检查点，项目文件未变动。"};
    }
    if(input.operation==="point") {
      const names=new Set(point.files.map(([path])=>path));
      if(!point.single && point.head && head && point.head!==head)
        for(const path of (await host.git("diff","--name-only","-z","--no-renames","--no-ext-diff",point.head,head)).split("\0")) if(allowed(path)) names.add(path);
      if(!point.single) for(const path of changed) names.add(path);
      return {files:[...names].filter(path=>!point.skipped.includes(path)).slice(0,500),skipped:point.skipped.length};
    }
    const path=text(input.path,2048);
    const {before,current,version,location}=await compare(point,path);
    if(input.operation==="compare") return {before:before?.slice(0,40000)??null, current:current?.slice(0,40000)??null,
      truncated:(before?.length??0)>40000||(current?.length??0)>40000, same:before===current, version};
    if(input.operation!=="restore" || input.version!==version || current===before) refuse("文件已变化，请重新核对。");
    const dir=dirname(location);
    if(!lstatSync(dir,{throwIfNoEntry:false})?.isDirectory()) refuse("文件夹已移除，请先在项目中恢复父目录。");
    // A single-file rescue copy makes a restore reversible even for untracked files.
    save("回退前 · "+path.slice(-64),head,branch,[path],true);
    const temp=join(dir,".ade-restore-"+randomUUID());
    const stat=lstatSync(location,{throwIfNoEntry:false});
    try {
      if(before!==null) {
        writeFileSync(temp,before,{flag:"wx",mode:0o600,flush:true});
        if(stat) chmodSync(temp,stat.mode&0o777);
      }
      verify();
      if(inspect(fileAt(root,path))!==current) refuse("文件已变化，请刷新重试。");
      if(before===null) unlinkSync(location);
      else renameSync(temp,location);
    } catch(error) {
      try { if(before!==null && fileAt(root,path)===location) unlinkSync(temp); } catch { /* original error */ }
      throw error;
    }
    return {message:"已回退工作区文件。暂存区未改动，已为原文件创建恢复点。"};
  }
  return {list,request};
}
