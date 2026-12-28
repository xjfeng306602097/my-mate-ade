// @ts-check
// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { visualControls, wireVisual } from "./tournament-visual.js";
import { compareFilesMarkup, compareNodesMarkup, createCompareController } from "./dag-tools.js";
import { esc } from "./views.js";

/**
 * Extracted secondary DAG inspection & debugging modals from `web/team.js`:
 * - Multi-Agent side-by-side / toggle comparison
 * - Read-only historical execution playback
 * - Node replay impact preview
 * - Persistent debug node workspaces manager
 */

/**
 * @param {Record<string, any>} deps
 * @param {any} t
 */
export function openCompareModal(deps, t) {
  const { tasks, notify, narrow, option, name, note, dialog, show, command, validate, getAction, restartPreview, restartError, teamTaskName } = deps;
  const work = tasks(t);
  const title = (/** @type {any} */ s) => teamTaskName(work, s);
  const sendable = (/** @type {any} */ s) => ["ready", "needs_fix", "paused", "blocked"].includes(t.phase) && s?.status === "completed";
  if (work.length < 2) return notify("至少需要 2 个协作节点才能进行对比。");
  const defaultLayout = narrow.matches ? "toggle" : "split";
  const ctrl = createCompareController(work[0].id, work[1].id, defaultLayout);
  const opened = deps.get();
  let selectedPath = "";
  const receipts = new Map();
  const renderCompare = () => {
    const st = ctrl.state();
    /** @param {string} selected */
    const opts = (selected) => work.map((/** @type {any} */ w) => option(w.id, title(w) + " (" + name(w.provider) + ")", selected)).join("");
    const activeStep = work.find((/** @type {any} */ w) => w.id === st.active) || work[0];
    const canSend = sendable(activeStep);
    const pair = [st.left, st.right].map(id => work.find((/** @type {any} */ w) => w.id === id));
    const canCompare = t.tournament && deps.rpc && opened.id && st.left !== st.right &&
      pair.every(s => s?.status === "completed" && s.changes);
    const html = `<div class="tm-compare-bar">
      <label class="tm-input">左侧节点<select data-cmp="left">${opts(st.left)}</select></label>
      <label class="tm-input">右侧节点<select data-cmp="right">${opts(st.right)}</select></label>
      <label class="tm-input">视图<select data-cmp="layout">
        ${option("split", "桌面分屏", st.mode)}${option("stack", "上下对照", st.mode)}${option("toggle", "切换视图", st.mode)}
      </select></label></div>
      <div class="tm-actions">${[st.left, st.right].filter((v, i, a) => v && a.indexOf(v) === i).map(id => {
        const node = work.find((/** @type {any} */ w) => w.id === id);
        return `<button type="button" class="${id === st.active ? "primary" : "soft"}" data-cmp-focus="${esc(id)}">${esc(node ? title(node) : id)}</button>`;
      }).join("")}</div>
      ${canCompare && opened.visual && pair.every(s=>s.snapshotDigest) ? visualControls(work,pair) : ""}
      <div data-cmp-stage>${compareNodesMarkup(t, st.left, st.right, st.mode, st.active)}</div>
      ${canCompare ? '<div data-cmp-files><button type="button" class="soft" data-cmp-load>逐文件对比改动</button></div>' : ""}
      ${canSend ? `${restartPreview(t, activeStep)}<label class="tm-input">向「${esc(title(activeStep))}」追加消息
        <textarea data-cmp-draft rows="2" placeholder="切换任务会保留各自草稿…">${esc(ctrl.getDraft(st.active))}</textarea></label>` : note("切换任务可保留各自草稿与滚动位置。")}`;
    const contentEl = dialog.querySelector(".tm-content");
    if (contentEl) contentEl.innerHTML = html;
    wireVisual(deps,opened,t,work,pair);
    const files = /** @type {HTMLElement | null} */ (dialog.querySelector("[data-cmp-files]"));
    if (files) {
      const current = () => {
        const ctx = deps.get();
        return ctx.id === opened.id && ctx.workspace === opened.workspace && ctx.revision === opened.revision;
      };
      const renderFiles = () => {
        if (!current()) { files.textContent = "会话已变化，请重新打开对比。"; return; }
        files.innerHTML = compareFilesMarkup(pair.map(s => ({...s, changes: receipts.get(s.id)})),
          selectedPath, st.mode, st.active);
        const select = /** @type {HTMLSelectElement | null} */ (files.querySelector("[data-cmp-path]"));
        if (select) select.onchange = () => {
          selectedPath = select.value;
          renderFiles();
          /** @type {HTMLSelectElement | null} */ (files.querySelector("[data-cmp-path]"))?.focus({preventScroll:true});
        };
      };
      const load = /** @type {HTMLButtonElement} */ (files.querySelector("[data-cmp-load]"));
      if (pair.every(s => receipts.has(s.id))) renderFiles();
      else load.onclick = async () => {
        if (!current()) return notify("会话已变化，请重新打开对比。");
        load.disabled = true;
        load.textContent = "正在读取文件差异…";
        try {
          const result = await Promise.all(pair.map(s => deps.rpc("node.changes",
            {id: opened.id, node_id: s.id, revision: opened.revision})));
          if (!dialog.open || !dialog.contains(files)) return;
          if (current()) pair.forEach((s,i) => receipts.set(s.id, result[i].changes));
          renderFiles();
        } catch (error) {
          if (!dialog.open || !dialog.contains(files)) return;
          load.disabled = false;
          load.textContent = "重新读取文件差异";
          notify(/** @type {any} */ (error)?.message || "无法读取候选方案的差异。");
        }
      };
    }
    for (const pane of /** @type {NodeListOf<HTMLElement>} */ (dialog.querySelectorAll("[data-compare-node]"))) {
      const body = pane.querySelector(".tm-compare-body");
      const nid = pane.dataset.compareNode || "";
      if (body) {
        body.scrollTop = ctrl.getScroll(nid);
        /** @type {HTMLElement} */ (body).onscroll = () => ctrl.saveScroll(nid, body.scrollTop);
      }
      pane.onclick = event => {
        if (/** @type {Element} */ (event.target)?.closest("details")) return;
        if (ctrl.state().active !== nid) { ctrl.focus(nid); renderCompare(); }
      };
    }
    const leftSel = /** @type {HTMLSelectElement | null} */ (dialog.querySelector('[data-cmp="left"]'));
    const rightSel = /** @type {HTMLSelectElement | null} */ (dialog.querySelector('[data-cmp="right"]'));
    const layoutSel = /** @type {HTMLSelectElement | null} */ (dialog.querySelector('[data-cmp="layout"]'));
    if (leftSel) leftSel.onchange = () => { ctrl.selectNodes(leftSel.value, leftSel.value === st.right ? st.left : st.right); renderCompare(); };
    if (rightSel) rightSel.onchange = () => { ctrl.selectNodes(rightSel.value === st.left ? st.right : st.left, rightSel.value); renderCompare(); };
    if (layoutSel) layoutSel.onchange = () => { ctrl.setLayout(layoutSel.value); renderCompare(); };
    for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (dialog.querySelectorAll("[data-cmp-focus]"))) {
      b.onclick = () => { ctrl.focus(b.dataset.cmpFocus || ""); renderCompare(); };
    }
    const draft = /** @type {HTMLTextAreaElement | null} */ (dialog.querySelector("[data-cmp-draft]"));
    if (draft) draft.oninput = () => { ctrl.setDraft(ctrl.state().active, draft.value); validate(); };
    const submitBtn = /** @type {HTMLButtonElement | null} */ (dialog.querySelector('[data-team-op="submit"]'));
    if (submitBtn) {
      submitBtn.hidden = !canSend;
      submitBtn.textContent = "发送并继续协作";
    }
    validate();
  };
  show("多 Agent 对比", "", "发送", () => {
    const { targetNodeId, text } = ctrl.prepareSend(ctrl.state().active, false);
    return command({ action: "followup", node_id: targetNodeId, prompt: text });
  });
  const action = getAction();
  action.keepSheet = true;
  // Retain show's revision guard for actions. Read-only comparisons may
  // stay open across tool ticks, but never become writable on stale data.
  if (!work.some(sendable)) {
    const { id, workspace } = deps.get();
    action.valid = (/** @type {any} */ next) => next.id === id && next.workspace === workspace &&
      next.team?.round === t.round && next.team.phase === t.phase;
  }
  action.check = () => {
    const st = ctrl.state();
    const activeStep = work.find((/** @type {any} */ w) => w.id === st.active);
    if (!sendable(activeStep)) return "";
    if (restartError(t)) return restartError(t);
    if (ctrl.getDraft(st.active).trim().length > 4000) return "补充指令不能超过 4000 字。草稿已保留。";
    return ctrl.getDraft(st.active).trim() ? "" : "请输入要发送给焦点节点的消息。";
  };
  renderCompare();
}

/**
 * @param {Record<string, any>} deps
 * @param {any} ctx
 */
export async function openPlaybackModal(deps, ctx) {
  const { rpc, notify, steps, name, note, show, getAction } = deps;
  if (!rpc || !ctx.id) return notify("当前环境暂不支持回放查询。");
  try {
    const { playback } = await rpc("session.command", { id: ctx.id, action: "team", operation: "playback" });
    const rows = (playback?.timeline || []).map((/** @type {any} */ item) => {
      const attemptsList = Array.isArray(item.attempts) ? item.attempts : [];
      const lastAttempt = attemptsList.at(-1);
      const dur = lastAttempt?.duration_ms != null ? " · " + Math.round(lastAttempt.duration_ms / 1000) + "s" : "";
      const ckpt = lastAttempt?.checkpoint?.stage ? " · 检查点 " + esc(lastAttempt.checkpoint.stage) : "";
      return `<div class="tm-perm-row"><strong>第 ${Number(item.round)} 轮 · ${esc(item.title)} · ${esc(steps[item.status] || item.status)}</strong>
      <small>${esc(name(item.provider))}${item.model ? " · " + esc(item.model) : ""} · 尝试 ${attemptsList.length} 次${dur}${ckpt}</small></div>`;
    }).join("") || note("暂无可回放的执行记录。");
    show("只读历史回放", note("严格只读模式：零模型调用、零文件改动 · 版本 v" + Number(playback?.version || 1) + " / 共 " + Number(playback?.total_versions || 1) + " 版") + rows, "关闭", () => true);
    const action = getAction();
    action.keepSheet = true;
    action.valid = () => true;
  } catch (e) { notify(/** @type {any} */ (e)?.message || "无法加载历史回放。"); }
}

/**
 * @param {Record<string, any>} deps
 * @param {any} ctx
 * @param {any} step
 */
export async function openReplayPreviewModal(deps, ctx, step) {
  const { rpc, notify, role, note, show, dialog, command, getAction, get, restartError, restartPreview } = deps;
  if (!rpc || !ctx.id) return notify("当前环境暂不支持重放预览。");
  try {
    const { preview } = await rpc("session.command", { id: ctx.id, action: "team", operation: "replay_preview", node_id: step.id });
    const current = get();
    if (current.id !== ctx.id || current.revision !== ctx.revision || current.workspace !== ctx.workspace || dialog.open)
      return notify("会话已变化，请重新打开重放预览。");
    const writeWarnNodes = Array.isArray(preview.invalidated_writes) ? preview.invalidated_writes : [];
    const body = role(step.title, step) +
      restartPreview(ctx.team, step) +
      (writeWarnNodes.length
        ? note("⚠️ 下游已有写入落盘（" + writeWarnNodes.map((/** @type {any} */ w) => w.title).join("、") + "）。重放后若分支改变，这些任务已写入项目的文件不会自动删除，请先核对或清理项目文件后再确认重放。")
        : "") +
      note("保留历史记录。重放和恢复任务预计调用 " + Number(preview.estimated_calls || 1) + " 次，不含其他排队任务。实际用量取决于分支和重试。") +
      (preview.file_impact?.length ? `<div class="tm-perm-row"><strong>可能影响的文件范围</strong><small>${esc(preview.file_impact.join("、"))}</small></div>` : "") +
      `<label class="tm-input">重放补充说明（可选）<textarea name="replayPrompt" rows="3" placeholder="说明本次重放需要调整的要求…"></textarea></label>`;
    show("节点重放预览", body, writeWarnNodes.length ? "已核对写入，确认重放" : "确认重放此节点", () => {
      const ta = /** @type {HTMLTextAreaElement | null} */ (dialog.querySelector('[name="replayPrompt"]'));
      const prompt = ta?.value.trim();
      return command({
        action: "replay_node",
        node_id: step.id,
        ...(prompt ? { prompt } : {}),
        ...(writeWarnNodes.length ? { confirm_invalidated_writes: true } : {}),
      });
    });
    const action = getAction();
    action.keepSheet = true;
    action.check = () => restartError(ctx.team) || (dialog.querySelector('[name="replayPrompt"]').value.trim().length > 4000 ? "补充说明不能超过 4000 字。" : "");
    dialog.oninput = deps.validate;
    deps.validate();
  } catch (e) { notify(/** @type {any} */ (e)?.message || "无法生成重放预览。"); }
}

/**
 * @param {Record<string, any>} deps
 * @param {any} ctx
 */
export async function openNodeWorkspacesModal(deps, ctx) {
  const { rpc, notify, tasks, note, dialog, show, message, getAction } = deps;
  if (!rpc || !ctx.workspace) return notify("请先选择已授权项目。");
  const loadList = async () => {
    const { items: workspaces = [] } = await rpc("workspace.node.list", { workspace_id: ctx.workspace });
    const work = tasks(ctx.team || { steps: [] });
    /** @param {number} b */
    const fmtSize = (b) => b >= 1048576 ? (b / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round((b || 0) / 1024)) + " KB";
    const rows = workspaces.map((/** @type {any} */ w) =>
      `<div class="tm-perm-row"><strong>${esc(w.node_title || w.node_id)} · ${esc(w.source_label || (w.source_kind === "execution_snapshot" ? "节点执行历史快照" : "当前项目副本"))}</strong>
      <small>状态：${esc(w.status || "idle")} · 文件 ${Number(w.files_count || 0)} 个（${fmtSize(w.size_bytes)}）${w.baseline_hash ? " · 基线 " + esc(w.baseline_hash.slice(0, 7)) : ""}${w.branch ? " · 分支 " + esc(w.branch) : ""}</small>
      <small>创建于 ${esc(new Date(w.created_at).toLocaleString())}${w.unmerged_changes?.length ? " · 含 " + w.unmerged_changes.length + " 处未合并改动（需确认方可释放）" : ""}${w.active_processes ? " · 活动进程 " + w.active_processes + " 个（运行中不可释放）" : ""}</small>
      <div class="tm-actions">
        <button type="button" class="soft" data-do="desk" data-force-modal="1" data-tab="terminal" data-open-terminal="1" data-workspace="${esc(ctx.workspace)}" data-node-workspace="${esc(w.id)}" data-term-tab="node-${esc(String(w.node_id || "dbg").replace(/[^a-z0-9_-]/gi, "").slice(0, 20))}" data-term-label="调试 · ${esc(w.node_title || w.node_id)}">在终端打开</button>
        <button type="button" class="soft" data-ws-release="${esc(w.id)}">安全释放</button>
        ${w.unmerged_changes?.length && !w.active_processes ? `<button type="button" class="danger" data-ws-release-force="${esc(w.id)}">丢弃 ${Number(w.unmerged_changes.length)} 处改动并释放</button>` : ""}
      </div></div>`
    ).join("") || note("当前项目还没有保留的持久调试工作区。");
    const retainChoices = work.length
      ? `<div class="tm-actions">${work.slice(0, 6).map((/** @type {any} */ n) =>
          `<button type="button" class="soft" data-ws-retain="${esc(n.id)}">为「${esc(n.title)}」保留调试副本</button>`).join("")}</div>`
      : "";
    const contentEl = dialog.querySelector(".tm-content");
    if (contentEl) {
      contentEl.innerHTML = note("受控目录内为节点保留独立调试副本，释放前强制校验路径归属、活动进程与未合并改动，绝不误删原项目。") +
        rows + retainChoices;
    }
    for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (dialog.querySelectorAll("[data-ws-retain]"))) {
      b.onclick = async () => {
        const nid = b.dataset.wsRetain;
        const node = work.find((/** @type {any} */ n) => n.id === nid);
        b.disabled = true;
        try {
          await rpc("workspace.node.retain", { workspace_id: ctx.workspace, session_id: ctx.id, node_id: nid, node_title: node?.title || nid });
          notify("已为节点保留独立调试工作区");
          await loadList();
        } catch (err) { notify(/** @type {any} */ (err)?.message); b.disabled = false; }
      };
    }
    for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (dialog.querySelectorAll("[data-ws-release]"))) {
      b.onclick = async () => {
        b.disabled = true;
        try {
          await rpc("workspace.node.release", { id: b.dataset.wsRelease });
          notify("已安全释放节点工作区");
          await loadList();
        } catch (err) {
          notify(/** @type {any} */ (err)?.message);
          await loadList().catch(() => { b.disabled = false; });
        }
      };
    }
    for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (dialog.querySelectorAll("[data-ws-release-force]"))) {
      b.onclick = async () => {
        if (b.dataset.armed !== "1") {
          b.dataset.armed = "1";
          b.textContent = "再次点击确认永久释放副本";
          return;
        }
        b.disabled = true;
        try {
          await rpc("workspace.node.release", { id: b.dataset.wsReleaseForce, force: true });
          notify("已强制释放节点调试工作区（主项目不受影响）");
          await loadList();
        } catch (err) { notify(/** @type {any} */ (err)?.message); b.disabled = false; }
      };
    }
  };
  show("持久调试工作区", note("正在加载…"), "关闭", () => true);
  const action = getAction();
  action.keepSheet = true;
  action.valid = () => true;
  try { await loadList(); } catch (e) { message(/** @type {any} */ (e)?.message || "读取工作区列表失败。"); }
}
