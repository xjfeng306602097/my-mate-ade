// @ts-check
// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
/**
 * Lightweight zero-dependency syntax-highlighted code editor enhancer.
 * Compatible with strict CSP (`script-src 'self'`), Electron, iOS Safari PWA, and Android WebView.
 */

const ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
/** @param {string} s */
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ENTITIES[/** @type {keyof typeof ENTITIES} */ (c)]);

/** Maximum characters highlighted in real time; larger files stay fast in plain mode. */
export const MAX_HIGHLIGHT_CHARS = 200_000;

const CODE_LANG_MAP = new Map([
  ["js", "code"], ["mjs", "code"], ["cjs", "code"], ["jsx", "code"],
  ["ts", "code"], ["mts", "code"], ["cts", "code"], ["tsx", "code"],
  ["py", "py"], ["rb", "py"], ["sh", "py"], ["bash", "py"], ["zsh", "py"], ["ps1", "py"],
  ["yaml", "yaml"], ["yml", "yaml"], ["toml", "yaml"], ["ini", "yaml"], ["properties", "yaml"],
  ["json", "json"], ["jsonc", "code"],
  ["html", "markup"], ["htm", "markup"], ["xml", "markup"], ["svg", "markup"], ["vue", "markup"], ["svelte", "markup"],
  ["css", "css"], ["scss", "css"], ["less", "css"],
  ["md", "md"], ["markdown", "md"],
  ["diff", "diff"], ["patch", "diff"],
  ["sql", "sql"],
  ["go", "code"], ["rs", "code"], ["java", "code"], ["kt", "code"], ["kts", "code"],
  ["swift", "code"], ["c", "code"], ["h", "code"], ["cpp", "code"], ["cc", "code"], ["hpp", "code"],
  ["cs", "code"], ["dart", "code"], ["php", "code"], ["lua", "code"], ["proto", "code"], ["graphql", "py"],
]);

const COMMENT_PREFIX = new Map([
  ["py", "# "], ["yaml", "# "], ["sql", "-- "], ["markup", "<!-- "], ["css", "/* "],
]);

/**
 * @param {string} filePath
 * @returns {string}
 */
export function detectEditorLang(filePath) {
  const base = String(filePath || "").split(/[\\/]/).pop() || "";
  if (/^dockerfile$/i.test(base) || /^makefile$/i.test(base)) return "py";
  const ext = base.includes(".") ? base.split(".").pop()?.toLowerCase() || "" : "";
  return CODE_LANG_MAP.get(ext) || "plain";
}

const PATTERNS = {
  code: /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`|\b(?:true|false|null|undefined|NaN|Infinity|None|True|False)\b|\b0x[\da-fA-F]+\b|\b\d+(?:\.\d+)?(?:e[+-]?\d+)?\b|\b(?:abstract|as|async|await|boolean|break|case|catch|class|const|continue|debugger|declare|def|default|delete|do|else|enum|export|extends|final|finally|fn|for|from|func|function|goto|if|implements|import|in|instanceof|interface|let|match|mod|mut|namespace|new|number|of|override|package|private|protected|pub|public|readonly|return|self|static|string|struct|super|switch|this|throw|throws|trait|try|type|typeof|use|var|void|where|while|yield)\b/g,
  py: /#[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\b(?:True|False|None|true|false|null)\b|\b\d+(?:\.\d+)?\b|\b(?:and|as|assert|async|await|break|case|class|continue|def|del|elif|else|except|export|fi|finally|for|from|function|global|if|import|in|is|lambda|local|match|nonlocal|not|or|pass|raise|return|then|try|while|with|yield)\b/g,
  json: /"(?:[^"\\\n]|\\.)*"(?=\s*:)|"(?:[^"\\\n]|\\.)*"|\b(?:true|false|null)\b|-?\b\d+(?:\.\d+)?(?:e[+-]?\d+)?\b/g,
  yaml: /#[^\n]*|^[ \t]*[\w.-]+(?=\s*:)|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\b(?:true|false|null|yes|no)\b|-?\b\d+(?:\.\d+)?\b/gm,
  markup: /<!--[\s\S]*?-->|<\/?[\w:-]+|\/?>|\b[\w:@.-]+(?=\s*=)|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g,
  css: /\/\*[\s\S]*?\*\/|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|#[\da-fA-F]{3,8}\b|-?\b\d+(?:\.\d+)?(?:px|em|rem|vh|vw|dvh|%|s|ms|deg)?\b|@[\w-]+|\b[\w-]+(?=\s*:)/g,
  sql: /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^'\n]|'')*'|\b\d+(?:\.\d+)?\b|\b(?:SELECT|FROM|WHERE|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|TABLE|INDEX|DROP|ALTER|JOIN|LEFT|RIGHT|INNER|OUTER|ON|GROUP|BY|ORDER|ASC|DESC|LIMIT|OFFSET|HAVING|AS|AND|OR|NOT|NULL|IS|IN|EXISTS|PRIMARY|KEY|DEFAULT|BEGIN|COMMIT|ROLLBACK)\b/gi,
  md: /^#{1,6}[ \t]+[^\n]*|```[\s\S]*?```|`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^)\n]+\)/gm,
  diff: /^(?:diff --git|index |@@[^\n]*@@|--- |\+\+\+ )[^\n]*|^\+[^\n]*|^-[^\n]*/gm,
};

/**
 * Highlight source code into safe escaped HTML tokens.
 * Never interprets user text as raw HTML.
 * @param {string} text
 * @param {string} filePathOrLang
 * @returns {string}
 */
export function highlightSource(text, filePathOrLang = "") {
  const source = String(text ?? "");
  const lang = PATTERNS[/** @type {keyof typeof PATTERNS} */ (filePathOrLang)]
    ? filePathOrLang
    : detectEditorLang(filePathOrLang);
  if (!source) return "";
  if (source.length > MAX_HIGHLIGHT_CHARS || lang === "plain" || !(lang in PATTERNS)) {
    return esc(source) + (source.endsWith("\n") ? " " : "");
  }
  const regex = PATTERNS[/** @type {keyof typeof PATTERNS} */ (lang)];
  regex.lastIndex = 0;
  let out = "";
  let offset = 0;
  for (const match of source.matchAll(regex)) {
    const idx = match.index ?? 0;
    const tok = match[0];
    let cls = "ce-kw";
    if (lang === "diff") {
      cls = tok.startsWith("+") && !tok.startsWith("+++") ? "ce-add"
        : tok.startsWith("-") && !tok.startsWith("---") ? "ce-del" : "ce-meta";
    } else if (lang === "md") {
      cls = tok.startsWith("#") ? "ce-kw" : tok.startsWith("`") ? "ce-str" : "ce-attr";
    } else if (
      tok.startsWith("//") || tok.startsWith("/*") || tok.startsWith("<!--") ||
      ((lang === "py" || lang === "yaml") && tok.startsWith("#")) ||
      (lang === "sql" && tok.startsWith("--"))
    ) {
      cls = "ce-com";
    } else if (lang === "json" && tok.startsWith('"') && source.slice(idx + tok.length).match(/^\s*:/)) {
      cls = "ce-attr";
    } else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith("`")) {
      cls = "ce-str";
    } else if (lang === "markup") {
      cls = tok.startsWith("<") || tok.endsWith(">") ? "ce-kw" : "ce-attr";
    } else if (lang === "css" || lang === "yaml") {
      cls = /^[@a-zA-Z_-]/.test(tok) && !/^(?:true|false|null|yes|no)$/.test(tok) ? "ce-attr" : "ce-num";
    } else if (/^-?(?:0x[\da-fA-F]+|\d)/.test(tok) || /^(?:true|false|null|undefined|None|True|False|NaN|Infinity)$/.test(tok)) {
      cls = "ce-num";
    }
    out += esc(source.slice(offset, idx)) + `<span class="${cls}">${esc(tok)}</span>`;
    offset = idx + tok.length;
  }
  out += esc(source.slice(offset));
  if (source.endsWith("\n")) out += " ";
  return out;
}

const PAIRS = new Map([["(", ")"], ["[", "]"], ["{", "}"], ['"', '"'], ["'", "'"], ["`", "`"]]);

/**
 * Pure text edit helper for Tab / Shift+Tab / Enter auto-indent / Comment toggle / Selection wrap.
 * Exported for unit testing without DOM dependencies.
 * @param {{ value: string, start: number, end: number }} state
 * @param {"tab" | "untab" | "enter" | "comment" | "wrap"} action
 * @param {{ lang?: string, openChar?: string, indent?: string }} [opts]
 * @returns {{ value: string, start: number, end: number } | null}
 */
export function applyEditorShortcut(state, action, opts = {}) {
  const { value, start, end } = state;
  const indent = opts.indent || "  ";
  if (action === "wrap" && opts.openChar && PAIRS.has(opts.openChar) && start !== end) {
    const closeChar = PAIRS.get(opts.openChar) || opts.openChar;
    const selected = value.slice(start, end);
    const next = value.slice(0, start) + opts.openChar + selected + closeChar + value.slice(end);
    return { value: next, start: start + 1, end: end + 1 };
  }
  if (action === "tab") {
    if (start === end && !value.slice(start, end).includes("\n")) {
      const next = value.slice(0, start) + indent + value.slice(end);
      return { value: next, start: start + indent.length, end: start + indent.length };
    }
    const lineStart = value.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
    const blockEnd = end > lineStart && value[end - 1] === "\n" ? end - 1 : end;
    const nextNl = value.indexOf("\n", blockEnd);
    const lineEnd = nextNl < 0 ? value.length : nextNl;
    const lines = value.slice(lineStart, lineEnd).split("\n");
    const replaced = lines.map((l) => indent + l).join("\n");
    return {
      value: value.slice(0, lineStart) + replaced + value.slice(lineEnd),
      start: start + indent.length,
      end: end + indent.length * lines.length,
    };
  }
  if (action === "untab") {
    const lineStart = value.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
    const blockEnd = end > lineStart && value[end - 1] === "\n" ? end - 1 : end;
    const nextNl = value.indexOf("\n", blockEnd);
    const lineEnd = nextNl < 0 ? value.length : nextNl;
    const lines = value.slice(lineStart, lineEnd).split("\n");
    let firstRemoved = 0;
    let totalRemoved = 0;
    const replaced = lines.map((l, idx) => {
      const rm = l.startsWith(indent) ? indent.length : l.startsWith("\t") ? 1 : l.startsWith(" ") ? 1 : 0;
      if (idx === 0) firstRemoved = rm;
      totalRemoved += rm;
      return l.slice(rm);
    }).join("\n");
    if (!totalRemoved) return state;
    return {
      value: value.slice(0, lineStart) + replaced + value.slice(lineEnd),
      start: Math.max(lineStart, start - firstRemoved),
      end: Math.max(lineStart, end - totalRemoved),
    };
  }
  if (action === "enter") {
    const lineStart = value.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
    const currentLine = value.slice(lineStart, start);
    const baseIndent = (/^[ \t]*/.exec(currentLine)?.[0]) || "";
    const trimmed = currentLine.trimEnd();
    const openBlock = /[{\[(]$|:\s*$/.test(trimmed);
    const nextChar = value[end] || "";
    const betweenBraces = openBlock && ((trimmed.endsWith("{") && nextChar === "}") ||
      (trimmed.endsWith("[") && nextChar === "]") || (trimmed.endsWith("(") && nextChar === ")"));
    if (betweenBraces) {
      const inner = "\n" + baseIndent + indent;
      const outer = "\n" + baseIndent;
      return {
        value: value.slice(0, start) + inner + outer + value.slice(end),
        start: start + inner.length,
        end: start + inner.length,
      };
    }
    const ins = "\n" + baseIndent + (openBlock ? indent : "");
    return {
      value: value.slice(0, start) + ins + value.slice(end),
      start: start + ins.length,
      end: start + ins.length,
    };
  }
  if (action === "comment") {
    const lang = opts.lang || "code";
    const prefix = COMMENT_PREFIX.get(lang) || "// ";
    const suffix = lang === "markup" ? " -->" : lang === "css" ? " */" : "";
    const lineStart = value.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
    const blockEnd = end > lineStart && value[end - 1] === "\n" ? end - 1 : end;
    const nextNl = value.indexOf("\n", blockEnd);
    const lineEnd = nextNl < 0 ? value.length : nextNl;
    const lines = value.slice(lineStart, lineEnd).split("\n");
    const tokenTrim = prefix.trim();
    const allCommented = lines.filter((l) => l.trim()).every((l) => {
      const t = l.trimStart();
      return t.startsWith(tokenTrim) && (!suffix || l.trimEnd().endsWith(suffix.trim()));
    });
    let deltaFirst = 0;
    let deltaTotal = 0;
    const replaced = lines.map((l, idx) => {
      if (!l.trim()) return l;
      if (allCommented) {
        let next = l;
        const pIdx = next.indexOf(prefix);
        if (pIdx >= 0) next = next.slice(0, pIdx) + next.slice(pIdx + prefix.length);
        else {
          const tIdx = next.indexOf(tokenTrim);
          if (tIdx >= 0) next = next.slice(0, tIdx) + next.slice(tIdx + tokenTrim.length);
        }
        if (suffix) {
          const sTrim = suffix.trim();
          const sIdx = next.lastIndexOf(suffix);
          if (sIdx >= 0) next = next.slice(0, sIdx) + next.slice(sIdx + suffix.length);
          else {
            const stIdx = next.lastIndexOf(sTrim);
            if (stIdx >= 0) next = next.slice(0, stIdx) + next.slice(stIdx + sTrim.length);
          }
        }
        const diff = next.length - l.length;
        if (idx === 0) deltaFirst = diff;
        deltaTotal += diff;
        return next;
      }
      const lead = (/^[ \t]*/.exec(l)?.[0]) || "";
      const next = lead + prefix + l.slice(lead.length) + suffix;
      const diff = next.length - l.length;
      if (idx === 0) deltaFirst = diff;
      deltaTotal += diff;
      return next;
    }).join("\n");
    return {
      value: value.slice(0, lineStart) + replaced + value.slice(lineEnd),
      start: Math.max(lineStart, start + deltaFirst),
      end: Math.max(lineStart, end + deltaTotal),
    };
  }
  return null;
}

/**
 * Compute byte offset range for jumping to a 1-based line number.
 * @param {string} text
 * @param {number} targetLine
 * @returns {{ line: number, start: number, end: number }}
 */
export function lineOffsetRange(text, targetLine) {
  const lines = String(text ?? "").split("\n");
  const clamped = Math.max(1, Math.min(lines.length, Math.floor(targetLine) || 1));
  let pos = 0;
  for (let i = 0; i < clamped - 1; i++) pos += lines[i].length + 1;
  return { line: clamped, start: pos, end: pos + lines[clamped - 1].length };
}

/**
 * Mount syntax-highlighted backdrop, gutter, shortcuts, search & go-to-line onto an editor container.
 * @param {{
 *   area: HTMLTextAreaElement,
 *   gutter?: HTMLElement | null,
 *   backdropCode?: HTMLElement | null,
 *   stage?: HTMLElement | null,
 *   posEl?: HTMLElement | null,
 *   findInput?: HTMLInputElement | null,
 *   filePath: string,
 *   isDirty?: () => boolean,
 *   onSave?: () => void,
 *   onNote?: (msg?: string) => void
 * }} opts
 */
export function bindCodeEditor(opts) {
  const { area, gutter, backdropCode, stage, posEl, findInput, filePath, isDirty, onSave, onNote } = opts;
  const lang = detectEditorLang(filePath);
  const sampleIndent = /^[ \t]+/m.exec(area.value)?.[0];
  const indent = sampleIndent === "\t" ? "\t" : sampleIndent?.startsWith("    ") ? "    " : "  ";
  let prevLineCount = -1;

  const syncScroll = () => {
    if (gutter) gutter.scrollTop = area.scrollTop;
    const pre = backdropCode?.parentElement;
    if (pre) {
      pre.scrollTop = area.scrollTop;
      pre.scrollLeft = area.scrollLeft;
    }
  };

  const syncHighlightAndGutter = () => {
    const val = area.value;
    const lines = val.split("\n").length;
    if (gutter && lines !== prevLineCount) {
      prevLineCount = lines;
      let nums = "";
      for (let i = 1; i <= Math.max(1, lines); i++) nums += i + "\n";
      gutter.textContent = nums;
    }
    const plainFallback = !backdropCode || val.length > MAX_HIGHLIGHT_CHARS || lang === "plain";
    if (stage) stage.classList.toggle("ce-plain", plainFallback);
    if (backdropCode && !plainFallback) {
      backdropCode.innerHTML = highlightSource(val, lang);
    } else if (backdropCode) {
      backdropCode.textContent = "";
    }
    syncScroll();
  };

  const syncPos = () => {
    if (!posEl) return;
    const before = area.value.slice(0, area.selectionStart);
    const line = before.split("\n").length;
    const col = before.length - before.lastIndexOf("\n");
    const total = area.value.split("\n").length;
    const langTag = lang === "plain" ? "TXT" : lang.toUpperCase();
    posEl.textContent = `行 ${line}, 列 ${col} · 共 ${total} 行 · ${langTag}${isDirty?.() ? " · 未保存" : ""} · Tab 缩进 / Ctrl+G 跳行 / Ctrl+S 保存`;
  };

  const commitEdit = (/** @type {{ value: string, start: number, end: number } | null} */ next) => {
    if (!next || next.value === area.value && next.start === area.selectionStart && next.end === area.selectionEnd) return;
    area.value = next.value;
    area.setSelectionRange(next.start, next.end);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  };

  area.addEventListener("scroll", syncScroll);
  area.addEventListener("keyup", syncPos);
  area.addEventListener("click", syncPos);
  area.addEventListener("input", () => {
    syncHighlightAndGutter();
    syncPos();
  });

  area.addEventListener("keydown", (ev) => {
    const mod = ev.ctrlKey || ev.metaKey;
    if (mod && ev.key.toLowerCase() === "s") {
      ev.preventDefault();
      onSave?.();
      return;
    }
    if (mod && ev.key.toLowerCase() === "f" && findInput) {
      ev.preventDefault();
      findInput.focus();
      findInput.select();
      return;
    }
    if (mod && ev.key.toLowerCase() === "g" && findInput) {
      ev.preventDefault();
      const curLine = area.value.slice(0, area.selectionStart).split("\n").length;
      findInput.value = ":" + curLine;
      findInput.focus();
      findInput.setSelectionRange(1, findInput.value.length);
      return;
    }
    if (mod && ev.key === "/" && !area.readOnly) {
      ev.preventDefault();
      commitEdit(applyEditorShortcut({ value: area.value, start: area.selectionStart, end: area.selectionEnd }, "comment", { lang }));
      return;
    }
    if (ev.key === "Tab" && !mod && !ev.altKey && !area.readOnly) {
      ev.preventDefault();
      commitEdit(applyEditorShortcut({ value: area.value, start: area.selectionStart, end: area.selectionEnd }, ev.shiftKey ? "untab" : "tab", { indent }));
      return;
    }
    if (ev.key === "Enter" && !mod && !ev.altKey && !ev.shiftKey && !area.readOnly) {
      ev.preventDefault();
      commitEdit(applyEditorShortcut({ value: area.value, start: area.selectionStart, end: area.selectionEnd }, "enter", { indent }));
      return;
    }
    if (!mod && !ev.altKey && !area.readOnly && PAIRS.has(ev.key) && area.selectionStart !== area.selectionEnd) {
      ev.preventDefault();
      commitEdit(applyEditorShortcut({ value: area.value, start: area.selectionStart, end: area.selectionEnd }, "wrap", { openChar: ev.key }));
    }
  });

  if (findInput) {
    findInput.placeholder = "查找 / :行号 ↵";
    findInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        area.focus();
        return;
      }
      if (ev.key !== "Enter") return;
      ev.preventDefault();
      const q = findInput.value.trim();
      if (!q) return;
      if (/^:\d+$/.test(q)) {
        const target = lineOffsetRange(area.value, Number(q.slice(1)));
        area.focus();
        area.setSelectionRange(target.start, target.end);
        const lineHeight = 20.8;
        area.scrollTop = Math.max(0, (target.line - 5) * lineHeight);
        syncScroll();
        syncPos();
        onNote?.(`已跳转到第 ${target.line} 行`);
        return;
      }
      const raw = findInput.value;
      const lower = area.value.toLowerCase();
      const needle = raw.toLowerCase();
      let count = 0;
      let cursor = 0;
      const hits = [];
      while (needle.length > 0) {
        const hit = lower.indexOf(needle, cursor);
        if (hit < 0) break;
        hits.push(hit);
        count++;
        cursor = hit + Math.max(1, needle.length);
        if (count >= 2000) break;
      }
      if (!hits.length) {
        onNote?.(`未找到「${raw}」`);
        return;
      }
      let pickIdx = 0;
      if (ev.shiftKey) {
        pickIdx = hits.length - 1;
        for (let i = hits.length - 1; i >= 0; i--) {
          if (hits[i] < area.selectionStart) { pickIdx = i; break; }
        }
      } else {
        for (let i = 0; i < hits.length; i++) {
          if (hits[i] >= area.selectionEnd) { pickIdx = i; break; }
        }
      }
      const idx = hits[pickIdx];
      area.focus();
      area.setSelectionRange(idx, idx + raw.length);
      const lineBefore = area.value.slice(0, idx).split("\n").length;
      area.scrollTop = Math.max(0, (lineBefore - 5) * 20.8);
      syncScroll();
      syncPos();
      onNote?.(`匹配 ${pickIdx + 1} / ${hits.length}`);
    });
  }

  syncHighlightAndGutter();
  syncPos();
  return { refresh: () => { syncHighlightAndGutter(); syncPos(); }, syncPos };
}

// Keep source scoped by host, project and file. When Web Crypto + IndexedDB
// are available, encrypt unsaved drafts locally (AES-GCM-256) across reloads
// and wipe them on unpair/lock; otherwise fall back to page memory seamlessly.
const editorText = (value) => value.replace(/\r\n?/g, "\n");
const fileDraftEncoder = new TextEncoder(), fileDraftDecoder = new TextDecoder();
const MAX_FILE_DRAFT_CHARS = 512 * 1024;
const MAX_STORED_FILE_DRAFTS = 16;
const FILE_DRAFT_TTL = 7 * 86400000;

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", fileDraftEncoder.encode(text));
  return Array.from(new Uint8Array(buf), (n) => n.toString(16).padStart(2, "0")).join("");
}

export async function fileDraftDatabase() {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open("ade-file-drafts-v1", 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore("keys");
      req.result.createObjectStore("drafts", { keyPath: "id" });
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("file drafts blocked"));
    req.onsuccess = () => resolve(req.result);
  });
  const run = (table, mode, action) => new Promise((resolve, reject) => {
    const tx = db.transaction(table, mode);
    let result;
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(tx.error || new Error("file draft tx aborted"));
    action(tx.objectStore(table), (v) => { result = v; });
  });
  return {
    key: (candidate) => run("keys", "readwrite", (s, done) => {
      const req = s.get("key");
      req.onsuccess = () => {
        if (!req.result) s.add(candidate, "key");
        done(req.result || candidate);
      };
    }),
    list: () => run("drafts", "readonly", (s, done) => {
      const req = s.getAll();
      req.onsuccess = () => done(req.result || []);
    }),
    put: (record) => run("drafts", "readwrite", (s, done) => {
      s.put(record);
      done(true);
    }),
    delete: (id) => run("drafts", "readwrite", (s, done) => {
      s.delete(id);
      done(true);
    }),
    clearAll: () => run("drafts", "readwrite", (s, done) => {
      s.clear();
      done(true);
    }),
    close: () => db.close(),
  };
}

export function createFileDrafts(opts = {}) {
  const buffers = new Map();
  const now = typeof opts.now === "function" ? opts.now : Date.now;
  const openDb = opts.database || (typeof indexedDB !== "undefined" ? fileDraftDatabase : null);
  let generation = 0;
  let db = null;
  let cryptoKey = null;
  let writes = Promise.resolve();
  const slotId = (k) => sha256Hex(JSON.stringify(["ade-file-v1", k]));
  const box = (id, iv) => ({ name: "AES-GCM", iv, additionalData: fileDraftEncoder.encode(id) });

  function schedulePersist(key, snapshot, gen) {
    if (!openDb || !globalThis.crypto?.subtle) return;
    writes = writes.then(async () => {
      if (!db || !cryptoKey || gen !== generation) return;
      const cur = buffers.get(key);
      const idHash = await slotId(key);
      if (!snapshot || !cur || !cur.dirty || cur.value.length > MAX_FILE_DRAFT_CHARS || cur.disk.length > MAX_FILE_DRAFT_CHARS) {
        await db.delete(idHash).catch(() => {});
        return;
      }
      if (cur.value !== snapshot.value || cur.version !== snapshot.version) return;
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const cipher = await crypto.subtle.encrypt(box(idHash, iv), cryptoKey, fileDraftEncoder.encode(JSON.stringify(snapshot)));
      await db.put({ id: idHash, at: snapshot.at, iv, cipher }).catch(() => {});
    }).catch(() => {});
  }

  function buildModel(key, scope, workspace, file, initialDraft = undefined) {
    const modelGen = generation;
    const watchers = new Set();
    let disk = editorText(file.content);
    const model = {
      scope, workspace, path: file.path,
      value: initialDraft !== undefined ? initialDraft : disk,
      version: file.version,
      saving: false, conflict: false,
      get dirty() { return model.value !== disk; },
      get disk() { return disk; },
      subscribe(watcher) {
        watchers.add(watcher);
        return () => { watchers.delete(watcher); prune(); };
      },
      edit(value) {
        if (model.saving) return;
        model.value = value;
        if (!model.dirty) model.conflict = false;
        changed(true);
      },
      reconcile(latest) {
        if (model.saving || latest.path !== model.path || latest.version === model.version) return;
        const dirty = model.dirty;
        disk = editorText(latest.content);
        if (!dirty) model.value = disk;
        model.version = latest.version;
        model.conflict = model.dirty;
        changed(true);
      },
      restoreHydrated(item) {
        if (model.saving || model.dirty) return;
        model.value = item.value;
        if (model.version !== item.version) model.conflict = model.dirty;
        changed(false);
      },
      resolve(keepDraft) {
        if (model.saving) return;
        if (!keepDraft) model.value = disk;
        model.conflict = false;
        changed(true);
      },
      async save(write, read) {
        if (!model.dirty || model.saving || model.conflict) return;
        model.saving = true;
        changed(false);
        try {
          const latest = await write({ path: model.path, version: model.version, content: model.value });
          disk = model.value = editorText(latest.content);
          model.version = latest.version;
        } catch (error) {
          if (error?.status === 409 || /文件已变化/.test(error?.message || "")) {
            const latest = await read().catch(() => null);
            if (latest?.editable && latest.encoding === "utf8") {
              model.saving = false;
              model.reconcile(latest);
            }
          }
          throw error;
        } finally {
          model.saving = false;
          changed(true);
        }
      },
    };
    function prune() {
      if (!watchers.size && !model.dirty && !model.saving && buffers.get(key) === model) buffers.delete(key);
    }
    function changed(persist) {
      for (const watch of watchers) watch();
      prune();
      if (persist && modelGen === generation) {
        schedulePersist(
          key,
          model.dirty
            ? { scope, workspace, path: model.path, value: model.value, disk, version: model.version, at: now() }
            : null,
          modelGen
        );
      }
    }
    buffers.set(key, model);
    return model;
  }

  function open(scope, workspace, file) {
    const key = JSON.stringify([scope, workspace, file.path]);
    const existing = buffers.get(key);
    if (existing) {
      existing.reconcile(file);
      return existing;
    }
    return buildModel(key, scope, workspace, file);
  }

  const ready = (async () => {
    if (!openDb || !globalThis.crypto?.subtle) return;
    const initGen = generation;
    try {
      db = await openDb();
      cryptoKey = await db.key(await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]));
      const rows = (await db.list()).sort((a, b) => (b?.at || 0) - (a?.at || 0));
      let kept = 0;
      for (const row of rows) {
        const expired = !Number.isSafeInteger(row?.at) || row.at > now() || now() - row.at > FILE_DRAFT_TTL;
        if (expired || kept >= MAX_STORED_FILE_DRAFTS) {
          if (row?.id) await db.delete(row.id).catch(() => {});
          continue;
        }
        try {
          const plain = await crypto.subtle.decrypt(box(row.id, row.iv), cryptoKey, row.cipher);
          const item = JSON.parse(fileDraftDecoder.decode(plain));
          const k = JSON.stringify([item.scope, item.workspace, item.path]);
          if (
            typeof item.scope !== "string" || typeof item.workspace !== "string" || typeof item.path !== "string" ||
            typeof item.value !== "string" || typeof item.disk !== "string" || typeof item.version !== "string" ||
            item.value === item.disk || item.value.length > MAX_FILE_DRAFT_CHARS || item.disk.length > MAX_FILE_DRAFT_CHARS ||
            row.id !== await slotId(k)
          ) {
            throw new Error("invalid draft record");
          }
          kept++;
          if (initGen !== generation) continue;
          const existing = buffers.get(k);
          if (existing) existing.restoreHydrated(item);
          else buildModel(k, item.scope, item.workspace, { path: item.path, version: item.version, content: item.disk }, item.value);
        } catch {
          if (row?.id) await db.delete(row.id).catch(() => {});
        }
      }
    } catch {
      try { db?.close?.(); } catch {}
      db = null;
      cryptoKey = null;
    }
  })();

  return {
    open,
    ready,
    flush: () => ready.then(() => writes),
    recover(scope, workspace, path, status) {
      if (![404, 413, 415].includes(status)) return;
      const model = buffers.get(JSON.stringify([scope, workspace, path]));
      if (model?.dirty) return model;
    },
    paths(scope, workspace) {
      return [...buffers.values()].filter(m => m.dirty && m.scope === scope && m.workspace === workspace).map(m => m.path);
    },
    hasChanges: () => [...buffers.values()].some(m => m.dirty || m.saving),
    clear: () => {
      generation++;
      buffers.clear();
      if (db) writes = writes.then(() => db?.clearAll?.()).catch(() => {});
    },
  };
}

// Recovery is read-only: never recreate a deleted file or write into a
// replacement whose content can no longer be edited as text.
export function showFileRecovery(root, model, back) {
  root.innerHTML = '<section class="ce-conflict"><strong>原文件已删除或无法继续编辑</strong>' +
    '<p>下方草稿已在本机隔离保留，请先复制需要的内容。</p>' +
    '<button type="button" class="soft" data-return>返回文件列表</button>' +
    '<button type="button" class="danger" data-drop>放弃草稿</button></section>' +
    '<textarea class="wb-editor" aria-label="只读草稿" spellcheck="false" readonly></textarea>';
  root.querySelector("textarea").value = model.value;
  root.querySelector("[data-return]").onclick = back;
  const drop = root.querySelector("[data-drop]");
  drop.disabled = model.saving;
  drop.onclick = () => {
    if (!drop.dataset.confirm) {
      drop.dataset.confirm = "1";
      drop.textContent = "确认放弃草稿";
      return;
    }
    model.resolve(false);
    back();
  };
}

export const fileDrafts = createFileDrafts();
if (typeof window !== "undefined" && window.addEventListener) {
  window.addEventListener("beforeunload", (event) => {
    if (!fileDrafts.hasChanges()) return;
    event.preventDefault();
    event.returnValue = false;
  });
  window.addEventListener("ade-unpaired", fileDrafts.clear);
  window.addEventListener("ade-locked", (event) => {
    if (/** @type {CustomEvent} */ (event).detail?.terminal) fileDrafts.clear();
  });
}

// Both the narrow dialog and split dock use the same editing and conflict
// handling. A save can finish after the panel closes or a new panel opens.
export function mountFileEditor({ root, scope, workspace, file, write, read, readImport, openDefinition, note, onState }) {
  const area = /** @type {HTMLTextAreaElement} */ (root.querySelector("textarea"));
  const saveButton = root.querySelector('[data-wb-save],[data-act="save"]');
  const discardButton = root.querySelector("[data-wb-discard]");
  const model = fileDrafts.open(scope, workspace, file);
  const conflict = document.createElement("section");
  conflict.className = "ce-conflict";
  conflict.innerHTML = '<strong>文件已在外部修改</strong><p>下方是磁盘内容。核对后可将需要的部分复制到编辑区，再决定保存哪个版本。</p>' +
    '<pre tabindex="0" aria-label="最新磁盘内容"></pre><button type="button" class="soft" data-keep>保留草稿，手动合并</button>' +
    '<button type="button" class="danger" data-reload>放弃草稿，采用磁盘版本</button>';
  area.closest(".wb-editor-wrap,.desk-editor-box").before(conflict);
  conflict.querySelector("[data-keep]").addEventListener("click", () => {
    model.resolve(true);
    note("草稿已保留。保存将覆盖刚才核对的磁盘版本。");
  });
  conflict.querySelector("[data-reload]").addEventListener("click", discard);
  area.value = model.value;
  area.addEventListener("input", () => {
    model.edit(area.value);
    note();
  });
  const controls = bindCodeEditor({
    area, gutter: root.querySelector(".wb-gutter"), backdropCode: root.querySelector(".ce-backdrop code"),
    stage: root.querySelector(".ce-stage"), posEl: root.querySelector(".wb-editor-status span"),
    findInput: root.querySelector(".wb-find-input"), filePath: file.path, isDirty: () => model.dirty, onSave: save, onNote: note,
  });
  let mounted = true, comparedVersion, pending = false;
  const wrap = /** @type {HTMLElement} */ (area.closest(".wb-editor-wrap,.desk-editor-box"));
  const pos = root.querySelector(".wb-editor-status span"), search = root.querySelector(".wb-find-input");
  const toggle = document.createElement("button"), find = document.createElement("button");
  toggle.type = find.type = "button";
  toggle.className = find.className = "soft";
  toggle.textContent = "高级编辑";
  toggle.title = "高级编辑、诊断和格式化。JS / TS 支持本地补全与定义跳转";
  toggle.setAttribute("aria-pressed","false");
  find.textContent = "查找替换";
  find.hidden = true;
  search.after(toggle,find);
  const advancedRoot = document.createElement("div");
  advancedRoot.className = "ce-advanced";
  wrap.append(advancedRoot);
  /** @type {ReturnType<typeof import("./vendor/editor.js").createAdvancedEditor>} */
  let advanced;
  const tools = document.createElement("div");
  tools.className = "ce-intelligence";
  tools.setAttribute("role","toolbar");
  tools.setAttribute("aria-label","代码智能与编辑");
  tools.hidden = true;
  wrap.before(tools);
  function showCommands() {
    tools.replaceChildren();
    if (!advanced?.action) return;
    for (const [name,caption,shortcut] of [
      ["undo","撤销","Ctrl+Z"], ["redo","重做","Ctrl+Shift+Z"],
      ["format",advanced.typed ? "格式化" : "调整缩进","Alt+Shift+F"],
      ["problems","诊断",""], ["complete","补全","Ctrl+Space"], ["navigate","跳转定义","F12"],
    ]) {
      if (name === "navigate" && !advanced.typed) continue;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "quiet";
      button.textContent = caption;
      button.title = [caption,shortcut].filter(Boolean).join(" · ");
      button.onclick = () => {
        if (model.saving || !advanced) return;
        advanced.focus();
        void advanced.action(name);
      };
      tools.append(button);
    }
    tools.hidden = false;
  }
  function status(line,col,lines,selections) {
    pos.textContent = `行 ${line}, 列 ${col} · 共 ${lines} 行 · ${selections} 处光标${model.dirty ? " · 未保存" : ""} · Ctrl+D 多选 / Ctrl+F 查找替换 / Ctrl+S 保存`;
  }
  function showAdvanced(value) {
    wrap.classList.toggle("advanced",value);
    toggle.textContent = value ? "轻量编辑" : "高级编辑";
    toggle.setAttribute("aria-pressed",String(value));
    find.hidden = !value;
    if (!value) tools.hidden = true;
    search.hidden = value;
  }
  find.onclick = () => advanced?.find();
  toggle.onclick = async () => {
    if (model.saving || !mounted) return;
    if (advanced) {
      const main = advanced.main();
      advanced.destroy();
      advanced = undefined;
      showAdvanced(false);
      area.value = model.value;
      area.setSelectionRange(main.from,main.to);
      controls.refresh();
      area.focus();
      return;
    }
    toggle.disabled = true;
    try {
      const {createAdvancedEditor} = await import("./vendor/editor.js");
      if (!mounted || !wrap.isConnected || model.saving) return;
      showAdvanced(true);
      advanced = createAdvancedEditor({
        parent:advancedRoot, path:file.path, text:model.value, label:"高级编辑 " + file.path,
        anchor:area.selectionStart, head:area.selectionEnd,
        change:value => { model.edit(value); note(); }, save, status, note, readImport, openDefinition,
      });
      showCommands();
      advanced.focus();
    } catch {
      advanced?.destroy();
      advanced = undefined;
      advancedRoot.replaceChildren();
      showAdvanced(false);
      if (mounted) note("高级编辑器未能加载。草稿已保留，可继续轻量编辑。");
    } finally {
      toggle.disabled = false;
    }
  };
  function selectedText() {
    return advanced ? advanced.selections().map(r => r.text).filter(Boolean).join("\n")
      : area.value.slice(area.selectionStart,area.selectionEnd);
  }
  function paint() {
    if (!mounted) return;
    if (advanced) {
      advanced.sync(model.value,model.saving);
      advanced.describe();
    } else if (area.value !== model.value) {
      area.value = model.value;
      controls.refresh();
    } else controls.syncPos();
    area.readOnly = model.saving;
    saveButton.disabled = !model.dirty || model.saving || model.conflict;
    if (discardButton) discardButton.hidden = !model.dirty || model.saving || model.conflict;
    if (model.conflict && comparedVersion !== model.version) {
      comparedVersion = model.version;
      conflict.querySelector("pre").textContent = model.disk;
    }
    conflict.hidden = !model.conflict;
    if (pending && !model.saving) note(model.dirty ? "保存未完成，已保留草稿。" : "已保存");
    pending = model.saving;
    onState(model);
  }
  function discard() {
    model.resolve(false);
    note("已放弃未保存改动。");
  }
  async function save() {
    if (!mounted || !model.dirty || model.saving || model.conflict) return;
    note("正在保存…");
    try {
      await model.save(write, read);
      if (mounted) note("已保存");
    } catch (err) {
      if (mounted) note(model.conflict ? "请核对下方磁盘内容，草稿已保留。" : err.message || "保存失败，草稿已保留。");
    }
  }
  if (discardButton) discardButton.onclick = discard;
  saveButton.onclick = save;
  conflict.hidden = true;
  const unsubscribe = model.subscribe(paint);
  paint();
  if (model.dirty) note(model.saving ? "正在保存…" : "已恢复本页未保存的草稿。");
  function goToLine(line) {
    if (!mounted || !Number.isSafeInteger(line) || line<1) return;
    const range = lineOffsetRange(model.value,line);
    if (advanced) advanced.goToLine(range.line);
    else {
      area.focus();
      area.setSelectionRange(range.start,range.end);
      area.scrollTop=Math.max(0,(range.line-5)*20.8);
      controls.refresh();
    }
    if (line!==range.line) note("指定的行已不存在，已定位到文件末尾。");
  }
  return { save, discard, goToLine, selectedText, value: () => model.value, dispose: () => { mounted = false; unsubscribe(); advanced?.destroy(); } };
}
