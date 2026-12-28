// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { taskLimit } from "./limits.js";

const encoder = new TextEncoder(), decoder = new TextDecoder();
const maxDraft = taskLimit * 4;
const lifetime = 7 * 86400000;
const draftKey = (workspace,id) => JSON.stringify([workspace,id]);
const valid = id => /^(?:ade_[0-9a-f]{64}|new:(?:single|team)|[0-9a-f-]{36})$/.test(id);
const digest = async text => {
  const sha = await crypto.subtle.digest("SHA-256",encoder.encode(text));
  return Array.from(new Uint8Array(sha),n => n.toString(16).padStart(2,"0")).join("");
};

// IndexedDB can store a non-extractable CryptoKey directly. Each read/write
// transaction resolves at commit, not just when its first request succeeds.
export async function draftDatabase() {
  const db = await new Promise((resolve,reject) => {
    const req = indexedDB.open("ade-chat-drafts-v1",1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore("keys");
      req.result.createObjectStore("drafts",{keyPath:"id"});
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(Error("drafts blocked"));
    req.onsuccess = () => resolve(req.result);
  });
  const run = (table,mode,action) => new Promise((resolve,reject) => {
    const tx = db.transaction(table,mode);
    let result;
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(tx.error || Error("draft conflict"));
    action(tx.objectStore(table),v => {result=v;},()=>tx.abort());
  });
  return {
    key: candidate => run("keys","readwrite",(s,done) => {
      const req = s.get("key");
      req.onsuccess = () => {
        if (!req.result) s.add(candidate,"key");
        done(req.result || candidate);
      };
    }),
    list: () => run("drafts","readonly",(s,done) => {
      const req = s.getAll();
      req.onsuccess = () => done(req.result);
    }),
    commit: (id,revision,value) => run("drafts","readwrite",(s,done,abort) => {
      const req = s.get(id);
      req.onsuccess = () => {
        if (req.result?.revision !== revision) return abort();
        if (value) s.put(value);
        else s.delete(id);
        done(true);
      };
    }),
    close: () => db.close(),
  };
}

// Rehydrate only after successful authentication. The host, project, session
// and team marker live inside the ciphertext. A saved draft grants no authority.
export async function chatDrafts(host,{database=draftDatabase, warning=(_message)=>{}, now=Date.now}={}) {
  const rows = new Map(), revisions = new Map();
  let db, key, scope, closed = false, warned = false;
  let writes = Promise.resolve();
  const warn = () => {
    if (warned || closed) return;
    warned = true;
    warning("未能保存加密草稿。请检查浏览器存储或其他窗口，离开前先复制文字。");
  };
  const slot = k => digest(JSON.stringify(["ade-chat-v1",host,k]));
  const box = (id,iv) => ({name:"AES-GCM",iv,additionalData:encoder.encode(id)});
  if (host && globalThis.crypto?.subtle) try {
    db = await database();
    key = await db.key(await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]));
    scope = await digest("drafts/"+host);
    const all = (await db.list()).sort((a,b)=>b.at-a.at);
    for (const row of all) {
      const expired = !Number.isSafeInteger(row.at) || row.at > now() || now()-row.at>lifetime;
      if (expired || (row.scope===scope && rows.size >= 32)) {
        await db.commit(row.id,row.revision,null).catch(()=>{});
        continue;
      }
      if (row.scope !== scope) continue;
      try {
        const plain = await crypto.subtle.decrypt(box(row.id,row.iv),key,row.cipher);
        const item = JSON.parse(decoder.decode(plain));
        const k = draftKey(item.workspace,item.id);
        if (item.host!==host || row.id!==await slot(k) || item.at!==row.at || !valid(item.id) ||
          typeof item.workspace!=="string" || typeof item.value!=="string" || !item.value || item.value.length>maxDraft) throw Error();
        rows.set(k,item);
        revisions.set(k,row.revision);
      } catch { await db.commit(row.id,row.revision,null).catch(()=>{}); }
    }
  } catch { db?.close(); db=undefined; }
  function save(workspace,id,value,team=false) {
    if (closed || !host || !valid(id)) return;
    const k=draftKey(workspace,id), previous=rows.get(k);
    if (previous?.value===value && previous.team===team || !value && !previous) return;
    const item = {host,workspace,id,value,team,at:now()};
    if (value) rows.set(k,item);
    else rows.delete(k);
    if (!db || !key) { if (value) warn(); return; }
    // Coalesce consecutive edits, retaining the base revision for a concurrent
    // tab. Never let a stale editor delete a newer draft in a different tab.
    writes=writes.then(async()=>{
      if (rows.get(k)!==(value ? item : undefined)) return;
      const idHash = await slot(k);
      let record;
      if (value && value.length>maxDraft) {warn(); return;}
      if (value) {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const cipher = await crypto.subtle.encrypt(box(idHash,iv),key,encoder.encode(JSON.stringify(item)));
        record = {id:idHash,scope,at:item.at,iv,cipher,revision:crypto.randomUUID()};
      }
      await db.commit(idHash,revisions.get(k),record);
      if (record) revisions.set(k,record.revision);
      else revisions.delete(k);
    }).catch(warn);
  }
  return {
    save,
    read:(workspace,id)=>rows.get(draftKey(workspace,id)),
    latest:()=>[...rows.values()].sort((a,b)=>b.at-a.at)[0],
    forget(id) {
      for (const row of [...rows.values()]) if (row.id===id) save(row.workspace,id,"");
    },
    flush:()=>writes,
    async close(clear=false) {
      if (clear) for (const row of [...rows.values()]) save(row.workspace,row.id,"");
      closed=true;
      await writes;
      db?.close();
    },
  };
}
