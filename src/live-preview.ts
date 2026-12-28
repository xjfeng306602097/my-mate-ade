// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import type { BrowserWindow, Session } from "electron";
import { AdeError } from "./agents/index.js";

import { acceptanceSteps, describeSteps, isolatedAction, manualAction, type Step, type Manual, type Metrics, type Field, type InspectedElement } from "./live-actions.js";

type Confirm = (port:number,detail:string)=>Promise<boolean>;
type Data = Record<string,unknown>;
type Viewport = "phone" | "desktop";
const sizes = {phone:{width:390,height:780},desktop:{width:1024,height:672}};
const expired = () => new AdeError(409,"运行预览已结束，请重新连接。");
const invalid = () => new AdeError(400,"运行预览参数无效。请填写本机开发服务器端口。");
const uuid=/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;
const idleMs=300_000, maximumMs=30*60_000;
export const COMMON_DEV_PORTS = [3000, 3001, 4173, 4200, 4321, 5000, 5173, 5174, 8000, 8080, 8787, 8888] as const;

export async function probeLocalDevPorts(ports: readonly number[] = COMMON_DEV_PORTS, timeoutMs = 180): Promise<number[]> {
  const checks = await Promise.all(
    ports.filter((p) => Number.isInteger(p) && p >= 1024 && p <= 65535 && p !== 6386).map(
      (port) =>
        new Promise<number | null>((resolve) => {
          let settled = false;
          const finish = (hit: number | null) => {
            if (settled) return;
            settled = true;
            socket.destroy();
            resolve(hit);
          };
          const socket = createConnection({ host: "127.0.0.1", port });
          socket.setTimeout(timeoutMs);
          socket.once("connect", () => finish(port));
          socket.once("timeout", () => finish(null));
          socket.once("error", () => finish(null));
        })
    )
  );
  return checks.filter((p): p is number => p !== null);
}

type Operation =
  | {kind:"ports"}
  | {kind:"open";port:number;viewport:Viewport;interactive?:true}
  | {kind:"interact";id:string;frame:number;input:Manual}
  | {kind:"accept";id:string;frame:number;steps:Step[]}
  | {kind:"frame"|"close"|"renew";id:string}
  | {kind:"click"|"inspect";id:string;x:number;y:number;frame:number}
  | {kind:"scroll";id:string;dy:number;frame:number};

// Only allow a fixed loopback origin and typed, bounded actions. Coordinates
// are integer thousandths of the last visible frame.
export function previewOperation(method:string,body:Data):Operation {
  if (!body || typeof body.workspace_id!=="string" || !body.workspace_id || body.workspace_id.length>256)
    throw invalid();
  const only=(...keys:string[])=>Object.keys(body).every(key=>key==="workspace_id" || keys.includes(key));
  const {port,viewport,id,frame,x,y,dy}=body;
  if (method==="live.ports" && only()) return {kind:"ports"};
  if (method==="live.open") {
    if (!only("port","viewport","interactive") || ("interactive" in body && typeof body.interactive!=="boolean") || typeof port!=="number" || !Number.isInteger(port) || port<1024 || port>65535 ||
        (viewport!=="phone" && viewport!=="desktop")) throw invalid();
    return {kind:"open",port,viewport,...(body.interactive?{interactive:true}:{})};
  }
  if (typeof id!=="string" || !uuid.test(id)) throw invalid();
  if (method==="live.close" && only("id")) return {kind:"close",id};
  if (method==="live.renew" && only("id")) return {kind:"renew",id};
  if (method==="live.frame" && only("id")) return {kind:"frame",id};
  if (typeof frame!=="number" || !Number.isSafeInteger(frame) || frame<1) throw invalid();
  if (method==="live.interact" && only("id","frame","input"))
    return {kind:"interact",id,frame,input:manualAction(body.input)};
  if (method==="live.accept" && only("id","frame","steps"))
    return {kind:"accept",id,frame,steps:acceptanceSteps(body.steps)};
  const point=(value:unknown):value is number=>typeof value==="number" && Number.isInteger(value) &&
    value>=0 && value<=1000;
  if ((method==="live.click" || method==="live.inspect") && only("id","frame","x","y") && point(x) && point(y))
    return {kind:method==="live.inspect"?"inspect":"click",id,frame,x,y};
  if (method==="live.scroll" && only("id","frame","dy") && typeof dy==="number" &&
      Number.isInteger(dy) && dy!==0 && Math.abs(dy)<=800) return {kind:"scroll",id,frame,dy};
  throw invalid();
}

export function allowedPreviewRequest(url:string,port:number) {
  const origin="http://127.0.0.1:"+port;
  if (!url.startsWith(origin+"/") || /[\\\x00-\x1f\x7f]/.test(url)) return false;
  try {
    const target=new URL(url);
    return target.origin===origin && !target.username && !target.password;
  } catch { return false; }
}

export function permitPreviewResource(url:string,port:number,interactive:boolean,method:string,resource:string) {
  if (resource==="webSocket") return interactive && method==="GET" && url.startsWith("ws://") &&
    allowedPreviewRequest("http:"+url.slice(3),port);
  if (resource==="subFrame" || !allowedPreviewRequest(url,port)) return false;
  return method==="GET" || method==="HEAD" || (interactive && ["POST","PUT","PATCH","DELETE","OPTIONS"].includes(method));
}

const csp = [
  "sandbox allow-scripts allow-same-origin", "default-src 'self'", "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:", "font-src 'self' data:",
  "worker-src 'none'", "object-src 'none'", "frame-src 'none'", "frame-ancestors 'none'",
  "form-action 'none'", "base-uri 'none'", "connect-src 'self'",
].join("; ");

function lockdown(session:Session,item:Active) {
  const {port,interactive,metrics}=item;
  const policy=interactive ? csp.replace("sandbox allow-scripts","sandbox allow-forms allow-scripts")
    .replace("form-action 'none'","form-action 'self'").replace("connect-src 'self'","connect-src 'self' ws://127.0.0.1:"+port) : csp;
  session.setPermissionCheckHandler(()=>false);
  session.setPermissionRequestHandler((_contents,_permission,callback)=>callback(false));
  session.setDevicePermissionHandler(()=>false);
  session.setDisplayMediaRequestHandler((_request,callback)=>callback({}));
  session.on("will-download",event=>event.preventDefault());
  session.webRequest.onBeforeRequest((details,callback)=>{
    const allow=permitPreviewResource(details.url,port,interactive,details.method,details.resourceType);
    if (!allow) metrics.blocked++;
    else if (details.resourceType==="webSocket") metrics.webSockets++;
    callback({cancel:!allow});
  });
  // Return only counters. Paths, cookies, request bodies and console text
  // can contain secrets and must not leak into an Agent's context.
  session.webRequest.onCompleted(details=>{
    if (details.statusCode>=400) {
      metrics.httpErrors++;
      const key = details.statusCode>=500 ? "serverErrors" : "clientErrors";
      metrics[key] = (metrics[key] || 0)+1;
    }
  });
  session.webRequest.onErrorOccurred(details=>{
    if (details.error!=="net::ERR_ABORTED" && details.error!=="net::ERR_BLOCKED_BY_CLIENT") {
      metrics.httpErrors++;
      metrics.transportErrors = (metrics.transportErrors || 0)+1;
    }
  });
  session.webRequest.onHeadersReceived((details,callback)=>{
    const headers=details.responseHeaders || {};
    // Preserve any stricter policies already sent by the project.
    const key=Object.keys(headers).find(name=>name.toLowerCase()==="content-security-policy") || "Content-Security-Policy";
    callback({responseHeaders:{...headers,[key]:[...(headers[key] || []),policy],
      "X-DNS-Prefetch-Control":["off"],"Referrer-Policy":["no-referrer"]}});
  });
}

type Active = {
  id:string; workspace:string; device:string; viewport:Viewport; port:number;
  interactive:boolean; metrics:Metrics;
  window?:BrowserWindow; frame:number; busy:boolean; deadline:number; timer?:NodeJS.Timeout;
};

async function bounded<T>(operation:Promise<T>,ms:number) {
  let timer:NodeJS.Timeout|undefined;
  const timeout=new Promise<never>((_resolve,reject)=>{
    timer=setTimeout(()=>reject(new AdeError(408,"运行预览超时，请重新连接。")),ms);
  });
  try { return await Promise.race([operation,timeout]); }
  finally { clearTimeout(timer); }
}

export class LivePreview {
  private active=new Map<string,Active>();

  close(device?:string,workspace?:string) {
    for (const item of this.active.values()) {
      if ((!device || item.device===device) && (!workspace || item.workspace===workspace)) this.dispose(item);
    }
  }

  private dispose(item:Active) {
    if (!this.active.delete(item.id)) return;
    clearTimeout(item.timer);
    const window=item.window;
    if (window && !window.isDestroyed()) window.destroy();
  }

  private touch(item:Active) {
    clearTimeout(item.timer);
    item.timer=setTimeout(()=>this.dispose(item),Math.min(idleMs,item.deadline-Date.now()));
    item.timer.unref();
  }

  private async start(item:Active,check:()=>void,confirm:Confirm) {
    const detail=item.interactive
      ? "交互模式允许在此端口输入文字、提交表单、修改数据和使用 WebSocket。自动验收步骤会单独请求确认。请仅使用本地测试数据。"
      : "基础模式仅允许同源 GET 和 HEAD 请求，不允许输入、提交表单或使用 WebSocket。";
    if (!await bounded(confirm(item.port,detail),45_000)) throw new AdeError(403,"电脑未允许本次运行预览。");
    check();
    const {BrowserWindow,session}=await import("electron");
    check();
    const partition=session.fromPartition("ade-live-"+item.id,{cache:false});
    lockdown(partition,item);
    await partition.setProxy({mode:"direct"});
    check();
    const win=item.window=new BrowserWindow({...sizes[item.viewport],useContentSize:true,show:false,
      focusable:false,skipTaskbar:true,webPreferences:{session:partition,contextIsolation:true,
        sandbox:true,nodeIntegration:false,nodeIntegrationInWorker:false,nodeIntegrationInSubFrames:false,
        webviewTag:false,webSecurity:true,disableDialogs:true,offscreen:true,devTools:false,
        allowRunningInsecureContent:false,backgroundThrottling:false,plugins:false}});
    win.once("closed",()=>{
      this.dispose(item);
      partition.webRequest.onBeforeRequest(null);
      partition.webRequest.onHeadersReceived(null);
      partition.webRequest.onCompleted(null);
      partition.webRequest.onErrorOccurred(null);
      void partition.closeAllConnections().catch(()=>{});
      void partition.clearStorageData().catch(()=>{});
    });
    const page=win.webContents;
    page.on("console-message",event=>{ if (event.level==="error") item.metrics.consoleErrors++; });
    page.setWindowOpenHandler(()=>({action:"deny"}));
    page.on("will-attach-webview",event=>event.preventDefault());
    page.on("will-frame-navigate",event=>{
      if (!event.isMainFrame || !allowedPreviewRequest(event.url,item.port)) event.preventDefault();
    });
    page.on("will-redirect",event=>{
      if (!event.isMainFrame || !allowedPreviewRequest(event.url,item.port)) event.preventDefault();
    });
    page.on("login",event=>event.preventDefault());
    page.once("render-process-gone",()=>this.dispose(item));
    page.setAudioMuted(true);
    page.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
    page.setFrameRate(24);
    await bounded(page.loadURL("http://127.0.0.1:"+item.port+"/"),9_000);
    check();
  }

  private async render(item:Active,action:Operation,check:()=>void) {
    const page=item.window!.webContents;
    const {width,height}=sizes[item.viewport];
    const valid=()=>{
      check();
      if (!allowedPreviewRequest(page.getURL(),item.port)) throw expired();
    };
    valid();
    const execute=(step:Parameters<typeof isolatedAction>[0])=>
      page.executeJavaScriptInIsolatedWorld(344,[{code:isolatedAction(step)}],false) as Promise<boolean | Field | InspectedElement | null>;
    const navigateGo = async (rawPath: string) => {
      const targetUrl = new URL(rawPath, "http://127.0.0.1:" + item.port).href;
      if (!allowedPreviewRequest(targetUrl, item.port)) return false;
      try {
        await bounded(page.loadURL(targetUrl), 3_800);
      } catch {
        if (!allowedPreviewRequest(page.getURL(), item.port)) return false;
      }
      return true;
    };
    let outcome:{passed:boolean; completed:number; failedAt?:number; reason?:string}|undefined;
    let inspected:InspectedElement|null|undefined;
    let warning:string|undefined;
    let didNavigateGo=false;
    if (action.kind==="accept") {
      outcome={passed:true,completed:0};
      for (const step of action.steps) {
        valid();
        let ok=false;
        if (step.action==="clean") {
          ok=!item.metrics.httpErrors && !item.metrics.consoleErrors && !item.metrics.blocked;
        } else if (step.action==="go") {
          ok=await navigateGo(step.path);
          didNavigateGo=true;
        } else if (step.action==="expect") {
          // Recheck the assertion during asynchronous rendering. Never replay
          // an input, click or navigation on timeout or loss of connectivity.
          for (let retry=0;retry<12;retry++) {
            valid();
            if (await execute(step).catch(()=>false)===true) {ok=true;break;}
            await delay(150);
          }
        } else {
          ok=await execute(step).catch(()=>false)===true;
          await delay(260);
        }
        if (!ok) {
          outcome.passed=false;
          outcome.failedAt=outcome.completed+1;
          outcome.reason=step.action==="expect"?"页面未显示预期文字":step.action==="clean"?
            "本次预览记录到控制台、请求错误或拦截":"找不到唯一可操作的目标，或该控件不允许此动作";
          break;
        }
        outcome.completed++;
      }
    } else if (action.kind==="interact") {
      if (action.input.action==="go") {
        didNavigateGo=true;
        if (!await navigateGo(action.input.path)) warning="目标子路径无法加载，请检查本地开发服务路由。";
      } else if (await execute(action.input).catch(()=>false)!==true) {
        warning="请先点选可操作的输入框或控件。";
      }
    } else if (action.kind==="inspect") {
      const hit=await execute({action:"inspect",
        x:Math.min(width-1,Math.floor(action.x*width/1000)),
        y:Math.min(height-1,Math.floor(action.y*height/1000))});
      inspected=hit && typeof hit==="object" && "selector" in hit ? hit : null;
      if (!inspected) warning="未在此位置识别到页面元素。";
    } else if (action.kind==="click" && item.interactive) {
      if (await execute({action:"point",x:Math.min(width-1,Math.floor(action.x*width/1000)),
        y:Math.min(height-1,Math.floor(action.y*height/1000))})!==true) warning="此位置无法操作。";
    } else if (action.kind==="scroll" || action.kind==="click") {
      // A synthetic DOM click has no OS user activation. It cannot open a
      // native file chooser. The isolated world has no preload or app bridge.
      const code = action.kind==="scroll" ? "window.scrollBy(0,"+action.dy+");void 0" :
        "(()=>{const el = document.elementFromPoint("+Math.min(width-1,Math.floor(action.x*width/1000))+","+
          Math.min(height-1,Math.floor(action.y*height/1000))+");"+
        "if(!el || el.closest('input[type=file],label,select,[download]'))return;"+
        "const t=el.closest('a,button,[role=button]')||el;"+
        "if(t instanceof HTMLElement)t.click();else t.dispatchEvent(new MouseEvent('click',{bubbles:true}));})();";
      await page.executeJavaScriptInIsolatedWorld(344,[{code}],false);
    }
    if (action.kind!=="frame" && action.kind!=="inspect" && !didNavigateGo) await delay(140);
    else if (didNavigateGo) await delay(80);
    valid();
    const field=item.interactive ? (await execute({action:"field"}).catch(()=>null) as Field | null) : null;
    valid();
    let image=await page.capturePage();
    valid();
    if (image.isEmpty()) throw new AdeError(409,"当前页面暂时无法截图，请重新打开预览。");
    image=image.resize({width,height});
    let jpeg=image.toJPEG(78);
    if (jpeg.length>180*1024) jpeg=image.toJPEG(48);
    if (jpeg.length>180*1024) jpeg=image.resize({width:Math.floor(width/2)}).toJPEG(50);
    if (jpeg.length>180*1024) throw new AdeError(413,"页面画面过大，请切换到手机尺寸。");
    let currentPath="/";
    try {
      const parsed=new URL(page.getURL());
      currentPath=parsed.pathname||"/";
    } catch { /* keep root fallback */ }
    return {id:item.id,frame:++item.frame,jpeg:jpeg.toString("base64"),interactive:item.interactive,path:currentPath,
      field,warning,...(inspected?{inspected}:{}),metrics:{...item.metrics},outcome,
      remainingMs:Math.max(0,item.deadline-Date.now()),capturedAt:Date.now()};
  }

  async request(method:string,body:Data,device:string,verify:()=>void,confirm:Confirm) {
    const action=previewOperation(method,body);
    const workspace=body.workspace_id as string;
    if (!device) throw invalid();
    verify();
    if (action.kind==="ports") {
      return { ports: await probeLocalDevPorts() };
    }
    let item:Active;
    if (action.kind==="open") {
      if (this.active.size>=4 || [...this.active.values()].some(i=>i.device===device && i.busy))
        throw new AdeError(429,"已有运行预览正在处理，请稍后重试。");
      this.close(device);
      item={id:randomUUID(),workspace,device,viewport:action.viewport,port:action.port,
        interactive:action.interactive===true,metrics:{httpErrors:0,consoleErrors:0,blocked:0,webSockets:0},
        busy:false,frame:0,deadline:Date.now()+maximumMs};
      this.active.set(item.id,item);
      this.touch(item);
    } else {
      const existing=this.active.get(action.id);
      if (!existing || existing.device!==device || existing.workspace!==workspace) throw expired();
      item=existing;
      if (action.kind==="close") { this.dispose(item); return {closed:true}; }
      if (action.kind==="renew") {
        if (item.deadline<=Date.now() || item.window?.isDestroyed()) { this.dispose(item); throw expired(); }
        item.deadline = Date.now() + maximumMs;
        this.touch(item);
        return { id: item.id, remainingMs: Math.max(0, item.deadline - Date.now()) };
      }
      const readOnlyNav=action.kind==="interact" && action.input.action==="go";
      if (!item.interactive && ((action.kind==="interact" && !readOnlyNav) || action.kind==="accept"))
        throw new AdeError(403,"请先断开并使用交互模式重新连接。");
      if (item.busy || ("frame" in action && action.frame!==item.frame))
        throw new AdeError(409,"预览画面已变化，刷新后再操作。");
    }
    const check=()=>{
      if (!this.active.has(item.id) || item.deadline<=Date.now() || item.window?.isDestroyed()) throw expired();
      verify();
    };
    item.busy=true;
    try {
      if (action.kind==="open") await this.start(item,check,confirm);
      check();
      if (action.kind==="accept") {
        const note="允许在 "+(item.viewport==="phone"?"手机":"桌面")+" 尺寸的当前页面执行以下自动验收步骤？\n"+
          "可能提交表单或写入测试数据。请确认当前页面及每一步均可信。\n\n"+describeSteps(action.steps);
        if (!await bounded(confirm(item.port,note),40_000)) throw new AdeError(403,"电脑未同意本次自动验收。");
        check();
      }
      const response=await bounded(this.render(item,action,check),action.kind==="accept"?18_000:5_000);
      check();
      this.touch(item);
      return response;
    } catch (error) {
      this.dispose(item);
      if (error instanceof AdeError) throw error;
      throw new AdeError(409,"无法预览，请确认电脑已启动开发服务器，并使用正确的 HTTP 端口。");
    } finally { item.busy=false; }
  }
}
