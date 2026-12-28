// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { isUtf8 } from "node:buffer";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { checkText, fileType, readGrantedFile, safePart, skillDocument } from "../preview.js";
import { gitContext } from "../project.js";

export type NodeChange = {
  path:string; status:"A"|"D"|"M"; added:number; removed:number; diff:string;
  binary?:true; truncated?:true;
};
export type NodeChanges = {
  workspaceId?:string; source:"worktree"|"copy"|"workspace";
  baseline?:string; branch?:string; entries:NodeChange[]; truncated?:true;
  unmerged?:true; conflicts?:ConflictItem[];
};
export type ConflictItem = {
  path:string; base:string|null; candidate:string|null;
  peers:{index:number; title?:string; candidate:string|null}[]; local:boolean;
};

// This is a review receipt, not a reusable filesystem patch. It is carried in
// the private record, never in a model prompt or the normal session payload.
const maxReceipt = 48 * 1024, maxFile = 256 * 1024, maxFiles = 64;
type Input = {path:string; before?:Buffer; after?:Buffer};
type Line = {op:"+"|"-"|" "; text:string};

function visible(path:string) {
  return path.length <= 1024 && !!fileType(path) &&
    (path.split("/").every(safePart) || skillDocument(path));
}

// Same read boundary as a normal diff. Never keep partial candidate text
// that could be mistaken for a complete file in the manual merge editor.
export function conflictRecord(report:NodeChanges, path:string, before:Buffer|undefined,
    group:{index:number;file?:{bytes:Buffer}}[], index:number, local:boolean) {
  const decode=(bytes:Buffer|undefined)=>{
    if (bytes===undefined) return null;
    if (bytes.length>32*1024 || !isUtf8(bytes)) throw new Error();
    const text=bytes.toString("utf8");
    checkText(text);
    return text;
  };
  try {
    if (!visible(path) || fileType(path)?.binary || !path.split("/").every(safePart)) throw new Error();
    checkText(path);
    const conflict:ConflictItem={
      path,base:decode(before),candidate:decode(group.find(g=>g.index===index)?.file?.bytes),local,
      peers:group.filter(g=>g.index!==index).map(g=>({index:g.index,candidate:decode(g.file?.bytes)})),
    };
    const list=report.conflicts ?? [];
    if (list.length>=8 || Buffer.byteLength(JSON.stringify([...list,conflict]))>36*1024) throw new Error();
    (report.conflicts ??= []).push(conflict);
  } catch { report.truncated=true; }
}

// Bounded LCS. Trim common edges first so large files with local edits stay
// cheap. A very large rewrite is shown as one replacement, explicitly marked.
function compare(before:string, after:string) {
  const a = before.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const b = after.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  let start = 0, endA = a.length, endB = b.length;
  while (start < Math.min(endA,endB) && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA-1] === b[endB-1]) { endA--; endB--; }
  const width = endB - start + 1, size = (endA-start+1) * width;
  const lines:Line[] = [];
  const limited = size > 1_000_000;
  const lcs = limited ? undefined : new Uint32Array(size);
  const at = (x:number,y:number) => (x-start)*width+y-start;
  if (lcs) for (let x=endA-1;x>=start;x--) for (let y=endB-1;y>=start;y--) {
    const n = at(x,y);
    lcs[n] = a[x] === b[y] ? lcs[n+width+1]+1 : Math.max(lcs[n+width],lcs[n+1]);
  }
  const offset = Math.max(0,start-3);
  for(let i=offset;i<start;i++) lines.push({op:" ",text:a[i]});
  let x=start,y=start;
  while(x<endA || y<endB) {
    if (x<endA && y<endB && a[x] === b[y]) { lines.push({op:" ",text:a[x++]}); y++; }
    else if (x<endA && (y===endB || !lcs || lcs[at(x+1,y)] >= lcs[at(x,y+1)]))
      lines.push({op:"-",text:a[x++]});
    else lines.push({op:"+",text:b[y++]});
  }
  for(let i=endA;i<Math.min(a.length,endA+3);i++) lines.push({op:" ",text:a[i]});
  return { lines, offset, limited };
}

// All edits must use the original line coordinates. Applying one branch as
// another one's baseline can silently undo an earlier branch.
export function mergeTextVersions(base:Buffer, versions:Buffer[]):Buffer|undefined {
  const inputs = [base,...versions];
  if (inputs.some(b => b.length>maxFile || !isUtf8(b) || b.includes(0))) return;
  const [original,...texts] = inputs.map(b=>b.toString());
  if (inputs.some(b=>(b.toString().match(/\n/g)?.length ?? 0)>20_000)) return;
  type Edit = {start:number; end:number; text:string};
  const edits:Edit[]=[];
  for (const text of texts) {
    const {offset,lines,limited}=compare(original,text);
    if (limited) return;
    let cursor=offset, edit:Edit|undefined;
    for (const line of lines) {
      if (line.op===" ") { cursor++; edit=undefined; continue; }
      if (!edit) edits.push(edit={start:cursor,end:cursor,text:""});
      if (line.op==="-") edit.end=++cursor;
      else edit.text+=line.text;
    }
  }
  const lines=original.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  let merged="", cursor=0, previous:Edit|undefined;
  for (const edit of edits.sort((a,b)=>a.start-b.start || a.end-b.end)) {
    if (previous && edit.start===previous.start) {
      if (edit.end===previous.end && edit.text===previous.text) continue;
      return;
    }
    if (edit.start<cursor || (previous && edit.start===cursor && edit.end===edit.start)) return;
    merged+=lines.slice(cursor,edit.start).join("")+edit.text;
    cursor=edit.end;
    previous=edit;
  }
  return Buffer.from(merged+lines.slice(cursor).join(""));
}

function patch(input:Input, budget:number):NodeChange | undefined {
  const {path,before,after} = input;
  if (!visible(path) || (!before && !after)) return;
  checkText(path);
  const result:NodeChange = {path,status:!before?"A":!after?"D":"M",added:0,removed:0,diff:""};
  if (fileType(path)?.binary) return {...result,binary:true};
  if ((before?.length ?? 0)>maxFile || (after?.length ?? 0)>maxFile || budget<=0)
    return {...result,truncated:true};
  const decode = (data:Buffer|undefined) => {
    if (!data) return "";
    if (!isUtf8(data)) throw new Error();
    const text = data.toString("utf8");
    checkText(text);
    return text;
  };
  const oldText = decode(before), newText = decode(after);
  if ((oldText.match(/\n/g)?.length ?? 0)+(newText.match(/\n/g)?.length ?? 0)>40_000)
    return {...result,truncated:true};
  const {lines,offset,limited} = compare(oldText,newText);
  if (limited) result.truncated = true;
  let diff = "--- "+(before?"a/"+path:"/dev/null")+"\n+++ "+(after?"b/"+path:"/dev/null")+"\n";
  let left = offset, right = offset, i = 0;
  while (i < lines.length) {
    let first = i;
    while (first < lines.length && lines[first].op === " ") first++;
    if (first === lines.length) break;
    const start = Math.max(i,first-3);
    left += start-i;
    right += start-i;
    let last = first;
    for (let j=first+1;j<lines.length && j<=last+7;j++) if (lines[j].op!==" ") last=j;
    const stop = Math.min(lines.length,last+4);
    let oldCount=0, newCount=0, body="";
    for (i=start;i<stop;i++) {
      const {op,text} = lines[i];
      if (op!=="+") oldCount++; else result.added++;
      if (op!=="-") newCount++; else result.removed++;
      body+=op+text;
      if(!text.endsWith("\n")) body+="\n\\ No newline at end of file\n";
    }
    diff+="@@ -"+(left+Number(!!oldCount))+","+oldCount+" +"+(right+Number(!!newCount))+","+newCount+" @@\n"+body;
    left+=oldCount;
    right+=newCount;
  }
  // Count encoded bytes, including JSON escapes. Cut on full lines only.
  let low=0,high=diff.length;
  while (low<high) {
    const mid=Math.ceil((low+high)/2);
    if(Buffer.byteLength(JSON.stringify(diff.slice(0,mid)))<=budget) low=mid;
    else high=mid-1;
  }
  if (low<diff.length) result.truncated=true;
  result.diff = low===diff.length ? diff : diff.slice(0,diff.lastIndexOf("\n",low-1)+1);
  checkText(result.diff);
  return result;
}

export function nodeChanges(meta:Omit<NodeChanges,"entries">, files:Input[]):NodeChanges {
  const result:NodeChanges = {...meta,entries:[]};
  let budget=maxReceipt-512;
  for (const file of files.sort((a,b)=>a.path.localeCompare(b.path))) {
    if (result.entries.length>=maxFiles || budget<128) { result.truncated=true; break; }
    try {
      const entry=patch(file,budget-128-Buffer.byteLength(file.path));
      if (!entry) { result.truncated=true; continue; }
      budget -= Buffer.byteLength(JSON.stringify(entry))+1;
      if (budget<0) { result.truncated=true; break; }
      result.entries.push(entry);
    } catch { result.truncated=true; }
  }
  return result;
}

type Snapshot = {files:Map<string,Buffer|undefined>; baseline?:string; git:boolean; truncated?:true};
const rootIdentity = (root:string) => {
  const info=lstatSync(root,{bigint:true});
  if (!isAbsolute(root) || !info.isDirectory() || info.isSymbolicLink() ||
      relative(root,realpathSync.native(root))) throw new Error();
  return [info.dev,info.ino,info.birthtimeNs].join("/");
};

// Only read dirty files before a serial Git job. All clean old versions can
// be loaded from the original commit after the job, even if HEAD moved.
async function snapshot(root:string, prior?:Snapshot) {
  const isGit = !!lstatSync(join(root,".git"),{throwIfNoEntry:false});
  if (prior && prior.git!==isGit) throw new Error();
  const files = new Map<string,Buffer|undefined>();
  const data:Snapshot={files,git:isGit};
  const temp = isGit ? await mkdtemp(join(realpathSync.native(tmpdir()),"ade-node-")) : undefined;
  try {
    const paths = new Set<string>(prior?.files.keys());
    const ctx=temp && await gitContext(root,temp);
    const include=(path:string)=>{
      if (visible(path)) paths.add(path);
      if (paths.size>512) throw new Error();
    };
    if (ctx) {
      data.baseline=ctx.hash;
      const status = await ctx.run(["status","--porcelain=v1","-z","--no-renames","--ignore-submodules=all","--untracked-files=all"]);
      for (const item of status.split("\0")) if (item) include(item.slice(3));
      if (prior && prior.baseline!==ctx.hash) {
        if (!ctx.hash) throw new Error();
        const changed=await ctx.run(prior.baseline ?
          ["diff","--name-only","--no-renames","--no-ext-diff","--no-textconv","-z",prior.baseline,ctx.hash] :
          ["ls-tree","-r","--name-only","-z",ctx.hash]);
        for (const path of changed.split("\0")) if (path) include(path);
      }
    } else {
      let count=0;
      const scan=(prefix:string,depth:number)=>{
        if (depth>24) throw new Error();
        for (const item of readdirSync(join(root,prefix),{withFileTypes:true})) {
          if (++count>3000) throw new Error();
          if (!safePart(item.name) || item.isSymbolicLink()) continue;
          if (item.isDirectory()) scan(prefix+item.name+"/",depth+1);
          if (item.isFile()) include(prefix+item.name);
        }
      };
      scan("",0);
    }
    let bytes=0;
    for (const path of paths) {
      // Never mistake an unreadable original for a newly created file.
      if (prior && !prior.files.has(path) && prior.baseline && ctx) {
        const spec = prior.baseline+":"+path;
        const tracked=await ctx.run(["ls-tree","-z",prior.baseline,"--",path]);
        if (tracked) {
          if (!/^100(?:644|755) blob /.test(tracked) || fileType(path)?.binary) {
            data.truncated=true;
            continue;
          }
          const old = Buffer.from(await ctx.run(["cat-file","blob",spec]));
          bytes+=old.length;
          prior.files.set(path,old);
        }
      }
      const full=join(root,path);
      if (!lstatSync(full,{throwIfNoEntry:false})) { files.set(path,undefined); continue; }
      const read=await readGrantedFile(root,full,"review");
      bytes+=read.size;
      if (bytes>12*1024*1024) throw new Error();
      files.set(path,Buffer.from(read.content,read.encoding==="base64"?"base64":"utf8"));
    }
    return data;
  } finally {
    if(temp) await rm(temp,{recursive:true,force:true,maxRetries:3});
  }
}

/** A receipt is best effort. It must not replay a job when capture fails. */
export async function beginNodeChanges(root:string):Promise<()=>Promise<NodeChanges|undefined>> {
  try {
    const id=rootIdentity(root);
    const prior=await snapshot(root);
    return async () => {
      try {
        if (rootIdentity(root)!==id) return;
        const current=await snapshot(root,prior);
        if (rootIdentity(root)!==id) return;
        const files:Input[]=[];
        for(const [path,after] of current.files) {
          const before=prior.files.get(path);
          if (before && after ? before.equals(after) : before===after) continue;
          files.push({path,before,after});
        }
        return nodeChanges({source:"workspace",baseline:prior.baseline,
          ...(current.truncated && {truncated:true})},files);
      } catch { return undefined; }
    };
  } catch { return async ()=>undefined; }
}
