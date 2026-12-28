// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { desktop, mobile, rpc } from "./client.js";
import { mountProjectPages } from "./project-pages.js";
import { icon } from "./icons.js";

const scopes = {
  all: ["全部变更", "工作区相对 HEAD，含未跟踪文件"],
  staged: ["已暂存", "暂存区相对 HEAD"],
  unstaged: ["未暂存", "工作区相对暂存区，仅已跟踪文件"],
  untracked: ["未跟踪", "尚未加入 Git 的文件"],
};
const labels = { "?": "未跟踪", A: "新增", M: "修改", D: "删除", U: "冲突" };
const reasons = {
  limited: "文件过大或访问受限，请在电脑上核对。",
  binary: "二进制文件没有文本差异。",
  conflict: "存在合并冲突，请在电脑上核对。",
  recreated: "文件从暂存区删除后重新创建，请分别查看已暂存与未跟踪。",
};
const compact = n => n < 1000 ? String(n) : Number((n / 1000).toFixed(1)) + "k";
const escape = text => String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const action = (name, glyph, tip) =>
  `<button type="button" data-review="${name}" title="${tip}" aria-label="${tip}">${icon(glyph, 17)}</button>`;
const countTitle = entry => `新增 ${entry.additions} 行，删除 ${entry.deletions} 行` + (entry.partial ? "，仅统计可读文本" : "");
function counts(entry) {
  if (entry.reason) return `<small class="rv-muted" title="${reasons[entry.reason]}">—</small>`;
  return `<span class="rv-counts" title="${countTitle(entry)}">${entry.partial ? "≈" : ""}<b>+${compact(entry.additions)}</b><b>-${compact(entry.deletions)}</b></span>`;
}

// Each directory is keyed by its exact name, including names such as
// "__proto__". Keep the full path only in escaped text and data attributes.
export function reviewTree(entries, truncated = false) {
  const directory = () => ({ folders: new Map(), files: [], additions: 0, deletions: 0, partial: false });
  const root = directory();
  root.partial = truncated;
  for (const entry of entries) {
    const parts = entry.path.split("/");
    const name = parts.pop();
    let node = root;
    const sum = () => {
      if (entry.reason) node.partial = true;
      else {
        node.additions += entry.additions;
        node.deletions += entry.deletions;
      }
    };
    sum();
    for (const part of parts) {
      if (!node.folders.has(part)) node.folders.set(part, directory());
      node = node.folders.get(part);
      sum();
    }
    node.files.push({ name, entry });
  }
  return root;
}
const order = new Intl.Collator("zh-CN", { numeric: true });
export function treeMarkup(node, closed = new Set(), prefix = "") {
  let html = "";
  for (let [name, child] of [...node.folders].sort(([a], [b]) => order.compare(a, b))) {
    // Compact a run of empty parent folders into a single expandable row.
    while (!child.files.length && child.folders.size === 1) {
      const [part, nested] = child.folders.entries().next().value;
      name += "/" + part;
      child = nested;
    }
    const path = prefix + name;
    html += `<details data-dir="${escape(path)}" ${closed.has(path) ? "" : "open"}>
      <summary>${icon("right", 13)}${icon("folder", 15)}<span class="rv-name" title="${escape(path)}">${escape(name)}</span>${counts(child)}</summary>
      <div>${treeMarkup(child, closed, path + "/")}</div></details>`;
  }
  for (const { name, entry } of node.files.sort((a, b) => order.compare(a.name, b.name))) {
    const stage = entry.staged ? entry.unstaged ? "部分暂存" : "已暂存" : "";
    const tip = [entry.path, labels[entry.status], stage].filter(Boolean).join(" · ");
    html += `<button type="button" class="rv-file" data-path="${escape(entry.path)}" title="${escape(tip)}">
      <span class="rv-kind" data-kind="${escape(entry.status)}" aria-label="${labels[entry.status]}">${escape(entry.status)}</span>
      <span class="rv-name">${escape(name)}</span>${stage ? `<small class="rv-stage">${stage}</small>` : ""}${counts(entry)}</button>`;
  }
  return html;
}

export function diffRows(patch, context = {}, continuation = false) {
  let {old,next} = context;
  const result = [];
  for (const text of patch.split("\n")) {
    if (continuation) {
      continuation = false;
      if (text) result.push({type:"note",text:"↳ " + text});
      continue;
    }
    if (!text) continue;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) {
      old = Number(hunk[1]);
      next = Number(hunk[2]);
      result.push({ type: "hunk", text });
    } else if (old !== undefined && text[0] === "+") {
      result.push({ type: "add", next: next++, text });
    } else if (old !== undefined && text[0] === "-") {
      result.push({ type: "del", old: old++, text });
    } else if (old !== undefined && text[0] === " ") {
      result.push({ type: "same", old: old++, next: next++, text });
    } else if (text.startsWith("\\ No newline")) {
      result.push({ type: "note", text: "文件结尾没有换行" });
    } else if (/^(old|new|deleted file|new file) mode /.test(text)) {
      result.push({ type: "note", text });
    }
  }
  Object.assign(context,{old,next});
  return result;
}
export function diffMarkup(rows,editable=false) {
  return rows.map(row => {
    const lineNo = row.next ?? row.old;
    const side = row.next != null ? "new" : row.old != null ? "old" : "";
    const commentable = lineNo != null && (row.type === "add" || row.type === "del" || row.type === "same");
    return `<div class="rv-line rv-${row.type}"${commentable ? ` data-line="${lineNo}" data-side="${side}"` : ""}>` +
      `<i aria-hidden="true">${row.old ?? ""}</i>` +
      (editable && commentable && row.next != null ?
        `<button type="button" class="wb-line" data-wb-line="${row.next}" title="编辑第 ${row.next} 行" aria-label="编辑第 ${row.next} 行">${row.next}</button>` :
        `<i aria-hidden="true">${row.next ?? ""}</i>`) +
      (commentable ? `<button type="button" class="rv-line-comment" data-rv-comment title="针对第 ${lineNo} 行添加修改批注发给 Agent" aria-label="批注第 ${lineNo} 行">+</button>` : "") +
      `<code>${escape(row.text)}</code></div>`;
  }).join("");
}

export function formatDiffComment(path, line, side, code, comment = "") {
  const loc = line ? `${path}:L${line}${side === "old" ? "（原行）" : ""}` : path;
  const snippet = String(code || "").slice(0, 260);
  const note = String(comment || "").trim();
  return `请看 \`${loc}\`：\n\`\`\`diff\n${snippet}\n\`\`\`\n${note || "请检查并调整此处改动。"}`;
}

export function bindDiffComments(container, getPath, getOnComment) {
  container.addEventListener("click", e => {
    const btn = /** @type {HTMLElement | null} */ (/** @type {Element} */ (e.target).closest("[data-rv-comment]"));
    const cancel = /** @type {HTMLElement | null} */ (/** @type {Element} */ (e.target).closest("[data-rv-cancel]"));
    if (cancel) {
      cancel.closest(".rv-comment-box")?.remove();
      return;
    }
    if (!btn) return;
    const onComment = getOnComment?.();
    const path = getPath?.();
    if (!onComment || !path) return;
    const row = /** @type {HTMLElement | null} */ (btn.closest(".rv-line"));
    if (!row) return;
    container.querySelector(".rv-comment-box")?.remove();
    const line = Number(row.dataset.line || 0);
    const side = row.dataset.side || "new";
    const code = row.querySelector("code")?.textContent || "";
    const form = document.createElement("form");
    form.className = "rv-comment-box";
    form.innerHTML = `<input class="field" aria-label="对第 ${line} 行的修改批注" placeholder="输入对 ${escape(path)}:L${line} 的修改意见（回车填入会话）…" maxlength="600">` +
      `<button type="submit" class="primary">填入会话</button><button type="button" data-rv-cancel class="quiet">取消</button>`;
    row.after(form);
    const input = /** @type {HTMLInputElement} */ (form.querySelector("input"));
    input.focus({ preventScroll: true });
    form.onsubmit = ev => {
      ev.preventDefault();
      onComment(formatDiffComment(path, line, side, code, input.value), {
        path,
        line,
        side,
        code,
        comment: input.value.trim(),
      });
      form.remove();
    };
  });
}

let current;
const pageSize = 350;
const narrow = "(max-width: 1179px)";
function sizePanel(ctx) {
  const modal = ctx.mobileWidth.matches;
  ctx.panel.setAttribute("role", modal ? "dialog" : "complementary");
  if (modal) ctx.panel.setAttribute("aria-modal", "true");
  else ctx.panel.removeAttribute("aria-modal");
  for (const sibling of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll("#shell > main, #rail"))) sibling.inert = modal;
  if (modal && !ctx.panel.contains(document.activeElement)) ctx.panel.querySelector("[data-review=close]").focus();
}

function close(ctx, resetScope = true) {
  if (!ctx.panel) return;
  ctx.panel.remove();
  ctx.panel = null;
  ctx.selected = null;
  ctx.patch = null;
  ctx.diffTicket++;
  clearInterval(ctx.watch);
  ctx.mobileWidth.removeEventListener("change", ctx.resize);
  document.removeEventListener("keydown", ctx.escape);
  for (const sibling of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll("#shell > main, #rail"))) sibling.inert = false;
  ctx.button.setAttribute("aria-expanded", "false");
  if (resetScope && ctx.scope !== "all") {
    ctx.scope = "all";
    ctx.data = null;
    ctx.closed.clear();
    ctx.scroll = 0;
    void refresh(ctx, false);
  }
}
export function closeReviewPanel() {
  if (!current?.panel) return false;
  close(current);
  return true;
}
export function clearReview() {
  if (!current) return;
  close(current, false);
  current.button.remove();
  current.anchor.hidden = true;
  current = null;
}
export function reviewBack() {
  const ctx = current;
  if (!ctx?.panel) return false;
  if (ctx.selected && ctx.data) {
    const selected = ctx.selected;
    ctx.diffTicket++;
    ctx.selected = ctx.patch = null;
    paintTree(ctx);
    const row = [...ctx.panel.querySelectorAll("[data-path]")].find(el => el.dataset.path === selected);
    row?.focus({ preventScroll: true });
  } else {
    close(ctx);
    ctx.button.focus({ preventScroll: true });
  }
  return true;
}

function updateButton(ctx) {
  const total = ctx.total;
  const show = total && (total.additions || total.deletions);
  ctx.button.innerHTML = show ? counts(total) : icon("layers", 15) + "变更";
  ctx.button.title = "审阅项目变更" + (total ? " · " + countTitle(total) : "");
  ctx.button.setAttribute("aria-label", ctx.button.title);
  ctx.button.setAttribute("aria-expanded", String(!!ctx.panel));
}

function openPanel(ctx) {
  if (ctx.panel) {
    close(ctx);
    return;
  }
  window.dispatchEvent(new CustomEvent("ade-sidepanel", { detail: "review" }));
  const panel = ctx.panel = document.createElement("aside");
  panel.id = "review-panel";
  panel.setAttribute("aria-label", "审阅项目变更");
  panel.innerHTML = `<header><strong>审阅变更</strong><span class="space"></span>${action("refresh", "retry", "刷新变更")}${action("close", "close", "关闭审阅")}</header>
    <div class="rv-tools">
      <select aria-label="变更范围">${Object.entries(scopes).map(([value, [name]]) => `<option value="${value}">${name}</option>`).join("")}</select>
      <span class="rv-branch"></span><span class="rv-summary"></span>
    </div>
    <div class="rv-scope"></div><div class="rv-body"></div>`;
  document.getElementById("shell").append(panel);
  bindDiffComments(panel, () => ctx.selected, () => ctx.onComment);
  const select = panel.querySelector("select");
  select.value = ctx.scope;
  select.onchange = () => {
    ctx.scope = select.value;
    ctx.closed.clear();
    ctx.scroll = 0;
    ctx.selected = ctx.patch = null;
    ctx.diffTicket++;
    refresh(ctx, false);
  };
  panel.onclick = e => {
    const button = /** @type {HTMLButtonElement | null} */ (/** @type {Element} */ (e.target).closest("button"));
    if (!button) return;
    if (button.dataset.path) {
      ctx.scroll = panel.querySelector(".rv-body").scrollTop;
      showFile(ctx, button.dataset.path);
    } else switch (button.dataset.review) {
      case "refresh": refresh(ctx, false); break;
      case "close": close(ctx); ctx.button.focus({ preventScroll: true }); break;
      case "back": reviewBack(); break;
      case "wrap": ctx.wrap = !ctx.wrap; button.setAttribute("aria-pressed", String(ctx.wrap));
        panel.querySelector(".rv-patch")?.classList.toggle("wrap", ctx.wrap); break;
      case "more": showMore(ctx); break;
    }
  };
  panel.addEventListener("toggle", e => {
    const target = /** @type {HTMLDetailsElement} */ (e.target);
    const { dir } = target.dataset;
    if (dir && panel.contains(target)) {
      if (target.open) ctx.closed.delete(dir);
      else ctx.closed.add(dir);
    }
  }, true);
  ctx.escape = e => {
    if (e.key === "Escape" && !document.querySelector("dialog[open]") && !e.defaultPrevented) {
      e.preventDefault();
      reviewBack();
    }
  };
  document.addEventListener("keydown", ctx.escape);
  ctx.resize = () => sizePanel(ctx);
  ctx.mobileWidth = matchMedia(narrow);
  ctx.mobileWidth.addEventListener("change", ctx.resize);
  ctx.resize();
  updateButton(ctx);
  if (ctx.data) paintTree(ctx);
  if (!ctx.loading && (!ctx.data || ctx.error || Date.now() - ctx.last > 3000)) refresh(ctx, false);
  else if (!ctx.data) message(ctx, "正在读取 Git 变更…");
  if (mobile) ctx.watch = setInterval(async () => {
    try {
      const result = await rpc("project.access", { workspace_id: ctx.id });
      if (result.level === "none") throw Error();
    } catch {
      if (current === ctx && ctx.panel === panel) clearReview();
    }
  }, 10000);
}

function message(ctx, text) {
  const body = ctx.panel.querySelector(".rv-body");
  body.innerHTML = '<p class="rv-message" role="status"></p>';
  body.firstChild.textContent = text;
}

function paintTree(ctx) {
  const panel = ctx.panel;
  const { entries, branch, truncated } = ctx.data;
  const tree = reviewTree(entries, truncated);
  const badge = panel.querySelector(".rv-branch");
  badge.textContent = badge.title = branch;
  panel.querySelector(".rv-summary").innerHTML = counts(tree);
  panel.querySelector(".rv-scope").textContent = scopes[ctx.scope][1] + " · " +
    (truncated ? "仅列出前 " : "") + entries.length + " 个文件" +
    (tree.partial ? " · 仅统计可读文本" : "");
  if (!entries.length) return message(ctx, "此范围内没有可显示的变更。隐藏文件、敏感路径和不支持的类型已过滤。");
  const host = panel.querySelector(".rv-body");
  host.innerHTML = '<div class="rv-tree">' + treeMarkup(tree, ctx.closed) + '</div>';
  host.scrollTop = ctx.scroll;
}

function showMore(ctx) {
  const state = ctx.patch;
  if (!state) return;
  const box = ctx.panel.querySelector(".rv-patch");
  box.insertAdjacentHTML("beforeend", diffMarkup(state.rows.slice(state.offset, state.offset + pageSize)));
  state.offset += pageSize;
  ctx.panel.querySelector("[data-review=more]").hidden = state.offset >= state.rows.length;
}
async function showFile(ctx, path) {
  const entry = ctx.data.entries.find(row => row.path === path);
  if (!entry) return;
  const panel = ctx.panel;
  const ticket = ++ctx.diffTicket;
  ctx.selected = path;
  ctx.patch = null;
  const body = panel.querySelector(".rv-body");
  body.innerHTML = `<div class="rv-file-bar">${action("back", "back", "返回变更列表")}
    <strong title="${escape(path)}">${escape(path)}</strong>${counts(entry)}
    <button type="button" class="rv-wrap" data-review="wrap" aria-pressed="${ctx.wrap}">换行</button></div>
    <p class="rv-message" role="status">正在读取差异…</p>`;
  body.scrollTop = 0;
  body.querySelector("button").focus({ preventScroll: true });
  const valid = () => current === ctx && ctx.panel === panel && ctx.diffTicket === ticket;
  try {
    if (entry.reason && entry.reason !== "limited") throw Error(reasons[entry.reason]);
    const scope = ctx.scope;
    body.querySelector(".rv-message").remove();
    await mountProjectPages(body, cursor=>rpc("project.diff",{workspace_id:ctx.id,scope,path,...cursor}),
      () => valid() && ctx.scope===scope, (view,result,context) => {
        const rows = diffRows(result.diff,context,result.continuation);
        if (!rows.length) throw Error("没有可显示的文本差异，请刷新变更。");
        ctx.patch = { rows, offset:0 };
        view.innerHTML = `<div class="rv-patch${ctx.wrap ? " wrap" : ""}" tabindex="0" aria-label="逐行变更"></div>
          <button type="button" class="rv-more" data-review="more">继续显示</button>`;
        showMore(ctx);
      });
  } catch (error) {
    if (valid()) body.querySelector(".rv-message").textContent = error.message;
  }
}

async function refresh(ctx, automatic) {
  if (ctx.loading && automatic) return;
  const ticket = ++ctx.ticket;
  const scope = ctx.scope;
  ctx.loading = true;
  ctx.last = Date.now();
  const panel = ctx.panel;
  if (panel) {
    panel.querySelector("[data-review=refresh]").disabled = true;
    if (!automatic) {
      ctx.diffTicket++;
      ctx.data = ctx.patch = null;
      for (const el of panel.querySelectorAll(".rv-branch, .rv-summary, .rv-scope")) el.textContent = "";
      message(ctx, "正在读取 Git 变更…");
    }
  }
  const valid = () => current === ctx && ticket === ctx.ticket;
  try {
    const data = await rpc("project.changes", { workspace_id: ctx.id, scope });
    if (!valid()) return;
    if (data.entries.some(e => !e.reason && (!Number.isSafeInteger(e.additions) || !Number.isSafeInteger(e.deletions))))
      throw Error("请重启并更新电脑端以查看变更统计。");
    ctx.error = false;
    ctx.data = data;
    if (scope === "all") ctx.total = reviewTree(data.entries, data.truncated);
    if (ctx.panel && (!automatic || !ctx.selected)) {
      if (automatic) ctx.scroll = ctx.panel.querySelector(".rv-body").scrollTop;
      paintTree(ctx);
      if (ctx.selected) {
        if (data.entries.some(entry => entry.path === ctx.selected)) showFile(ctx, ctx.selected);
        else ctx.selected = null;
      }
    } else if (ctx.panel && ctx.selected) {
      ctx.panel.querySelector(".rv-scope").textContent = scopes[scope][1] + " · 重新读取差异请点刷新";
    }
  } catch (error) {
    if (!valid()) return;
    ctx.error = true;
    ctx.data = ctx.patch = ctx.selected = ctx.total = null;
    ctx.diffTicket++;
    if (ctx.panel) {
      for (const el of ctx.panel.querySelectorAll(".rv-branch, .rv-summary, .rv-scope")) el.textContent = "";
      message(ctx, error.message);
    }
  } finally {
    if (valid()) {
      ctx.loading = false;
      if (ctx.panel) ctx.panel.querySelector("[data-review=refresh]").disabled = false;
      updateButton(ctx);
    }
  }
}

// Called by rendering and the existing session sync loop. Each response
// belongs to an exact pair of session + workspace; obsolete reads are ignored.
export function syncReview(s, onComment) {
  const anchor = document.getElementById("review-anchor");
  const id = s.detail?.workspace_id;
  if (!(desktop || mobile) || !anchor || s.page !== "session" || !id || s.offline ||
      !s.workspaces?.some(ws => ws.id === id)) return clearReview();
  if (current && (current.id !== id || current.session !== s.id)) clearReview();
  let ctx = current;
  if (!ctx) {
    const button = document.createElement("button");
    button.className = "rv-badge";
    button.type = "button";
    ctx = current = { button, id, session: s.id, scope: "all", closed: new Set(), wrap: true, ticket: 0,
      diffTicket: 0, scroll: 0, last: 0, onComment };
    button.onclick = () => openPanel(ctx);
    updateButton(ctx);
  } else if (onComment) {
    ctx.onComment = onComment;
  }
  if (anchor !== ctx.anchor) {
    ctx.anchor = anchor;
    anchor.hidden = false;
    anchor.replaceChildren(ctx.button);
  }
  const state = s.detail.status;
  const due = ctx.state !== state || (["running", "reviewing"].includes(state) && Date.now() - ctx.last > 12000);
  if (due && !ctx.loading) {
    ctx.state = state;
    void refresh(ctx, true);
  }
}
