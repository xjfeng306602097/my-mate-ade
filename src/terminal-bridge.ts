// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { IPty } from "node-pty";

type Terminal = Pick<IPty,"write"|"resize"|"kill"|"onData"|"onExit">;
type Exit = {exitCode:number};

// Each ConPTY gets its own process. Concurrent native teardown must not take
// down another terminal, the session store or the desktop's mobile listener.
export function windowsTerminal(root:string, size:{cols:number;rows:number}, env:NodeJS.ProcessEnv): Terminal {
  const file=fileURLToPath(new URL("./terminal-worker.js",import.meta.url));
  const worker=spawn(process.execPath,[file],{
    windowsHide:true, stdio:["ignore","ignore","ignore","ipc"],
    env:{...env,ELECTRON_RUN_AS_NODE:"1"},
  });
  const readers=new Set<(text:string)=>void>();
  const listeners=new Set<(exit:Exit)=>void>();
  let closed=false, stopping=false;
  let timer: ReturnType<typeof setTimeout>|undefined;
  function finish(exitCode:number) {
    if (closed) return;
    closed=true;
    clearTimeout(timer);
    for (const handler of listeners) handler({exitCode});
    readers.clear(); listeners.clear();
  }
  worker.on("message",message=>{
    if (closed || !message || typeof message!=="object") return;
    if ("data" in message && typeof message.data==="string") {
      for (const handler of readers) handler(message.data);
    } else if ("exitCode" in message && typeof message.exitCode==="number") {
      finish(message.exitCode);
    }
  });
  worker.once("exit",()=>finish(-1));
  worker.on("error",()=>finish(-1));
  function post(message:object) {
    if (closed || !worker.connected) return;
    try { worker.send(message, error=>{ if (error) finish(-1); }); }
    catch { finish(-1); }
  }
  post({start:root,...size});
  return {
    onData(handler) { readers.add(handler); return {dispose(){readers.delete(handler);}}; },
    onExit(handler) { listeners.add(handler); return {dispose(){listeners.delete(handler);}}; },
    write(data) { if (!stopping) post({input:data}); },
    resize(cols,rows) { if (!stopping) post({cols,rows}); },
    kill() {
      if (closed || stopping) return;
      stopping=true;
      post({stop:true});
      timer=setTimeout(()=>{ if (!closed) worker.kill(); },3500);
      timer.unref();
    }
  };
}
