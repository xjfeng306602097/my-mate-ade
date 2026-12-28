// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { AdeError } from "./agents/index.js";
import { safePart } from "./preview.js";
import type { NodeWorkspaces } from "./node-workspaces.js";

export const viewports = [
  {width:320,height:568}, {width:390,height:844}, {width:1280,height:800},
] as const;
export type Viewport = typeof viewports[number];
export type Site = ReturnType<NodeWorkspaces["previewTree"]>;
export type VisualMetrics = {
  width:number; height:number; overflow:number; controls:number; clipped:number; obscured:number;
  truncated:boolean; empty:boolean; console_errors:number; http_errors:number; blocked:number;
};
export type Capture = (site:Site,entry:string,viewport:Viewport,check:()=>void)=>Promise<VisualMetrics & {jpeg:string}>;
export type VisualAccess = {confirm:(key:string,count:number,entry:string)=>Promise<boolean>; capture:Capture};

const types:Record<string,string> = {
  html:"text/html",htm:"text/html",css:"text/css",js:"text/javascript",mjs:"text/javascript",
  png:"image/png",jpg:"image/jpeg",jpeg:"image/jpeg",gif:"image/gif",webp:"image/webp",avif:"image/avif",
  ico:"image/x-icon",svg:"image/svg+xml",woff:"font/woff",woff2:"font/woff2",ttf:"font/ttf",
  otf:"font/otf",json:"application/json",
};

export const candidateScheme="ade-candidate";
export const candidateOrigin=candidateScheme+"://snapshot";
export function assetFor(site:Site,url:string,method:string) {
  try {
    const u=new URL(url);
    if ((method!=="GET" && method!=="HEAD") || u.protocol!==candidateScheme+":" || u.host!=="snapshot" || u.username || u.password) return;
    const path=decodeURIComponent(u.pathname.slice(1));
    if (!path.split("/").every(safePart)) return;
    const data=site.files.get(path);
    const ext=path.split(".").at(-1)?.toLowerCase() ?? "";
    if (!data || !Object.hasOwn(types,ext)) return;
    return {type:types[ext],data:method==="GET"?data:undefined};
  } catch { return; }
}

// Serialized into an isolated browser world. No text, form values, selectors
// or URLs leave the page. Count visible controls only, up to a bounded sample.
export function measureLayout() {
  const root=document.documentElement, body=document.body;
  const width=innerWidth, height=innerHeight;
  let controls=0,clipped=0,obscured=0;
  const visible=body?.querySelectorAll("button,a[href],input:not([type=hidden]),select,textarea,[role=button]") || [];
  const limit=Math.min(visible.length,400);
  for (let i=0;i<limit;i++) {
    const el=visible[i], style=getComputedStyle(el);
    const box=el.getBoundingClientRect();
    if (box.width<1 || box.height<1 || box.bottom<=0 || box.top>=height ||
        style.visibility==="hidden" || Number(style.opacity)===0) continue;
    controls++;
    const x=box.left+box.width/2, y=box.top+box.height/2;
    let cut=box.left < -1 || box.right > root.clientWidth+1;
    for (let p=el.parentElement,depth=0;p && p!==body && depth<24;p=p.parentElement,depth++) {
      const css=getComputedStyle(p);
      if (!/hidden|clip/.test(css.overflowX+" "+css.overflowY)) continue;
      const rect=p.getBoundingClientRect();
      if ((/hidden|clip/.test(css.overflowX) && (box.left<rect.left-1 || box.right>rect.right+1)) ||
          (/hidden|clip/.test(css.overflowY) && (box.top<rect.top-1 || box.bottom>rect.bottom+1))) cut=true;
    }
    if (cut) clipped++;
    else if (x>=0 && y>=0 && x<width && y<height && style.pointerEvents!=="none" && !el.matches(":disabled")) {
      const hit=document.elementFromPoint(x,y);
      if (!hit || (hit!==el && !el.contains(hit) && !hit.contains(el))) obscured++;
    }
  }
  const empty=!body || (!body.innerText.trim() && !body.querySelector("img,svg,canvas,video,input,textarea,button,select"));
  return {width,height,controls,clipped,obscured,empty,truncated:visible.length>limit,
    overflow:Math.max(0,Math.max(root.scrollWidth,body?.scrollWidth||0)-root.clientWidth)};
}

export function classifyFrame(frame:VisualMetrics, viewport:Viewport) {
  if (frame.width!==viewport.width || frame.height!==viewport.height ||
      [frame.controls,frame.overflow,frame.clipped,frame.obscured,frame.console_errors,frame.http_errors,frame.blocked]
        .some(v=>!Number.isSafeInteger(v) || v<0) || typeof frame.empty!=="boolean" || typeof frame.truncated!=="boolean")
    throw new AdeError(409,"候选页面的实际尺寸或验收指标无效。");
  if (frame.empty || frame.overflow>1 || frame.clipped || frame.obscured || frame.console_errors || frame.http_errors)
    return "issues" as const;
  return frame.truncated || frame.blocked ? "partial" as const : "clear" as const;
}

export function previewEntry(value:unknown) {
  if (value===undefined || value==="") return "index.html";
  if (typeof value!=="string" || value.length>240 || !/\.html?$/i.test(value) || !value.split("/").every(safePart))
    throw new AdeError(400,"请输入候选快照内的 HTML 相对路径。");
  return value;
}

export type VisualCandidate = {id:string;snapshotDigest:string};
export async function examineCandidates(
  nodes:NodeWorkspaces, session:string, workspace:string, candidates:VisualCandidate[],
  entry:string, access:VisualAccess, check:()=>void
) {
  if (!await access.confirm(workspace,candidates.length,entry)) throw new AdeError(403,"未允许在桌面验收候选页面。");
  const reports=[];
  type Frame = Awaited<ReturnType<Capture>> & {result:ReturnType<typeof classifyFrame>};
  const seen=new Map<string,{id:string;frames:Frame[]}>();
  for (const candidate of candidates) {
    check();
    const site=nodes.previewTree(session,candidate.id,workspace,candidate.snapshotDigest);
    if (!site.files.has(entry)) throw new AdeError(409,"候选快照不包含这个入口。请核对路径，动态项目需先产出静态页面。");
    const same=seen.get(site.hash);
    const frames:Frame[]=same?.frames || [];
    if (!same) {
      for (const viewport of viewports) {
        check();
        const frame=await access.capture(site,entry,viewport,check);
        check();
        frames.push({...frame,result:classifyFrame(frame,viewport)});
      }
      seen.set(site.hash,{id:candidate.id,frames});
    }
    reports.push({node_id:candidate.id,snapshot_digest:candidate.snapshotDigest,frames,...(same && {shared_with:same.id})});
  }
  check();
  return {entry,at:new Date().toISOString(),reports};
}
