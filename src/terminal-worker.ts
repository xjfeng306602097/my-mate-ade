// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { createRequire } from "node:module";
import { join } from "node:path";
import type { IPty } from "node-pty";

// This file is forked, never imported by the host. A terminal exits with its
// IPC parent. Do not invoke kill after an exit (the shell PID may be reused).
if (process.platform==="win32" && process.send && process.connected) {
  const require=createRequire(import.meta.url);
  let terminal:IPty|undefined;
  let ended=false, stopping=false;
  function stop() {
    if (ended || stopping) return;
    stopping=true;
    try { terminal?.kill(); } catch { /* ConPTY may have already exited */ }
    setTimeout(()=>process.exit(0),2500).unref();
  }
  function finish(exitCode:number) {
    if (ended) return;
    ended=true;
    if (!process.connected) return process.exit(0);
    process.send!({exitCode},()=>process.exit(0));
  }
  process.on("disconnect",stop);
  process.on("error",stop);
  process.on("message",(value:unknown)=>{
    if (ended || stopping || !value || typeof value!=="object") return;
    const message=value as {start?:string;cols:number;rows:number;input?:string;stop?:boolean};
    try {
      if (!terminal && message.start) {
        const env={...process.env};
        for (const name of Object.keys(env)) {
          if (/^(?:ELECTRON_|NODE_CHANNEL_FD$|NODE_CHANNEL_SERIALIZATION_MODE$)/i.test(name)) delete env[name];
        }
        const pty: typeof import("node-pty") = require("node-pty");
        terminal=pty.spawn(join(process.env.SystemRoot || "C:\\Windows","System32/WindowsPowerShell/v1.0/powershell.exe"),
          ["-NoLogo","-NoProfile"],{name:env.TERM,cwd:message.start,env,cols:message.cols,rows:message.rows});
        terminal.onData(data=>{
          if (ended || !process.connected) return;
          let paused=false;
          const accepted=process.send!({data},(error:Error|null)=>{
            if (error) stop();
            else if (paused && !ended && !stopping) terminal?.resume();
          });
          if (!accepted) { paused=true; terminal?.pause(); }
        });
        terminal.onExit(({exitCode})=>finish(exitCode ?? -1));
      } else if (message.stop) stop();
      else if (typeof message.input==="string") terminal?.write(message.input);
      else if (message.cols && message.rows) terminal?.resize(message.cols,message.rows);
    } catch {
      if (terminal) stop();
      else {
        if (process.connected) process.send!({data:"\r\n无法启动 PowerShell 终端，请检查桌面端安装。\r\n"});
        finish(-1);
      }
    }
  });
}
