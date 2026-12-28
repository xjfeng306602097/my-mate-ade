// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { markdownCites, renderMarkdown } from "./rich.js";
import { eventIndex } from "./history.js";
import { icon } from "./icons.js";

export function artifactRequest(target, id) {
  const path = target.dataset.path;
  const team_step = target.closest("[data-team-step]")?.dataset.teamStep;
  const node_id = target.closest(".output[data-node]")?.dataset.node;
  const sequence = Number(target.closest("[data-seq]")?.dataset.seq);
  return { id, path, ...(team_step ? { team_step } : node_id ? { node_id } : { sequence }) };
}

// Only a finished reply can grant a preview. Reuse an exact prior citation
// if visible, otherwise wake up from the existing session sync, never poll RPC.
const replyChanges = new EventTarget();
export async function previewRequest(s, body, {signal, waiting}) {
  if (!Number.isSafeInteger(body.sequence)) return body;
  const session = s.detail;
  const index = eventIndex(session, body.sequence);
  if (!session.events[index]?.incomplete) return body;
  const workspace = session.workspace_id;
  if (!workspace) throw Error("本轮没有关联项目，请选择项目后让 Agent 重新提供文件链接。");
  let remaining = 12;
  for (let i = index - 1; i >= 0 && remaining; i--) {
    const e = session.events[i];
    if (e.workspace_changed || (e.kind === "supervisor" && !e.review && /^已切换到(?: Agent 模式|仅对话模式)/.test(e.text))) break;
    if (e.incomplete || !(e.kind === "assistant" || e.review)) continue;
    remaining--;
    if (markdownCites(e.text,body.path)) return {...body,sequence:e.sequence};
  }
  return new Promise((resolve,reject) => {
    const finish = error => {
      replyChanges.removeEventListener("sync",check);
      signal.removeEventListener("abort",cancel);
      if (error) reject(error);
      else resolve(body);
    };
    const cancel = () => finish(signal.reason);
    function check() {
      const current = s.detail;
      if (s.id !== body.id || workspace !== current?.workspace_id)
        return finish(Error("项目或会话已切换，请在原会话重新打开。"));
      const at = eventIndex(current,body.sequence), entry = current.events[at];
      if (entry?.sequence !== body.sequence) return finish(Error("回复已变化，请重新打开文件链接。"));
      if (!entry.incomplete) {
        if (!markdownCites(entry.text,body.path)) return finish(Error("最终回复里的文件链接已变化，请打开最新链接。"));
        if (!s.offline) return finish();
      } else if (!["running","reviewing"].includes(current.status) ||
          current.events.slice(at+1).some(e => e.kind === "user" || e.lifecycle)) {
        return finish(Error("这轮回复未完成，请让 Agent 确认文件已保存并重新提供链接。"));
      }
      waiting(s.offline ? "正在恢复连接，连上后会自动预览。" : "Agent 还在处理，回复完成后会自动打开文件。");
    }
    if (signal.aborted) return cancel();
    signal.addEventListener("abort",cancel,{once:true});
    replyChanges.addEventListener("sync",check);
    check();
  });
}

// Only show the host's bounded raster thumbnail. Never turn an agent-provided
// path into a URL or fetch the original file as a fallback.
export function thumbnailSource(file) {
  if (file?.encoding !== "base64" || !/^image\/(?:png|jpeg|webp)$/.test(file.mime) ||
      typeof file.content !== "string" || !file.content || file.content.length > 204800 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(file.content)) return;
  return "data:" + file.mime + ";base64," + file.content;
}

const attachmentThumbCache = new Map();
const attachmentFallbackThumbs = new Map();

function safeAttachmentDataUrl(url, maxLen = 650000) {
  if (typeof url !== "string" || !url || url.length > maxLen) return "";
  if (/^data:image\/(?:png|jpeg|webp|gif|bmp|avif|x-icon);base64,[A-Za-z0-9+/]+={0,2}$/.test(url)) return url;
  if (/^data:image\/svg\+xml;charset=utf-8,/.test(url) && url.length <= 180000) return url;
  return "";
}

export function attachmentThumbKey(name, sizeLabel) {
  return String(name || "").trim() + "|" + String(sizeLabel || "").trim();
}

export function rememberAttachmentThumb(id, dataUrl, fallbackKey = "") {
  const safe = safeAttachmentDataUrl(dataUrl);
  if (!safe) return;
  if (id) {
    attachmentThumbCache.delete(id);
    attachmentThumbCache.set(id, safe);
    if (attachmentThumbCache.size > 64) attachmentThumbCache.delete(attachmentThumbCache.keys().next().value);
  }
  if (fallbackKey) {
    attachmentFallbackThumbs.delete(fallbackKey);
    attachmentFallbackThumbs.set(fallbackKey, safe);
    if (attachmentFallbackThumbs.size > 64) attachmentFallbackThumbs.delete(attachmentFallbackThumbs.keys().next().value);
  }
}

export function cachedAttachmentThumb(id, fallbackKey = "") {
  if (id && attachmentThumbCache.has(id)) return attachmentThumbCache.get(id);
  if (fallbackKey && attachmentFallbackThumbs.has(fallbackKey)) return attachmentFallbackThumbs.get(fallbackKey);
  return "";
}

export function attachmentThumbSource(file, maxBase64Len = 220000) {
  if (!file || typeof file.mime !== "string") return;
  if (file.mime === "image/svg+xml" && file.encoding === "utf8" &&
      typeof file.content === "string" && file.content.length > 0 && file.content.length <= 131072) {
    return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(file.content);
  }
  if (file.encoding !== "base64" || !/^image\/(?:png|jpeg|webp|gif|bmp|avif|x-icon)$/.test(file.mime) ||
      typeof file.content !== "string" || !file.content || file.content.length > maxBase64Len ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(file.content)) return;
  return "data:" + file.mime + ";base64," + file.content;
}

export function handoffDocument(step,missing) {
  const notice = missing ? "这里是任务交接文稿。引用的文件尚未生成或已移动，请在实施完成后再打开文件。\n\n---\n\n" : "";
  return {name:step.title + (missing ? " · 文稿预览" : ""), mime:"text/markdown",encoding:"utf8",content:notice + step.summary};
}

// Probe only the currently displayed review and node panel. One request per
// completed step, independent of the number of references in its prose.
const checks = new Map();
export function syncReviewFiles(page,s,rpc) {
  if (!s.teamPreview || !s.detail?.team || !s.id || s.offline) return;
  const id=s.id, team=s.detail.team;
  for (const el of page.querySelectorAll(".tm-delivery[data-team-step]")) {
    const step=team.steps.find(n=>n.id===el.dataset.teamStep);
    if (!step || step.status!=="completed" || !el.querySelector(".md-file")) continue;
    const key=JSON.stringify([id,step.id,step.attempts.at(-1)?.finished_at,team.phase,team.steps.filter(n=>n.status==="completed").length]);
    if (!checks.has(key) || Date.now()-checks.get(key).at>10000) {
      if (checks.size>=32) checks.delete(checks.keys().next().value);
      const response=rpc("artifact.preview",{id,team_step:step.id,probe:true}).catch(()=>null);
      checks.set(key,{at:Date.now(),response});
    }
    const check=checks.get(key);
    void check.response.then(answer=>{
      if (id!==s.id || !el.isConnected || s.offline || checks.get(key)!==check || !Array.isArray(answer?.missing)) return;
      for (const file of el.querySelectorAll(".md-file[data-path]")) {
        if (!answer.missing.includes(file.dataset.path) || file.dataset.pending) continue;
        file.dataset.pending="true";
        file.title="暂未找到该文件，点击查看交接文稿或重试读取";
        file.setAttribute("aria-label",file.dataset.path + " · " + file.title);
        file.append(element("small","tm-unsaved","未生成 · 查看文稿"));
      }
    });
  }
}

let previews;
let attachmentPreviews;

export function syncAttachmentPreviews(page, s, rpc) {
  attachmentPreviews?.observer?.disconnect();
  if (!page || !s?.id || s.offline || !["session", "plan"].includes(s.page)) {
    attachmentPreviews = undefined;
    return;
  }
  const buttons = [...page.querySelectorAll(".msg-att-img[data-att-id]")]
    .filter((b) => !b.querySelector("img") && b.dataset.missing !== "true");
  if (!buttons.length) {
    attachmentPreviews = undefined;
    return;
  }
  const paintThumb = (target, src) => {
    const holder = target.querySelector(".msg-att-thumb");
    if (!holder || !target.isConnected) return;
    const image = element("img");
    image.alt = target.dataset.name || "";
    image.decoding = "async";
    image.onerror = () => {
      if (target.isConnected) holder.classList.remove("loading");
    };
    image.onload = () => {
      if (target.isConnected) {
        holder.classList.remove("loading");
        holder.replaceChildren(image);
      }
    };
    image.src = src;
  };
  const pending = [];
  for (const btn of buttons) {
    const cached = cachedAttachmentThumb(btn.dataset.attId, btn.dataset.thumbKey || "");
    if (cached) paintThumb(btn, cached);
    else pending.push(btn);
  }
  if (!pending.length || typeof IntersectionObserver === "undefined") return;
  const id = s.id;
  if (attachmentPreviews?.id !== id) attachmentPreviews = { id, cache: new Map(), missing: new Set() };
  const state = attachmentPreviews;
  state.visible = new Set();
  async function drain() {
    if (state.busy) return;
    state.busy = true;
    try {
      while (attachmentPreviews === state && s.id === id && !s.offline && state.visible.size) {
        const target = state.visible.values().next().value;
        state.visible.delete(target);
        if (!target.isConnected) continue;
        state.observer.unobserve(target);
        const attId = target.dataset.attId;
        if (!attId) continue;
        const wfId = target.dataset.workflowId || "";
        const seq = Number(target.dataset.seq);
        if (!wfId && !Number.isSafeInteger(seq)) continue;
        const body = wfId ? { id: wfId, attachment_id: attId } : { id, sequence: seq, attachment_id: attId };
        const cacheKey = JSON.stringify(body);
        if (state.missing.has(cacheKey)) {
          target.dataset.missing = "true";
          target.querySelector(".msg-att-thumb")?.classList.remove("loading");
          continue;
        }
        if (!state.cache.has(cacheKey)) {
          let src;
          let missing = false;
          try {
            src = attachmentThumbSource(await rpc("attachment.preview", { ...body, thumbnail: true }), 220000);
          } catch (err) {
            const msg = String(err?.message || "");
            if (/不存在|已过期|已失效/.test(msg)) missing = true;
            else if (Number(target.dataset.size || 0) <= 4 * 1024 * 1024) {
              try {
                src = attachmentThumbSource(await rpc("attachment.preview", body), 6 * 1024 * 1024);
              } catch (err2) {
                if (/不存在|已过期|已失效/.test(String(err2?.message || ""))) missing = true;
              }
            }
          }
          if (missing) {
            state.missing.add(cacheKey);
            target.dataset.missing = "true";
            const holder = target.querySelector(".msg-att-thumb");
            if (holder) {
              holder.classList.remove("loading");
              holder.classList.add("expired");
            }
            continue;
          }
          if (src) {
            if (state.cache.size >= 48) state.cache.delete(state.cache.keys().next().value);
            state.cache.set(cacheKey, src);
            rememberAttachmentThumb(attId, src, target.dataset.thumbKey || "");
          }
        }
        const src = state.cache.get(cacheKey);
        if (src && attachmentPreviews === state && s.id === id && !s.offline && target.isConnected) {
          paintThumb(target, src);
        } else if (target.isConnected) {
          target.querySelector(".msg-att-thumb")?.classList.remove("loading");
        }
      }
    } finally {
      state.busy = false;
    }
  }
  const observer = (state.observer = new IntersectionObserver((entries) => {
    if (attachmentPreviews !== state || observer !== state.observer) return;
    for (const { target, isIntersecting } of entries) {
      if (isIntersecting) state.visible.add(target);
      else state.visible.delete(target);
    }
    void drain();
  }));
  for (const btn of pending) observer.observe(btn);
}

export function syncArtifactPreviews(page, s, rpc) {
  replyChanges.dispatchEvent(new Event("sync"));
  syncReviewFiles(page,s,rpc);
  if (page) syncAttachmentPreviews(page, s, rpc);
  previews?.observer.disconnect();
  const workspace = s.detail?.workspace_id;
  if (!s.artifactThumbnails || !workspace || !s.id || s.offline ||
      typeof IntersectionObserver === "undefined" || !["session","plan"].includes(s.page)) {
    previews = undefined;
    return;
  }
  const id = s.id;
  const scope = JSON.stringify([id,workspace]);
  if (previews?.scope !== scope) previews = { scope, cache:new Map() };
  const state = previews;
  state.visible = new Set();
  // One request at a time. A rerender can replace all buttons during a fetch.
  async function drain() {
    if (state.busy) return;
    state.busy = true;
    try {
      while (previews === state && s.id === id && !s.offline && state.visible.size) {
        const target = state.visible.values().next().value;
        state.visible.delete(target);
        if (!target.isConnected) continue;
        state.observer.unobserve(target);
        /** @type {any} */
        const body = artifactRequest(target,id);
        if (!body.team_step && !body.node_id && !Number.isSafeInteger(body.sequence)) continue;
        if (body.sequence && s.detail?.events?.[eventIndex(s.detail,body.sequence)]?.incomplete) continue;
        const key = JSON.stringify(body);
        if (!state.cache.has(key)) {
          let src;
          try { src = thumbnailSource(await rpc("artifact.preview", { ...body, thumbnail:true })); }
          catch { /* A failed thumbnail leaves the explicit preview action available. */ }
          if (state.cache.size >= 16) state.cache.delete(state.cache.keys().next().value);
          state.cache.set(key,src);
        }
        const src = state.cache.get(key);
        if (!src || previews !== state || s.id !== id || s.offline || !target.isConnected) continue;
        const image = element("img");
        image.alt = "";
        image.decoding = "async";
        image.onload = () => {
          if (previews === state && target.isConnected)
            target.querySelector(".md-image-thumb")?.replaceChildren(image);
        };
        image.src = src;
      }
    } finally { state.busy = false; }
  }
  const observer = state.observer = new IntersectionObserver(entries => {
    if (previews !== state || observer !== state.observer) return;
    for (const { target, isIntersecting } of entries) {
      if (isIntersecting) state.visible.add(target);
      else state.visible.delete(target);
    }
    void drain();
  });
  for (const button of page.querySelectorAll(".md-image[data-path]")) {
    // Provider output folders outside the project always need an explicit click.
    if (/[\\/]\.(?:codex|gemini)[\\/]/i.test(button.dataset.path)) continue;
    if (!button.querySelector("img") && button.closest(".assistant[data-seq],.supervisor[data-seq],.output[data-node],[data-team-step]"))
      observer.observe(button);
  }
}

const formats = new Map(Object.entries({
  html: "text/html", svg: "image/svg+xml", markdown: "text/markdown",
  csv: "text/csv", tsv: "text/tab-separated-values", json: "application/json", txt: "text/plain",
}));

export function snippet(lang, content) {
  return { name: lang.toUpperCase() + " 片段", mime: formats.get(lang) || "text/plain", encoding: "utf8", content };
}

// Keep the original source intact. Insert only already-authorized companions
// into the scriptless static frame or the separately confirmed sandbox.
export function linkedDocument(source,assets) {
  if (!assets?.length) return source;
  const files=new Map(assets.map(f=>[f.name,f.content]));
  const delayed=[];
  const body=source.replace(/<link\b[^<>]*>|<script\b[^<>]*>\s*<\/script\s*>/gi,tag=>{
    const style=/^<link\b/i.test(tag);
    if (style && !/\srel\s*=\s*["']stylesheet["']/i.test(tag)) return tag;
    if (/\s(?:(?:integrity|crossorigin|async|nomodule)\b|type\s*=\s*["']module["'])/i.test(tag)) return tag;
    const match=tag.match(/\s(href|src)\s*=\s*["'](?:\.\/)?([^"'<>\/\\?#]+\.(css|js))(?:[?#][^"'<>]*)?["']/i);
    if (!match || match[1].toLowerCase() !== (style?"href":"src") || match[3].toLowerCase() !== (style?"css":"js")) return tag;
    const value=files.get(match[2]);
    if (typeof value !== "string" || /<\/(?:script|style)/i.test(value)) return tag;
    files.delete(match[2]); // Bound expansion for pages that repeat the same asset.
    if (style) return "<style>"+value+"</style>";
    const script="<script>"+value+"</script>";
    if (!/\sdefer\b/i.test(tag)) return script;
    delayed.push(script);
    return "";
  });
  if (!delayed.length) return body;
  return /<\/body\s*>/i.test(body) ? body.replace(/<\/body\s*>/i,end=>delayed.join("")+end) : body+delayed.join("");
}

export function tableRows(source, delimiter) {
  const rows = [];
  let row = [], cell = "", quoted = false, clipped = false;
  const data = source.replace(/^\uFEFF/, "");
  for (let i = 0; i < data.length; i++) {
    const c = data[i];
    if (quoted && c === '"' && data[i + 1] === '"') { cell += '"'; i++; }
    else if (c === '"' && (quoted || !cell)) quoted = !quoted;
    else if (!quoted && (c === delimiter || c === "\r" || c === "\n")) {
      if (row.length < 40) row.push(cell);
      else clipped = true;
      cell = "";
      if (c !== delimiter) {
        if (c === "\r" && data[i + 1] === "\n") i++;
        rows.push(row);
        row = [];
        if (rows.length >= 500 && i + 1 < data.length) { clipped = true; break; }
      }
    } else cell += c;
  }
  if (cell || row.length) {
    if (row.length < 40) row.push(cell);
    else clipped = true;
    rows.push(row);
  }
  return { rows, clipped };
}

// Parse off-document, then put the result in a separate, opaque-origin, scriptless
// frame. Never attach the parsed nodes to the app or permit a page to navigate.
export function staticDocument(source) {
  const template = document.createElement("template");
  template.innerHTML = source;
  const root = template.content;
  for (const n of root.querySelectorAll("script,noscript,meta,link,base,iframe,frame,frameset,object,embed,portal,template,foreignObject,animate,animateTransform,set,audio,video,source,track"))
    n.remove();
  for (const el of root.querySelectorAll("*")) {
    for (const attr of [...el.attributes]) {
      const name = attr.localName.toLowerCase();
      if (name === "src" && el.localName === "img" && /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,/i.test(attr.value)) continue;
      if (/^(?:on.*|src|srcset|srcdoc|href|action|formaction|autofocus|download|target|ping|poster|background|contenteditable)$/.test(name))
        el.removeAttributeNode(attr);
    }
    if (el.matches("button,input,textarea,select")) el.setAttribute("disabled", "");
  }
  return '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' +
    "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'" +
    '"><meta name="viewport" content="width=device-width, initial-scale=1"><style>img,svg{max-width:100%;height:auto}body{overflow-wrap:anywhere;font:16px/1.6 system-ui}</style>' +
    template.innerHTML;
}

export async function copyText(value) {
  try {
    await navigator.clipboard.writeText(value);
  } catch {
    const input = document.createElement("textarea");
    input.readOnly = true;
    input.value = value;
    input.style.cssText = "position:fixed;left:0;top:0;opacity:0";
    const prior = document.activeElement;
    (document.querySelector("dialog[open].viewer,dialog[open].delivery-modal") || document.body).append(input);
    try {
      input.select();
      input.setSelectionRange(0, value.length);
      if (!document.execCommand("copy")) throw Error("无法自动复制，请长按选择文本。");
    } finally {
      input.remove();
      /** @type {HTMLElement | null} */ (prior)?.focus({ preventScroll: true });
    }
  }
}

const element = (tag, cls = "", value = "") => {
  const el = document.createElement(tag);
  el.className = cls;
  el.textContent = value;
  return el;
};

let active;
export async function runHtml(content) {
  if (window.AdePhone) {
    if (!window.AdePhone.previewHtml?.(content))
      throw Error("无法启动交互预览。请确认 App 已更新，且文件不超过 1 MiB。");
    return true;
  }
  if (!window.mate) throw Error("请在 ADE 桌面端或 Android App 中打开。");
  const { rpc } = await import("./client.js");
  return rpc("html.open", { content });
}
export function closePreview() {
  if (!active) return false;
  active.close();
  return true;
}

const DOWNLOAD_CHUNK_BYTES = 384 * 1024;

function formatBytes(size) {
  if (!Number.isFinite(size) || size < 0) return "";
  if (size < 1024) return size + " B";
  if (size < 1024 * 1024) return (size / 1024).toFixed(1) + " KB";
  return (size / 1048576).toFixed(2) + " MB";
}

function decodeBase64(b64) {
  if (!b64) return new Uint8Array(0);
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function triggerBrowserSave(blobUrl, filename) {
  const link = document.createElement("a");
  link.href = blobUrl;
  link.download = filename || "download";
  link.style.display = "none";
  document.body.append(link);
  try { link.click(); } finally { link.remove(); }
}

/**
 * Stream a file in 384 KiB chunks either to Android's native MediaStore.Downloads
 * writer (O(1) memory) or to a browser Blob download.
 * @param {{
 *   meta: { name: string; mime: string; size: number; fingerprint?: string };
 *   fetchChunk: (req: { offset: number; length: number; fingerprint?: string }) => Promise<any>;
 *   signal: AbortSignal;
 *   onProgress?: (loaded: number, total: number) => void;
 * }} params
 */
export async function streamFileDownload({ meta, fetchChunk, signal, onProgress }) {
  const name = meta.name || "download";
  const mime = meta.mime || "application/octet-stream";
  const total = Number(meta.size || 0);
  const fingerprint = meta.fingerprint;
  const phone = globalThis.window?.AdePhone;
  if (phone) {
    if (typeof phone.downloadStart !== "function") {
      throw Error("请更新 Android App 后即可直接下载文件。");
    }
    // Start synchronously inside the caller's user-activation turn so PageBridge accepts it.
    const startPromise = phone.downloadStart(name, mime, total);
    const started = await startPromise;
    const token = started?.token;
    if (!token) throw Error(started?.error || "无法创建手机下载任务。");
    let offset = 0;
    try {
      while (offset < total) {
        if (signal.aborted) throw Object.assign(Error("已取消下载"), { name: "AbortError" });
        const part = await fetchChunk({ offset, length: DOWNLOAD_CHUNK_BYTES, fingerprint });
        if (signal.aborted) throw Object.assign(Error("已取消下载"), { name: "AbortError" });
        const bytes = Number(part?.bytes || 0);
        if (bytes > 0) {
          await phone.downloadChunk(token, part.chunk);
          offset += bytes;
          onProgress?.(offset, total);
        }
        if (part?.eof) break;
        if (bytes <= 0) throw Error("下载分片为空，请重试。");
      }
      if (offset === 0 && total === 0) onProgress?.(0, 0);
      const finished = await phone.downloadFinish(token);
      return {
        native: true,
        token,
        name,
        size: total,
        path: finished?.path || "Download/My Mate ADE/" + name,
        canOpen: Boolean(finished?.canOpen),
      };
    } catch (err) {
      try { await phone.downloadCancel?.(token); } catch { /* ignore cleanup error */ }
      throw err;
    }
  }
  /** @type {BlobPart[]} */
  const chunks = [];
  let offset = 0;
  while (offset < total) {
    if (signal.aborted) throw Object.assign(Error("已取消下载"), { name: "AbortError" });
    const part = await fetchChunk({ offset, length: DOWNLOAD_CHUNK_BYTES, fingerprint });
    if (signal.aborted) throw Object.assign(Error("已取消下载"), { name: "AbortError" });
    const bytes = Number(part?.bytes || 0);
    if (bytes > 0) {
      chunks.push(decodeBase64(part.chunk));
      offset += bytes;
      onProgress?.(offset, total);
    }
    if (part?.eof) break;
    if (bytes <= 0) throw Error("下载分片为空，请重试。");
  }
  if (offset === 0 && total === 0) onProgress?.(0, 0);
  const blob = new Blob(chunks, { type: mime });
  const blobUrl = URL.createObjectURL(blob);
  triggerBrowserSave(blobUrl, name);
  return { native: false, blobUrl, name, size: total };
}

/**
 * @param {string} name
 * @param {(ctx: { signal: AbortSignal; waiting: (message: string) => void }) => any} load
 * @param {{
 *   onRemove?: () => void;
 *   removeLabel?: string;
 *   onFallbackReveal?: (error: any) => Promise<boolean> | boolean;
 *   onFallbackDownload?: (req: { offset: number; length: number; fingerprint?: string }) => Promise<any>;
 * }} [options]
 */
export async function openPreview(name, load, options) {
  closePreview();
  const dialog = element("dialog", "viewer");
  const title = element("strong", "", name);
  title.id = "viewer-title";
  dialog.setAttribute("aria-labelledby", title.id);
  const header = element("div", "viewer-head");
  const info = element("div", "viewer-info");
  const subtitle = element("span", "", "正在加载…");
  const controls = element("div", "viewer-controls");
  const stage = element("div", "viewer-stage");
  stage.tabIndex = 0;
  info.append(title, subtitle);
  header.append(info);
  const button = (parent, label, action, glyph) => {
    const b = element("button", "", label);
    b.type = "button";
    if (glyph) {
      b.innerHTML = icon(glyph, 19);
      b.setAttribute("aria-label", label);
      b.title = label;
    }
    b.onclick = action;
    parent.append(b);
    return b;
  };
  let pdf, rendering, observer, revision = 0;
  /** @type {AbortController | undefined} */
  let downloadCtrl;
  let blobUrl = "";
  const loading = new AbortController();
  function close() {
    if (active !== dialog) return;
    active = undefined;
    loading.abort();
    downloadCtrl?.abort();
    downloadCtrl = undefined;
    if (blobUrl) {
      try { URL.revokeObjectURL(blobUrl); } catch { /* ignore */ }
      blobUrl = "";
    }
    revision++;
    observer?.disconnect();
    rendering?.cancel();
    pdf?.destroy().catch(() => {});
    dialog.close();
    dialog.remove();
  }
  const closeBtn = button(header, "关闭预览", close, "close");
  if (typeof options?.onRemove === "function") {
    const removeLabel = options.removeLabel || "移除附件";
    const removeBtn = button(header, removeLabel, () => {
      const onRemove = options.onRemove;
      close();
      onRemove?.();
    });
    removeBtn.className = "viewer-remove";
    removeBtn.innerHTML = icon("trash", 15);
    removeBtn.append(element("span", "", removeLabel));
    removeBtn.title = removeLabel;
    removeBtn.setAttribute("aria-label", removeLabel);
    header.insertBefore(removeBtn, closeBtn);
  }
  dialog.oncancel = (e) => { e.preventDefault(); close(); };
  dialog.append(header, stage, controls);
  document.body.append(dialog);
  active = dialog;
  dialog.showModal();
  const current = () => active === dialog && dialog.open;
  const fail = (msg) => {
    if (!current()) return;
    subtitle.textContent = "无法预览";
    stage.replaceChildren(element("div", "viewer-error", msg));
  };
  /** @type {HTMLButtonElement | undefined} */
  let dlHeaderBtn;
  const showDownloadFallback = (meta, reason) => {
    if (!current()) return;
    if (dlHeaderBtn) dlHeaderBtn.hidden = true;
    const fileName = meta.name || name;
    const total = Number(meta.size || 0);
    const sizeText = formatBytes(total);
    title.textContent = fileName;
    subtitle.textContent = [sizeText, "可下载到本地"].filter(Boolean).join(" · ");
    stage.className = "viewer-stage";
    const card = element("div", "viewer-download");
    const badge = element("div", "viewer-download-icon");
    badge.innerHTML = icon("download", 28);
    const heading = element("strong", "", fileName);
    const desc = element("p", "", reason);
    const bar = /** @type {HTMLProgressElement} */ (element("progress"));
    bar.max = Math.max(1, total);
    bar.value = 0;
    bar.hidden = true;
    const status = element("div", "viewer-download-status", sizeText ? "文件大小：" + sizeText : "");
    status.setAttribute("role", "status");
    card.append(badge, heading, desc, bar, status);
    stage.replaceChildren(card);

    const paintIdle = () => {
      if (!current()) return;
      controls.replaceChildren();
      const label = globalThis.window?.AdePhone ? "下载到手机" : "下载文件";
      const dlBtn = button(controls, label + (sizeText ? " (" + sizeText + ")" : ""), () => { void runDownload(); });
      dlBtn.classList.add("viewer-primary");
    };

    const runDownload = async () => {
      if (!current() || typeof options?.onFallbackDownload !== "function") return;
      downloadCtrl?.abort();
      const ctrl = new AbortController();
      downloadCtrl = ctrl;
      if (blobUrl) {
        try { URL.revokeObjectURL(blobUrl); } catch { /* ignore */ }
        blobUrl = "";
      }
      bar.hidden = false;
      bar.max = Math.max(1, total);
      bar.value = 0;
      subtitle.textContent = "正在下载…";
      status.textContent = total > 0 ? "正在准备下载（0 / " + sizeText + "）…" : "正在下载…";
      controls.replaceChildren();
      button(controls, "取消下载", () => ctrl.abort());
      try {
        const result = await streamFileDownload({
          meta,
          fetchChunk: options.onFallbackDownload,
          signal: ctrl.signal,
          onProgress: (loaded, target) => {
            if (!current() || downloadCtrl !== ctrl) return;
            bar.value = target > 0 ? loaded : 1;
            const pct = target > 0 ? Math.min(100, Math.round((loaded / target) * 100)) : 100;
            status.textContent = target > 0
              ? "已下载 " + formatBytes(loaded) + " / " + formatBytes(target) + " · " + pct + "%"
              : "下载完成";
            subtitle.textContent = "正在下载 · " + pct + "%";
          },
        });
        if (!current() || downloadCtrl !== ctrl) return;
        downloadCtrl = undefined;
        bar.value = bar.max;
        controls.replaceChildren();
        if (result.native) {
          subtitle.textContent = "已保存到下载目录";
          status.textContent = "已保存至 " + result.path;
          if (result.canOpen && typeof globalThis.window?.AdePhone?.downloadOpen === "function") {
            const openBtn = button(controls, "查看下载", () => {
              void globalThis.window.AdePhone.downloadOpen(result.token).catch((err) => {
                if (current()) status.textContent = err?.message || "请在系统文件管理 → 下载 中打开。";
              });
            });
            openBtn.classList.add("viewer-primary");
          }
          button(controls, "重新下载", () => { void runDownload(); });
        } else {
          blobUrl = result.blobUrl || "";
          subtitle.textContent = "下载已开始";
          status.textContent = "已生成下载文件（" + (sizeText || "0 B") + "），若浏览器未自动保存请点「再次保存」。";
          if (blobUrl) {
            const saveAgain = button(controls, "再次保存", () => triggerBrowserSave(blobUrl, result.name));
            saveAgain.classList.add("viewer-primary");
          }
          button(controls, "重新下载", () => { void runDownload(); });
        }
      } catch (err) {
        if (!current() || downloadCtrl !== ctrl) return;
        downloadCtrl = undefined;
        bar.hidden = true;
        if (err?.name === "AbortError") {
          subtitle.textContent = [sizeText, "已取消"].filter(Boolean).join(" · ");
          status.textContent = "已取消下载。";
        } else {
          subtitle.textContent = "下载失败";
          status.textContent = err?.message || "下载失败，请检查连接后重试。";
        }
        paintIdle();
      }
    };

    paintIdle();
  };
  let file;
  try {
    file = await load({signal:loading.signal,waiting:message => {
      if (!current()) return;
      subtitle.textContent = "等待回复完成";
      const hint = element("div","viewer-error viewer-wait",message);
      hint.setAttribute("role","status");
      stage.replaceChildren(hint);
    }});
  } catch (error) {
    if (!current()) return;
    let displayError = error;
    if (error?.name !== "AbortError" && typeof options?.onFallbackReveal === "function" &&
        [403, 413, 415].includes(error?.status)) {
      try {
        const revealed = await options.onFallbackReveal(error);
        if (!current()) return;
        if (revealed) {
          close();
          return;
        }
      } catch (revealError) {
        if (!current()) return;
        if (revealError?.status === 404) displayError = revealError;
      }
    }
    if (error?.name !== "AbortError" && typeof options?.onFallbackDownload === "function" &&
        [413, 415].includes(error?.status)) {
      try {
        subtitle.textContent = "正在读取文件信息…";
        const meta = await options.onFallbackDownload({ offset: 0, length: 0 });
        if (!current()) return;
        const reason = error?.status === 413
          ? "文件较大，手机端暂不支持直接在线预览，可下载到本地查看。"
          : "此文件格式暂不支持手机端预览，可直接下载保存到本地。";
        showDownloadFallback(meta, reason);
        return;
      } catch (downloadError) {
        if (!current()) return;
        if (downloadError?.message) displayError = downloadError;
      }
    }
    fail(displayError.message || "读取失败，请确认电脑在线。");
    button(controls, "重试", () => openPreview(name, load, options), "retry");
    return;
  }
  if (!current()) return;
  const { mime, content, encoding } = file;
  title.textContent = file.name;
  const meta = mime.split("/").at(-1).split("+")[0].toUpperCase() +
    (file.size === undefined ? "" : " · " + (file.size < 1024 ? file.size + " B" : Math.ceil(file.size / 1024) + " KB"));
  let source = false, scale = 1, toggle;
  const zoom = (paint, fit = "适宽") => {
    const less = button(controls, "缩小", () => change(-0.25), "drop");
    less.textContent = "−";
    const reset = button(controls, fit, () => change(0));
    const more = button(controls, "放大", () => change(0.25), "plus");
    function change(delta) {
      scale = delta ? Math.max(0.5, Math.min(4, scale + delta)) : 1;
      reset.textContent = scale === 1 ? fit : Math.round(scale * 100) + "%";
      less.disabled = scale <= 0.5;
      more.disabled = scale >= 4;
      paint();
    }
  };
  async function displayPdf() {
    // Use the bundled main-thread fallback. No Worker, remote font URL,
    // network fetches or document-supplied actions are needed for canvas pages.
    const worker = await import("./vendor/pdf.worker.js");
    globalThis.pdfjsWorker ??= worker;
    const { getDocument } = await import("./vendor/pdf.js");
    if (!current()) return;
    const bytes = Uint8Array.from(atob(content), (c) => c.charCodeAt(0));
    pdf = getDocument({ data: bytes, isEvalSupported: false, useWasm: false, useSystemFonts: true,
      disableAutoFetch: true, disableStream: true, maxImageSize: 16_000_000, isOffscreenCanvasSupported: false });
    const doc = await pdf.promise;
    if (!current()) return;
    let number = 1;
    const prev = button(controls, "上一页", () => { number--; paint(true); }, "back");
    const status = element("span");
    controls.append(status);
    const next = button(controls, "下一页", () => { number++; paint(true); }, "right");
    const paint = async (reset = false) => {
      const token = ++revision;
      rendering?.cancel();
      prev.disabled = number <= 1;
      next.disabled = number >= doc.numPages;
      status.textContent = number + " / " + doc.numPages;
      try {
        const page = await doc.getPage(number);
        if (token !== revision || !current()) return;
        const base = page.getViewport({ scale: 1 });
        const width = Math.max(1, stage.clientWidth - 24) * scale;
        const ratio = Math.min(width / base.width * (devicePixelRatio || 1),
          Math.sqrt(8_000_000 / (base.width * base.height)), 8192 / Math.max(base.width, base.height));
        const viewport = page.getViewport({ scale: ratio });
        const canvas = element("canvas");
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        canvas.style.width = width + "px";
        canvas.setAttribute("aria-label", "PDF 第 " + number + " 页");
        rendering = page.render({ canvas, viewport });
        await rendering.promise;
        if (token !== revision || !current()) return;
        stage.replaceChildren(canvas);
        subtitle.textContent = meta;
        if (reset) stage.scrollTo(0, 0);
        page.cleanup();
      } catch {
        if (token === revision) fail("此页无法显示，请在电脑上查看。");
      }
    };
    zoom(paint);
    observer = new ResizeObserver(() => paint());
    observer.observe(stage);
  }
  const show = () => {
    subtitle.textContent = meta;
    stage.className = "viewer-stage";
    stage.replaceChildren();
    controls.replaceChildren();
    stage.scrollTo(0, 0);
    if (toggle) toggle.textContent = source ? "预览" : "源码";
    if (source || mime === "text/plain") {
      stage.append(element("pre", "viewer-source", content));
    } else if (mime === "text/html") {
      const html = linkedDocument(content,file.assets);
      subtitle.textContent += " · 静态预览，脚本与外部资源已禁用";
      if (window.mate || window.AdePhone) {
        const open = button(controls, window.AdePhone ? "全屏交互预览" : "在浏览器打开", async () => {
          open.disabled = true;
          try {
            if (await runHtml(html) && window.mate) subtitle.textContent = "已在浏览器打开 · 本机地址有效期 10 分钟";
          } catch (error) { subtitle.textContent = error.message; }
          finally { open.disabled = false; }
        });
        open.classList.add("run-html");
      }
      const frame = element("iframe");
      frame.setAttribute("sandbox", "");
      frame.referrerPolicy = "no-referrer";
      frame.title = file.name;
      frame.srcdoc = staticDocument(html);
      stage.append(frame);
    } else if (mime === "application/pdf") {
      stage.classList.add("viewer-media");
      subtitle.textContent = "正在渲染 PDF…";
      displayPdf().catch((error) => fail(error.name === "PasswordException" ?
        "此 PDF 需要密码，请在电脑上打开。" : "此 PDF 无法打开，文件可能已损坏或系统 WebView 版本过低。"));
    } else if (mime.startsWith("image/")) {
      stage.classList.add("viewer-media");
      const image = element("img");
      image.alt = file.name;
      image.onerror = () => { if (image.isConnected) fail("图片无法显示，请检查文件格式。"); };
      image.onload = () => {
        if (current() && image.isConnected) subtitle.textContent = meta + " · " + image.naturalWidth + " × " + image.naturalHeight;
      };
      image.src = mime === "image/svg+xml" ? "data:image/svg+xml;charset=utf-8," + encodeURIComponent(content)
        : "data:" + mime + ";base64," + content;
      const resize = () => {
        image.style.width = image.style.height = scale * 100 + "%";
        if (scale === 1) stage.scrollTo(0, 0);
      };
      zoom(resize,"适屏");
      resize();
      stage.append(image);
    } else if (mime === "text/markdown") {
      const prose = element("article", "prose viewer-markdown");
      prose.innerHTML = renderMarkdown(content);
      // A document is not a new grant to read files it references.
      for (const link of prose.querySelectorAll('[data-do="preview-file"],[data-do="preview-code"],[data-do="run-html"]')) {
        if (link.dataset.do === "preview-file") link.replaceWith(document.createTextNode(link.textContent));
        else link.remove();
      }
      stage.append(prose);
    } else if (mime === "application/json") {
      let value = content;
      try { value = JSON.stringify(JSON.parse(content), null, 2); }
      catch { subtitle.textContent = "JSON 格式不完整 · 显示原文"; }
      stage.append(element("pre", "viewer-source", value));
    } else if (mime === "text/csv" || mime === "text/tab-separated-values") {
      const { rows, clipped } = tableRows(content, mime === "text/csv" ? "," : "\t");
      subtitle.textContent += clipped ? " · 仅显示前 500 行、40 列" : " · " + rows.length + " 行";
      const table = element("table");
      rows.forEach((row, n) => {
        const tr = table.insertRow();
        for (const cell of row) tr.append(element(n ? "td" : "th", "", cell));
      });
      stage.append(table);
    } else fail("请在电脑上打开该文件。");
  };
  if (encoding === "utf8") {
    const end = header.lastElementChild;
    if (mime !== "text/plain") toggle = button(header, "源码", () => { source = !source; show(); });
    button(header, "复制原文", async () => {
      try { await copyText(content); subtitle.textContent = "已复制原文"; }
      catch (error) { subtitle.textContent = error.message; }
    }, "copy");
    header.append(end);
  }
  if (typeof options?.onFallbackDownload === "function") {
    dlHeaderBtn = button(header, "下载文件", async () => {
      dlHeaderBtn.disabled = true;
      try {
        const meta = await options.onFallbackDownload({ offset: 0, length: 0 });
        if (!current()) return;
        showDownloadFallback(meta, "点击下方按钮将此文件保存到本地。");
      } catch (err) {
        if (current()) subtitle.textContent = err?.message || "无法读取下载信息。";
      } finally {
        if (current()) dlHeaderBtn.disabled = false;
      }
    }, "download");
    header.insertBefore(dlHeaderBtn, closeBtn);
  }
  show();
}
