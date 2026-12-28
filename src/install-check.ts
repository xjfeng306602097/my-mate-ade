// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { hostBuild } from "./build-identity.js";
import { PhoneHost, webAssetPaths } from "./phone/index.js";
import { taskClient } from "./task-client.js";

const web = fileURLToPath(new URL("../web/",import.meta.url));
export async function requireCurrentBuild() {
  const info = hostBuild(true);
  const fail = (reason:string) => new Error("ADE 安装检查失败（" + reason +
    "）。请保留数据目录，恢复完整安装包或在源码目录执行 npm run build。");
  if (info.status !== "current" || !info.version || !info.source_fingerprint) throw fail(info.status);
  const client = await readFile(join(web,"build-info.js"),"utf8");
  if (client !== "globalThis.adeClientBuild = Object.freeze(" +
      JSON.stringify({version:info.version,source_fingerprint:info.source_fingerprint}) + ");\n") throw fail("客户端版本不一致");
  await Promise.all(webAssetPaths.map(async path => {
    const name = path.slice(1) || "index.html";
    if (!(await readFile(join(web,name)).catch(() => null))?.length) throw fail("缺少 " + name);
  }));
  return info;
}

// Runs entirely inside a fresh, temporary installation probe. No access to the
// user's sessions, credentials, real agents, phone port or relay is required.
export async function verifyInstallation() {
  const build = await requireCurrentBuild();
  const {createCore} = await import("./core.js");
  const root = await mkdtemp(join(tmpdir(),"ade-install-"));
  const store = join(root,"test-store");
  let calls = 0;
  const start = async () => {
    const core = createCore(store, async () => ({threadId:"install-check",inputTokens:null,outputTokens:null,text:"probe-" + (++calls)}),
      async () => [{id:"codex",available:true,status:"signed_in"}],
      async () => ({models:[],source:"none"}),undefined,undefined,{triggerScheduler:false});
    try { await core.scan(); return core; } catch (error) { core.stop(); throw error; }
  };
  let core: Awaited<ReturnType<typeof start>> | undefined;
  const host = new PhoneHost({assets:web,host:"127.0.0.1",port:0,
    methods:new Set(["overview","session.create","session.get","session.command"]),
    dispatch:(method,body,device) => core!.dispatch(method,body,{clientId:"browser:" + device})});
  try {
    core = await start();
    const {origin} = await host.start("");
    if (!origin) throw new Error("无法启动本地自检主机。");
    for (const path of webAssetPaths) {
      const response = await fetch(origin+path,{redirect:"error",signal:AbortSignal.timeout(5000)});
      if (!response.ok || !(await response.arrayBuffer()).byteLength) throw new Error("网页资源无法读取 " + path);
    }
    const client = taskClient(root,origin);
    await client.pair(host.issue().code);
    const overview = await client.rpc("overview");
    if (overview.build?.source_fingerprint !== build.source_fingerprint) throw new Error("主机版本不一致。");
    const request = {request_id:randomUUID(),provider:"codex",prompt:"installation check"};
    const {session:{session_id:id}} = await client.rpc("session.create",request);
    const read = async (text:string) => {
      for (let n = 0; n < 40; n++) {
        const {session} = await client.rpc("session.get",{id});
        if (session.status === "idle" && session.events.findLast((e:{kind:string}) => e.kind === "assistant")?.text === text) return session;
        await wait(50);
      }
      throw new Error("安装自检任务未完成。");
    };
    await read("probe-1");
    core.stop();
    core = await start();
    await client.connect();
    const recovered = await read("probe-1");
    await client.rpc("session.create",request);
    await client.rpc("session.command",{action:"send",id,revision:recovered.revision,request_id:randomUUID(),prompt:"resume"});
    await read("probe-2");
    if (calls !== 2) throw new Error("安装自检检测到重复执行。");
    await client.unpair();
    return {ok:true,version:build.version,source_fingerprint:build.source_fingerprint,assets:webAssetPaths.length,
      loopback_pair:true,core_restart:true,session_restored:true,deduplicated:true,agent:"fixture"};
  } finally {
    await host.stop();
    core?.stop();
    await rm(root,{recursive:true,force:true,maxRetries:5});
  }
}
