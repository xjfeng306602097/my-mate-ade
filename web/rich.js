// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
// Marked 18.4.1 is bundled offline (see vendor/marked.LICENSE.txt).
// Only consume lexer tokens. No upstream HTML, user-provided elements or URL
// attributes are inserted into the document, even when parsing fails.
import { lexer } from "./vendor/marked.js";
import { icon } from "./icons.js";

const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escape = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => entities[c]);
const display = (value) => escape(value).replace(/&amp;((?:amp|gt|lt|quot|apos|nbsp|#39));/g, "&$1;");
const controls = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/;
const imageFile = /\.(?:a?png|jpe?g|jfif|webp|gif|bmp|avif|ico|svg)$/i;
const artifact = text => imageFile.test(text) ||
  /\.(?:pdf|html?|markdown|md|csv|tsv|json|txt|apk|exe|msi|dmg|zip|tar|gz|tgz|7z|docx|xlsx|pptx)$/i.test(text);
const aliases = new Map([["md", "markdown"], ["htm", "html"], ["text", "txt"], ["plaintext", "txt"]]);

// This only decides which explicit actions the user can take. File access
// is separately authorized and confined on the desktop, never by the client.
function filePath(raw) {
  if (!raw || raw.length > 4096 || controls.test(raw) || raw.includes("&#")) return;
  let path = raw.split(/[?#]/, 1)[0];
  if (/^file:/i.test(path)) {
    if (!/^file:\/\/\/(?![\\/])/i.test(path)) return;
    path = path.slice(7);
  }
  try {
    path = decodeURIComponent(path).trim();
  } catch {
    return;
  }
  if (/^\/[a-z]:[\\/]/i.test(path)) path = path.slice(1);
  const alias = path.match(/^(sandbox:\/mnt\/data\/|attachment:)/)?.[0];
  const body = alias ? path.slice(alias.length) : path.replace(/^[a-z]:[\\/]/i, "");
  if (alias && body.split(/[\\/]/).some(part => !part || part === "." || part === "..")) return;
  if (
    !body || controls.test(path) || /[<>"|:?*]/.test(body) ||
    /^[\\/]{2}|^\\|(?:^|[\\/])\.\.(?:[\\/]|$)|[\\/]$/.test(path) ||
    /&#?\w+;|%(?:00|2e|3a|2f|5c)/i.test(body)
  ) return;
  return path;
}

function filename(token) {
  if (token.type === "codespan" && artifact(token.text)) return filePath(token.text);
}

// Marked leaves ordinary paths and Markdown destinations containing unescaped
// spaces in text tokens. Both the desktop citation check and the renderer use
// these exact spans, without searching link captions, code blocks or raw HTML.
const looseMarkdown = /(!?)\[([^\[\]\r\n]{0,256})\]\(([^<>\r\n]{1,4096}?\.[a-z0-9]{1,10})\)/;
const leading = /(^|[\s:：，、；。"'“‘（(【])/;
const trailing = /(?=$|[\s,.;!?，。！？；、"'”’（）)】])/;
const qualified = /(?:file:\/\/\/|sandbox:\/mnt\/data\/|attachment:|[a-z]:[\\/]|\/|[^\s:/\\<>"|?*，。；：、()\[\]]{1,255}[\\/])[^<>"|\r\n，。；、]{1,4096}?/;
const bare = /[^\s:/\\<>"|?*，。；：、()\[\]]{1,255}/;
const mentionsPattern = new RegExp(looseMarkdown.source + "|" + leading.source +
  "((?:" + qualified.source + "|" + bare.source + ")\\.[a-z0-9]{1,10})" + trailing.source, "gi");
function* mentions(text) {
  if (!text.includes(".")) return;
  const first = text.search(/\S/);
  for (const match of text.matchAll(mentionsPattern)) {
    const [, image, caption, link, prefix = "", plain] = match;
    const href = link ?? plain;
    if (!artifact(href)) continue;
    const start = match.index + prefix.length;
    const end = match.index + match[0].length;
    // Never promote arbitrary prose containing a filename or the tail of an
    // invalid URL to a citation. Unqualified names need their own line/label.
    if (plain && !/[\\/:]/.test(href) && !/[:："'“‘（(【]/.test(prefix) &&
        (first !== start || !/^[\s，。！；,.!;]*$/.test(text.slice(end)))) continue;
    if (prefix === ":" && /[\w+.-]/.test(text[match.index-1] || "")) continue;
    const path = filePath(href);
    if (path) yield { start, end, path, token:{ href, text:caption ?? href, type:image ? "image" : "link" } };
  }
}

function prose(text) {
  let html = "", offset = 0;
  for (const entry of mentions(text)) {
    html += display(text.slice(offset, entry.start)) + reference(entry.token);
    offset = entry.end;
  }
  return html + display(text.slice(offset));
}

function label(tokens) {
  return tokens.map((part) => part.tokens ? label(part.tokens) : part.text || "").join("");
}

function reference({ href = "", text = "", tokens = undefined, type = "" }) {
  const name = (tokens ? label(tokens) : text || "").trim();
  const caption = display(name);
  if (href.length > 4096 || controls.test(href)) return caption;
  if (/^https?:\/\//i.test(href)) {
    try {
      const url = new URL(href.replaceAll("&amp;", "&"));
      if (url.username || url.password) return caption;
      const title = escape("复制链接 · " + url.hostname);
      if (globalThis.window?.mate || globalThis.window?.AdePhone) {
        const address = escape(url.href);
        return `<button type="button" class="md-link" data-do="open-web" data-url="${address}" title="在浏览器打开 · ${escape(url.host)}"><span>${caption || escape(url.hostname)}</span>${icon("upRight", 13)}</button>` +
          `<button type="button" class="md-link md-copy-url" data-do="copy-link" data-url="${address}" aria-label="${title}" title="${title}">${icon("copy", 13)}</button>`;
      }
      return `<button type="button" class="md-link" data-do="copy-link" data-url="${escape(url.href)}" aria-label="${title} · ${caption}" title="${title}"><span>${caption || escape(url.hostname)}</span>${icon("copy", 13)}</button>`;
    } catch {
      return caption;
    }
  }
  const path = filePath(href);
  if (!path) return caption;
  const base = path.split(/[\\/]/).at(-1).replace(/^attachment:/, "");
  const ext = base.match(/\.([a-z\d]{1,10})$/i)?.[1].toUpperCase();
  const file = escape(base);
  const image = imageFile.test(path);
  const title = image || type === "image" ? "预览图片" : "预览文件";
  if (image) {
    const named = caption && name !== href && name !== base;
    const label = named ? caption : file;
    const thumb = '<span class="md-image-thumb" aria-hidden="true"><svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="15.5" cy="9" r="1.5"/><path d="m3 16 5-5 6 6 3-3 4 4"/></svg></span>';
    return `<button type="button" class="md-link md-file md-image" data-do="preview-file" data-path="${escape(path)}" aria-label="预览图片 · ${named ? caption + " · " : ""}${file}" title="预览图片 · ${escape(path)}">${thumb}<span class="md-image-label"><strong>${label}</strong><small>预览图片 · ${named ? file : ext}</small></span>${icon("upRight", 15)}</button>`;
  }
  const badge = ext && !name.toUpperCase().endsWith("." + ext) ? `<small>${ext}</small>` : "";
  return `<button type="button" class="md-link md-file" data-do="preview-file" data-path="${escape(path)}" aria-label="${title} · ${caption && name !== base ? caption + " · " : ""}${file}" title="${title} · ${escape(path)}">${icon("file", 15)}<span>${caption || file}</span>${badge}</button>`;
}

function documentType(source) {
  const doc = source.trimStart();
  if (/^(?:<\?xml\b[^>]*>\s*)?<svg(?:\s|\/?>)/i.test(doc)) return "svg";
  if (/^<!doctype\s+html\b|^<(?:html|head|body)(?:\s|>)/i.test(doc)) return "html";
  return "";
}

// Restrict highlighting to small, familiar token classes. Code is never
// interpreted as markup. The source remains intact in code.textContent.
function highlight(text, lang) {
  if (text.length > 30000 || !/^(?:js|jsx|ts|tsx|javascript|typescript|json|py|python|java|go|rs|rust|c|cpp|cs|c#|kotlin|swift)$/.test(lang))
    return escape(text);
  const pattern = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\/\/[^\n]*|\b(?:true|false|null|undefined|None|True|False|\d+(?:\.\d+)?)\b|\b(?:as|async|await|break|case|catch|class|const|continue|def|default|do|else|enum|export|extends|finally|fn|for|from|func|function|if|import|in|interface|let|match|new|of|private|public|return|self|static|struct|switch|throw|try|type|var|void|while|yield)\b/g;
  let result = "", offset = 0;
  for (const match of text.matchAll(pattern)) {
    const token = match[0];
    const kind = token.startsWith("//") ? "comment" : /^["']/.test(token) ? "string" : /^\d/.test(token) ? "number" : "keyword";
    result += escape(text.slice(offset, match.index)) + `<span class="md-${kind}">${escape(token)}</span>`;
    offset = match.index + token.length;
  }
  return result + escape(text.slice(offset));
}

function codeBlock(source, info = "") {
  const rawLang = info.trim().split(/\s+/, 1)[0].toLowerCase();
  const lang = /^[a-z0-9][a-z0-9_+.#-]{0,25}$/.test(rawLang) ? aliases.get(rawLang) || rawLang : documentType(source) || "txt";
  const preview = `<button type="button" data-do="preview-code" data-lang="${lang}" aria-label="预览 ${lang.toUpperCase()}">${icon("review", 15)}预览</button>`;
  const open = lang === "html" && (globalThis.window?.mate || globalThis.window?.AdePhone)
    ? `<button type="button" data-do="run-html">${icon("upRight", 15)}${window.AdePhone ? "交互" : "浏览器打开"}</button>` : "";
  return `<div class="md-code"><div class="md-code-bar"><span>${lang === "txt" ? "文本" : lang.toUpperCase()}</span>${open}${preview}<button type="button" data-do="copy-code" aria-label="复制代码">${icon("copy", 15)}复制</button></div><pre tabindex="0" dir="ltr"><code>${highlight(source, lang)}</code></pre></div>`;
}

function render(tokens, depth = 0) {
  if (depth > 48) throw Error("Markdown nesting limit");
  const children = (part) => render(part.tokens || [], depth + 1);
  function row(cells, tag) {
    const cellsHtml = cells.map((cell) => {
      const align = cell.align === "right" || cell.align === "center" ? ` class="md-${cell.align}"` : "";
      return `<${tag}${align}>${children(cell)}</${tag}>`;
    });
    return "<tr>" + cellsHtml.join("") + "</tr>";
  }
  return tokens.map((token) => {
    switch (token.type) {
      case "space":
      case "def": return "";
      case "br": return "<br>";
      case "hr": return "<hr>";
      case "heading": {
        const tag = "h" + (Number.isInteger(token.depth) && token.depth >= 1 && token.depth <= 6 ? token.depth : 2);
        return `<${tag}>${children(token)}</${tag}>`;
      }
      case "paragraph": return "<p>" + children(token) + "</p>";
      case "blockquote": return "<blockquote>" + children(token) + "</blockquote>";
      case "strong": return "<strong>" + children(token) + "</strong>";
      case "em": return "<em>" + children(token) + "</em>";
      case "del": return "<del>" + children(token) + "</del>";
      case "list": {
        const tag = token.ordered ? "ol" : "ul";
        const start = token.ordered && Number.isSafeInteger(token.start) && token.start !== 1 ? ` start="${token.start}"` : "";
        const items = token.items.map((item) => `<li${item.task ? ' class="md-task"' : ""}>${children(item)}</li>`);
        return `<${tag}${start}>${items.join("")}</${tag}>`;
      }
      case "checkbox":
        return `<span class="md-check" role="img" aria-label="${token.checked ? "已完成" : "未完成"}">${token.checked ? icon("check", 14) : ""}</span>`;
      case "table":
        return `<div class="md-table" tabindex="0" role="region" aria-label="表格，可横向滚动"><table><thead>${row(token.header, "th")}</thead><tbody>${token.rows.map((cells) => row(cells, "td")).join("")}</tbody></table></div>`;
      case "code": return codeBlock(token.text, token.lang);
      case "codespan": return filename(token)
        ? reference({ href: token.text, text: token.text })
        : "<code>" + escape(token.text) + "</code>";
      case "link":
      case "image": return reference(token);
      case "html":
        if (/^<br\s*\/?>$/i.test(token.text)) return "<br>";
        return token.block ? codeBlock(token.text.trimEnd(), "html") : escape(token.text);
      case "text": {
        if (token.tokens) return children(token);
        return prose(token.text);
      }
      default: return escape(token.text ?? token.raw);
    }
  }).join("");
}

function tokenize(source) {
  if (source.length > 110000) return;
  // GFM pads ragged tables to the header width. Bound the potential number
  // of cells before the lexer allocates them, including for streamed replies.
  if (source.includes("|")) {
    let cells = 0, width = 0, height = 0;
    for (const line of source.split(/\r\n?|\n/)) {
      if (!line.trim()) {
        cells += width * height;
        width = height = 0;
      } else {
        if (line.includes("|")) width = Math.max(width, line.split("|").length);
        if (cells + width * ++height > 30000) return;
      }
    }
  }
  // In native Windows paths Marked treats separators such as "\\.codex" and
  // "\\_drafts" as Markdown escapes, including in link destinations. Protect
  // only those separators during lexing and restore them before rendering or
  // authorization. Code blocks and literal examples must retain their bytes.
  const marker = "\ue000";
  const input = source.includes(marker) ? source : source.replace(
    /[a-z]:\\[^<>"|\r\n]{1,4096}?\.[a-z0-9]{1,10}(?=$|[\s,.;!?，。！？；、"'”’（）)】>])/gi,
    path => path.replace(/\\(?=[._()!#$%&'()+,;=@^~{}\[\]-])/g, marker)
  );
  const tokens = lexer(input, { gfm: true, breaks: true });
  if (input !== source) {
    const stack = [tokens];
    while (stack.length) {
      const parent = stack.pop();
      for (const [key, value] of Object.entries(parent)) {
        if (typeof value === "string") parent[key] = value.replaceAll(marker, "\\");
        else if (value && typeof value === "object") stack.push(value);
      }
    }
  }
  return tokens;
}

// The desktop checks only references the renderer actually exposes. In
// particular a code sample, a link caption or raw HTML cannot cite a file.
export function markdownPaths(source) {
  const paths = new Set();
  if (documentType(source)) return paths;
  function collect(token, depth) {
    if (depth > 48) return;
    const link = token.type === "link" || token.type === "image";
    const ref = link ? filePath(token.href) : filename(token);
    if (ref) paths.add(ref);
    if (link) return;
    if (token.type === "text" && !token.tokens) {
      for (const entry of mentions(token.text)) paths.add(entry.path);
    }
    const visit = child => collect(child, depth + 1);
    if (token.type === "table") {
      token.header.forEach(visit);
      token.rows.forEach(row => row.forEach(visit));
    } else (token.items || token.tokens || []).forEach(visit);
  }
  try {
    tokenize(source)?.forEach(token => collect(token, 0));
  } catch {
    paths.clear();
  }
  return paths;
}

export function markdownCites(source, path) {
  return typeof path === "string" && !!path && path.length <= 4096 && markdownPaths(source).has(path);
}

export function renderMarkdown(value) {
  const source = String(value ?? "");
  if (!source) return "";
  const doc = documentType(source);
  try {
    if (doc) return `<div class="md">${codeBlock(source, doc)}</div>`;
    const tokens = tokenize(source);
    if (tokens) return `<div class="md">${render(tokens)}</div>`;
  } catch {
    // Malformed or exceptionally deep input must not break the conversation.
  }
  return `<div class="md-plain">${escape(source)}</div>`;
}
