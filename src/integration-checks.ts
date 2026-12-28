// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { client, refuse } from "./git-host.js";
import { freezeSuite, type Suite, type WinnerTest } from "./tournament-suite.js";

export type SelectedFile={path:string;host_id:string;node_id?:string};
export type IntegrationCheck=(workspace:string,suite:Suite|undefined,guard:()=>Promise<void>)=>Promise<WinnerTest>;

// The agreed commit, not the mutable primary checkout, defines the original
// acceptance tests. No extra copy of test files is kept in the user's store.
export async function committedSuite(root:string,head:string,verify:()=>void) {
  const repo=client(root,verify);
  const listing=await repo.git("--no-replace-objects","ls-tree","-r","-z",head);
  const refs=new Map<string,{mode:string;object:string}>();
  for(const item of listing.split("\0")) {
    if (!item) continue;
    const row=/^([0-7]+) (?:blob|commit) ([0-9a-f]{40,64})\t(.+)$/s.exec(item);
    if (!row) refuse("无法完整读取集成基线。");
    refs.set(row[3],{mode:row[1],object:row[2]});
  }
  return freezeSuite(refs.keys(),async name=>{
    const file=refs.get(name);
    if (!file || !["100644","100755"].includes(file.mode))
      return refuse("原验收包含特殊文件，无法自动复测。");
    const text=await repo.git("--no-replace-objects","cat-file","blob",file.object);
    return {bytes:Buffer.from(text),mode:process.platform==="win32"?0o666:file.mode==="100755"?0o755:0o644};
  });
}

// Exact selected paths in failed output are a lead, never a blame verdict.
// Ambiguous basenames or an empty log must not attribute a failure to all nodes.
export function failureLocations(receipt:WinnerTest,files:SelectedFile[]) {
  if (receipt.status!=="failed") return [];
  const details=[receipt.original,receipt.current].filter(item=>item?.status==="failed");
  const text=details.map(item=>item!.output).join("\n").replaceAll("\\","/");
  return files.flatMap(file=>{
    const offset=text.indexOf(file.path);
    if (offset<0) return [];
    const escaped=file.path.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
    const match=new RegExp("(?:^|[\\s'\"(/])"+escaped+"(?=$|[\\s'\"():,])(?::(\\d{1,7}))?","m").exec(text);
    if (!match || (match[0].startsWith("/") && !file.path.includes("/") &&
        files.some(other=>other.path!==file.path && other.path.endsWith("/"+file.path)))) return [];
    return [{...file,...(match[1] && {line:Number(match[1])})}];
  });
}
