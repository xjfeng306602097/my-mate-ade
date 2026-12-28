// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { taskLimit, withPromptProof } from "./limits.js";
// Keep only an opaque send ID, scope and digest in shared browser storage.
// Desktop can additionally seal unsent text via Electron. Android uses its
// existing opt-in encrypted cache. Recovery never dispatches a write.
const prefix = "ade.send.v1/";
const lifetime = 24 * 60 * 60 * 1000;
// A review is durable on the host. Keep just enough opaque information to
// ask whether a lost acknowledgement was accepted, never an executable
// decision, grant, draft, or test command. Recovery only issues reads.
export function decisionReceipts({scope,rpc,storage=()=>localStorage}) {
  const prefix = "ade.decision.v1/";
  const busy = new Set();
  const pending = new Map();
  function clear(slot) {
    pending.delete(slot);
    try { storage().removeItem(slot); } catch {}
  }
  function load(host) {
    const rows = new Map(pending);
    try {
      const db=storage();
      for (let i=0;i<db.length;i++) {
        const key=db.key(i);
        if (key?.startsWith(prefix)) rows.set(key,db.getItem(key));
      }
    } catch {}
    const output=[];
    for (const [key,raw] of rows) {
      try {
        const item=JSON.parse(raw);
        if (key !== prefix+item.request_id || !/^[0-9a-f-]{36}$/.test(item.request_id) ||
            !/^ade_[a-f0-9]{64}$/.test(item.id) || !Number.isSafeInteger(item.at) ||
            item.at > Date.now() || Date.now()-item.at > lifetime) { clear(key); continue; }
        if (item.host===host && !busy.has(key)) output.push({key,item});
      } catch { clear(key); }
    }
    return output;
  }
  const lookup = ({id,request_id}) => rpc("session.receipt",{id,request_id});
  return {
    async send(body) {
      const host=scope();
      if (!host) return rpc("session.command",body);
      const {id,request_id,revision} = body;
      const key=prefix+request_id;
      const raw=JSON.stringify({host,id,request_id,revision,at:Date.now()});
      pending.set(key,raw);
      busy.add(key);
      try { storage().setItem(key,raw); } catch {}
      try {
        const result=await rpc("session.command",body);
        clear(key);
        return result;
      } catch (error) {
        if (scope()!==host) throw error;
        const receipt=await lookup({id,request_id}).catch(()=>null);
        if (receipt?.accepted && receipt.session_id===id && scope()===host) {
          const live=await rpc("session.get",{id,tail_turns:body.tail_turns});
          if (scope()!==host) throw error;
          clear(key);
          return live;
        }
        if (receipt?.deleted || (receipt && error.status>=400 && error.status<500)) clear(key);
        throw error;
      } finally { busy.delete(key); }
    },
    async reconcile(sessions,onResult) {
      const host=scope();
      if (!host) return;
      for (const {key,item} of load(host).slice(0,8)) {
        if (scope()!==host) return;
        if (busy.has(key)) continue;
        busy.add(key);
        try {
          const receipt=await lookup(item);
          if (scope()!==host) return;
          const changed=sessions.find(t=>t.session_id===item.id)?.revision !== item.revision;
          if (receipt.accepted && receipt.session_id===item.id) {
            clear(key);
            onResult(item.id,true);
          } else if (receipt.deleted || changed || Date.now()-item.at > 90000) {
            clear(key);
            if (!receipt.deleted) onResult(item.id,false);
          }
        } catch { return; }
        finally { busy.delete(key); }
      }
    },
  };
}
const address = (host, key, workspace) => prefix + JSON.stringify([host,key,workspace]);
async function digest(slot, text) {
  const bytes = new TextEncoder().encode(JSON.stringify([slot,text.trim()]));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256",bytes));
  return Array.from(hash,n => n.toString(16).padStart(2,"0")).join("");
}

export function createSendReceipts({scope, rpc, desktop, locks = undefined, storage = () => localStorage, confirmNew = async () => true, receiptOnly = false, binding = undefined}) {
  const memory = new Map();
  const outstanding = new Set();
  // A second Electron window may share localStorage but must not consume
  // a receipt (or decrypt a draft) still owned by a live editor. Locks are
  // released by the renderer on exit, including abnormal window termination.
  const owner=desktop && locks ? crypto.randomUUID() : undefined;
  const ready=owner ? new Promise(resolve=>{
    locks.request(prefix+owner,()=>new Promise(()=>resolve(true))).catch(()=>resolve(false));
  }) : Promise.resolve(false);
  async function available(rows) {
    if (!rows.some(({item})=>item.owner && item.owner!==owner) || !await ready) return rows;
    try {
      const {held}=await locks.query();
      const busy=new Set(held.map(l=>l.name));
      return rows.filter(({item})=>!item.owner || item.owner===owner || !busy.has(prefix+item.owner));
    } catch { return rows.filter(({item})=>!item.owner || item.owner===owner); }
  }
  async function claim(slot, id, ok) {
    if (!owner || !await ready) return true;
    const take = async () => {
      const latest = current(slot);
      if (!latest || latest.request_id !== id) return false;
      if (latest.owner !== owner) {
        if (!(await available([{slot, item: latest}])).length) return false;
        const now = current(slot);
        if (!now || now.request_id !== id || now.owner !== latest.owner || !ok()) return false;
        store(slot, {...now, owner});
      }
      return ok();
    };
    return locks.request(prefix + "claim:" + id, take).catch(() => false);
  }
  const querying = new Set();
  const owned = new Map();
  const missed = new Map();
  // The three-part address doubles as the legacy v1 storage key. New
  // records append their request ID so independent windows never overwrite.
  function records(base) {
    const keys = new Set(memory.keys());
    try {
      const db=storage();
      for (let i=0;i<db.length;i++) {
        const k=db.key(i);
        if (k?.startsWith(prefix)) keys.add(k);
      }
    } catch {}
    const rows=[];
    for (const slot of keys) {
      if (slot!==base && !slot.startsWith(base.slice(0,-1)+",")) continue;
      const item=current(slot);
      if (item) rows.push({slot,item});
    }
    return rows.sort((a,b)=>b.item.at-a.item.at);
  }
  function parse(raw) {
    try {
      if (!raw || raw.length>258000) return;
      const item = JSON.parse(raw);
      if (typeof item?.request_id==="string" && /^[a-f0-9-]{36}$/.test(item.request_id) &&
          typeof item.hash==="string" && /^[a-f0-9]{64}$/.test(item.hash) &&
          Number.isSafeInteger(item.at) && item.at <= Date.now() && Date.now()-item.at <= lifetime)
        return item;
    } catch {}
  }
  function current(slot) {
    try { return parse(memory.get(slot)) || parse(storage().getItem(slot)); }
    catch { return parse(memory.get(slot)); }
  }
  function store(slot, item) {
    const raw=JSON.stringify(item);
    try {
      const db = storage();
      db.setItem(slot,raw);
      if (binding && db.getItem(slot)!==raw) throw Error();
      memory.delete(slot);
    } catch {
      if (binding) throw Error("无法保存远端回执编号，未发送。请检查本机存储空间或权限。");
      memory.set(slot,raw);
    }
  }
  function remove(slot, item) {
    if (current(slot)?.request_id !== item.request_id) return;
    memory.delete(slot);
    try { storage().removeItem(slot); } catch {}
    missed.delete(item.request_id);
  }
  function prune() {
    try {
      const db = storage();
      for (let i=db.length-1;i>=0;i--) {
        const k = db.key(i);
        if (!k?.startsWith(prefix)) continue;
        const item = parse(db.getItem(k));
        if (!item) db.removeItem(k);
      }
      // Never evict unconfirmed requests belonging to a different window.
    } catch {}
  }
  prune();
  function lookup(key,item) {
    return rpc("session.receipt",{id:key.startsWith("new:") ? "" : key,request_id:item.request_id});
  }
  // Call only on an explicit user send. If the old acknowledgement was lost,
  // return the already created session instead of re-expanding @files or tools.
  async function send(method, body, key, workspace, original, valid) {
    const host=scope();
    if (!host || !crypto.subtle) return rpc(method,body);
    const base=address(host,key,workspace);
    const check = () => {
      if (host!==scope() || !valid()) throw Error("输入或项目已变化，请核对后重新发送。");
    };
    const hash=await digest(base,original);
    const route=await digest(base,JSON.stringify([method,body.provider,body.model,body.effort,body.mode,body.operation,body.team,body.attachments,
      ...(binding ? [{binding}] : []),
      ...(body.browser_mode ? [{ browser:body.browser_mode, target:body.browser_target }] : []),
      ...(body.codex_chrome === true ? [{codex_chrome:true, timing:body.chrome_timing,
        task:body.chrome_task, target:body.chrome_target}] : []),
      ...(body.account_id ? [body.account_id] : []),
      ...(body.branch_task?.environment ? [body.branch_task.environment] : []),
      ...(body.prompt && body.prompt.trim() !== original.trim() ? [body.prompt] : []),
      ...(body.branch_task || body.temporary_profile ? [body.branch_task?.name,!!body.temporary_profile] : [])]));
    check();
    const matching=records(base).filter(r=>r.item.hash===hash);
    const same=await available(matching);
    check();
    let found=same.find(r=>r.item.route===route) || (!body.browser_mode ? same.find(r=>!r.item.route) : undefined);
    if (found && !await claim(found.slot,found.item.request_id,()=>host===scope() && valid())) found=undefined;
    check();
    if (!found && matching.length) {
      const proceed=await confirmNew();
      check();
      if (!proceed) throw Error(binding ? "该内容在其他配对或设置下仍待确认，请先在原主机核对，未重复发送。" : "已保留原消息，请先核对会话记录。");
    }
    const previous=found?.item;
    const item=previous || {hash, route, owner, at:Date.now(),request_id:body.request_id};
    const slot=found?.slot || prefix+JSON.stringify([host,key,workspace,item.request_id]);
    if (outstanding.has(base)) throw Error("上条消息仍在发送，请稍候。");
    outstanding.add(base);
    try {
      if (item===previous) {
        const receipt=await lookup(key,item);
        check();
        if (receipt.deleted) {
          remove(slot,item);
          throw Error("原会话已移除，请核对后重新发送。");
        }
        if (receipt.accepted) {
          const result=receiptOnly ? {session:{session_id:receipt.session_id},recovered:true}
            : await rpc("session.get",{id:receipt.session_id,tail_turns:body.tail_turns});
          check();
          remove(slot,item);
          return result;
        }
      }
      if (desktop && !item.sealed) {
        item.sealed=await rpc("draft.pending",{request_id:item.request_id,draft:original,slot}).catch(()=>null);
        check();
      }
      store(slot,{...item,owner});
      owned.set(base,slot);
      missed.delete(item.request_id);
      const result=await rpc(method,{...body,request_id:item.request_id}).catch(error=>{
        if (error?.hostRejected) remove(slot,item);
        throw error;
      });
      if (scope()!==host) throw Error("已切换主机，请在原电脑核对消息。");
      remove(slot,item);
      return result;
    } finally {
      outstanding.delete(base);
    }
  }
  async function reconcile(key, workspace, read, valid, force=true) {
    const host=scope(), base=address(host,key,workspace);
    if (!host || !crypto.subtle || outstanding.has(base)) return;
    const rows=await available(records(base));
    if (!rows.length) return;
    const draft=read(), hash=draft && await digest(base,draft);
    const row=rows.find(r=>r.slot===owned.get(base) && r.item.hash===hash) ||
      rows.find(r=>r.item.hash===hash) || rows.find(r=>r.slot===owned.get(base)) ||
      (!draft && (rows.find(r=>r.item.sealed) || rows[0]));
    if (!row || scope()!==host || !valid() || draft!==read()) return;
    const {slot,item}=row;
    const id=item.request_id, prior=missed.get(id);
    if (querying.has(id) || (!force && prior && prior.next>Date.now())) return;
    const stillHere=()=>host===scope() && valid() && !outstanding.has(base) && draft===read() &&
      current(slot)?.request_id===id;
    querying.add(id);
    try {
      const receipt=await lookup(key,item);
      if (!stillHere()) return;
      if (receipt.accepted || receipt.deleted) {
        remove(slot,item);
        return {accepted:!!receipt.accepted,clear:!!receipt.accepted && hash===item.hash,deleted:!!receipt.deleted};
      }
      let restore;
      if (!draft && desktop && item.sealed) {
        const value=await rpc("draft.pending",{request_id:id,sealed:item.sealed,slot});
        if (value && await digest(base,value)===item.hash) restore=value;
      }
      if (!stillHere()) return;
      if (restore || hash===item.hash) {
        if (!await claim(slot,id,stillHere)) return;
        owned.set(base,slot);
      }
      const delay=Math.min(30000,(prior?.delay||500)*2);
      missed.set(id,{next:Date.now()+delay,delay});
      return {accepted:false,restore,retry:delay,quiet:!!prior};
    } catch {
      if (stillHere()) {
        const delay=Math.min(30000,(prior?.delay||500)*2);
        missed.set(id,{next:Date.now()+delay,delay});
        return {accepted:false,retry:delay,quiet:true};
      }
    } finally {
      querying.delete(id);
    }
  }
  function edited(key, workspace) {
    const base=address(scope(),key,workspace), slot=owned.get(base);
    const item=slot && current(slot);
    if (item?.sealed) store(slot,{...item,sealed:null});
  }
  async function priorWorkspace(key,draft) {
    const host=scope();
    if (!host || !crypto.subtle) return;
    try {
      const db=storage();
      const candidates=[];
      for (let i=0;i<db.length;i++) {
        const slot=db.key(i);
        if (!slot?.startsWith(prefix)) continue;
        const [owner,id,workspace]=JSON.parse(slot.slice(prefix.length));
        if (owner!==host || id!==key) continue;
        const item=current(slot);
        if (!item || (draft ? await digest(address(host,key,workspace),draft)!==item.hash : !(desktop && item.sealed))) continue;
        candidates.push({workspace,item});
      }
      const rows=await available(candidates);
      if (scope()===host) return rows.sort((a,b)=>b.item.at-a.item.at)[0]?.workspace;
    } catch {}
  }
  return {send,reconcile,edited,priorWorkspace};
}

// A forwarded write can be accepted by the target even when the hub returns
// an IPC error. Keep the same opaque receipt across reconnects and reloads.
// Automatic recovery is read-only. Only a user action may send the request.
export function createRemoteSender({rpc, scope, storage = () => localStorage, locks = undefined}) {
  const clients = new Map();
  return async function sendRemote(hostId, body, valid = () => true, binding = "") {
    const hub = scope();
    if (!/^[a-f0-9]{64}$/.test(binding)) throw Error("无法核对当前配对，请刷新远端主机列表。");
    if (!hub || !hostId || hostId === "local" || !globalThis.crypto?.subtle)
      throw Error("无法安全核对远端回执，请检查当前连接。");
    if (!body.prompt?.trim() || body.prompt.length > taskLimit)
      throw Error("请输入 1 至 24,000 字的远端指令。内容未截断。");
    const target = () => JSON.stringify(["remote",scope(),hostId]);
    const key = body.id || "new:remote";
    const workspace = body.workspace_id || "";
    const method = body.id ? "session.command" : "session.create";
    const active = () => hub === scope() && valid();
    const busy = Error("上条远端请求仍在核对，请稍候。");
    const forward = async (name, data) => {
      if (hub !== scope()) throw Error("已切换主机，请在原电脑核对消息。");
      const payload = name==="session.create" || name==="session.command" ? await withPromptProof(data) : data;
      if (hub!==scope()) throw Error("已切换主机，请在原电脑核对消息。");
      const result = await rpc("host.dispatch",{host_id:hostId,host_binding:binding,method:name,body:payload});
      if (hub !== scope() || (result?.host_id && result.host_id !== hostId))
        throw Error("远端来源已变化，请核对主机。");
      if (name === "session.receipt") {
        if (typeof result?.accepted !== "boolean" ||
            (result.accepted && (!result.session_id || (data.id && data.id !== result.session_id))))
          throw Error("远端回执无效，未重新发送。");
      } else {
        const id = result?.session?.session_id;
        if (!id || (data.id && data.id !== id) || (result.session.host_id && result.session.host_id !== hostId))
          throw Error("远端会话与请求不匹配。");
      }
      return result;
    };
    const route = JSON.stringify([target(),binding]);
    if (!clients.has(route)) clients.set(route, createSendReceipts({
      scope:target, storage, binding, desktop:false, receiptOnly:true, confirmNew:async()=>false,
      rpc:async (name,data) => {
        if (name === "session.receipt" || name === "session.get") return forward(name,data);
        try {
          return await forward(name,data);
        } catch (error) {
          const receipt = await forward("session.receipt",{id:data.id || "",request_id:data.request_id}).catch(()=>null);
          if (receipt?.accepted) return {session:{session_id:receipt.session_id},recovered:true};
          if (receipt && error.status >= 400 && error.status < 500 && ![408,409,429].includes(error.status))
            throw Object.assign(Error(error.message),{hostRejected:true});
          throw Error("远端结果待确认。重连后使用相同内容重试，将先核对回执。");
        }
      },
    }));
    const run = () => clients.get(route).send(method, {...body,request_id:crypto.randomUUID()},
      key,workspace,body.prompt,active);
    return locks ? locks.request("ade.remote-send/"+JSON.stringify([route,key,workspace]),
      {ifAvailable:true}, lock => lock ? run() : Promise.reject(busy)) : run();
  };
}

