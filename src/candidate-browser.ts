// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { AdeError } from "./agents/index.js";
import { assetFor, candidateOrigin, candidateScheme, measureLayout, type Capture } from "./tournament-visual.js";

const policy = [
  "sandbox allow-scripts allow-same-origin", "default-src 'none'",
  "script-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:", "font-src 'self' data:", "connect-src 'self'",
  "worker-src 'none'", "frame-src 'none'", "frame-ancestors 'none'",
  "form-action 'none'", "base-uri 'none'", "object-src 'none'",
].join("; ");

// One ephemeral, sandboxed Chromium context per viewport. No local server,
// network proxy, app preload, filesystem access or shared cookies are needed.
export const captureCandidate:Capture = async (site,entry,viewport,check)=>{
  const {BrowserWindow,session}=await import("electron");
  const partition=session.fromPartition("ade-candidate-"+randomUUID(),{cache:false});
  const metrics={console_errors:0,http_errors:0,blocked:0};
  const target=candidateOrigin+"/"+entry.split("/").map(encodeURIComponent).join("/");
  const headers={"Content-Security-Policy":policy,"Cache-Control":"no-store",
    "X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer"};
  let requests=0,total=0;
  partition.setPermissionCheckHandler(()=>false);
  partition.setPermissionRequestHandler((_page,_permission,callback)=>callback(false));
  partition.setDevicePermissionHandler(()=>false);
  partition.setDisplayMediaRequestHandler((_request,callback)=>callback({}));
  partition.on("will-download",event=>event.preventDefault());
  partition.webRequest.onBeforeRequest((details,callback)=>{
    const allow=details.url.startsWith(candidateOrigin+"/") &&
      (details.method==="GET" || details.method==="HEAD") &&
      !["webSocket","subFrame","object"].includes(details.resourceType);
    if (!allow) metrics.blocked++;
    callback({cancel:!allow});
  });
  partition.protocol.handle(candidateScheme,request=>{
    const asset=assetFor(site,request.url,request.method);
    if (!asset || ++requests>512 || (total+=asset.data?.length || 0)>96*1024*1024) {
      metrics.http_errors++;
      return new Response(null,{status:404,headers});
    }
    return new Response(asset.data ? new Uint8Array(asset.data) : null,
      {headers:{...headers,"Content-Type":asset.type}});
  });
  let win:InstanceType<typeof BrowserWindow> | undefined;
  let timer:ReturnType<typeof setTimeout> | undefined;
  try {
    check();
    win=new BrowserWindow({...viewport,useContentSize:true,show:false,focusable:false,skipTaskbar:true,
      webPreferences:{session:partition,contextIsolation:true,sandbox:true,webSecurity:true,webviewTag:false,
        nodeIntegration:false,nodeIntegrationInWorker:false,nodeIntegrationInSubFrames:false,
        offscreen:true,disableDialogs:true,devTools:false,backgroundThrottling:false,plugins:false}});
    const page=win.webContents;
    page.setAudioMuted(true);
    page.setFrameRate(12);
    page.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
    page.setWindowOpenHandler(()=>({action:"deny"}));
    page.on("will-attach-webview",e=>e.preventDefault());
    page.on("will-frame-navigate",e=>e.preventDefault());
    page.on("will-redirect",e=>e.preventDefault());
    page.on("login",e=>e.preventDefault());
    page.on("console-message",event=>{ if (event.level==="error") metrics.console_errors++; });
    const inspect=async()=>{
      await page.loadURL(target);
      check();
      await page.executeJavaScriptInIsolatedWorld(344,[{code:
        "Promise.race([document.fonts.ready.then(()=>true),new Promise(r=>setTimeout(()=>r(false),800))])"}]);
      await delay(220);
      check();
      const value=await page.executeJavaScriptInIsolatedWorld(344,[{code:"("+measureLayout.toString()+")()"}]) as ReturnType<typeof measureLayout>;
      check();
      let image=await page.capturePage();
      check();
      if (image.isEmpty() || page.getURL().split("#")[0]!==target)
        throw new AdeError(409,"页面发生跳转或无法截图，请检查静态入口。");
      image=image.resize({width:viewport.width,height:viewport.height});
      let jpeg=image.toJPEG(82);
      if (jpeg.length>280*1024) jpeg=image.toJPEG(52);
      if (jpeg.length>280*1024) throw new AdeError(413,"候选截图过大，请简化页面后重试。");
      return {...value,...metrics,jpeg:jpeg.toString("base64")};
    };
    const expired=new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>reject(new AdeError(408,"候选页面验收超时。")),12_000);
    });
    return await Promise.race([inspect(),expired]);
  } catch (error) {
    if (error instanceof AdeError) throw error;
    throw new AdeError(409,"无法在隔离窗口读取候选页面，未生成验收结论。");
  } finally {
    clearTimeout(timer);
    if (win && !win.isDestroyed()) win.destroy();
    partition.protocol.unhandle(candidateScheme);
    partition.webRequest.onBeforeRequest(null);
    void partition.closeAllConnections().catch(()=>{});
    void partition.clearStorageData().catch(()=>{});
  }
};
