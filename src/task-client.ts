// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

// CLI commands are clients of the existing host. Opening a second Sessions
// instance on a live store could mistake a running task for a crashed one.
export function taskOrigin(raw: string) {
  const url = new URL(raw);
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost","127.0.0.1","[::1]"].includes(url.hostname))))
    throw new Error("请输入 HTTPS 主机地址，或使用本机回环 HTTP 地址。地址中不能含账号、路径或参数。");
  return url.origin;
}

// Windows ignores POSIX mode bits. Bind the credential to the current user
// and origin with DPAPI. Neither the cookie nor CSRF token is put in argv.
function protect(value: string, scope: string, decrypt: boolean) {
  if (process.platform !== "win32") return value;
  const ps = join(process.env.SystemRoot || "C:\\Windows","System32","WindowsPowerShell","v1.0","powershell.exe");
  const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
    "$data=[Console]::In.ReadToEnd(); $entropy=[Text.Encoding]::UTF8.GetBytes('" + scope + "'); " +
    "$raw=" + (decrypt ? "[Convert]::FromBase64String($data)" : "[Text.Encoding]::UTF8.GetBytes($data)") + "; " +
    "$result=[Security.Cryptography.ProtectedData]::" + (decrypt ? "Unprotect" : "Protect") +
    "($raw,$entropy,[Security.Cryptography.DataProtectionScope]::CurrentUser); " +
    "[Console]::Write(" + (decrypt ? "[Text.Encoding]::UTF8.GetString($result)" : "[Convert]::ToBase64String($result)") + ")";
  try {
    return execFileSync(ps, ["-NoProfile","-NonInteractive","-Command",script], {
      input:value, encoding:"utf8", windowsHide:true, timeout:10000, stdio:["pipe","pipe","pipe"],
    }).trim();
  } catch {
    throw new Error("系统无法保护或读取当前用户的配对信息，请检查 Windows DPAPI，必要时重新配对。");
  }
}

function credentials(store: string, origin: string) {
  const scope = createHash("sha256").update(origin).digest("hex");
  const folder = resolve(store, "cli-sessions");
  const file = join(folder, scope + ".session");
  const check = (path:string, dir=false) => {
    const stat = lstatSync(path, {throwIfNoEntry:false});
    if (!stat) return false;
    if ((dir ? !stat.isDirectory() : !stat.isFile() || stat.size > 16384 || stat.nlink !== 1) ||
        (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077))))
      throw new Error("配对文件或目录权限不安全，请使用私有的 --store 目录。");
    return true;
  };
  return {
    read() {
      if (!check(folder,true) || !check(file)) return "";
      const value = protect(readFileSync(file,"utf8"),scope,true);
      if (!/^[\w-]{43}$/.test(value)) throw new Error("配对信息无效，请重新配对。");
      return value;
    },
    save(value:string) {
      const sealed = protect(value,scope,false);
      mkdirSync(folder,{recursive:true,mode:0o700});
      check(folder,true);
      const tmp = file + "." + randomUUID();
      try {
        writeFileSync(tmp,sealed,{flag:"wx",mode:0o600});
        renameSync(tmp,file);
      } finally { rmSync(tmp,{force:true}); }
    },
    clear() {
      if (check(folder,true) && check(file)) rmSync(file);
    },
  };
}

export type Payload = Record<string, any>;
export function taskClient(store:string | undefined, origin:string, deviceName = "ADE CLI") {
  origin = taskOrigin(origin);
  let ephemeral = "";
  const auth = store === undefined ? {
    read:()=>ephemeral,
    save:(token:string)=>{ ephemeral = token; },
    clear:()=>{ ephemeral = ""; },
  } : credentials(store,origin);
  const name = origin.startsWith("https:") ? "__Host-ade_phone=" : "ade_phone=";
  let cookie = "", csrf = "";
  async function request(path:string, data?:Payload, timeout=30000, signal?:AbortSignal):Promise<Payload> {
    let response:Response;
    try {
      const limit = AbortSignal.timeout(Math.max(1,timeout));
      response = await fetch(origin + path, {
        method:data ? "POST" : "GET", redirect:"error", signal:signal ? AbortSignal.any([signal,limit]) : limit,
        headers:{origin,...(data && {"Content-Type":"application/json"}),...(cookie && {Cookie:name+cookie}),
          ...(csrf && data && {"X-CSRF-Token":csrf})},
        ...(data && {body:JSON.stringify(data)}),
      });
    } catch (error) {
      signal?.throwIfAborted();
      const timed = error instanceof Error && error.name === "TimeoutError";
      throw new Error(timed ? "主机请求超时，请先检查回执。" : "无法连接 ADE 主机，请检查 --url、证书和服务状态。");
    }
    const value = await response.json().catch(() => null) as Payload | null;
    signal?.throwIfAborted();
    if (!response.ok) {
      if (response.status === 401 && path !== "/remote/pair")
        throw Object.assign(new Error("配对已失效，请重新运行 ade pair。"),{status:401});
      throw Object.assign(new Error(typeof value?.message === "string" ? value.message : "ADE 请求失败 " + response.status),{status:response.status});
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("主机没有返回有效的 ADE 数据。");
    if (path === "/remote/pair" || path === "/remote/session") {
      const key = path === "/remote/pair" ? response.headers.getSetCookie().find(c => c.startsWith(name))?.split(";")[0].slice(name.length) : cookie;
      if (!key || !/^[\w-]{43}$/.test(key) || typeof value.csrf !== "string" || !/^[\w-]{43}$/.test(value.csrf))
        throw new Error("配对响应无效。");
      csrf = value.csrf;
      cookie = key;
    }
    return value;
  }
  async function connect() {
    cookie = auth.read();
    if (!cookie) throw new Error("尚未连接此主机。请先在同一 --url 和 --store 下执行 ade pair。");
    await request("/remote/session");
  }
  return {
    async pair(code:string) {
      if (!/^\d{8}$/.test(code)) throw new Error("请输入主机显示的 8 位配对码。");
      try { cookie = auth.read(); } catch { /* Pairing replaces stale credentials. */ }
      const {device} = await request("/remote/pair",{code,name:deviceName});
      try { auth.save(cookie); }
      catch (error) {
        await request("/remote/logout",{}).catch(()=>{});
        cookie = ""; csrf = "";
        throw error;
      }
      return {paired:true, origin, device_id:device?.id};
    },
    async unpair() {
      try {
        await connect();
        await request("/remote/logout",{});
      } catch (error) {
        if ((error as {status?:number}).status !== 401) throw error;
      }
      cookie = ""; csrf = "";
      auth.clear();
      return {paired:false, origin};
    },
    connect,
    rpc(method:string,body:Payload={},timeout?:number,signal?:AbortSignal) {
      return request("/rpc",{method,body},timeout,signal);
    },
  };
}
