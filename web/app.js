// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { chatDrafts } from "./chat-drafts.js";
import { taskLimit } from "./limits.js";
import { icon, mark, agents, syncExtensionAgents } from "./icons.js";
import { openPreview, closePreview, copyText, snippet, runHtml, artifactRequest, previewRequest, syncArtifactPreviews, syncAttachmentPreviews, attachmentThumbKey, rememberAttachmentThumb, cachedAttachmentThumb } from "./preview.js";
import { handoffDocument, syncReviewFiles } from "./preview.js";
import { createRailMenu } from "./rail-menu.js";
import { isStep, isSteer, steerText, updateToolGroup, toolCopyText } from "./tool-view.js";
import { timeline } from "./timeline.js";
import { deskBack, showDesk } from "./desk.js";
import { openTerminal } from "./terminal.js";
import { showArtifacts, showChanges, deliveryBack } from "./delivery.js";
import { clearReview, reviewBack, syncReview } from "./review.js";
import { closeWorkbench, isWorkbenchOpen, openWorkbenchFile, syncWorkbench, toggleWorkbench, workbenchBack } from "./workbench.js";
import { createComposer, createPromptHistory, modelFamilies } from "./composer.js";
import { openAgentSheet } from "./agent-sheet.js";
import { createTeamUI, teamCard, teamNeedsFullAccess } from "./team.js";
import { draftRecommendation } from "./team-recommend.js";
import { bindTeamDraft, chooseTeamRecipient, playbookFile, teamComposer, canReuseTeam } from "./team-state.js";
import { initSurfaces, syncSurfaces, surfaceBack } from "./surfaces.js";
import { mountDiagram, chartState, exitChart, permissionReportCard } from "./dag-tools.js";
import { canExecuteAlertAction } from "./attention.js";
import { openEcosystem } from "./ecosystem.js";
import { openToolboxPanel, openRemoteSession, openGlobalMonitor, openHostsPanel, openTriggersPanel, openRewindRecoveryDialog } from "./ops-panels.js";
import { openPhoneDialog } from "./phone-panel.js";
import { earlierEvents, eventIndex, pageTurns, reconcileSession, reusableSession, sessionQuery, sessionWindow } from "./history.js";
import { initPreferences, prefs, openSettings, settingsBack, notifyStatus, syncReviewAlerts, setCompactPreference } from "./settings.js";
import { loadRailView, openDisplaySheet, openHostsSheet, openMoreSheet } from "./sheets.js";
import { createContinuity, watchComposerViewport } from "./mobile-continuity.js";
import { createSendReceipts, decisionReceipts, createRemoteSender } from "./send-receipts.js";
import { accountPanel, usagePanel, quotaDetails, usageReport } from "./usage.js";
import { addNode, removeNode, editable, maxSteps } from "./plan.js";
import {
  desktop,
  android,
  mobile,
  browserE2EEAvailable,
  listBrowserHosts,
  forgetBrowserHost,
  connectBrowserE2EE,
  receiptScope,
  rpc,
  connect,
  logout,
  androidPort,
  setPage,
  sessionUpdates,
  applyEntry,
  applyPreview,
  modelMenus,
} from "./client.js";
import {
  esc,
  btn,
  small,
  sidebar,
  titlebar,
  recordActions,
  start,
  thread,
  approvals,
  chatControls,
  teamTargetPicker,
  collaborating,
  turnProgress,
  elapsedTime,
  workspaceSelection,
  workspacePicker,
  orderWorkspaces,
  reorderWorkspaceIds,
  conversationRows,
  conversationMarkup,
  syncFirstRewind,
  patchMarkdown,
  text,
  workflow,
  nodeHistory,
  collection,
  list,
  modelTarget,
  modelButton,
  switchHint,
  modelChoices,
  currentId,
  busy,
  providerLabel,
  names,
  attachmentChipsMarkup,
  formatFileSize,
  composeMessageWithAttachments,
  messageLimitWarning,
  isImageAttachment,
  planAttachmentQueue,
  splitUserAttachmentDisplay,
} from "./views.js";
/** @param {string} id @returns {any} */
const $ = (id) => document.getElementById(id);
/** @type {HTMLDialogElement} */
const modal = $("modal");
/** @type {Record<string, any>} */
const s = {
  page: "new",
  id: "",
  detail: null,
  mode: "single",
  draft: "",
  teamDraftTargets: new Map(),
  project: "",
  workspaceId: "",
  workspaces: [],
  permissions: [],
  responding: new Set(),
  agent: "",
  plan: null,
  models: {},
  rows: [],
  agents: [],
  scanning: true,
  offline: false,
  quickMode: localStorage.getItem("ade.quickMode") === "1",
  followRecommendation: localStorage.getItem("ade.followRecommendation") === "1",
  onboardingDismissed: localStorage.getItem("ade.onboarding.dismissed") === "1",
  showWelcomeGuide: false,
  railView: loadRailView(),
  workbenchOpen: false,
  workbenchSupported: false,
  workbenchChecks: false,
  attachments: [],
  contextChips: [],
  playbooks: [],
  attachmentsMaxBytes: 32 * 1024 * 1024,
};
const drafts = new Map();
let draftVault, mountedDraft;
const draftScopes = new Map(), parkedChips = new Map();
// Only opaque IDs for the tab's position. Never put text, attachments, team
// routing, model permissions or a pending command in sessionStorage.
const draftAnchor = "ade.active-draft.v1";
function activeDraft() {
  try {
    const [host,workspace,id] = JSON.parse(sessionStorage.getItem(draftAnchor) || "[]");
    if (host === receiptScope() && typeof workspace === "string" && typeof id === "string")
      return draftVault?.read(workspace,id) || {workspace,id};
  } catch {}
}
function rememberPosition(workspace,id) {
  continuity?.rememberPosition(workspace,id);
  try {
    if (id) sessionStorage.setItem(draftAnchor,JSON.stringify([receiptScope(),workspace,id]));
    else sessionStorage.removeItem(draftAnchor);
  } catch {}
}
function mountDraft() {
  if (!draftVault || !["new","session"].includes(s.page)) return;
  const id = draftKey(), workspace = workspaceSelection(s).id;
  const key = JSON.stringify([workspace,id]);
  if (mountedDraft === key) return;
  mountedDraft = key;
  rememberPosition(workspace,id);
  const old = draftScopes.get(id);
  if (old !== undefined && old !== workspace) {
    parkedChips.set(JSON.stringify([old,id]),[draftAttachments.get(id),draftContextChips.get(id)]);
    const [files,chips] = parkedChips.get(key) || [];
    if (files) draftAttachments.set(id,files); else draftAttachments.delete(id);
    if (chips) draftContextChips.set(id,chips); else draftContextChips.delete(id);
    s.teamDraftTargets.delete(id);
  }
  draftScopes.set(id,workspace);
  const row = draftVault.read(workspace,id);
  s.draft = row?.value || "";
  if (row?.team && !s.teamDraftTargets.has(id)) s.teamDraftTargets.set(id,{token:""});
  if (row) drafts.set(id,row.value); else drafts.delete(id);
}
function rememberDraft(id,value,workspace=workspaceSelection(s).id) {
  if (!draftVault) return;
  draftVault.save(workspace,id,value,s.teamDraftTargets.has(id));
  if (id === draftKey() && workspace === workspaceSelection(s).id) {
    rememberPosition(workspace,id);
  }
}
function consumeDraft(id,value,workspace) {
  const record = draftVault?.read(workspace,id);
  if (record && record.value !== value) return;
  if (draftVault && draftScopes.get(id) !== workspace) {
    draftVault.save(workspace,id,"");
    return;
  }
  if (drafts.get(id) !== value) return;
  drafts.delete(id);
  rememberDraft(id,"",workspace);
}
const draftAttachments = new Map();
const draftContextChips = new Map();
const uploadAborts = new Set();
if (desktop && (/** @type {any} */ (window).mate?.platform || "win32") === "win32") {
  document.body.classList.add("win32");
}
if (!desktop && !window.AdePhone && "serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
  navigator.serviceWorker.addEventListener("message",event=>{
    if (event.data?.type!=="ade-notification" || event.source!==navigator.serviceWorker.controller) return;
    if (mobile) mobile.wake();
    requestSync();
  });
}

function currentAttachments(key = draftKey()) {
  return draftAttachments.get(key) || [];
}
function currentContextChips(key = draftKey()) {
  return draftContextChips.get(key) || [];
}
function readyAttachments(key = draftKey()) {
  return currentAttachments(key).filter((a) => !a.uploading && a.id);
}
function isUploadingAttachments(key = draftKey()) {
  return currentAttachments(key).some((a) => a.uploading);
}
function detectedGithubUrl(text = s.draft) {
  if (s.mode === "team" || !s.workspaceId || typeof text !== "string") return null;
  const m = /https?:\/\/(?:github\.com\/[\w.-]+\/[\w.-]+\/(issues|pull)\/([1-9]\d{0,8})|[\w.-]+\/[\w.-]+(?:\/[\w.-]+)+\/-\/(issues|merge_requests)\/([1-9]\d{0,8})|gitee\.com\/[\w.-]+\/[\w.-]+\/(issues|pulls)\/([A-Za-z0-9]+))(?:\/[^\s?#]*)?(?:[?#]\S*)?/i.exec(text);
  if (!m) return null;
  const kind = (m[1] || m[3] || m[5] || "").toLowerCase();
  const num = m[2] || m[4] || m[6] || "";
  return { url: m[0], label: `${kind === "merge_requests" ? "MR !" : kind === "pull" || kind === "pulls" ? "PR #" : "Issue #"}${num}` };
}
function toBase64(bytes) {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode.apply(null, /** @type {any} */ (bytes.subarray(i, i + step)));
  }
  return btoa(binary);
}
function paintAttachments() {
  const list = currentAttachments();
  const chips = currentContextChips();
  const gh = detectedGithubUrl();
  s.attachments = list;
  s.contextChips = chips;
  const el = $("composer-attachments");
  if (el) {
    el.hidden = !list.length && !chips.length && !gh;
    el.innerHTML = attachmentChipsMarkup(list, chips, gh?.url || "", gh?.label || "");
  }
  updateSubmit();
}
function removeDraftContextChip(uid) {
  if (!uid) return;
  const key = draftKey();
  const next = currentContextChips(key).filter((c) => c.uid !== uid);
  if (next.length) draftContextChips.set(key, next);
  else draftContextChips.delete(key);
  paintAttachments();
}
function addContextChip(workspace, chip) {
  if (!chip?.prompt || !workspace) return;
  if (chip.prompt.length > taskLimit) return notify("单条引用超过 24,000 字，未加入草稿。请缩小选择范围。");
  if (s.detail?.workspace_id !== workspace.id || s.page !== "session" ||
      !s.detail.actions.includes("send") || collaborating(s.detail)) {
    if (drafts.get("new:single") && s.workspaceId !== workspace.id) {
      return promptChoice("保留原项目草稿", "新会话已有其他项目的草稿。复制上下文后，请在目标项目中粘贴。", () => copyText(chip.prompt), "复制内容");
    }
    s.workspaceId = workspace.id;
    s.project = workspace.name;
    change("new", null, "single");
  }
  const key = draftKey();
  const existing = currentContextChips(key);
  if (existing.length >= 8) return notify("每条消息最多添加 8 个上下文芯片。");
  draftContextChips.set(key, [
    ...existing,
    {
      uid: crypto.randomUUID(),
      kind: chip.kind || "file",
      label: String(chip.label || "上下文").slice(0, 80),
      detail: String(chip.detail || "").slice(0, 200),
      prompt: String(chip.prompt),
    },
  ]);
  paintAttachments();
  $("prompt")?.focus();
}
function removeDraftAttachment(uid) {
  if (!uid) return;
  uploadAborts.add(uid);
  const key = draftKey();
  const list = currentAttachments(key);
  const idx = list.findIndex((a) => a.uid === uid);
  if (idx < 0) return;
  const [removed] = list.splice(idx, 1);
  if (list.length) draftAttachments.set(key, list);
  else draftAttachments.delete(key);
  if (removed.id) void rpc("attachment.remove", { id: removed.id }).catch(() => {});
  paintAttachments();
}
function clearDraftAttachments() {
  const key = draftKey();
  const list = currentAttachments(key);
  if (!list.length) return;
  for (const item of list) {
    uploadAborts.add(item.uid);
    if (item.id) void rpc("attachment.remove", { id: item.id }).catch(() => {});
  }
  draftAttachments.delete(key);
  paintAttachments();
}
function generateLocalThumbnail(file) {
  if (!file || typeof FileReader === "undefined") return Promise.resolve("");
  const name = String(file.name || "");
  const mime = String(file.type || "");
  if (!isImageAttachment({ name, mime }) || file.size > 16 * 1024 * 1024) return Promise.resolve("");
  const isSvg = mime === "image/svg+xml" || /\.svg$/i.test(name);
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onerror = () => resolve("");
    reader.onload = () => {
      if (isSvg) {
        const svgText = typeof reader.result === "string" ? reader.result : "";
        if (!svgText || svgText.length > 131072) return resolve("");
        const encoded = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svgText);
        return resolve(encoded.length <= 180000 ? encoded : "");
      }
      let dataUrl = typeof reader.result === "string" ? reader.result : "";
      if (dataUrl.startsWith("data:image/jpg;")) dataUrl = "data:image/jpeg;" + dataUrl.slice("data:image/jpg;".length);
      if (dataUrl.startsWith("data:image/vnd.microsoft.icon;")) {
        dataUrl = "data:image/x-icon;" + dataUrl.slice("data:image/vnd.microsoft.icon;".length);
      }
      if (!dataUrl.startsWith("data:image/")) return resolve("");
      if (typeof Image === "undefined" || typeof document === "undefined") {
        return resolve(dataUrl.length <= 140000 ? dataUrl : "");
      }
      const img = new Image();
      img.onerror = () => resolve(dataUrl.length <= 500000 ? dataUrl : "");
      img.onload = () => {
        try {
          const maxSide = 360;
          const nw = img.naturalWidth || 1;
          const nh = img.naturalHeight || 1;
          if (nw <= maxSide && nh <= maxSide && dataUrl.length <= 140000) return resolve(dataUrl);
          const ratio = Math.min(1, maxSide / Math.max(nw, nh));
          const w = Math.max(1, Math.round(nw * ratio));
          const h = Math.max(1, Math.round(nh * ratio));
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d");
          if (!ctx) return resolve("");
          ctx.drawImage(img, 0, 0, w, h);
          const small = canvas.toDataURL("image/jpeg", 0.78);
          resolve(small.length <= 240000 ? small : "");
        } catch {
          resolve("");
        }
      };
      img.src = dataUrl;
    };
    if (isSvg) reader.readAsText(file);
    else reader.readAsDataURL(file);
  });
}
async function uploadFiles(files) {
  const key = draftKey();
  const maxBytes = s.attachmentsMaxBytes || 32 * 1024 * 1024;
  const chunkSize = 256 * 1024;
  const plan = planAttachmentQueue(currentAttachments(key).length, files, maxBytes, 8);
  for (const name of plan.emptyNames) notify(`文件「${name}」为空，无法附加。`);
  for (const name of plan.oversizeNames) notify(`文件「${name}」超过 ${formatFileSize(maxBytes)} 上限。`);
  if (plan.skippedLimit > 0) {
    notify(
      plan.accepted.length
        ? `每条消息最多附加 8 个文件，已忽略其余 ${plan.skippedLimit} 个。`
        : "每条消息最多附加 8 个文件。"
    );
  }
  if (!plan.accepted.length) return;
  const queue = plan.accepted.map((file) => {
    const item = {
      uid: crypto.randomUUID(),
      id: "",
      name: file.name || "attachment",
      mime: file.type || "",
      size: file.size,
      is_image: isImageAttachment({ name: file.name || "", mime: file.type || "" }),
      thumb: "",
      uploading: true,
      queued: true,
      progress: 0,
    };
    void generateLocalThumbnail(file).then((thumb) => {
      if (!thumb || uploadAborts.has(item.uid)) return;
      item.thumb = thumb;
      rememberAttachmentThumb(item.id, thumb, attachmentThumbKey(item.name, formatFileSize(item.size)));
      if (key === draftKey()) paintAttachments();
    });
    return { file, item };
  });
  draftAttachments.set(key, [...currentAttachments(key), ...queue.map((q) => q.item)]);
  if (key === draftKey()) paintAttachments();
  for (const { file, item } of queue) {
    const uid = item.uid;
    if (uploadAborts.has(uid)) {
      uploadAborts.delete(uid);
      continue;
    }
    item.queued = false;
    if (key === draftKey()) paintAttachments();
    try {
      let offset = 0;
      let serverId = "";
      while (offset < file.size) {
        if (uploadAborts.has(uid)) break;
        const end = Math.min(offset + chunkSize, file.size);
        const bytes = new Uint8Array(await file.slice(offset, end).arrayBuffer());
        if (uploadAborts.has(uid)) break;
        const done = end >= file.size;
        const res = await rpc("attachment.upload", {
          ...(serverId ? { id: serverId } : {}),
          name: item.name,
          mime: file.type || "application/octet-stream",
          total_size: file.size,
          offset,
          chunk: toBase64(bytes),
          done,
        });
        if (res?.attachment?.id) serverId = res.attachment.id;
        offset = end;
        item.id = serverId;
        item.progress = Math.min(99, Math.round((offset / file.size) * 100));
        if (done && res?.attachment) {
          item.name = res.attachment.name || item.name;
          if (res.attachment.mime) item.mime = res.attachment.mime;
          if (typeof res.attachment.is_image === "boolean") item.is_image = res.attachment.is_image;
          item.uploading = false;
          item.queued = false;
          item.progress = 100;
          if (item.thumb) {
            rememberAttachmentThumb(item.id, item.thumb, attachmentThumbKey(item.name, formatFileSize(item.size)));
          }
        }
        if (key === draftKey()) paintAttachments();
      }
      if (uploadAborts.has(uid)) {
        uploadAborts.delete(uid);
        if (serverId) void rpc("attachment.remove", { id: serverId }).catch(() => {});
      }
    } catch (err) {
      const next = currentAttachments(key).filter((a) => a.uid !== uid);
      if (next.length) draftAttachments.set(key, next);
      else draftAttachments.delete(key);
      if (item.id) void rpc("attachment.remove", { id: item.id }).catch(() => {});
      if (key === draftKey()) paintAttachments();
      notify((err && err.message) || `文件「${item.name}」上传失败。`);
    }
  }
  if (key === draftKey()) $("prompt")?.focus();
}
// Per-connection, memory only. Online cache hits trigger a revision check.
const recentSessions = new Map();
const menus = modelMenus();
const planDrafts = new Map();
const changedEntries = new Set();
let progressText;
let paintFrame = 0,
  streamVersion = 0,
  unsubscribe,
  live = false;
let opening = 0,
  syncing = 0,
  urgent = false;
let generation = 0,
  timer,
  notice,
  sending = false,
  active = false,
  lastBoard = "",
  pending;
if (desktop) document.body.classList.add("desktop");
await initPreferences();
const continuity = mobile && createContinuity({client:mobile, bridge:window.AdePhone, prefs, drafts,
  open:openRecord, notify, state:s, reviews: syncReviewAlerts});
if (mobile) mobile.continuity = continuity;
let receiptTimer;
const decisions = decisionReceipts({scope:receiptScope,rpc});
let lastDecisionCheck = 0;
const receipts = createSendReceipts({scope:receiptScope, rpc, desktop, locks: desktop ? window.navigator.locks : undefined,
  confirmNew:async () => new Promise(resolve => {
    promptChoice("使用新设置再次发送？","另一窗口或其他执行设置下有相同内容待确认。继续发送会创建独立请求，可能重复执行并消耗额度。取消可先核对会话记录。",
      () => resolve(true),"作为新请求发送");
    modal.addEventListener("close",()=>resolve(false),{once:true});
  }),
});
function sendMessage(method, body, key, original) {
  const workspace=workspaceSelection(s).id;
  const selection=()=>JSON.stringify([modelTarget(s), controls.values(), readyAttachments(key).map((a) => a.id), currentContextChips(key).map(c => c.uid), s.taskOptions]);
  const chosen=selection();
  continuity?.flush();
  void draftVault?.flush();
  if (!s.sendReceipts) return rpc(method,body);
  return receipts.send(method,body,key,workspace,original || body.prompt || "",()=>active && !s.offline &&
    key===draftKey() && workspaceSelection(s).id===workspace && original===s.draft && selection()===chosen);
}
async function reconcileSend(force=false) {
  if (!s.sendReceipts || !active || s.offline || sending || !["new","session"].includes(s.page) ||
      (s.page==="new" && s.mode!=="single") || !$("prompt")) return;
  const key=draftKey(), workspace=workspaceSelection(s).id;
  const valid=()=>active && !s.offline && !sending && key===draftKey() &&
    workspaceSelection(s).id===workspace && !!$("prompt");
  const result=await receipts.reconcile(key,workspace,()=>s.draft,valid,force);
  if (!result || !valid()) return;
  clearTimeout(receiptTimer);
  if (result.retry) receiptTimer=setTimeout(()=>{
    if (valid() && !document.hidden) void reconcileSend(true);
  }, result.retry);
  if (result.clear || result.restore) {
    $("prompt").value=result.restore || "";
    writePrompt();
  }
  if (result.accepted) {
    controls.paint();
    if (pending?.id===s.id) pending=null;
    teamPending=null;
    notify("电脑已收到上次消息，请在会话中查看进度。");
  }
  else if (result.deleted) notify("上次消息所在会话已移除。");
  else if (!result.quiet && (result.restore || s.draft)) notify("尚未收到发送回执。请核对草稿、项目和模型后手动重试。");
}
window.addEventListener("ade-open-task", () => requestSync(true));
window.addEventListener("ade-foreground",()=>{
  if (!active || !mobile) return;
  requestSync(true);
  void reconcileSend(true);
});
document.addEventListener("visibilitychange", () => {
  if (active && !document.hidden) requestSync();
});
const invoke = (op, tab) => click({ dataset: { do:op, tab } }).catch(e => notify(e.message));
const controls = createComposer({ s, menus, rpc, notify, invoke, dialog, preferences:prefs });
const promptHistory = createPromptHistory({
  writePrompt, notify,
  loadEarlier: () => {
    const button = $("messages")?.querySelector("[data-do=earlier]");
    return !s.offline && button && loadEarlier(button);
  },
});
function upsertWorkspaceLocal(ws) {
  if (!ws?.id) return;
  const idx = s.workspaces.findIndex((w) => w.id === ws.id);
  const next = idx >= 0
    ? s.workspaces.map((w, i) => (i === idx ? { ...w, ...ws } : w))
    : [...s.workspaces, ws];
  s.workspaces = orderWorkspaces(next);
}
function refreshOpenWorkspacePicker() {
  const picker = modal.open ? modal.querySelector(".workspace-picker") : null;
  if (!picker) return;
  const listEl = picker.querySelector(".workspace-list");
  const top = listEl ? listEl.scrollTop : 0;
  const dag = s.page === "new" && s.mode === "team";
  picker.outerHTML = workspacePicker(s.workspaces, workspaceSelection(s).id, dag);
  const nextList = modal.querySelector(".workspace-picker .workspace-list");
  if (nextList) nextList.scrollTop = top;
}
function applyWorkspaces(list) {
  if (!Array.isArray(list)) return;
  const paths = new Map((s.workspaces || []).filter((w) => w?.path).map((w) => [w.id, w.path]));
  s.workspaces = orderWorkspaces(
    list.map((w) => (!w.path && paths.has(w.id) ? { ...w, path: paths.get(w.id) } : w))
  );
  refreshRail();
  refreshOpenWorkspacePicker();
}
async function pinWorkspace(id, pinned) {
  if (!id || s.offline) return;
  const prev = s.workspaces;
  try {
    const res = await rpc("workspace.pin", { id, pinned: Boolean(pinned) });
    applyWorkspaces(res?.workspaces);
    notify(pinned ? "已置顶项目" : "已取消置顶");
  } catch (error) {
    s.workspaces = prev;
    refreshRail();
    refreshOpenWorkspacePicker();
    notify(error.message || "置顶项目失败。");
  }
}
async function moveWorkspace(id, direction) {
  if (!id || s.offline) return;
  const prev = s.workspaces;
  try {
    const res = await rpc("workspace.reorder", { id, direction });
    applyWorkspaces(res?.workspaces);
  } catch (error) {
    s.workspaces = prev;
    refreshRail();
    refreshOpenWorkspacePicker();
    notify(error.message || "移动项目失败。");
  }
}
async function reorderWorkspaces(ids) {
  if (!Array.isArray(ids) || !ids.length || s.offline) return;
  const prev = s.workspaces;
  const byId = new Map(prev.map((w) => [w.id, w]));
  const optimistic = ids.map((id) => byId.get(id)).filter(Boolean);
  for (const w of prev) if (!optimistic.some((x) => x.id === w.id)) optimistic.push(w);
  applyWorkspaces(optimistic);
  try {
    const res = await rpc("workspace.reorder", { ids });
    applyWorkspaces(res?.workspaces);
  } catch (error) {
    s.workspaces = prev;
    refreshRail();
    refreshOpenWorkspacePicker();
    notify(error.message || "调整项目顺序失败。");
  }
}
const railMenu = createRailMenu({
  get: () => s, rpc, notify, open:openRecord, refresh:sync, copy:copyText, desktop,
  pinWorkspace,
  moveWorkspace,
  deleteSession: id => confirmDeletion(id),
  runCommand: async (cmdId) => {
    if (cmdId.startsWith("project:")) {
      const wsId = cmdId.slice("project:".length);
      const ws = s.workspaces.find(w => w.id === wsId);
      if (ws) {
        s.workspaceId = ws.id;
        s.project = ws.name;
        change("new", null, "single");
        $("prompt")?.focus();
      }
      return;
    }
    if (cmdId === "workbench" || cmdId.startsWith("workbench:")) {
      const tab = cmdId.includes(":") ? cmdId.split(":")[1] : "";
      toggleWorkbench(s, wbActions(), tab);
      return;
    }
    if (cmdId === "playbooks") return click({ dataset: { do: "open-playbooks" } });
    if (cmdId === "adapters") return click({ dataset: { do: "ecosystem", tab: "adapters" } });
    return click({ dataset: { do: cmdId } });
  },
  settings:id => click({ dataset:{ do:"desk", workspace:id, tab:desktop ? "devices" : "sessions" } }),
  remove:id => promptChoice("移除项目？", "移除「" + (s.workspaces.find(w => w.id === id)?.name || "此项目") +
    "」的授权并停止该项目的终端。磁盘文件和会话记录会保留，已启动的 Agent 可能仍在运行。", async () => {
      try {
        s.workspaces = await rpc("workspace.remove", { id });
        if (s.workspaceId === id) { s.workspaceId = ""; s.project = ""; }
        render();
        requestSync();
      } catch (error) { notify(error.message); }
    }, "移除项目", true),
});
const teamUI = createTeamUI({
  get() {
    const { id, missing, name } = workspaceSelection(s);
    return { id:s.id, revision:s.detail?.revision, team:s.detail?.team, reviewOnly:s.detail?.review_only_action, agents:s.agents, lead:modelTarget(s),
      workspace:missing ? "" : id, workspaceName:name, teamAuto:s.teamAuto, teamReview:s.teamReview,
      visual:desktop && !s.offline && s.tournamentVisual,
      canTest:!!id && !missing && (desktop || !!mobile && !!s.testWorkspaces?.includes(id)),
      limits:s.teamLimits, advanced:s.teamControls, online:!s.offline, prompt:s.draft,
      retryReviewer:s.teamRetryReviewer, routes:s.teamReviewRoutes, parallel:s.teamParallel, steer:s.teamSteer, full:s.teamAccess && controls.values().mode === "full",
      agentDefaults: s.agentDefaults || { lock_in_dag: true, models: {} } };
  },
  command:submitTeam,
  rpc,
  syncFiles:el => syncReviewFiles(el,s,rpc),
  start:(prompt, team, inherit) => submitTeam({ action:"start", prompt, team, ...(inherit && {mode:"full"}) }),
  review:() => {
    const badge = /** @type {HTMLElement | null} */ (document.querySelector("#review-anchor button"));
    if (badge) badge.click();
    else notify("请在已连接的桌面端或 Android 应用中查看项目变更。");
  },
  chooseModel: role => modelDialog("",null,role),
  nodeOptions: args => rpc("harness.options",args),
  templates: workspace => s.rows.filter(row=>row.session_id && row.workspace_id===workspace &&
    !row.archived && row.team_phase==="accepted"),
  readTemplate: async id => (await rpc("session.get",{id,tail_turns:1})).session,
  notify,
});
const compactWidth = matchMedia("(max-width: 680px)");
const compactComposer = () => !!(mobile || android || compactWidth.matches);
const adjustKeyboard = watchComposerViewport(compactComposer);
let composingPrompt, redrawAfterComposition = false;
function syncCompact() {
  document.body.classList.toggle("compact-composer",compactComposer());
  if ($("top").childElementCount) $("top").innerHTML = titlebar(s, compactComposer());
  if ($("prompt")) controls.paint();
}
syncCompact();
initSurfaces({getState:()=>s});
document.addEventListener("keydown",e=>{
  if(e.key!=="Escape") return;
  const chart=document.querySelector(".dag-max");
  if(!chart || [...document.querySelectorAll("dialog[open]")].some(d=>!d.contains(chart)))return;
  if(exitChart()){e.preventDefault();e.stopImmediatePropagation();}
},true);
compactWidth.addEventListener("change",syncCompact);
const draftKey = () => s.id || "new:" + s.mode;
const runningId = () => (s.id.startsWith("ade_") ? "session" : "workflow");
function notify(message) {
  if (modal.open) {
    let note = modal.querySelector('[role="alert"]');
    if (!note) {
      note = document.createElement("p");
      note.setAttribute("role", "alert");
      note.className = "warn";
      modal.append(note);
    }
    note.textContent = message;
    return;
  }
  $("toast").textContent = message;
  $("toast").hidden = false;
  clearTimeout(notice);
  notice = setTimeout(() => ($("toast").hidden = true), 4500);
}
// Pin the top edge to the available screen once. A transient WebView resize
// (for example while dismissing the search keyboard) only moves the bottom.
let sheetWidth;
function sizeSheet() {
  if (!modal.dataset.sheet || sheetWidth === document.documentElement.clientWidth) return;
  sheetWidth = document.documentElement.clientWidth;
  const h = document.documentElement.clientHeight;
  modal.style.setProperty("--sheet-top", Math.round(Math.max(h * .08, h - 810)) + "px");
}
window.addEventListener("resize", sizeSheet);
function dialog(title, content, sheet = "") {
  modal.onclick = null;
  modal.onchange = null;
  if (sheet) {
    if (!modal.open || !modal.dataset.sheet) sheetWidth = undefined;
    modal.dataset.sheet = sheet;
    sizeSheet();
  } else {
    delete modal.dataset.sheet;
  }
  delete modal.dataset.picking;
  modal.innerHTML = `<div class="row"><h2>${title}</h2>${small("close", "close", "关闭")}</div>${content}`;
  if (!modal.open) modal.showModal();
  modal.scrollTop = 0;
}
function refreshRail() {
  syncSurfaces(s);
  $("shell").classList.toggle("offline", s.offline);
  const folderKey = d => d.querySelector("summary")?.dataset.railWorkspace || d.querySelector("summary span")?.textContent;
  const collapsed = new Set(
    [...$("rail").querySelectorAll("details:not([open])")].map(folderKey)
  );
  const pos = $("rail").querySelector(".tree")?.scrollTop || 0;
  $("rail").innerHTML = sidebar(s);
  for (const el of $("rail").querySelectorAll("details"))
    if (collapsed.has(folderKey(el))) el.open = false;
  $("rail").querySelector(".tree").scrollTop = pos;
  $("top").innerHTML = titlebar(s, compactComposer());
  railMenu.sync();
}
function writePrompt() {
  const input = $("prompt");
  if (!input) return;
  bindTeamDraft(s, input.value);
  s.draft = input.value;
  // Browsing (including a background redraw) must not replace the saved draft.
  if (!promptHistory.showing(s.detail, s.draft)) {
    if (promptHistory.active) promptHistory.reset();
    drafts.set(draftKey(), s.draft);
    rememberDraft(draftKey(),s.draft);
  }
  input.style.height = "auto";
  input.style.height = input.scrollHeight + "px";
  paintAttachments();
  if (document.activeElement === input && compactComposer()) adjustKeyboard();
}
function editPrompt() {
  promptHistory.reset();
  receipts.edited(draftKey(),workspaceSelection(s).id);
  writePrompt();
}
let progressTimer, activeClock;
function updateProgress() {
  const badge = $("turn-progress");
  const state = badge && turnProgress(s);
  if (badge) badge.hidden = !state;
  if (!state) {
    clearTimeout(progressTimer);
    activeClock = undefined;
    return;
  }
  const label = badge.querySelector('[role="status"]');
  if (label.textContent !== state.phase) label.textContent = state.phase;
  const waiting = String(state.waiting);
  if (badge.dataset.waiting !== waiting) badge.dataset.waiting = waiting;
  // Streaming deltas should not restart the clock or its animation.
  if (activeClock?.badge === badge && activeClock.started === state.started) return;
  clearTimeout(progressTimer);
  activeClock = {badge, started:state.started};
  const time = badge.querySelector("time");
  const tick = () => {
    if (!badge.isConnected || badge.hidden || !Number.isFinite(state.started)) return;
    const value = elapsedTime(state.started);
    if (time.textContent !== value) time.textContent = value;
    progressTimer = setTimeout(tick, 1000);
  };
  tick();
}
const pickerMarkup = new WeakMap();
function syncTeamComposer() {
  const route = teamComposer(s);
  const picker = document.querySelector(".tm-compose .tm-recipient");
  const html = teamTargetPicker(route);
  if (picker && pickerMarkup.get(picker) !== html) {
    const focus = picker.contains(document.activeElement);
    picker.innerHTML = html;
    pickerMarkup.set(picker, html);
    if (focus) ($("tm-compose-target") || $("prompt"))?.focus({ preventScroll: true });
  }
  const hint = $("tm-compose-hint");
  if (hint) {
    if (hint.textContent !== route.hint) hint.textContent = route.hint;
    hint.classList.toggle("tm-invalid", !!route.disabled && !!s.draft.trim());
  }
  for (const button of document.querySelectorAll(".team-card .tm-instruct")) {
    const selected = String(route.target?.node_id === button.getAttribute("data-task"));
    if (button.getAttribute("aria-current") !== selected) button.setAttribute("aria-current", selected);
  }
  if ($("prompt").placeholder !== route.placeholder) $("prompt").placeholder = route.placeholder;
  const size = s.draft.trim().length;
  document.querySelector(".counter").textContent = size > route.limit * 0.8 ? size + " / " + route.limit : "";
  return route;
}
function heldTeamDraft() {
  return !collaborating(s.detail) && s.teamDraftTargets.has(s.id);
}
function syncRecommendation(access) {
  const hint = s.taskOptions ? null : draftRecommendation(s, access);
  let row = $("tm-suggestion");
  if (!hint) return row?.remove();
  if (!row) {
    const bar = document.querySelector(".agent-input .composer-bar");
    if (!bar) return;
    row = document.createElement("div");
    row.id = "tm-suggestion";
    row.className = "tm-suggestion";
    row.innerHTML = '<small role="status"></small><label title="记住此设备上的选择，仅用于新会话。协作会先打开设置。"><input id="tm-auto-route" type="checkbox">按建议选择</label>';
    bar.before(row);
  }
  $("tm-auto-route").checked = s.followRecommendation;
  const team = hint.mode === "team";
  const mode = s.followRecommendation
    ? team ? "发送时先确认协作设置" : "将由单 Agent 处理"
    : team ? "建议协作" : "建议单 Agent";
  const label = row.querySelector("small");
  const text = mode + " · " + hint.reason;
  if (label.textContent !== text) label.textContent = text;
}
function updateSubmit() {
  if (!$("prompt")) return;
  const interrupt = /** @type {HTMLButtonElement | null} */ (document.querySelector('[data-cmd="interrupt"]'));
  if (interrupt) interrupt.disabled = s.offline || sending;
  const access = workspaceSelection(s);
  syncRecommendation(access);
  const message = composeMessageWithAttachments(s.draft, readyAttachments(), currentContextChips());
  const warning = messageLimitWarning(message);
  const feedback = $("prompt-warning");
  if (feedback) {
    if (feedback.textContent !== warning) feedback.textContent = warning;
    feedback.hidden = !warning;
  }
  document.querySelector(".counter").textContent = message.length > 19200 ? message.length + " / 24,000" : "";
  const send = /** @type {HTMLButtonElement | null} */ (document.querySelector(".submit"));
  if (heldTeamDraft()) {
    if (send) send.disabled = true;
    return;
  }
  document.querySelector(".tm-held-draft")?.remove();
  if (send?.dataset.do === "queue") {
    // While a turn runs, typing or attaching files turns the stop button into "queue and send".
    const typed = !!s.draft.trim();
    const hasReadyAtts = readyAttachments().length > 0 || currentContextChips().length > 0;
    const uploading = isUploadingAttachments();
    const hasQueueInput = typed || hasReadyAtts || uploading;
    const canQueue = (typed || hasReadyAtts) && !uploading;
    send.disabled = sending || s.offline || access.missing || !!warning || !canQueue;
    send.hidden = !hasQueueInput;
    if (interrupt) interrupt.hidden = hasQueueInput;
    const steer = /** @type {HTMLButtonElement | null} */ (document.querySelector('.composer-bar [data-value="steer"]'));
    if (steer) {
      const canSteer = typed && !currentAttachments().length && !currentContextChips().length;
      steer.disabled = sending || s.offline || access.missing || !!warning || !canSteer;
      steer.hidden = !canSteer;
    }
    return;
  }
  if (collaborating(s.detail) && send) {
    const route = syncTeamComposer();
    const pause = /** @type {HTMLButtonElement | null} */ (document.querySelector(".tm-compose .interrupt"));
    if (pause) {
      pause.disabled = s.offline || sending;
      pause.hidden = !!s.draft.trim();
    }
    send.hidden = !!pause && !s.draft.trim();
    send.disabled = sending || s.offline || !s.draft.trim() || access.missing || route.disabled;
    return;
  }
  if (send)
    send.disabled =
      sending ||
      s.offline ||
      access.missing ||
      !!warning || isUploadingAttachments() ||
      (!s.draft.trim() && !readyAttachments().length && !currentContextChips().length) ||
      (s.detail && !s.detail.actions.includes("send")) ||
      !s.agents.some((a) => (a.available || ((s.detail?.account_id || s.taskOptions?.account) && a.status==="needs_sign_in")) && a.id === modelTarget(s).provider);
}
function cancelPaint() {
  if (paintFrame) cancelAnimationFrame(paintFrame);
  paintFrame = 0;
  progressText = undefined;
  changedEntries.clear();
}
function queuePaint(entry) {
  scheduleLog();
  if (entry.kind === "supervisor" && !entry.review && !entry.lifecycle && !entry.chrome_report) return;
  if (entry.kind === "activity" && !isStep(entry) && !isSteer(entry)) progressText = entry.text;
  else {
    if (entry.kind === "assistant" || entry.review || entry.chrome_report || isStep(entry) || isSteer(entry)) progressText = "";
    changedEntries.add(entry.sequence);
  }
  if (!paintFrame) paintFrame = requestAnimationFrame(() => paintMessages());
}
function atBottom(log) {
  return log.scrollHeight - log.scrollTop - log.clientHeight < 32;
}
function updateJump(log) {
  const button = $("jump-latest");
  if (button) button.hidden = atBottom(log);
}
const formatReply = patchMarkdown;
function paintMessages(finished = false) {
  paintFrame = 0;
  const log = document.querySelector("#page .chat-log");
  if (!log || s.page !== "session") return cancelPaint();
  const stick = atBottom(log);
  const progress = $("reply-progress");
  // Reconcile the active turn only. A tool can split an already visible
  // response; keys preserve native details, scroll and selection across deltas.
  const events = s.detail.events;
  let start = events.length;
  const offset = s.detail.event_offset || 0;
  for (const n of changedEntries) start = Math.min(start, n - 1 - offset);
  while (start > 0 && start < events.length && !events[start].lifecycle && events[start].kind !== "user") start--;
  const rows = conversationRows(events.slice(start));
  const existing = new Map();
  const parent = $("messages");
  let cursor = progress.previousElementSibling;
  while (cursor && Number(cursor.dataset.group || cursor.dataset.seq) > start + offset) {
    const { seq, group, part } = cursor.dataset;
    existing.set(group ? "g" + group : seq + "-" + (part || 0), cursor);
    cursor = cursor.previousElementSibling;
  }
  let anchor = cursor;
  for (const rawItem of rows) {
    /** @type {any} */
    const item = rawItem;
    const entry = item.event;
    const n = entry?.sequence;
    const key = item.tools ? "g" + item.tools[0].sequence : n + "-" + (item.part || 0);
    let row = existing.get(key);
    const added = !row;
    if (!row) {
      const template = document.createElement("template");
      template.innerHTML = conversationMarkup(s.detail, item);
      row = template.content.firstElementChild;
      if (!row) continue;
    }
    existing.delete(key);
    const before = anchor ? anchor.nextElementSibling : parent.firstElementChild;
    if (row !== before) parent.insertBefore(row, before);
    anchor = row;
    if (added && entry?.kind === "user" && entry.attachments?.length) {
      syncAttachmentPreviews($("page"), s, rpc);
    }
    if (item.tools) {
      if (!added && (finished || item.tools.some((tool) => changedEntries.has(tool.sequence)) ||
          row.querySelectorAll(".tool-entry, .step-summary").length !== item.tools.length))
        updateToolGroup(row, item.tools, s.detail);
    } else if (entry.lifecycle || entry.chrome_report || entry.kind === "error") {
      if (!added && (finished || changedEntries.has(n))) {
        const template = document.createElement("template");
        template.innerHTML = conversationMarkup(s.detail, item);
        anchor = template.content.firstElementChild;
        row.replaceWith(anchor);
      }
    } else if (entry.kind === "assistant" || entry.review) {
      const content = row.querySelector(".prose");
      const boundary = content.startOffset !== item.from || content.endOffset !== item.end;
      content.startOffset = item.from;
      content.endOffset = item.end;
      if (added || (!finished && !boundary && !changedEntries.has(n))) continue;
      if (!finished && content.paintedText === entry.text) continue;
      const node = content.firstChild;
      // Keep the live text node, selection, input and history in place. A new
      // redaction can replace a suffix, so appending is not always correct.
      if ((entry.kind === "assistant" || entry.review) && (finished || content.firstElementChild ||
          /[\x60*#|\[<>]|^\s*(?:-|\d+\.) /m.test(entry.text))) {
        const now = performance.now();
        if (finished || now >= (content.nextPaint || 0) || item.end !== events[n - 1 - offset].text.length) {
          formatReply(content, entry.text);
          content.paintedText = entry.text;
          content.nextPaint = now + (entry.text.length > 15000 ? 240 : 90);
        } else if (!content.deferred) {
          content.deferred = setTimeout(() => {
            content.deferred = undefined;
            if (content.isConnected && busy(s.detail)) queuePaint(s.detail.events[eventIndex(s.detail,n)]);
          }, content.nextPaint - now);
        }
      } else if (node?.nodeType === Node.TEXT_NODE && !node.nextSibling && entry.text.startsWith(node.data)) {
        if (entry.text.length > node.length) node.appendData(entry.text.slice(node.length));
      } else content.textContent = entry.text;
    }
  }
  for (const stale of existing.values()) stale.remove();
  changedEntries.clear();
  if (!finished && progressText !== undefined) {
    progress.hidden = !progressText || !!rows.at(-1)?.tools;
    if (progressText) progress.textContent = progressText;
  }
  progressText = undefined;
  if (finished) {
    progress.hidden = true;
    syncArtifactPreviews($("page"),s,rpc);
    // Swap controls without detaching a focused textarea (including an IME composition).
    s.attachments = currentAttachments();
    const template = document.createElement("template");
    template.innerHTML = chatControls(s);
    const current = $("chat-controls");
    current.querySelector(".chat-recovery")?.remove();
    const recovery = template.content.querySelector(".chat-recovery");
    if (recovery) current.prepend(recovery);
    for (const selector of [".actions", ".composer-bar"]) {
      $("chat-controls").querySelector(selector)?.replaceWith(template.content.querySelector(selector));
    }
    paintQueue(template);
    controls.bind();
    syncReview(s, reviewDraft);
    syncWorkbench(s, wbActions());
    updateSubmit();
  }
  updateProgress();
  if (stick) log.scrollTop = log.scrollHeight;
  updateJump(log);
}
function refreshApprovals() {
  updateProgress();
  scheduleLog();
  const panel = $("approvals");
  if (!panel) return;
  const log = document.querySelector("#page .chat-log");
  const stick = log && atBottom(log);
  panel.innerHTML = approvals(s);
  teamUI.syncApprovals();
  if (stick) log.scrollTop = log.scrollHeight;
}
function requestSync(force = false) {
  if (force && active) urgent = true;
  if (mobile && !mobile.connection) return;
  if ((!force && urgent) || !active || (!force && document.hidden)) return;
  urgent = true;
  if (!syncing && !opening) schedule(0);
}
function previewNode(packet) {
  const action = applyPreview(s.detail, packet);
  if (action === "sync") requestSync();
  if (action !== "paint") return;
  streamVersion++;
  if (!paintFrame)
    paintFrame = requestAnimationFrame(() => {
      paintFrame = 0;
      for (const box of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll("[data-preview]"))) {
        const node = s.detail.nodes.find((n) => n.id === box.dataset.preview);
        if (!node?.preview || box.dataset.paintedPreview === node.preview) continue;
        const pinned = atBottom(box);
        if (box.firstElementChild || /[\x60*#|\[<>]|^\s*(?:-|\d+\.) /m.test(node.preview)) {
          patchMarkdown(box, node.preview);
        } else {
          box.textContent = node.preview;
        }
        box.dataset.paintedPreview = node.preview;
        if (pinned) box.scrollTop = box.scrollHeight;
      }
    });
}
async function openPending() {
  const id=await rpc("host.pending").catch(()=>"");
  if(id&&s.id!==id) await openRecord(id).catch(e=>notify(e.message));
}
function receive(packet) {
  if(desktop&&packet?.openPending) return void openPending();
  if (active && document.hidden) continuity?.watch.event(packet);
  if (mobile && active && packet?.done && typeof packet.reviewPending === "boolean")
    syncReviewAlerts(null, packet);
  if (!packet || !active || document.hidden) return;
  if (packet.permissionsChanged || packet.done) return requestSync();
  if (s.page === "plan" && packet.node_id) return previewNode(packet);
  if (s.page !== "session" || packet.id !== s.id) {
    if (packet.entry && !s.rows.some(item => currentId(item) === packet.id && busy(item))) requestSync();
    return;
  }
  if (packet.node_id === "team") {
    if (packet.step_id && s.detail?.team?.orchestration === "dag") {
      streamVersion++;
      if (packet.revision > s.detail.revision) requestSync();
      teamUI.preview(packet);
      return;
    }
    const brief = document.querySelector(".team-card .tm-summary");
    if (brief && packet.revision === s.detail.revision && s.detail.team?.phase === "implementing") {
      const preview = packet.preview || "";
      brief.textContent = preview.length > 125 ? "…" + preview.slice(-125) : preview;
    }
    return;
  }
  const action = applyEntry(s.detail, packet);
  if (action !== "ignore" && s.detail) delete s.detail.stream_cursor;
  if (action === "sync") requestSync();
  if (action === "paint") {
    streamVersion++;
    queuePaint(packet.entry);
  }
}
function loadPlan() {
  if (s.page !== "plan") return (s.plan = null);
  const w = s.detail;
  let state = planDrafts.get(w.id);
  if (state && state.revision !== w.revision) {
    if (state.dirty) notify("工作流版本已改变，已加载最新计划。");
    planDrafts.delete(w.id);
    state = null;
  }
  if (!state) {
    const selected =
      s.plan?.id === w.id && w.nodes.some((n) => n.id === s.plan.selected) ? s.plan.selected : w.nodes[0]?.id;
    const nodes = w.actions.includes("edit") ? editable(w.nodes) : w.nodes;
    state = { id: w.id, revision: w.revision, nodes, selected, dirty: false,
      parallelism:w.parallelism ?? (s.plan?.id === w.id ? s.plan.parallelism : undefined) ?? 3 };
  }
  s.plan = state;
}
const canEdit = () => s.plan && s.detail.actions.includes("edit") && !s.savingPlan;
function changedPlan(redraw = true) {
  s.plan.dirty = true;
  planDrafts.set(s.id, s.plan);
  if (redraw) {
    render();
    document
      .querySelector('.step[aria-pressed="true"]')
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  } else {
    /** @type {HTMLElement} */ (document.querySelector(".edit-actions")).hidden = false;
    /** @type {HTMLButtonElement} */ (document.querySelector('[data-cmd="confirm"]')).disabled = true;
  }
}
function openAttempts(host) {
  return new Map([...host.querySelectorAll(".node-history[open]")].map((el) => [
    el.dataset.attempt, new Set([...el.querySelectorAll(".tool-entry[open]")].map((t) => t.dataset.seq)),
  ]));
}
function restoreAttempts(host, expanded) {
  if (!expanded) return;
  for (const el of host.querySelectorAll(".node-history")) {
    const previous = expanded.get(el.dataset.attempt);
    if (!previous) continue;
    el.open = true;
    for (const tool of el.querySelectorAll(".tool-entry")) tool.open = previous.has(tool.dataset.seq);
  }
}
function render(reset = false) {
  // During Chinese/Japanese IME composition, replacing a focused textarea
  // cancels the uncommitted phrase when a background agent scan completes.
  if (!reset && composingPrompt?.isConnected && composingPrompt === $("prompt")) {
    redrawAfterComposition = true;
    updateSubmit();
    return;
  }
  composingPrompt = undefined;
  redrawAfterComposition = false;
  mountDraft();
  // A rewind or a change of project/recipient can invalidate the visible prompt.
  if (promptHistory.active && (collaborating(s.detail) || !promptHistory.showing(s.detail,s.draft))) {
    promptHistory.reset();
    s.draft = drafts.get(draftKey()) || "";
  }
  scheduleLog();
  cancelPaint();
  refreshRail();
  const page = $("page");
  const attempts = !reset && openAttempts(page);
  const graph = !reset && chartState(page);
  const log = page.querySelector(".chat-log");
  const bottom = !log || atBottom(log);
  const logOffset = log?.scrollTop;
  const expanded = !reset && log ? [...log.querySelectorAll(".tool-entry[open], .step-summary[open]")].map((t) => t.dataset.seq) : [];
  const collapsedReports = !reset && log ? [...log.querySelectorAll(".tm-full-report:not([open])")].map((t) => t.dataset.seq) : [];
  const groups = !reset && log ? [...log.querySelectorAll(".tool-group[open]")].map((g) => g.dataset.group) : [];
  const offset = reset ? 0 : page.scrollTop;
  const focus = /** @type {HTMLTextAreaElement | HTMLInputElement | null} */ (document.activeElement);
  const saved = !reset && focus?.id === "prompt" ? [focus.selectionStart, focus.selectionEnd] : null;
  const queueCaret = !reset && focus?.classList?.contains("queue-edit") ? [focus.selectionStart, focus.selectionEnd] : null;
  page.className = s.page;
  s.attachments = currentAttachments();
  s.contextChips = currentContextChips();
  page.innerHTML =
    s.page === "new"
      ? start(s)
      : s.page === "session"
        ? thread(s, teamCard(s.detail.team, "", s.teamAuto, s.teamRetryReviewer, s.teamReviewRoutes, s.teamSteer, s.accountProfiles, s.detail.node_accounts))
        : s.page === "plan"
          ? workflow(s)
          : collection(s);
  restoreAttempts(page, attempts);
  updateProgress();
  page.scrollTop = offset;
  mountDiagram($("graph"),graph);
  syncSurfaces(s);
  writePrompt();
  void reconcileSend();
  if (saved && $("prompt")) {
    $("prompt").focus({ preventScroll: true });
    $("prompt").setSelectionRange(...saved);
  }
  if (queueCaret) focusQueueEdit(queueCaret);
  else dropStaleQueueEdit();
  const next = page.querySelector(".chat-log");
  if (next) {
    for (const id of groups) {
      const group = next.querySelector(`.tool-group[data-group="${id}"]`);
      if (group) group.open = true;
    }
    for (const seq of expanded) {
      const row = next.querySelector(`:is(.tool-entry, .step-summary)[data-seq="${seq}"]`);
      if (row) row.open = true;
    }
    for (const seq of collapsedReports) {
      const row = next.querySelector(`.tm-full-report[data-seq="${seq}"]`);
      if (row) row.open = false;
    }
    next.scrollTop = reset || bottom ? next.scrollHeight : logOffset;
    next.addEventListener("scroll", () => updateJump(next), { passive: true });
    updateJump(next);
  }
  for (const box of /** @type {NodeListOf<HTMLElement>} */ (page.querySelectorAll("[data-preview]"))) {
    const node = s.detail?.nodes?.find((n) => n.id === box.dataset.preview);
    if (node?.preview && /[\x60*#|\[<>]|^\s*(?:-|\d+\.) /m.test(node.preview)) {
      patchMarkdown(box, node.preview);
      box.dataset.paintedPreview = node.preview;
    }
    box.scrollTop = box.scrollHeight;
  }
  controls.bind();
  syncReview(s, reviewDraft);
  syncWorkbench(s, wbActions());
  teamUI.sync();
  syncArtifactPreviews(page,s,rpc);
}
function change(page, detail = null, mode = "single") {
  promptHistory.reset();
  if (page !== "new" || mode !== "single") s.taskOptions = undefined;
  railMenu.close();
  continuity?.record(detail);
  if (s.detail?.session_id && s.rows.some((row) => row.session_id === s.id)) {
    recentSessions.delete(s.id);
    recentSessions.set(s.id, s.detail);
    if (recentSessions.size > 5) recentSessions.delete(recentSessions.keys().next().value);
  }
  closePreview();
  generation++;
  opening = 0;
  s.page = page;
  adjustKeyboard();
  const previousId = s.id;
  s.detail = detail;
  s.id = detail ? currentId(detail) : "";
  if (s.id !== previousId) s.queueUI = { open: false, edit: null };
  loadPlan();
  s.mode = mode;
  s.draft = drafts.get(draftKey()) || "";
  document.body.classList.remove("drawer");
  if (modal.open) modal.close();
  setPage(
    android && page === "new" && mode === "team" ? "team" : android && page === "new" ? "sessions" : "chat"
  );
  render(true);
  schedule(50);
}
function loadBoard(board) {
  if (typeof board.version === "string" && board.version) s.version = board.version;
  s.build = board.build;
  s.branchTask = board.branch_task === true;
  s.worktreeEnvironment = board.worktree_environment === true;
  s.tournamentVisual = board.tournament_visual === true;
  s.accountProfiles = board.account_profiles === true;
  s.sessionChanges = board.session_changes === true;
  s.temporaryProfile = board.temporary_profile === true;
  s.agentSlots = board.agent_slots;
  s.capabilityLabels = [
    [board.chat_queue, "消息队列"], [board.send_receipts, "发送回执"], [board.session_rewind, "文件回退"],
    [board.chat_recovery, "故障续作"], [board.first_turn_rewind, "首轮撤销"], [board.branch_task, "独立分支任务"],
    [board.team_dag, "多 Agent"], [board.tournament_dedup, "竞速去重"], [board.workbench_supported, "工作台"],
  ].filter(([enabled]) => enabled === true).map(([,label]) => label);
  s.artifactThumbnails = board.artifact_thumbnails === true;
  s.deliverySupported = board.delivery_supported === true;
  s.workbenchSupported = board.workbench_supported === true;
  if (Array.isArray(board.playbooks)) s.playbooks = board.playbooks;
  s.edition = board.edition || (board.team_dag === true ? "full" : "community");
  s.ciReworkSupported = board.ci_rework_supported === true;
  s.teamSupported = board.team_dag === true;
  s.teamAuto = s.teamSupported && board.team_auto === true;
  s.teamReview = s.teamAuto && board.team_review === true;
  s.teamSteer = board.team_steer === true;
  s.chatQueue = board.chat_queue === true;
  s.sendReceipts = board.send_receipts === true;
  s.teamParallel = board.team_parallel === true;
  s.teamLimits = board.team_limits === true;
  s.teamControls = board.team_controls === true;
  if (board.agent_defaults) s.agentDefaults = board.agent_defaults;
  s.workbenchChecks = !!board.workbench_checks;
  s.testWorkspaces = Array.isArray(board.team_test_workspaces) ? board.team_test_workspaces : [];
  s.teamPreview = board.team_preview === true;
  s.teamRetryReviewer = board.team_retry_reviewer === true;
  s.teamReviewRoutes = board.team_review_routes === true;
  s.teamAccess = board.team_access === true;
  if (typeof board.attachments_max_bytes === "number" && board.attachments_max_bytes > 0)
    s.attachmentsMaxBytes = board.attachments_max_bytes;
  syncReviewAlerts(board.sessions);
  continuity?.onBoard(board);
  menus.observe(board.agents, board.catalog_versions);
  const present = new Set(board.sessions.map((item) => item.session_id));
  for (const previous of s.rows)
    if (previous.session_id && !present.has(previous.session_id)) forgetSession(previous.session_id);
  const ready = board.agents.filter((a) => a.available);
  const verified = ready.filter((a) => a.status === "signed_in");
  const installed = [...verified, ...ready.filter((a) => !verified.includes(a))].map((a) => a.id);
  if (!installed.includes(s.agent)) s.agent = installed[0] || "";
  const preferred = prefs().profile;
  if (!s.models.new && preferred && installed.includes(preferred.provider))
    s.models.new = { provider:preferred.provider, model:preferred.model };
  s.agents = board.agents;
  syncExtensionAgents(board.agents);
  s.workspaces = board.workspaces || [];
  s.permissions = board.permissions || [];
  s.scanning = board.scanning;
  const pendingOwners = new Set(s.permissions.map((p) => p.owner_id));
  s.rows = [...board.sessions, ...board.workflows]
    .map((item) => (pendingOwners.has(currentId(item)) ? { ...item, approval: true } : item))
    .sort((a, b) => Number(!!b.approval) - Number(!!a.approval) || b.updated_at.localeCompare(a.updated_at));
  if (localStorage.getItem("ade.quickMode") === null && !board.scanning) {
    const firstTime = !s.rows.length;
    s.quickMode = firstTime;
    try { localStorage.setItem("ade.quickMode", firstTime ? "1" : "0"); } catch { /* ignore */ }
  }
}
function schedule(delay) {
  clearTimeout(timer);
  // MobileClient owns the socket retry loop. Do not poll a dead socket.
  if (mobile && !mobile.connection) return;
  const polling = s.rows.some((item) => busy(item) && (!live || item.id));
  // The Android stream delivers live task events. Use a slower idle refresh
  // for out-of-band changes while the socket is healthy.
  const idle = s.offline ? 2500 : (android || mobile) && live ? 20000 : 5000;
  if (active) timer = setTimeout(sync, urgent ? 0 : (delay ?? (s.scanning ? 700 : polling ? 1000 : idle)));
}
function markOffline() {
  if (s.offline || !active) return;
  s.offline = true;
  refreshRail();
  refreshApprovals();
  updateSubmit();
  controls.bind();
  syncReview(s, reviewDraft);
  syncWorkbench(s, wbActions());
  teamUI.sync();
  if ($("results")) $("results").innerHTML = list(s, $("filter").value);
}
async function sync() {
  if (mobile && !mobile.connection) return;
  if (!active || document.hidden || (android && !s.offline && s.sendReceipts && s.page === "new" && s.mode === "single" && !urgent)) return;
  if (opening) return;
  if (syncing && syncing === generation) {
    urgent = true;
    return;
  }
  urgent = false;
  const ticket = ++generation;
  syncing = ticket;
  const version = streamVersion;
  try {
    const [board, result] = await Promise.all([
      rpc("overview"),
      s.id ? rpc(runningId() + ".get", s.page === "session" ?
        sessionQuery(s.id,s.detail,s.offline) : {id:s.id}).catch((failure) => ({ failure })) : null,
    ]);
    if (ticket !== generation || (mobile && !mobile.connection)) return;
    // An authorized peer may have deleted the open session between polls.
    // Reconcile with a successful overview before treating a failed get as a disconnect.
    if (s.page === "session" && !board.sessions.some((item) => item.session_id === s.id)) {
      const id = s.id;
      s.offline = false;
      loadBoard(board);
      forgetSession(id);
      change("new");
      if (deleting !== id) notify("这段会话已在其他设备上删除。");
      return;
    }
    if (result?.failure) throw result.failure;
    const approvalsForPage = (items = []) => JSON.stringify(items.filter((p) => p.owner_id === s.id));
    const reconnecting = s.offline;
    const permissionsChanged =
      s.offline || approvalsForPage(board.permissions) !== approvalsForPage(s.permissions);
    const boardKey = JSON.stringify(board);
    const changed = s.offline || boardKey !== lastBoard;
    const newAgents =
      s.scanning !== board.scanning || JSON.stringify(board.agents) !== JSON.stringify(s.agents);
    const wasMissing = workspaceSelection(s).missing;
    lastBoard = boardKey;
    s.offline = false;
    const previousRows = s.rows;
    loadBoard(board);
    mobile?.workspaceReady?.();
    void reconcileSend(reconnecting);
    if (s.sendReceipts && !sending && (reconnecting || Date.now() - lastDecisionCheck > 10000)) {
      lastDecisionCheck = Date.now();
      void decisions.reconcile(board.sessions,(id,accepted) => {
        if (!active) return;
        const task = s.rows.find(t=>t.session_id===id)?.title || "原任务";
        notify("「" + task.slice(0,28) + "」" + (accepted ? "主机已收到上次操作。" : "上次操作未找到回执，请核对任务状态。"));
      });
    }
    if (!reconnecting) notifyStatus(previousRows, s.rows, notify);
    if (reconnecting) { controls.invalidate(); controls.bind(); teamUI.sync(); }
    const accessChanged = wasMissing !== workspaceSelection(s).missing;
    if (newAgents && modal.open && $("usage-panel")) agentDialog();
    if ((newAgents || reconnecting || accessChanged) && modal.open) {
      $("agent-sheet")?.dispatchEvent(new CustomEvent("agent-sync", {detail:{reconnecting,accessChanged}}));
      $("model-list")?.dispatchEvent(new Event("models-sync"));
    }
    const prev = s.detail;
    const next = result?.session ? reconcileSession(prev,result.session) : result?.workflow;
    if (result?.session && (!prev || next.revision >= prev.revision)) continuity?.record(next);
    if (result?.unchanged && (accessChanged || newAgents)) {
      render();
      return;
    }
    if (result?.session && prev && next.revision >= prev.revision) {
      const scopeChanged = prev.workspace_id !== next.workspace_id;
      // Keep the textarea and keyboard mounted as native tools report progress.
      if (collaborating(prev) && collaborating(next) && !scopeChanged && !accessChanged &&
          prev.turns === next.turns && busy(prev) === busy(next) && prev.revision !== next.revision) {
        const card = document.querySelector(".chat-log .team-card");
        if (card) {
          const log = card.closest(".chat-log"), bottom = atBottom(log);
          const streamScroll = new Map(
            [...card.querySelectorAll("[data-live-step]")].map((el) => [
              /** @type {HTMLElement} */ (el).dataset.liveStep,
              { top: el.scrollTop, bottom: el.scrollHeight - el.scrollTop - el.clientHeight < 32 },
            ])
          );
          s.detail = next;
          card.outerHTML = teamCard(next.team, "", s.teamAuto, s.teamRetryReviewer, s.teamReviewRoutes, s.teamSteer, s.accountProfiles, next.node_accounts);
          syncWorkbench(s, wbActions());
          teamUI.sync();
          for (const el of document.querySelectorAll(".chat-log .team-card [data-live-step]")) {
            const saved = streamScroll.get(/** @type {HTMLElement} */ (el).dataset.liveStep);
            if (saved) el.scrollTop = saved.bottom ? el.scrollHeight : saved.top;
          }
          syncArtifactPreviews($("page"),s,rpc);
          refreshRail();
          refreshApprovals();
          updateSubmit();
          scheduleLog();
          if (bottom) log.scrollTop = log.scrollHeight;
          return;
        }
      }
      const finishing =
        !prev.team && !next.team && busy(prev) && !busy(next) && !next.archived && next.turns === prev.turns && !scopeChanged &&
        (prev.event_offset || 0) === (next.event_offset || 0);
      if (finishing) {
        if (paintFrame) cancelAnimationFrame(paintFrame);
        for (const e of next.events.slice(prev.events.length)) changedEntries.add(e.sequence);
        for (let index = next.events.length - 1; index >= 0; index--) {
          const entry = next.events[index];
          if (entry.kind === "user") break;
          if (entry.kind === "assistant" || entry.review || entry.chrome_report || entry.lifecycle || isStep(entry) || isSteer(entry)) changedEntries.add(entry.sequence);
        }
        // A completed reply may include a final correction or fenced code.
        const last = next.events.findLast((e) => ["assistant", "error", "user"].includes(e.kind) || e.review);
        if (last && last.kind !== "user") changedEntries.add(last.sequence);
        const reply = next.events.findLast((e) => e.kind === "assistant" || e.kind === "user");
        if (prev.status === "running" && reply?.kind === "assistant") changedEntries.add(reply.sequence);
        s.detail = next;
        paintMessages(true);
        syncFirstRewind(next,$("messages"));
        scheduleLog();
        if (!changed) refreshRail();
      } else if (next.revision !== prev.revision || next.status !== prev.status || accessChanged ||
          next.team?.winnerTest?.status !== prev.team?.winnerTest?.status) {
        s.detail = next;
        render();
        if (scopeChanged && !sending)
          notify(next.workspace_id ? "会话已切换至项目「" + next.project + "」" : "会话已切换为仅对话");
        return;
      } else if (busy(next)) {
        if (next.team) {
          prev.team = next.team;
          if (version === streamVersion) prev.stream_cursor = next.stream_cursor;
          teamUI.sync();
        } else {
          if (prev.live_steer !== next.live_steer) {
            prev.live_steer = next.live_steer;
            const bar = document.querySelector("#chat-controls .composer-bar");
            if (bar) {
              const template = document.createElement("template");
              template.innerHTML = chatControls(s);
              const fresh = template.content.querySelector(".composer-bar");
              if (fresh) bar.replaceWith(fresh);
              controls.bind();
              updateSubmit();
            }
          }
          if (version === streamVersion && prev.native_bound !== next.native_bound) {
            prev.native_bound = next.native_bound;
            scheduleLog();
          }
          // If a newer push arrived in flight, recover only missing entries to avoid rolling back its text.
          const start = version === streamVersion ? 0 : prev.events.length;
          let synced = version === streamVersion;
          for (let i = start; i < next.events.length; i++) {
            const entry = next.events[i];
            const action = applyEntry(prev, { id: s.id, revision: next.revision, entry });
            if (action === "paint") queuePaint(entry);
            if (action === "sync") synced = false;
          }
          if (synced) prev.stream_cursor = next.stream_cursor;
        }
      }
    } else if (result?.workflow && next.revision !== prev?.revision) {
      s.detail = next;
      loadPlan();
      render();
      return;
    } else if (result?.workflow) {
      for (const node of next.nodes) {
        const existing = prev?.nodes.find((n) => n.id === node.id);
        if (existing && JSON.stringify(existing.attempts) !== JSON.stringify(node.attempts)) {
          existing.attempts = node.attempts;
          const panel = [.../** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll("[data-attempts]"))].find((el) => el.dataset.attempts === node.id);
          if (panel) {
            const expanded = openAttempts(panel);
            panel.innerHTML = nodeHistory(node);
            restoreAttempts(panel, expanded);
          }
        }
        if (version === streamVersion && node.status === "running" && node.preview)
          previewNode({ id: next.id, revision: next.revision, node_id: node.id, preview: node.preview });
      }
    } else if ((newAgents || accessChanged) && s.page === "new") {
      render();
      return;
    }
    if (permissionsChanged) refreshApprovals();
    if (changed) {
      refreshRail();
      updateSubmit();
      if ($("results")) $("results").innerHTML = list(s, $("filter").value);
    }
  } catch (e) {
    if (ticket === generation && !s.offline) {
      markOffline();
      if (!mobile || mobile.connection) notify(e.message);
    }
  } finally {
    if (syncing === ticket) syncing = 0;
    if (ticket === generation) {
      syncReview(s);
      schedule();
    }
  }
}
async function loadEarlier(button) {
  const current = s.detail, id = s.id, log = document.querySelector(".chat-log");
  if (!current?.event_offset || !log || button.disabled) return;
  const before = current.event_offset + 1;
  button.disabled = true;
  button.textContent = "正在读取历史…";
  try {
    const result = await rpc("session.get",{...sessionQuery(id),before_sequence:before});
    if (s.detail !== current || !log.isConnected || current.event_offset + 1 !== before) return;
    const page = earlierEvents(current,result.session);
    const html = conversationRows(page.events).map(row=>conversationMarkup(current,row)).join("");
    const more = $("messages").querySelector("[data-do=earlier]");
    const anchor = more.nextElementSibling;
    const top = anchor.getBoundingClientRect().top;
    current.events = page.events.concat(current.events);
    current.event_offset = page.event_offset || 0;
    more.insertAdjacentHTML("afterend",html);
    syncArtifactPreviews($("page"),s,rpc);
    if (!current.event_offset) more.remove();
    log.scrollTop += anchor.getBoundingClientRect().top - top;
    refreshLog();
    updateJump(log);
    return true;
  } finally {
    button.disabled = false;
    button.textContent = "加载更早记录";
  }
}
const haptic = () => { if (android) window.AdePhone?.haptic?.(); };
const sendRemote = createRemoteSender({rpc, scope:receiptScope, locks:window.navigator.locks});
const opsCtx = () => ({ s, rpc, sendRemote, dialog, modal, $, esc, notify, change, schedule, workspaceSelection });
async function openRecord(id) {
  if (s.offline && !desktop) {
    if (s.id === id) {
      document.body.classList.remove("drawer");
      return;
    }
    const cached = recentSessions.get(id);
    if (cached) return change("session", cached);
    return notify("这条记录尚未加载，请等连接恢复后打开。");
  }
  const session = id.startsWith("ade_");
  const unread = session && s.rows.find(row => row.session_id === id && row.unread);
  if (unread) void rpc("session.command", { id, revision:unread.revision, action:"organize", unread:false,
    tail_turns:1, request_id:crypto.randomUUID() }).then(requestSync, () => requestSync());
  if (session && id === s.id && !opening) {
    document.body.classList.remove("drawer");
    requestSync();
    return;
  }
  const cached = session && recentSessions.get(id);
  if (cached && reusableSession(cached, s.rows.find(row => row.session_id === id), desktop))
    return change("session",sessionWindow(cached));
  const ticket = ++generation;
  opening = ticket;
  try {
    const data = await rpc(session ? "session.get" : "workflow.get", session ? sessionQuery(id) : {id});
    if (ticket === generation) change(session ? "session" : "plan", session ? sessionWindow(data.session) : data.workflow);
  } finally {
    if (opening === ticket) opening = 0;
    if (ticket === generation) schedule();
  }
}
function promptChoice(title, message, callback, label = "确认", destructive = false) {
  dialog(
    title,
    `<p>${esc(message)}</p><div class="actions">${btn("close", "取消", "", "soft")}${btn("accept", label, "", destructive ? "primary destructive" : "primary")}</div>`
  );
  /** @type {HTMLElement} */ (modal.querySelector('[data-do="accept"]')).onclick = () => {
    modal.close();
    callback();
  };
}
let deleting;
async function configureNodeAccounts() {
  const current=s.detail, team=current?.team, scope=receiptScope();
  if (!s.accountProfiles || s.offline || !team || team.fullAccess) return;
  const valid=()=>scope===receiptScope() && s.id===current.session_id && current.revision===s.detail?.revision;
  const {accounts}=await rpc("account.list");
  if (!valid()) return notify("分工已更新，请重新打开。");
  const rows=team.steps.filter(n=>n.round===team.round && n.kind!=="plan" &&
    ["codex","claude","gemini","antigravity"].includes(n.provider) && ["pending","failed","interrupted"].includes(n.status));
  const selected=n=>current.node_accounts?.find(a=>a.node_id===n.id)?.account_id || "";
  dialog("分配节点账号",
    '<p class="note">仅授权本轮所选节点。独立账号使用已授权的项目和临时工作副本，不继承默认账号的登录状态或 MCP。额度不足时，其他可执行节点继续。</p>'+
    rows.map((node,index)=>{
      const eligible=accounts.filter(a=>a.enabled && a.provider===node.provider && a.workspace_ids.includes(current.workspace_id));
      const bound=selected(node);
      const opts=eligible.map(a=>'<option value="'+esc(a.id)+'"'+(a.id===bound?' selected':'')+
        (a.status==="needs_sign_in"?' disabled':'')+'>'+esc(a.name+" · "+a.id.slice(0,8)+
          (a.paused_until?" · 限流中":a.status==="needs_sign_in"?" · 请先登录":""))+'</option>').join("");
      const missing=bound && !eligible.some(a=>a.id===bound);
      return '<label class="tm-input">'+esc(node.title+" · "+agents[node.provider])+
        '<select id="account-node-'+index+'"><option value="">使用默认账号</option>'+opts+
        (missing?'<option selected disabled value="'+esc(bound)+'">已撤权，请更换</option>':'')+
        '</select></label>'+(node.accountWait?'<p class="note">'+esc(node.accountWait)+'</p>':'');
    }).join("")+
    '<p class="note">在「Agent 用量 → 独立账号」授权项目。保存后回到分工页确认派发或继续。</p>'+
    '<div class="actions">'+btn("close","取消","","soft")+btn("save-node-accounts","确认本轮分配","","primary")+'</div>');
  const save=/** @type {HTMLButtonElement} */ (modal.querySelector('[data-do="save-node-accounts"]'));
  save.onclick=async()=>{
    if (!valid()) return notify("分工已更新，请重新打开。");
    const assignments=rows.flatMap((n,i)=>{
      const account_id=$("account-node-"+i).value;
      return account_id===selected(n)?[]:[{node_id:n.id,account_id}];
    });
    if (!assignments.length) return modal.close();
    save.disabled=true;
    try {
      if (await submitTeam({action:"assign_accounts",assignments,confirmed:true}) && save.isConnected) modal.close();
    } catch(error) {notify(error.message);}
    finally {save.disabled=false;}
  };
}
function editTaskOptions() {
  if (sending || s.page !== "new" || s.mode !== "single" || s.offline) return;
  const scope = receiptScope(), ws = workspaceSelection(s);
  const branchAllowed = s.branchTask && ws.id && !ws.missing;
  const selected = s.taskOptions?.host === scope && s.taskOptions.workspace === ws.id ? s.taskOptions : null;
  const accounts = [];
  dialog("新任务选项",
    (s.accountProfiles ? '<label class="tm-input">执行账号<select id="task-account" disabled><option value="">正在读取账号…</option></select></label>' +
      '<p class="note">在「Agent 用量 → 独立账号」中添加账号并授权项目。跨 Agent 选择时使用对应默认模型，后续消息沿用同一身份。</p>' : '') +
    (branchAllowed ? '<label for="task-branch">独立 Git 分支</label><input id="task-branch" class="task-branch" maxlength="190" autocapitalize="none" spellcheck="false" placeholder="留空使用当前目录，例如 feature/search" value="' + esc(selected?.branch?.name || "") + '">' +
      '<p class="note">从「' + esc(ws.name) + '」最新提交创建独立工作树，不带入未提交的改动。发送后自动在新目录启动。</p>' +
      (s.worktreeEnvironment ? '<label class="tm-input">独立分支环境<select id="task-environment"><option value="">仅创建工作树</option><option value="start">确认后启动服务</option><option value="install">确认后准备依赖并启动服务</option></select></label><p class="note">按工作树的 ade.json 或 dev / start 脚本运行。服务就绪后派发任务，本轮结束自动停止。</p>' : '')
      : '<p class="note">创建独立分支需要选择 Git 根目录，并在桌面端或已开放终端权限的无头服务上操作。</p>') +
    (branchAllowed && s.accountProfiles ? '<label class="remember-grant" id="task-account-branch-label" hidden><input type="checkbox" id="task-account-branch">授权所选账号在本次新建工作树中运行。撤销原项目授权后立即失效。</label>' : '') +
    (s.temporaryProfile ? '<label class="remember-grant"><input type="checkbox" id="task-temporary" ' + (selected?.temporary ? 'checked' : '') +
      '>使用临时 Agent 配置</label><p class="note">每轮使用独立的个人目录，结束后清理。部分 Agent 需要重新认证。它不限制项目文件访问，也不替代系统沙箱。</p>' : '') +
    '<div class="actions">' + btn("close","取消","","soft") + btn("save-task-options","应用到本次任务","","primary") + '</div>');
  const save = /** @type {HTMLButtonElement} */ (modal.querySelector('[data-do="save-task-options"]'));
  const environmentSelect = $("task-environment");
  if (environmentSelect) environmentSelect.value = selected?.branch?.environment || "";
  const accountSelect = $("task-account");
  const branchGrant=/** @type {HTMLInputElement} */ ($("task-account-branch"));
  function showGrant(reset=true) {
    if (!branchGrant) return;
    $("task-account-branch-label").hidden=!(accountSelect?.value && $("task-branch")?.value.trim());
    branchGrant.checked=!reset && !!selected?.branch?.authorize_account;
  }
  $("task-branch")?.addEventListener("input",()=>showGrant());
  accountSelect?.addEventListener("change",()=>showGrant());
  if (accountSelect) {
    save.disabled = true;
    void rpc("account.list").then(result=>{
      if (scope!==receiptScope() || !save.isConnected) return;
      accounts.push(...result.accounts.filter(a=>a.enabled && (ws.id ? a.workspace_ids.includes(ws.id) : a.allow_chat)));
      accountSelect.innerHTML='<option value="">使用默认账号</option>'+accounts.map(a=>
        '<option value="'+esc(a.id)+'">'+esc(agents[a.provider]+" · "+a.name+
          (a.paused_until?" · 限流中":a.status==="needs_sign_in"?" · 需要登录":""))+'</option>').join("");
      if (selected?.account && !accounts.some(a=>a.id===selected.account.id)) {
        accountSelect.add(new Option("原账号不可用，请重新选择","invalid"));
        accountSelect.value="invalid";
      } else accountSelect.value=selected?.account?.id || "";
      accountSelect.disabled=false;
      showGrant(false);
      save.disabled=false;
    }).catch(()=>{ if (accountSelect.isConnected) {
      accountSelect.innerHTML='<option>账号读取失败，请重新打开</option>';
      if (!selected?.account) save.disabled=false;
    }});
  }
  save.onclick = async () => {
    const name = /** @type {HTMLInputElement} */ ($("task-branch"))?.value.trim();
    const account = accounts.find(a=>a.id === accountSelect?.value);
    const temporary = !!/** @type {HTMLInputElement} */ ($("task-temporary"))?.checked;
    save.disabled = true;
    try {
      const environment = environmentSelect?.value;
      if (environment && !name) throw Error("启动环境前请填写独立分支名。");
      if (!accountSelect?.disabled && accountSelect?.value && !account) throw Error("请重新选择账号。");
      if (account && temporary) throw Error("使用独立账号时请关闭临时配置。");
      if (account && name && !branchGrant?.checked) throw Error("请确认将本次新建的工作树授权给所选账号。");
      if (account?.status==="needs_sign_in") throw Error("请先登录并检测此账号。");
      if (name && (!/^[\p{L}\p{N}_][\p{L}\p{N}._\/-]{0,189}$/u.test(name) || /(?:^HEAD$|^refs\/|\.\.|\.lock(?:\/|$)|\/\.|\/\/|[./]$)/i.test(name)))
        throw new Error("请输入有效的新分支名。");
      const status = name ? await rpc("git.request",{workspace_id:ws.id, operation:"status"}) : null;
      if (!modal.open || !save.isConnected || sending || scope !== receiptScope() || ws.id !== workspaceSelection(s).id) return;
      if (name && (!status?.head || !status.revision || status.branches?.includes(name)))
        throw new Error("需要已有提交和未使用的新分支名称。");
      const branch = name ? {name, revision:status.revision, confirmed:true,...(account && {authorize_account:true}),...(environment && {environment})} : undefined;
      if (account && account.provider!==modelTarget(s).provider && !controls.switchModel(account.provider,"")) return;
      s.taskOptions = branch || temporary || account ? {host:scope,workspace:ws.id,branch,temporary,account,head:status?.head?.slice(0,8)} : undefined;
      modal.close();
      render();
    } catch (error) {
      notify(error.message);
    } finally { save.disabled = false; }
  };
}
function forgetSession(id) {
  draftVault?.forget(id);
  draftScopes.delete(id);
  phoneTeamAccess.delete(id);
  controls.reset(id);
  recentSessions.delete(id);
  drafts.delete(id);
  s.teamDraftTargets.delete(id);
  delete s.models[id];
  if (pending?.id === id) pending = null;
}
function confirmDeletion(id) {
  const session = s.id === id ? s.detail : s.rows.find((row) => row.session_id === id);
  if (!session?.session_id || sending || s.offline || deleting) return;
  const isTeam = Boolean(session.team_phase || session.team);
  if (busy(session) && !isTeam) return notify("请先中断正在运行的任务。");
  const { revision, title } = session;
  const runningWarn = isTeam && !["accepted", "cancelled"].includes(session.team_phase || session.team?.phase || "")
    ? "当前未完结的协作任务将立即停止，"
    : "";
  promptChoice(
    "删除会话？",
    `${runningWarn}将永久删除「${title}」在 ADE 中的记录和草稿。项目文件、工作流和原生 Agent 的记录会保留。`,
    async () => {
      if (deleting || sending || s.offline) return;
      deleting = id;
      try {
        const result = await rpc("session.command", {
          id,
          revision,
          action: "delete",
          request_id: crypto.randomUUID(),
        });
        if (!result.deleted || result.id !== id) throw Error("请刷新后检查会话是否已删除。");
        forgetSession(id);
        s.rows = s.rows.filter((row) => row.session_id !== id);
        if (s.id === id) change("new");
        else {
          refreshRail();
          if ($("results")) $("results").innerHTML = list(s, $("filter").value);
        }
        notify("已删除会话");
      } catch (error) {
        notify(error.message);
      } finally {
        deleting = undefined;
        requestSync();
      }
    },
    "永久删除",
    true
  );
}
function confirmWorkflowDeletion(id) {
  const wf = s.id === id ? s.detail : s.rows.find((row) => row.id === id);
  if (!wf?.id || sending || s.offline || deleting) return;
  const { revision, title } = wf;
  const runningWarn = busy(wf) ? "正在执行的工作流节点将立即停止，" : "";
  promptChoice(
    "删除工作流计划？",
    `${runningWarn}将永久删除工作流计划「${title || "未命名工作流"}」及其本地执行记录。项目文件不受影响。`,
    async () => {
      if (deleting || sending || s.offline) return;
      deleting = id;
      try {
        const result = await rpc("workflow.command", {
          id,
          revision,
          action: "delete",
          request_id: crypto.randomUUID(),
        });
        if (!result.deleted || result.id !== id) throw Error("请刷新后检查工作流是否已删除。");
        planDrafts.delete(id);
        delete s.models[id];
        if (pending?.id === id) pending = null;
        s.rows = s.rows.filter((row) => row.id !== id);
        if (s.id === id) change("workflow");
        else {
          refreshRail();
          if ($("results")) $("results").innerHTML = list(s, $("filter").value);
        }
        notify("已删除工作流计划");
      } catch (error) {
        notify(error.message);
      } finally {
        deleting = undefined;
        requestSync();
      }
    },
    "永久删除",
    true
  );
}
let usageTab = "quota",
  usageDays = 7;
function agentDialog() {
  if (!s.accountProfiles && usageTab === "profiles") usageTab="quota";
  dialog("Agent 用量", usagePanel(s, usageDays, usageTab));
  if (usageTab==="profiles") {
    const host=receiptScope();
    const area=$("usage-profiles");
    void accountPanel(area,{rpc,state:s,notify,refresh:agentDialog,valid:()=>host===receiptScope() && modal.open})
      .catch(e=>{if(area.isConnected) area.textContent=e.message});
    return;
  }
  if (usageTab === "local") {
    const report = $("usage-report");
    rpc("usage.summary", { days: usageDays })
      .then((data) => {
        if (report.isConnected) report.innerHTML = usageReport(data);
      })
      .catch(() => {
        report.textContent = "无法读取本地用量，请稍后刷新。";
      });
    return;
  }
  if (s.scanning) return;
  // Each source resolves independently so slower CLIs never block the panel.
  for (const { id, available } of s.agents) {
    const area = $("quota-" + id);
    if (!available || !area) continue;
    rpc("usage.quota", { provider: id, refresh: true })
      .then((result) => {
        if (area.isConnected) area.innerHTML = quotaDetails(result);
      })
      .catch(() => {
        area.innerHTML = quotaDetails({ status: "unavailable" });
      });
  }
}
function paintModelSelection() {
  const composer = document.querySelector(".agent-input");
  if (!composer) return;
  composer.querySelector(".model-btn").outerHTML = modelButton(s);
  $("chat-controls")?.querySelector(".switch-hint")?.remove();
  composer.insertAdjacentHTML("beforebegin", switchHint(s));
  controls.paint();
  updateSubmit();
}
function configureAgent() {
  openAgentSheet({
    s, controls, dialog, notify, mobile,
    chooseModel: back => modelDialog("",back),
    modelChanged: paintModelSelection,
    chooseProject: () => projectDialog(true).catch(error => notify(error.message)),
  });
}
function addSheetBack(/** @type {any} */ back = configureAgent) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "square";
  button.dataset.sheetBack = "";
  button.setAttribute("aria-label","返回智能体设置");
  button.innerHTML = icon("back",19);
  button.onclick = () => back(false);
  modal.querySelector(".row").prepend(button);
  return button;
}
function returnToSheet() {
  const back = /** @type {HTMLElement | null} */ (modal.open && modal.querySelector("[data-sheet-back]"));
  if (!back) return false;
  back.click();
  return true;
}
function modelDialog(nodeId, back = null, role = null) {
  const selected = role?.selected ?? modelTarget(s, nodeId);
  const eligible = id => !!agents[id] && (!role || role.providers.includes(id));
  const session = s.id,
    revision = s.detail?.revision;
  const available = () => s.agents
    .filter((a) => a.available && eligible(a.id))
    .map(({ id }) => ({ provider: id, source: "loading", models: [], ...menus.peek(id) }))
    .sort((a, b) => Number(b.provider === selected.provider) - Number(a.provider === selected.provider));
  let groups = available();
  const providerOptions = () => groups.map(({provider}) =>
    `<button type="button" data-custom-source="${provider}">${agents[provider]}</button>`).join("");
  const current = selected.provider && agents[selected.provider];
  const content = `
    ${current ? `<button type="button" class="model-current" title="定位当前模型">
      ${mark(selected.provider,17)}<span>当前 · ${esc(current)}</span><b>${esc(selected.model || "默认模型")}</b>${icon("drop",14)}</button>` : ""}
    <div class="search-box model-search">${icon("search", 17)}<input id="model-filter" aria-label="搜索模型" placeholder="搜索模型、ID 或来源" autocomplete="off" ${compactComposer() ? "" : "autofocus"}>
      ${small("reload-models", "retry", "刷新模型列表")}</div>
    <div id="model-sources" aria-label="筛选模型来源"></div>
    <div class="model-list" id="model-list"></div>
    <p id="model-source" role="status"></p>
    <details class="custom-model" ${groups.length ? "" : "hidden"}><summary>手动输入模型 ID</summary>
      <div id="custom-provider" role="group" aria-label="自定义模型来源">${providerOptions()}</div>
      <div class="row">
        <input class="field" id="model-id" placeholder="模型 ID" aria-label="模型 ID" maxlength="128" autocomplete="off" spellcheck="false" value="${esc(selected.model)}">
        ${btn("custom-model", "使用", "", "primary")}</div>
    </details>`;
  if (back) {
    // The settings scroll container and its controls stay mounted beneath
    // the picker. Neither the dialog nor its header changes size or focus.
    const sheet = $("agent-sheet"), title = modal.querySelector("h2");
    const previousTitle = title.textContent, done = back;
    const picker = document.createElement("section");
    picker.id = "model-picker";
    picker.innerHTML = content;
    sheet.inert = true;
    modal.dataset.picking = "model";
    title.textContent = "选择模型";
    modal.append(picker);
    back = changed => {
      if (!picker.isConnected || !modal.open) return;
      picker.remove();
      button.remove();
      title.textContent = previousTitle;
      delete modal.dataset.picking;
      sheet.inert = false;
      done(changed);
    };
    const button = addSheetBack(back);
    button.focus({preventScroll:true});
  } else dialog(role ? esc(role.title)+" · 选择模型" : nodeId ? "选择节点模型" : "选择模型",
    content, compactComposer() ? "models" : "");
  const results = $("model-list"),
    filter = $("model-filter"),
    source = $("model-source");
  const reload = modal.querySelector('[data-do="reload-models"]');
  results.dataset.node = nodeId || "";
  const tabs = $("model-sources");
  if (role) results.dataset.teamPicker = "";
  const custom = $("custom-provider");
  let customProvider;
  function setCustom(id) {
    const next = groups.some(g=>g.provider===id) ? id : groups[0]?.provider;
    if ((customProvider || selected.provider) && (customProvider || selected.provider)!==next)
      $("model-id").value="";
    customProvider=next;
    for (const el of custom.children) el.setAttribute("aria-pressed",String(el.dataset.customSource===next));
  }
  setCustom(selected.provider);
  custom.onclick = e => {
    const button=e.target.closest("[data-custom-source]");
    if (button) setCustom(button.dataset.customSource);
  };
  let providerFilter = "";
  const sources = () => [["","全部"],...Object.keys(agents).filter(id => eligible(id) && s.agents.some(a => a.id === id))
    .map(id => [id, id === "claude" ? "Claude" : id === "gemini" ? "Gemini" : agents[id]])]
    .map(([value,title]) => '<button type="button" data-model-source="' + value +
      '" aria-pressed="' + (providerFilter === value) + '">' + title + '</button>').join("");
  tabs.innerHTML = sources();
  tabs.onclick = event => {
    const tab = event.target.closest("[data-model-source]");
    if (!tab) return;
    providerFilter = tab.dataset.modelSource;
    for (const el of tabs.children) el.setAttribute("aria-pressed",String(el === tab));
    if (tabs.scrollWidth > tabs.clientWidth)
      tab.scrollIntoView({block:"nearest",inline:"center"});
    if (providerFilter && groups.some(g => g.provider === providerFilter)) setCustom(providerFilter);
    update(true);
  };
  const apply = (provider, model) => {
    if (!active || session !== s.id || revision !== s.detail?.revision) {
      modal.close();
      return notify("任务状态已变化，请重新选择模型。");
    }
    if (!eligible(provider) || !s.agents.some(a => a.id === provider && a.available))
      return notify("这个 Agent 已不可用，请刷新后重试。");
    if (role) {
      const owner = role.trigger.closest("dialog");
      modal.close();
      if (!owner?.open || !role.trigger.isConnected) return;
      role.apply(provider,model);
      role.trigger.focus({preventScroll:true});
      return;
    }
    if (nodeId) {
      modal.close();
      if (!canEdit()) return;
      const node = s.plan.nodes.find((n) => n.id === nodeId);
      if (!node) return;
      node.agent = provider;
      node.model = model;
      return changedPlan();
    }
    if (back && provider === selected.provider && model === selected.model) return back(false);
    if (s.mode === "team" && !s.id) s.models.new = { provider, model };
    else if (!controls.switchModel(provider, model)) return;
    if (back) { paintModelSelection(); return back(true); }
    modal.close();
    render();
    if (desktop) $("prompt")?.focus();
  };
  const update = (reset = false) => {
    const pos = reset ? 0 : results.scrollTop;
    const rows = !role && !nodeId && s.mode !== "team" && !filter.value.trim() ? modelFamilies(groups, selected) : groups;
    const visible = rows.filter(row => !providerFilter || row.provider === providerFilter);
    const unavailable = s.agents.filter(a => !a.available && eligible(a.id) && (!providerFilter || providerFilter === a.id) &&
      (agents[a.id] || a.name || a.id).toLowerCase().includes(filter.value.trim().toLowerCase()));
    const empty = unavailable.map(a => '<p class="model-issue">' + mark(a.id,16) + esc(agents[a.id] || a.name || a.id) +
      ' · ' + esc(providerLabel(a)) + '</p>').join("");
    results.innerHTML = (visible.length ? modelChoices(visible, selected, filter.value) : "") + empty;
    results.scrollTop = pos;
    const loading = visible.filter(g => g.loading).length;
    const count = visible.reduce((sum,g) => sum+g.models.length,0);
    source.textContent = s.scanning ? "正在检测电脑上的 Agent…" :
      loading ? "正在读取 " + visible.filter(g => g.loading).map(g => agents[g.provider]).join("、") + "…" :
      !visible.length ? "请在电脑的「设置 → Providers」检查安装和登录状态，再重新检测。" :
      visible.some(g => g.stale) ? "部分清单未更新，请查看来源提示或点击刷新。" :
      filter.value.trim() ? "找到 " + results.querySelectorAll(".model-choice").length + " 个选项" :
      "已加载 " + count + " 个模型";
    /** @type {HTMLButtonElement} */ (reload).disabled = !!loading || s.scanning;
  };
  function load(refresh, preserve = false) {
    if (refresh && (!groups.length || s.agents.some(a => !a.available && a.id === providerFilter))) {
      requestSync();
      return notify("正在同步电脑上的 Agent。若刚登录，请在桌面重新检测。");
    }
    const requested = groups.filter(group => !providerFilter || group.provider === providerFilter);
    for (const group of requested) group.loading = refresh || !menus.peek(group.provider);
    update(!refresh && !preserve);
    for (const group of requested.filter((group) => group.loading)) {
      menus.get(group.provider, refresh).then((value) => {
        Object.assign(group, value, { loading: false, stale: !!value.stale, hint:value.hint });
        if (results.isConnected && groups.includes(group) && modal.open) update();
      });
    }
  }
  results.onclick = (e) => {
    const option = e.target.closest('[data-do="pick-model"]');
    if (option) apply(option.dataset.provider, option.dataset.value);
  };
  const locate = /** @type {HTMLElement | null} */ (modal.querySelector(".model-current"));
  if (locate) locate.onclick = () => {
    filter.value="";
    /** @type {HTMLElement | null} */ (tabs.querySelector('[data-model-source="'+selected.provider+'"]'))?.click();
    results.querySelector('[aria-pressed="true"]')?.scrollIntoView({block:"center"});
  };
  results.onkeydown = e => {
    if (!["ArrowDown","ArrowUp","Home","End"].includes(e.key)) return;
    const list = [...results.querySelectorAll(".model-choice")];
    const i = list.indexOf(e.target);
    if (i<0) return;
    e.preventDefault();
    const next = e.key==="Home" ? 0 : e.key==="End" ? list.length-1 : i+(e.key==="ArrowDown"?1:-1);
    if (next<0) filter.focus();
    else list[next]?.focus();
  };
  filter.oninput = () => update(true);
  filter.onkeydown = (e) => {
    if (e.key==="ArrowDown" && !e.isComposing) {
      e.preventDefault();
      return results.querySelector(".model-choice")?.focus();
    }
    if (e.key !== "Enter" || e.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    if (filter.value.trim()) {
      const matches=[...results.querySelectorAll(".model-choice")];
      const exact=matches.filter(row=>row.dataset.value.toLowerCase()===filter.value.trim().toLowerCase());
      if (exact.length===1) exact[0].click();
      else if (matches.length===1) matches[0].click();
      else matches[0]?.focus();
    }
  };
  $("model-id").onkeydown = e => {
    if (e.key!=="Enter" || e.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    /** @type {HTMLElement} */ (modal.querySelector('[data-do="custom-model"]')).click();
  };
  /** @type {HTMLElement} */ (modal.querySelector('[data-do="custom-model"]')).onclick = () => {
    const id = $("model-id").value.trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/+-]*(?:\[1m\])?$/.test(id) || id.includes("..") || id.includes("//"))
      return notify("请输入有效的模型 ID，不能包含空格或命令参数。");
    apply(customProvider, id);
  };
  /** @type {HTMLElement} */ (reload).onclick = () => load(true);
  results.addEventListener("models-sync", () => {
    groups = available();
    if (!s.agents.some(a => a.id === providerFilter)) providerFilter = "";
    custom.innerHTML = providerOptions();
    setCustom(customProvider);
    custom.closest("details").hidden = !groups.length;
    tabs.innerHTML = sources();
    load(false, true);
  });
  load(false);
}
let pickerTarget;
function useWorkspace(ws) {
  if (s.page === "session") {
    const next = ws?.id || null;
    if (next === (s.detail.workspace_id || null)) return modal.close();
    const target = pickerTarget;
    const label = !next ? "切换为仅对话" : s.detail.workspace_id ? "切换项目" : "开启 Agent 模式";
    const effect = next
      ? "Agent 将能读写「" + ws.name + "」中的文件。"
      : "后续消息将只处理文本和附件，不再使用项目工具。";
    promptChoice(
      label + "？",
      effect + "当前会话和草稿会保留。下次发送时会新开原生线程，带入近期对话。",
      () => {
        if (
          !active ||
          s.id !== target.id ||
          s.detail?.revision !== target.revision ||
          !s.detail.actions.includes("workspace")
        )
          return notify("会话已变化，请重新选择。");
        if (sending || s.offline) return notify("暂时无法切换，请稍后重试。");
        void mutate("workspace", next).then(() => {
          if (target.team && next && s.id === target.id && s.detail?.workspace_id === next) void setupTeam();
        });
      },
      label
    );
    return;
  }
  if (s.page !== "new") return;
  if (!s.workspaceId && ws && draftVault && !draftVault.read(ws.id,draftKey())) {
    // An explicit first project choice may attach an unscoped draft. Never
    // transfer it implicitly between two different authorized projects.
    const id = draftKey();
    if (s.draft) {
      draftVault.save(ws.id,id,s.draft);
      draftVault.save("",id,"");
    }
    draftScopes.set(id,ws.id);
  }
  s.workspaceId = ws?.id || "";
  s.project = ws?.name || "";
  controls.reset("");
  modal.close();
  render();
  if (pickerTarget?.team && ws) return setupTeam();
  if (desktop) $("prompt")?.focus();
}
async function projectDialog(fromSheet = false, team = false) {
  if (sending || s.offline || (s.page === "session" && !s.detail.actions.includes("workspace"))) return;
  const target = { id: s.id, revision: s.detail?.revision, team };
  pickerTarget = target;
  const items = desktop ? await rpc("workspace.list") : s.workspaces;
  if (!active || s.id !== target.id || pickerTarget !== target || !["new", "session"].includes(s.page))
    return;
  if (desktop) s.workspaces = items;
  const dag = s.page === "new" && s.mode === "team";
  dialog(team ? "选择协作项目" : dag ? "工作流项目" : "会话模式", workspacePicker(items, workspaceSelection(s).id, dag), fromSheet ? "project" : "");
  if (fromSheet) addSheetBack();
}
  const phoneDialog = (command = "status", id) => openPhoneDialog({ desktop, rpc, dialog, modal, $, notify }, command, id);
let teamPending;
const phoneTeamAccess = new Set();
function confirmPhoneTeam(scope) {
  return new Promise(resolve => {
    promptChoice("允许协作继承 Full access？",
      "「" + scope.name + "」中支持完全访问的实施任务（包括重做和改派）可运行命令、联网和修改项目外文件。此授权限本次协作。",
      () => resolve(true), "允许本次协作", true);
    modal.addEventListener("close", () => resolve(false), {once:true});
  });
}
async function submitTeam({ action, ...params }, draftToken = "") {
  if (sending || s.offline) return false;
  const creating = !s.id, starting = action === "start", draftWorkspace = workspaceSelection(s).id;
  const original = s.draft, key = draftKey(), previous = s.id, revision = s.detail?.revision;
  if (creating && !starting) return false;
  if (starting && isUploadingAttachments(key)) {
    notify("附件正在上传，请稍候再启动协作。");
    return false;
  }
  const atts = starting ? readyAttachments(key) : [];
  const attachmentIds = atts.map((a) => a.id);
  const needsAccess = teamNeedsFullAccess(s.detail,action,params.mode);
  if (mobile && needsAccess && (starting ? !controls.rememberedFull() : !phoneTeamAccess.has(s.id))) {
    const scope = workspaceSelection(s);
    if (!await confirmPhoneTeam(scope)) return false;
    if (previous !== s.id || scope.id !== workspaceSelection(s).id || (action !== "steer" && revision !== s.detail?.revision) ||
        (starting && controls.values().mode !== "full")) throw Error("会话或权限已更新，请重新确认。");
    params.confirm_full = true;
  }
  if (draftToken) {
    const route = teamComposer(s);
    if (route.disabled || route.target?.token !== draftToken || params.prompt !== s.draft.trim())
      throw Error("发送目标或草稿已变化，请重新确认。");
  }
  const resetSelection = starting ? controls.snapshot() : null;
  const data = {
    ...(creating ? { workspace_id:s.workspaceId, project:s.project } :
      { id:s.id, action:"team", operation:action, revision, tail_turns:pageTurns }),
    ...(starting ? { ...modelTarget(s), effort:controls.values().effort } : {}),
    ...(attachmentIds.length ? { attachments: attachmentIds } : {}),
    ...params,
  };
  const signature = JSON.stringify(data);
  if (signature !== teamPending?.signature) teamPending = { signature, request_id:crypto.randomUUID() };
  sending = true;
  updateSubmit();
  try {
    const method=creating ? "session.create" : "session.command";
    const body={...data,request_id:teamPending.request_id};
    const source=starting ? original.trim().replace(teamPrefix,"") : original.trim();
    const host = receiptScope();
    const durable = !creating && s.sendReceipts && ["approve_step","return_step","reassign_step","resume","verify_winner","confirm_delivery"].includes(action);
    const { session } = await ((starting || action==="amend") && source && data.prompt===source
      ? sendMessage(method,body,key,original) : durable ? decisions.send(body) : rpc(method,body));
    if (host !== receiptScope()) return false;
    teamPending = null;
    if (starting) {
      resetSelection();
      draftAttachments.delete(key);
      draftContextChips.delete(key);
      s.attachments = currentAttachments();
      s.contextChips = currentContextChips();
    }
    if (mobile && session.team?.fullAccess && needsAccess) phoneTeamAccess.add(session.session_id);
    if (["accept","cancel"].includes(action)) phoneTeamAccess.delete(session.session_id);
    const consumed = (starting || (draftToken && s.teamDraftTargets.get(key)?.token === draftToken)) &&
      drafts.get(key) === original;
    if (consumed) {
      consumeDraft(key,original,draftWorkspace);
      s.teamDraftTargets.delete(key);
    }
    if (opening || previous !== s.id || key !== draftKey() || (creating && s.page !== "new")) return true;
    if (creating) change("session", session);
    else if (session.revision >= s.detail.revision) {
      ++generation;
      s.detail = reconcileSession(s.detail, session);
      s.draft = drafts.get(key) || "";
      render();
    } else if (consumed && s.draft === original && !drafts.has(key)) {
      s.draft = "";
      if ($("prompt")) $("prompt").value = "";
    }
    return true;
  } catch (error) {
    if (mobile && needsAccess) phoneTeamAccess.delete(previous);
    throw error;
  } finally {
    sending = false;
    writePrompt();
    schedule(30);
  }
}
const teamPrefix = /^\/team(?:\s+|$)/i;
async function setupTeam({ suggested = false } = {}) {
  if (sending || s.offline) return;
  if (s.taskOptions) return notify("当前选择了单 Agent 任务选项，请先清除选项再开启协作。");
  if (s.detail?.account_id) return notify("当前会话已绑定独立账号，请另建协作任务。");
  if (s.detail?.temporary_profile) return notify("临时配置仅支持单 Agent，请另建协作任务。");
  if (!s.teamSupported) return notify(s.edition === "community" ? "当前为开源 Community 版本，未安装闭源 DAG 多 Agent 编排引擎。" : "请先更新并重启电脑上的 ADE，再开启协作。");
  const scope = workspaceSelection(s);
  if (scope.missing || !scope.id) return projectDialog(false, true);
  controls.close();
  // A slash command and the toolbar share the same authorization surface.
  // Never reuse a previous request as a new automatically dispatched goal.
  const goal = composeMessageWithAttachments(s.draft.trim().replace(teamPrefix, ""), readyAttachments(), currentContextChips());
  if (messageLimitWarning(goal)) return notify(messageLimitWarning(goal));
  teamUI.setup(goal || (s.teamAuto ? "" : s.detail?.events.findLast(e => e.kind === "user")?.text || ""),
    false, null, null, { suggested });
}
function applyPlaybookItem(pb) {
  if (!pb || sending || s.offline) return;
  const scope = workspaceSelection(s);
  if (scope.missing || !scope.id) {
    notify("请先选择一个项目目录，再套用协作蓝图。");
    return projectDialog(false, true);
  }
  controls.close();
  const goal = composeMessageWithAttachments(s.draft.trim().replace(teamPrefix, ""), readyAttachments(), currentContextChips());
  if (messageLimitWarning(goal)) return notify(messageLimitWarning(goal));
  teamUI.setup(goal || (pb._reuse ? "" : pb.name) || "", false, null, pb);
}
async function reuseCurrentTeam() {
  if (sending || s.offline || !s.id || !canReuseTeam(s.detail?.team)) return;
  if (!s.teamAuto) return notify("请先更新电脑上的 ADE 再复用协作流程。");
  if (s.teamDraftTargets.has(s.id) && s.draft.trim()) return notify("请先处理上次协作留下的草稿。");
  const id = s.id, revision = s.detail.revision, workspace = workspaceSelection(s).id;
  if (!workspace || s.detail.workspace_id !== workspace) return notify("请在原项目中复用协作流程。");
  try {
    // Extract in memory. A repair round alone is not the original workflow.
    const { playbook } = await rpc("playbook.from_team", { session_id:id, scope:"workflow", save:false });
    if (s.id !== id || s.detail?.revision !== revision || workspaceSelection(s).id !== workspace)
      return notify("会话已变化，请重新选择要复用的流程。");
    applyPlaybookItem({ ...playbook, _reuse:true });
  } catch (err) { notify(err.message || "无法读取协作流程。"); }
}
async function exportCurrentTeamPlaybook(scopeOverride = "") {
  if (!s.id || !s.detail?.team) return notify("当前会话没有可导出的协作记录。");
  const hasRepairRounds = s.detail.team.latestRepairRound !== undefined
    ? s.detail.team.latestRepairRound !== null
    : (s.detail.team.steps || []).some(st => st.repairIds?.length);
  if (!scopeOverride && hasRepairRounds) {
    dialog(
      "导出协作蓝图",
      `<p class="tm-note">该协作包含多轮返工记录，请选择要沉淀与导出的范围：</p>` +
      `<div class="tm-list" style="margin-top:10px">` +
      `<button type="button" class="toolbox-card" data-do="export-playbook-scope" data-scope="workflow">` +
      `<strong>完整原始工作流蓝图（推荐）</strong>` +
      `<small>保留最近完整计划的节点、依赖、审核点、写入范围与验收标准关联。</small></button>` +
      `<button type="button" class="toolbox-card" data-do="export-playbook-scope" data-scope="latest_repair">` +
      `<strong>仅导出最近修复步骤</strong>` +
      `<small>只提取最近一轮返工修复节点，适合沉淀定向修复模板。</small></button>` +
      `</div>`
    );
    return;
  }
  const exportScope = scopeOverride === "latest_repair" ? "latest_repair" : "workflow";
  try {
    const { playbook } = await rpc("playbook.from_team", { session_id: s.id, save: true, scope: exportScope });
    const cleanFile = playbookFile(playbook);
    const blob = new Blob([JSON.stringify(cleanFile, null, 2) + "\n"], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${playbook.id}.ade-playbook.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    if (modal.open) modal.close();
    notify(`已保存并导出${exportScope === "latest_repair" ? "最近修复步骤" : "完整工作流"}蓝图：${playbook.id}.ade-playbook.json`);
    schedule(30);
  } catch (err) {
    notify(err.message || "导出协作蓝图失败。");
  }
}
function launchTaskWorktreeSession(ws, task) {
  if (!ws) return;
  upsertWorkspaceLocal(ws);
  s.workspaceId = ws.id;
  s.project = ws.name;
  change("new", null, "single");
  if (task?.prompt) {
    addContextChip(ws, {
      kind: "github",
      label: `${task.kind === "pr" ? "PR" : "Issue"} #${task.number} · ${task.title || ""}`.slice(0, 64),
      detail: task.url || "",
      prompt: task.prompt,
    });
  }
  notify(`已切换至隔离工作树「${ws.name}」`);
}
async function mutate(action, workspaceId, /** @type {boolean | "remember"} */ confirmed = false) {
  if (sending || s.offline) return;
  promptHistory.cancelPending();
  const key = draftKey(), draftWorkspace = workspaceSelection(s).id,
    previous = s.id,
    project = s.project;
  const creating = !s.id;
  const isFlow = creating ? s.mode === "team" : s.page === "plan";
  if (!isFlow && action === "send" && !confirmed) {
    sending = true;
    try {
      await controls.ensureReady();
    } finally {
      sending = false;
    }
    if (s.offline || opening || previous !== s.id || key !== draftKey()) return;
  }
  const original = s.draft;
  if (action === "send" && isUploadingAttachments(key)) return notify("附件正在上传，请稍候再发送。");
  const atts = action === "send" ? readyAttachments(key) : [];
  const chips = action === "send" ? currentContextChips(key) : [];
  const attachmentIds = atts.map((a) => a.id);
  const message = action === "send" ? composeMessageWithAttachments(s.draft, atts, chips) : s.draft.trim();
  const method = (isFlow ? "workflow" : "session") + (creating ? ".create" : ".command");
  if (action === "send" && !message) return;
  if (action === "send" && messageLimitWarning(message)) return notify(messageLimitWarning(message));
  const selection = modelTarget(s);
  const options = !isFlow && action === "send" ? controls.values() : {};
  const task = creating && !isFlow && action === "send" ? s.taskOptions : undefined;
  if (task) {
    if (task.host !== receiptScope() || task.workspace !== workspaceSelection(s).id ||
        (task.branch && !s.branchTask) || (task.temporary && !s.temporaryProfile))
      return notify("主机、项目或权限已变化，请重新核对新任务选项。");
    if (options.mode === "full") return notify("使用独立账号、独立分支或临时配置前，请先关闭 Full access。");
    if (task.account) {
      if (!s.accountProfiles || task.account.provider!==selection.provider) return notify("账号和 Agent 不匹配，请重新选择任务选项。");
      options.account_id=task.account.id;
    }
    if (task.branch) options.branch_task = task.branch;
    if (task.temporary) options.temporary_profile = true;
  }
  const resetSelection = controls.snapshot();
  if (mobile && options.mode === "full" && !confirmed && !controls.rememberedFull()) {
    const version = s.detail?.revision, scope = workspaceSelection(s);
    const who = [agents[selection.provider],selection.model].filter(Boolean).join(" · ");
    const remember = document.createElement("input");
    remember.type = "checkbox";
    promptChoice("允许 Full access？", who + " 将在「" + scope.name + "」执行任务，可能运行命令、联网或修改项目外文件。请仅在可信项目中使用。", () => {
      const now = modelTarget(s), workspace = workspaceSelection(s);
      if (previous !== s.id || key !== draftKey() || original !== s.draft || message !== composeMessageWithAttachments(s.draft, readyAttachments(key), currentContextChips(key)) || version !== s.detail?.revision ||
          now.provider !== selection.provider || now.model !== selection.model || workspace.missing ||
          workspace.id !== scope.id || controls.values().mode !== "full" ||
          JSON.stringify(readyAttachments(key).map((a) => a.id)) !== JSON.stringify(attachmentIds))
        return notify("会话或权限已变化，请重新检查并发送。");
      void mutate(action, workspaceId, remember.checked ? "remember" : true);
    }, "仅本轮允许", true);
    if (controls.canRememberFull()) {
      const label = document.createElement("label");
      label.className = "remember-grant";
      label.append(remember, "记住此项目和 Agent。仅本机有效，切换工作模式可撤销，仍需电脑授权终端。");
      modal.querySelector(".actions").before(label);
      remember.onchange = () => modal.querySelector('[data-do="accept"]').textContent = remember.checked ? "允许并记住" : "仅本轮允许";
    }
    return;
  }
  if (confirmed) options.confirm_full = true;
  if (confirmed === "remember") options.remember_full = true;
  const data = creating
    ? {
        ...selection,
        ...options,
        project,
        workspace_id: s.workspaceId || undefined,
        ...(attachmentIds.length ? { attachments: attachmentIds } : {}),
        ...(isFlow ? { goal: message } : { prompt: message }),
      }
    : {
        id: s.id,
        action,
        revision: s.detail.revision,
        ...(action === "workspace" ? { workspace_id: workspaceId } : {}),
        ...(action === "send" ? { prompt: message, ...selection, ...options, ...(attachmentIds.length ? { attachments: attachmentIds } : {}) } : {}),
        ...(action === "edit" ? { nodes: editable(s.plan.nodes) } : {}),
        ...(isFlow && action==="confirm" && s.teamLimits ?
          {parallelism:s.plan?.parallelism ?? 3} : {}),
      };
  const signature = JSON.stringify([method, data]);
  if (pending?.signature !== signature)
    pending = { signature, id: previous, request_id: crypto.randomUUID() };
  sending = true;
  const submitting = !isFlow && (action === "send" || action === "review") ? document.querySelector(".agent-input") : null;
  if (submitting) submitting.setAttribute("aria-busy","true");
  if (action === "edit") {
    s.savingPlan = true;
    render();
  }
  if (action === "send" && promptHistory.showing(s.detail,original)) editPrompt();
  else writePrompt();
  try {
    const body={...data,request_id:pending.request_id,...(!isFlow && !creating ? {tail_turns:pageTurns} : {})};
    const result = await (!isFlow && action==="send" ? sendMessage(method,body,key,original) : rpc(method,body));
    pending = null;
    if (task && task === s.taskOptions) s.taskOptions = undefined;
    if (action === "workspace" || (action === "send" && !isFlow)) resetSelection();
    if (action === "send") consumeDraft(key,original,draftWorkspace);
    if (action === "send") {
      draftAttachments.delete(key);
      draftContextChips.delete(key);
      s.attachments = currentAttachments();
      s.contextChips = currentContextChips();
    }
    if (action === "send" && !creating && s.models[previous] === selection) delete s.models[previous];
    if (action === "edit") planDrafts.delete(previous);
    if (opening || previous !== s.id || key !== draftKey() || (creating && s.page !== "new")) {
      notify("任务状态已更新");
      return;
    }
    const item = result.session ? reconcileSession(s.detail,result.session) : result.workflow;
    if (action === "archive") change("archive");
    else if (action === "restore") change(isFlow ? "plan" : "session", item);
    else if (creating) change(isFlow ? "plan" : "session", item);
    else {
      ++generation;
      s.detail = item;
      loadPlan();
      s.draft = drafts.get(key) || "";
      render();
      if (action === "edit") notify("工作流修改已保存");
      if (action === "workspace") {
        notify(item.workspace_id ? "Agent 模式已开启 · " + item.project : "已切换为仅对话");
        if (desktop) $("prompt")?.focus();
      }
    }
  } catch (e) {
    if (options.mode === "full") { controls.invalidate(); controls.bind(); }
    notify(e.message);
    if (s.id && s.detail?.session_id && /未完整恢复|恢复日志/.test(String(e?.message || ""))) {
      void openRewindRecoveryDialog(opsCtx(), s.id).catch(() => {});
    }
  } finally {
    sending = false;
    submitting?.removeAttribute("aria-busy");
    if (action === "edit") {
      s.savingPlan = false;
      if (s.page === "plan") render();
    }
    writePrompt();
    schedule(50);
  }
}
async function handoff(targetMode = "team", budget = "standard") {
  const source = s.detail;
  let goal = "";
  let handoffMeta = null;
  try {
    const res = await rpc("session.handoff_summary", { id: s.id, budget });
    if (s.detail !== source) return notify("会话已更新，请重试。");
    handoffMeta = res?.handoff || null;
    goal = handoffMeta?.markdown || "";
  } catch {
    const full = source.event_offset ? (await rpc("session.get",{id:s.id})).session : source;
    if (s.detail !== source || full.revision !== source.revision) return notify("会话已更新，请重试。");
    const events = full.events || [];
    const request = s.detail.objective || events.find((e) => e.kind === "user")?.text || s.detail.title;
    const response = events.findLast((e) => e.kind === "assistant")?.text;
    goal = request + (response ? "\n\n最近的回复供参考\n" + response : "");
  }
  const key = targetMode === "team" ? "new:team" : "new:single";
  const apply = () => {
    drafts.set(key, goal);
    draftVault?.save(s.detail?.workspace_id || "",key,goal);
    s.models.new = modelTarget(s);
    s.workspaceId = s.detail?.workspace_id || "";
    s.project = s.detail?.project || "";
    change("new", null, targetMode);
    if (handoffMeta) {
      notify(`已生成结构化交接摘要（${handoffMeta.turns} 轮 · ${handoffMeta.decisions.length} 条决策 · ${handoffMeta.files.length} 个文件），可切换任意 Agent/模型继续。`);
    } else if (goal.length > taskLimit) {
      notify("交接内容超过 24,000 字，请缩短草稿后再继续。");
    }
  };
  if (draftVault?.read(s.detail?.workspace_id || "",key) || drafts.get(key))
    promptChoice(targetMode === "team" ? "替换工作流草稿？" : "替换新会话草稿？", "会保留原会话，已有的未提交草稿将被覆盖。", apply, "替换草稿");
  else apply();
}
let logFilter = "all", logTimer, lastLog = "";
function scheduleLog() {
  if (!modal.open || !$("timeline") || logTimer) return;
  logTimer = setTimeout(() => { logTimer = null; refreshLog(); }, 240);
}
function refreshLog(reset = false, selected) {
  const host = $("timeline");
  if (!host || !modal.open || s.page !== "session") return;
  const markup = timeline(s.detail, logFilter, s.permissions.filter((p) => p.owner_id === s.id).length);
  if (!reset && lastLog === markup) return;
  lastLog = markup;
  const offset = host.querySelector(".run-list")?.scrollTop || 0;
  const expanded = new Set([...host.querySelectorAll("details[open]")].map((row) => row.dataset.run || "tool" + row.dataset.seq));
  const known = new Set([...host.querySelectorAll(".run-group")].map((row) => row.dataset.run));
  const focused = /** @type {HTMLElement | null} */ (document.activeElement?.closest("#timeline .run-group"))?.dataset.run;
  host.innerHTML = markup;
  const first = host.querySelector(".run-group");
  for (const row of host.querySelectorAll(".run-group")) {
    row.open = reset ? (selected ? row.dataset.run === selected : row === first)
      : expanded.has(row.dataset.run) || (row === first && !known.has(row.dataset.run));
    if (row.dataset.run === focused) row.querySelector("summary").focus({ preventScroll: true });
  }
  for (const row of host.querySelectorAll(".tool-entry")) row.open = !reset && expanded.has("tool" + row.dataset.seq);
  if (reset && selected) host.querySelector(".run-group[open]")?.scrollIntoView({ block: "start" });
  else host.querySelector(".run-list").scrollTop = reset ? 0 : offset;
}
function queueState() {
  return (s.queueUI ??= { open: false, edit: null });
}
function focusQueueEdit(caret) {
  const box = /** @type {HTMLTextAreaElement | null} */ (document.querySelector("#chat-controls .queue-edit"));
  if (!box) return dropStaleQueueEdit();
  box.focus({ preventScroll: true });
  const end = box.value.length;
  const [cStart, cEnd] = caret || [end, end];
  box.setSelectionRange(cStart, cEnd);
}
// The edited message may have been sent (or withdrawn elsewhere) meanwhile.
function dropStaleQueueEdit() {
  const edit = s.queueUI?.edit;
  if (!edit || s.detail?.queue?.some((q) => q.id === edit.id && !q.steering)) return;
  s.queueUI.edit = null;
  notify("这条排队消息已开始发送或已移除，未保存的修改没有生效。");
}
function paintQueue(template) {
  const old = document.querySelector("#chat-controls .turn-queue");
  if (!old) return;
  const focus = /** @type {HTMLTextAreaElement | null} */ (document.activeElement);
  const caret = old.contains(focus) && focus.classList.contains("queue-edit") ? [focus.selectionStart, focus.selectionEnd] : null;
  if (!template) {
    template = document.createElement("template");
    template.innerHTML = chatControls(s);
  }
  const fresh = template.content.querySelector(".turn-queue");
  if (fresh) old.replaceWith(fresh);
  if (caret) focusQueueEdit(caret);
  else dropStaleQueueEdit();
}
async function queueAction(target) {
  if (s.offline || sending || !s.detail?.session_id) return;
  promptHistory.cancelPending();
  const operation=target.dataset.value, item=target.dataset.item;
  const id=s.id, key=draftKey(), revision=s.detail.revision, draft=s.draft, draftWorkspace=workspaceSelection(s).id;
  const fromDraft=operation==="add" || operation==="steer";
  if (fromDraft && heldTeamDraft()) return notify("请先将草稿转为普通消息。");
  if (operation==="steer" && (currentAttachments(key).length || currentContextChips(key).length))
    return notify("实时纠偏仅支持纯文本，带附件请点击发送加入排队。");
  if (operation==="add" && isUploadingAttachments(key))
    return notify("附件正在上传，请稍候再加入排队。");
  const atts = operation==="add" ? readyAttachments(key) : [];
  const chips = operation==="add" ? currentContextChips(key) : [];
  const attachmentIds = atts.map((a) => a.id);
  const queuedPrompt = operation==="add" ? composeMessageWithAttachments(draft, atts, chips) : draft;
  if (fromDraft && !queuedPrompt.trim()) return notify("消息不能为空。");
  if (fromDraft && messageLimitWarning(queuedPrompt)) return notify(messageLimitWarning(queuedPrompt));
  const edited=operation==="edit" ? queueState().edit?.text ?? "" : undefined;
  if (operation==="edit" && messageLimitWarning(edited)) return notify(messageLimitWarning(edited));
  if (operation==="edit" && !edited.trim()) return notify("排队消息不能为空，不需要可以撤回。");
  if (fromDraft && promptHistory.showing(s.detail,draft)) editPrompt();
  sending=true;
  updateSubmit();
  try {
    const {session}=await rpc("session.command",{id,action:"queue",operation,item,revision,
      prompt:fromDraft ? queuedPrompt : edited,
      ...(attachmentIds.length ? { attachments: attachmentIds } : {}),
      tail_turns:pageTurns,request_id:crypto.randomUUID()});
    if (operation==="edit" && s.id===id && s.queueUI?.edit?.id===item) s.queueUI.edit=null;
    if (fromDraft && drafts.get(id)===draft) {
      consumeDraft(id,draft,draftWorkspace);
      if (s.id===id && s.draft===draft) {
        s.draft="";
        if ($("prompt")) $("prompt").value="";
      }
    }
    if (operation==="add") {
      draftAttachments.delete(key);
      draftContextChips.delete(key);
      if (key === draftKey()) {
        s.attachments = currentAttachments();
        s.contextChips = currentContextChips();
      }
    }
    if (s.id===id && s.detail && s.detail.revision<=session.revision) {
      ++generation;
      s.detail=reconcileSession(s.detail,session);
      render();
    }
  } catch(e) { notify(e.message); }
  finally { sending=false; updateSubmit(); schedule(50); }
}
function insertWorkspaceDraft(workspace, text) {
  if (!text || typeof text !== "string" || !workspace) return;
  if (s.detail?.workspace_id !== workspace.id || s.page !== "session" ||
      !s.detail.actions.includes("send") || collaborating(s.detail)) {
    if (drafts.get("new:single") && s.workspaceId !== workspace.id) {
      return promptChoice("保留原项目草稿", "新会话已有其他项目的草稿。复制上下文后，请在目标项目中粘贴。", () => copyText(text), "复制内容");
    }
    s.workspaceId = workspace.id;
    s.project = workspace.name;
    change("new", null, "single");
  }
  const input = $("prompt");
  const value = [input?.value, text].filter(Boolean).join("\n\n");
  if (!input || value.length > taskLimit) return promptChoice("保留原草稿", "引用内容和草稿合计超过 24,000 字，请复制后分段发送。", () => copyText(text), "复制内容");
  input.value = value;
  writePrompt();
  input.focus();
}
function reviewDraft(text, meta) {
  const ws = s.workspaces.find(w => w.id === s.detail?.workspace_id);
  if (!ws) return;
  if (meta?.path) {
    addContextChip(ws, {
      kind: "diff",
      label: `${meta.path}:L${meta.line}`,
      detail: meta.comment || meta.code || "",
      prompt: text,
    });
  } else {
    insertWorkspaceDraft(ws, text);
  }
}
function runCiRework(mode, payload) {
  const { session_id, ...rest } = payload;
  if (mode === "analyze") {
    return rpc("session.command", { id: session_id, action: "team", operation: "ci_analyze", ...rest })
      .then((res) => ({ ...res.analysis, revision: res.revision }));
  }
  return rpc("session.command", {
    id: session_id, action: "team", operation: "ci_rework",
    request_id: crypto.randomUUID(), ...rest,
  }).then(() => {
    notify("已为协作任务触发 CI 定向返工");
    schedule(50);
  });
}
function wbActions() {
  return {
    notify,
    reviewBaseline: (id,revision) => {
      if (s.id !== id || s.detail?.revision !== revision || s.offline) return notify("会话已改变，请刷新后核对。");
      return openRewindRecoveryDialog(opsCtx(),id,0).catch(err=>notify(err.message));
    },
    onDraft: insertWorkspaceDraft,
    onContextChip: addContextChip,
    onSelectWorkspace: (wsId) => {
      const ws = s.workspaces.find((w) => w.id === wsId);
      if (ws) { s.workspaceId = ws.id; s.project = ws.name; change("new", null, "single"); }
    },
    onTaskWorktree: launchTaskWorktreeSession,
    ciRework: s.ciReworkSupported ? runCiRework : undefined,
    openTeamSetup: s.teamSupported ? () => void setupTeam() : undefined,
    applyPlaybookById: (pbId) => applyPlaybookItem((s.playbooks || []).find((p) => p.id === pbId)),
    openTeamPanel: (tabName, stepId) => teamUI.open(tabName, stepId),
    mountTeamPanel: (hostEl) => teamUI.mountInWorkbench(hostEl),
    unmountTeamPanel: () => teamUI.hide(),
    exportTeamPlaybook: () => void exportCurrentTeamPlaybook(),
    openModalDesk: (wsId, tab) => click({ dataset: { do: "desk", workspace: wsId, tab, forceModal: "1" } }),
    recordPreviewCheck: async (payload) => {
      if (!s.id || !s.detail?.team) throw Error("当前没有活跃协作会话。");
      const ok = await submitTeam({ action: "record_preview_check", ...payload });
      if (!ok) throw Error("未能写入预览证据，请刷新会话后重试。");
    },
    onToggle: () => {
      s.workbenchOpen = isWorkbenchOpen();
      if ($("top")) $("top").innerHTML = titlebar(s, compactComposer());
    },
  };
}
async function click(target) {
  const op = target.dataset.do,
    value = target.dataset.value;
  const menu = target.closest?.("#record-actions");
  if (menu) {
    modal.close();
    if (!s.detail || menu.dataset.record !== s.id || menu.dataset.revision !== String(s.detail.revision))
      return notify("任务状态已变化，请重新打开操作菜单。");
  }
  switch (op) {
    case "queue": return queueAction(target);
    case "queue-toggle":
      queueState().open = !queueState().open;
      return paintQueue();
    case "queue-edit": {
      const row = s.detail?.queue?.find((q) => q.id === target.dataset.item);
      if (!row || row.steering) return;
      s.queueUI = { open: true, edit: { id: row.id, text: row.text } };
      paintQueue();
      return focusQueueEdit();
    }
    case "queue-cancel":
      queueState().edit = null;
      return paintQueue();
    case "attention-settings":
      return openSettings({s,invoke,notify,render,dialog,controls,chooseModel:role=>modelDialog("",null,role),section:"alerts"});
    case "open-agent-defaults": {
      return openSettings({s,invoke,notify,render,dialog,controls,chooseModel:role=>modelDialog("",null,role),section:"profile"});
    }
    case "ecosystem":
    case "open-playbooks": {
      const pickForSetup = op === "open-playbooks" && teamUI.playbookPicker();
      if (!pickForSetup) $("team-dialog")?.close();
      return openEcosystem({
        s, rpc, dialog, notify, desktop,
        initialTab: op === "open-playbooks" ? "playbooks" : (target.dataset.tab || "playbooks"),
        applyPlaybook: pickForSetup || applyPlaybookItem,
        onChanged: () => { controls.invalidate(); controls.bind(); schedule(10); },
        runInTerminal: desktop
          ? async ({ command, label, tab, note }) => {
              const wsId = workspaceSelection(s).id || s.workspaces?.[0]?.id || "";
              const ws = (s.workspaces || []).find((w) => w.id === wsId);
              if (!ws) {
                await copyText(command).catch(() => {});
                return notify("请先添加一个项目目录以打开内置终端，已将命令复制到剪贴板。");
              }
              await openTerminal(ws, rpc, {
                tab: tab || "acp-setup",
                label: label || "Agent 终端",
                prefillCommand: command,
                prefillNote: note,
                onDraft: (text) => insertWorkspaceDraft(ws, text),
              });
            }
          : null,
      });
    }
    case "apply-playbook": {
      const pb = (s.playbooks || []).find((p) => p.id === target.dataset.playbookId);
      if (pb) return applyPlaybookItem(pb);
      return;
    }
    case "reuse-team":
      return reuseCurrentTeam();
    case "export-playbook":
      return exportCurrentTeamPlaybook();
    case "export-playbook-scope":
      return exportCurrentTeamPlaybook(target.dataset.scope || "workflow");
    case "attention-filter":
      s.inboxGroup=value;
      $("results").innerHTML=list(s,$("filter").value);
      return;
    case "android-open-notif":
      window.AdePhone?.openNotificationSettings?.();
      return;
    case "android-open-background":
      window.AdePhone?.openBackgroundSettings?.();
      return;
    case "android-open-battery":
      window.AdePhone?.openBatterySettings?.();
      return;
    case "fork-session": {
      if (!s.id || !s.detail?.session_id) return;
      const at_sequence = Number(target.dataset.seq);
      try {
        const res = await rpc("session.command", {
          id: s.id,
          action: "fork",
          revision: s.detail.revision,
          ...(Number.isSafeInteger(at_sequence) ? { at_sequence } : {}),
          request_id: crypto.randomUUID(),
        });
        if (res.session) {
          notify("已创建分支会话（原会话与原生线程不受影响）");
          change("session", res.session);
          schedule(50);
        }
      } catch (err) { notify(err.message || "分叉会话失败。"); }
      return;
    }
    case "rewind-session": {
      if (!s.id || !s.detail?.session_id) return;
      const to_sequence = Number(target.dataset.seq);
      try {
        await openRewindRecoveryDialog(opsCtx(), s.id, to_sequence);
      } catch (err) { notify(err.message || "无法预览回退影响。"); }
      return;
    }
    case "toolbox-panel":
      haptic();
      return openToolboxPanel(opsCtx());
    case "diagnose-perm": {
      try {
        const ws = workspaceSelection(s).id || undefined;
        const { report } = await rpc("permission.diagnose", {
          ...(s.id ? { session_id: s.id } : {}),
          ...(ws ? { workspace_id: ws } : {}),
        });
        dialog("统一权限诊断", permissionReportCard(report) +
          '<div class="actions"><button type="button" class="primary" data-do="close">关闭</button></div>');
      } catch (err) { notify(err.message || "无法获取权限诊断信息。"); }
      return;
    }
    case "global-monitor":
      return openGlobalMonitor(opsCtx());
    case "open-monitor-node": {
      const hid = target.dataset.host || "local";
      const hname = target.dataset.hostName || hid;
      const sid = target.dataset.session;
      const rev = Number(target.dataset.revision || 0);
      if (hid !== "local" && sid) {
        try {
          await openRemoteSession(opsCtx(), hid, hname, sid);
        } catch (err) {
          notify(err.message || "无法打开远端会话。");
        }
        return;
      }
      const liveRow = s.rows.find(r => (r.session_id || r.id) === sid);
      if (liveRow && rev && !canExecuteAlertAction({ session_id: sid, revision: rev }, liveRow)) {
        notify("任务状态已更新，已打开最新状态（已阻止旧通知误操作）。");
      }
      modal.close();
      if (sid) await openRecord(sid);
      return;
    }
    case "hosts-panel": {
      try { await openHostsPanel(opsCtx()); } catch (err) { notify(err.message || "无法读取主机列表。"); }
      return;
    }
    case "triggers-panel": {
      try { await openTriggersPanel(opsCtx()); } catch (err) { notify(err.message || "无法加载触发器。"); }
      return;
    }
    case "record-actions": {
      const actions = recordActions(s.detail, true,s.deliverySupported);
      if (!actions) return;
      dialog(s.detail.session_id ? "会话操作" : "工作流操作", '<div id="record-actions">' + actions + '</div>');
      $("record-actions").dataset.record = s.id;
      $("record-actions").dataset.revision = s.detail.revision;
      return;
    }
    case "background":
      if (!desktop) return;
      return promptChoice("关闭窗口并在后台运行？", "任务和手机连接会继续。未发送的草稿不会保留。点击系统托盘图标可重新打开工作台，右键可退出服务。", () => {
        rpc("host.background").catch((error) => notify(error.message));
      }, "在后台运行");
    case "portable-handoff":
      if (s.id && s.detail?.session_id) return handoff("single");
      return;
    case "versions":
      if(s.id&&s.detail?.workspace_id) return showArtifacts({id:s.id,title:s.detail.title,detail:s.detail,rpc,openPreview});
      return;
    case "node-changes": {
      const id=s.id, detail=s.detail, revision=detail?.revision;
      const node=(detail?.team?.steps??detail?.nodes)?.find(n=>n.id===target.dataset.node);
      if(!node||!id) throw Error("任务已变化，请重新打开。");
      const request_id=crypto.randomUUID();
      return showChanges({id,detail,node,rpc,copy:copyText,send:async(action,prompt)=>{
        if(s.offline||s.id!==id||s.detail?.revision!==revision||sending)
          throw Error("连接或任务状态已变化，请重新核对节点变更。");
        if(detail.session_id) return submitTeam({action,node_id:node.id,prompt});
        sending=true;
        try {
          const {workflow}=await rpc("workflow.command",{action,id,node_id:node.id,prompt,revision,request_id});
          if(s.id===id) change("plan",workflow);
          return true;
        } finally {sending=false; schedule(30);}
      }});
    }
    case "task-options":
      return editTaskOptions();
    case "toggle-quick":
      s.quickMode = !s.quickMode;
      try { localStorage.setItem("ade.quickMode", s.quickMode ? "1" : "0"); } catch { /* ignore */ }
      render();
      return;
    case "workbench":
      toggleWorkbench(s, wbActions(), target.dataset.tab || "");
      return;
    case "open-tool-file": {
      const filePath = target.dataset.path || "";
      const kind = target.dataset.toolKind || "";
      if (filePath) openWorkbenchFile(s, wbActions(), { tab: kind === "read" ? "files" : "diff", path: filePath });
      return;
    }
    case "desk": {
      if (modal.open) modal.close();
      $("team-dialog")?.close();
      document.body.classList.remove("drawer");
      const reqTab = target.dataset.tab || "";
      const dockMap = { files: "files", git: "diff", deliver: "git", terminal: "terminal", live: "live" };
      if (!target.dataset.forceModal && !target.dataset.workspace && dockMap[reqTab] &&
          matchMedia("(min-width: 1080px)").matches && workspaceSelection(s).id) {
        toggleWorkbench(s, wbActions(), dockMap[reqTab]);
        return;
      }
      return showDesk(s, {
        initialWorkspace: target.dataset.workspace,
        tab:target.dataset.tab,
        reviewBaseline: wbActions().reviewBaseline,
        openTerminal: target.dataset.openTerminal === "1",
        terminalTab: target.dataset.termTab || "",
        terminalLabel: target.dataset.termLabel || "",
        nodeWorkspaceId: target.dataset.nodeWorkspace || "",
        previewDraft: insertWorkspaceDraft,
        invalidate:()=>{controls.invalidate();controls.bind();},
        recordPreviewCheck: async (payload) => {
          if (!s.id || !s.detail?.team) throw Error("当前没有活跃协作会话。");
          const ok = await submitTeam({ action: "record_preview_check", ...payload });
          if (!ok) throw Error("未能写入预览证据，请刷新会话后重试。");
        },
        ciRework: s.ciReworkSupported ? runCiRework : undefined,
        names, notify, open: openRecord,
        choose: () => { change("new"); projectDialog().catch((error) => notify(error.message)); },
        create: (workspace, team) => {
          s.workspaceId = workspace.id;
          s.project = workspace.name;
          change("new", null, team ? "team" : "single");
        },
      });
    }
    case "latest": {
      const log = document.querySelector(".chat-log");
      log.scrollTop = log.scrollHeight;
      updateJump(log);
      break;
    }
    case "preview-handoff": {
      const stepId = target.closest("[data-team-step]")?.dataset.teamStep;
      const step = s.detail?.team?.steps.find(n => n.id === stepId && n.status === "completed");
      if (!step) return notify("任务已更新，请重新打开。");
      return openPreview(step.title, () => handoffDocument(step));
    }
    case "preview-attachment": {
      const attId = target.dataset.attId || "";
      const name = target.dataset.name || "附件";
      const wfId = target.dataset.workflowId || "";
      const queueItem = target.dataset.queueItem || "";
      const seq = Number(target.dataset.seq);
      const thumbKey = target.dataset.thumbKey || "";
      if (attId) {
        const body = wfId
          ? { id: wfId, attachment_id: attId }
          : queueItem
            ? { id: s.id, queue_item: queueItem, attachment_id: attId }
            : { id: s.id, sequence: seq, attachment_id: attId };
        return openPreview(name, async () => rpc("attachment.preview", body));
      }
      const localThumb = cachedAttachmentThumb("", thumbKey);
      if (localThumb) {
        const m = /^data:(image\/[^;]+);base64,(.+)$/.exec(localThumb);
        if (m) return openPreview(name, () => ({ name, mime: m[1], encoding: "base64", content: m[2] }));
        if (localThumb.startsWith("data:image/svg+xml;charset=utf-8,")) {
          return openPreview(name, () => ({
            name,
            mime: "image/svg+xml",
            encoding: "utf8",
            content: decodeURIComponent(localThumb.slice("data:image/svg+xml;charset=utf-8,".length)),
          }));
        }
      }
      notify("该历史附件来自旧版本记录，暂无在线预览。");
      return;
    }
    case "preview-draft-attachment": {
      const uid = target.dataset.uid || "";
      const item = currentAttachments().find((a) => a.uid === uid);
      if (!item) return;
      const openLocal = () => {
        if (!item.thumb) return null;
        const m = /^data:(image\/[^;]+);base64,(.+)$/.exec(item.thumb);
        if (m) return { name: item.name, mime: m[1], encoding: "base64", content: m[2], size: item.size };
        if (item.thumb.startsWith("data:image/svg+xml;charset=utf-8,")) {
          return {
            name: item.name,
            mime: "image/svg+xml",
            encoding: "utf8",
            content: decodeURIComponent(item.thumb.slice("data:image/svg+xml;charset=utf-8,".length)),
            size: item.size,
          };
        }
        return null;
      };
      const previewOpts = { onRemove: () => removeDraftAttachment(uid), removeLabel: "移除附件" };
      if (item.id) {
        return openPreview(item.name, async () => {
          try {
            return await rpc("attachment.preview", { attachment_id: item.id });
          } catch (err) {
            const fallback = openLocal();
            if (fallback) return fallback;
            throw err;
          }
        }, previewOpts);
      }
      const fallback = openLocal();
      if (fallback) return openPreview(item.name, () => fallback, previewOpts);
      return;
    }
    case "preview-file": {
      const path = target.dataset.path;
      /** @type {any} */
      const body = artifactRequest(target, s.id);
      const step = body.team_step && s.detail?.team?.steps.find(n=>n.id === body.team_step);
      const name = path.split(/[\\/]/).at(-1);
      let resolvedRequest = null;
      return openPreview(name, async loading => {
        const request = await previewRequest(s,body,loading);
        resolvedRequest = request;
        loading.signal.throwIfAborted();
        const file = await rpc("artifact.preview", step && s.teamPreview ? {...request,reviewMode:true} : request);
        return file.missing && step ? handoffDocument(step,path) : file;
      }, desktop ? {
        onFallbackReveal: async () => {
          if (!resolvedRequest) return false;
          await rpc("file.reveal", resolvedRequest);
          notify("已在文件夹中定位：" + name);
          return true;
        },
      } : {
        onFallbackDownload: async (chunkReq) => {
          if (!resolvedRequest) throw Error("文件请求未就绪，请重试。");
          return rpc("artifact.download", { ...resolvedRequest, ...chunkReq });
        },
      });
    }
    case "open-web": {
      const url = target.dataset.url;
      if (prefs().links === "copy") {
        await copyText(url);
        return notify("已复制网页链接");
      }
      if (desktop) return rpc("browser.open", { url });
      if (mobile) {
        if (/^(localhost|127\..+|\[::1\])$/i.test(new URL(url).hostname))
          return notify("这个网址指向电脑本机。请让 Agent 生成单文件 HTML，在手机上打开交互预览。");
        if (window.AdePhone) {
          if (!window.AdePhone.openWeb?.(url)) notify("请更新 Android App 或复制网址打开。");
        } else {
          window.open(url, "_blank", "noopener,noreferrer");
        }
      }
      break;
    }
    case "run-html":
      return runHtml(target.closest(".md-code").querySelector("pre > code").textContent);
    case "preview-code": {
      const file = snippet(target.dataset.lang, target.closest(".md-code").querySelector("pre > code").textContent);
      return openPreview(file.name, () => file);
    }
    case "copy-message":
    case "copy-code":
    case "copy-link":
    case "copy-tool": {
      const nodeId = target.closest(".output[data-node]")?.dataset.node;
      const entry = s.detail?.events ? s.detail.events[eventIndex(s.detail,Number(target.closest("[data-seq]")?.dataset.seq))] : undefined;
      const value = op === "copy-code" ? target.closest(".md-code").querySelector("pre > code").textContent
        : op === "copy-tool" ? toolCopyText(target) : op === "copy-link" ? target.dataset.url
        : nodeId ? s.detail.nodes.find((node) => node.id === nodeId)?.summary
        : isSteer(entry) ? steerText(entry) : entry?.chrome_report || entry?.text;
      if (value != null) {
        const info = target.closest(".viewer")?.querySelector(".viewer-info span");
        try {
          await copyText(value);
          if (info) info.textContent = "已复制";
          else notify("已复制");
        } catch (error) {
          if (info) info.textContent = error.message;
          else notify(error.message);
        }
      }
      break;
    }
    case "sidebar":
      document.body.classList.toggle(matchMedia("(max-width: 820px)").matches ? "drawer" : "compact");
      break;
    case "home":
    case "new":
    case "new-team":
    case "new-project":
      if (op === "new-project") {
        s.project = target.dataset.project;
        s.workspaceId = target.dataset.workspace || "";
      }
      change("new", null, op === "new-team" ? "team" : "single");
      $("prompt")?.focus();
      break;
    case "team":
    case "single":
      change("new", null, op);
      break;
    case "workflow":
    case "archive":
    case "all":
    case "inbox":
      change(op);
      break;
    case "search":
      return railMenu.search();
    case "open":
      target.setAttribute("aria-busy","true");
      try { return await openRecord(target.dataset.id); }
      finally { target.removeAttribute("aria-busy"); }
    case "earlier":
      return loadEarlier(target);
    case "delete-session":
      confirmDeletion(target.dataset.id);
      break;
    case "delete-workflow":
      confirmWorkflowDeletion(target.dataset.id);
      break;
    case "allow-once":
    case "decline": {
      haptic();
      const id = target.dataset.id;
      const item = s.permissions.find((p) => p.id === id && p.owner_id === s.id);
      if (!item || s.offline || s.responding.has(id)) return;
      // The host checks expiry using its own clock, independent of clock skew on the phone.
      s.responding.add(id);
      for (const button of target.closest(".approval").querySelectorAll("button")) button.disabled = true;
      try {
        await rpc("permission.respond", { id, allow: op === "allow-once" });
        s.permissions = s.permissions.filter((p) => p.id !== id);
      } finally {
        s.responding.delete(id);
        refreshApprovals();
        requestSync();
      }
      break;
    }
    case "agents":
      agentDialog();
      break;
    case "usage-refresh":
      agentDialog();
      break;
    case "usage-tab":
      usageTab = value;
      agentDialog();
      break;
    case "usage-days":
      usageDays = Number(value);
      agentDialog();
      break;
    case "settings":
      document.body.classList.remove("drawer");
      return openSettings({ s, invoke, notify, render, dialog, controls, chooseModel: role => modelDialog("", null, role) });
    case "display-sheet":
      document.body.classList.remove("drawer");
      return openDisplaySheet({
        s,
        modal,
        render: () => refreshRail(),
        isCompact: () => Boolean(prefs().compact),
        toggleCompact: async (checked) => {
          await setCompactPreference(checked);
          refreshRail();
        },
      });
    case "hosts-sheet":
      document.body.classList.remove("drawer");
      return openHostsSheet({
        s,
        rpc,
        modal,
        desktop,
        mobile,
        bridge: /** @type {any} */ (window).AdePhone,
        openHosts: () => invoke("hosts-panel"),
        openPhone: () => invoke("phone"),
        openConnectionInfo: () => invoke("connection-info"),
        openSettingsHost: () => openSettings({ s, invoke, notify, render, dialog, controls, chooseModel: role => modelDialog("", null, role), section: "host" }),
      });
    case "more-sheet":
      document.body.classList.remove("drawer");
      return openMoreSheet({
        s,
        rpc,
        modal,
        desktop,
        runAction: (op) => invoke(op),
        openHelp: () => openSettings({ s, invoke, notify, render, dialog, controls, chooseModel: role => modelDialog("", null, role), section: "guide" }),
      });
    case "manage-projects":
      if (!["new","session"].includes(s.page) || (s.page === "session" && !s.detail.actions.includes("workspace")))
        change("new");
      return projectDialog();
    case "mode-tier":
      return controls.selectModeTier(target.dataset.tier);
    case "mode":
    case "effort":
      return controls.picker(op);
    case "first-project": {
      const ws = s.workspaces.find(item => item.id === target.dataset.id);
      if (s.page !== "new" || s.offline || !ws || sending) return;
      pickerTarget = undefined;
      return useWorkspace(ws);
    }
    case "choose-ready-agent":
      return modelDialog("");
    case "quick-scan":
      if (!desktop || s.scanning || s.offline) return;
      s.scanning = true;
      render();
      try { loadBoard(await rpc("scan")); }
      finally { s.scanning = false; render(); }
      return;
    case "starter-prompt": {
      if (s.draft.trim() || currentAttachments().length || currentContextChips().length) {
        $("prompt")?.focus();
        return notify("已保留当前草稿。清空后可填入示例。");
      }
      const promptText = target.dataset.prompt || "";
      if (promptText) {
        s.draft = promptText;
        drafts.set(draftKey(), promptText);
        rememberDraft(draftKey(), promptText);
        render();
        const box = document.querySelector(".composer textarea");
        if (box instanceof HTMLTextAreaElement) box.focus();
      }
      return;
    }
    case "dismiss-onboarding": {
      s.onboardingDismissed = true;
      s.showWelcomeGuide = false;
      try { localStorage.setItem("ade.onboarding.dismissed", "1"); } catch {}
      render();
      return;
    }
    case "remove-context-chip":
      removeDraftContextChip(target.dataset.uid);
      return;
    case "preview-context-chip": {
      const chip = currentContextChips().find((c) => c.uid === target.dataset.uid);
      if (chip) {
        dialog(chip.label, `<pre class="tool-info" style="max-height:50dvh;overflow:auto">${esc(chip.prompt)}</pre>` +
          `<div class="actions"><button type="button" class="primary" data-do="close">关闭</button></div>`);
      }
      return;
    }
    case "github-url-worktree": {
      const rawUrl = target.dataset.url || "";
      const wsId = workspaceSelection(s).id;
      if (!rawUrl || !wsId) return;
      target.disabled = true;
      try {
        const st = await rpc("git.request", { workspace_id: wsId, operation: "status" });
        if (!st.repo || !st.remote) throw Error("当前项目未绑定 GitHub / GitLab / Gitee origin 远端，无法解析 Issue/PR/MR。");
        promptChoice(
          "创建隔离工作树并起任务？",
          `将从 ${st.repo} 拉取 ${rawUrl} 详情，在仓库旁创建独立 Git worktree 分支并自动带入上下文芯片。`,
          async () => {
            try {
              const res = await rpc("git.request", {
                workspace_id: wsId,
                operation: "taskWorktree",
                revision: st.revision,
                target: st.remote,
                confirmed: true,
                url: rawUrl,
              });
              const cleaned = s.draft.replace(rawUrl, "").trim();
              s.draft = cleaned;
              drafts.set(draftKey(), cleaned);
              if (res.workspace) launchTaskWorktreeSession(res.workspace, res.task);
            } catch (err) {
              notify(err.message || "创建隔离工作树失败。");
            }
          },
          "创建工作树"
        );
      } catch (err) {
        notify(err.message || "无法读取当前项目 Git 状态。");
      } finally {
        target.disabled = false;
      }
      return;
    }
    case "insert": {
      dialog("添加到消息", '<div class="insert-choices">' +
        (compactComposer() ? btn("project", esc(workspaceSelection(s).name || "选择项目目录"), "folder") : "") +
        btn("attach", "附加文件（可多选）", "clip") + btn("reference", "@ 引用项目文件（可多选）", "file", "", 'data-value="file"') +
        btn("reference", "/commands 选择命令", "lightning", "", 'data-value="commands"') +
        btn("reference", "/skills 选择技能", "layers", "", 'data-value="skills"') + '</div>');
      return;
    }
    case "remove-attachment":
      removeDraftAttachment(target.dataset.uid);
      return;
    case "clear-attachments":
      clearDraftAttachments();
      return;
    case "reference":
      modal.close();
      if (value === "file") controls.pickFiles();
      else controls.insert(value);
      return;
    case "model":
      if (!target.dataset.node && compactComposer() && document.querySelector(".agent-input")) return configureAgent();
      modelDialog(target.dataset.node);
      break;
    case "node":
      if (s.plan && !s.savingPlan) {
        s.plan.selected = target.dataset.id;
        render();
      }
      break;
    case "add-node": {
      if (!canEdit() || s.plan.nodes.length >= maxSteps) return;
      const n = addNode(s.plan.nodes, s.plan.selected, s.detail.provider || s.agent, s.detail.model);
      s.plan.nodes.push(n);
      s.plan.selected = n.id;
      changedPlan();
      $("node-name").select();
      break;
    }
    case "delete-node": {
      if (!canEdit() || s.plan.nodes.length < 2) return;
      const plan = s.plan;
      promptChoice(
        "删除这个节点？",
        "其他节点对它的依赖也会移除，保存前可撤销修改。",
        () => {
          if (plan !== s.plan || !canEdit()) return;
          plan.nodes = removeNode(plan.nodes, plan.selected);
          plan.selected = plan.nodes[0].id;
          changedPlan();
        },
        "删除"
      );
      break;
    }
    case "reset-plan":
      if (canEdit()) {
        planDrafts.delete(s.id);
        loadPlan();
        render();
      }
      break;
    case "save-plan": {
      if (!canEdit() || !s.plan.dirty) return;
      const invalid = s.plan.nodes.find((n) => !n.name.trim() || !n.instruction.trim());
      if (invalid) {
        s.plan.selected = invalid.id;
        changedPlan();
        $(invalid.name.trim() ? "node-task" : "node-name").focus();
        return notify("请填写节点名称和任务说明。");
      }
      await mutate("edit");
      break;
    }
    case "scan":
      if (desktop) {
        s.scanning = true;
        agentDialog();
        try {
          loadBoard(await rpc("scan"));
        } finally {
          s.scanning = false;
        }
      } else await sync();
      if (modal.open && $("usage-panel")) agentDialog();
      if (s.page === "new") render();
      else refreshRail();
      break;
    case "close":
      modal.close();
      break;
    case "log":
      logFilter = "all";
      dialog("运行记录", '<div id="timeline"></div>');
      refreshLog(true, target.dataset.seq);
      break;
    case "filter-log":
      logFilter = value;
      refreshLog(true);
      break;
    case "jump-entry":
    case "jump-permission": {
      const row = op === "jump-permission" ? $("approvals") :
        $("messages").querySelector(`[data-seq="${Number(target.dataset.seq)}"]`);
      modal.close();
      const group = row?.closest(".tool-group");
      if (group) group.open = true;
      row?.scrollIntoView({ block: "center" });
      if (row) {
        row.classList.add("run-highlight");
        setTimeout(() => row.classList.remove("run-highlight"), 1600);
      }
      break;
    }
    case "project":
      await projectDialog();
      break;
    case "choose-project":
      useWorkspace(target.dataset);
      break;
    case "new-folder":
      dialog(
        "新建项目目录",
        `<p>输入新文件夹名称，然后选择它的上级目录。</p>
        <input class="field" id="folder-name" maxlength="80" aria-label="目录名称" placeholder="目录名称" autofocus>
        <div class="actions">${btn("project", "返回", "", "soft")}${btn("create-folder", "选择位置并创建", "folder", "primary")}</div>`
      );
      break;
    case "first-folder":
    case "add-folder":
    case "create-folder": {
      if (op === "first-folder") {
        if (s.page !== "new" || s.offline || sending) return;
        pickerTarget = undefined;
      }
      if (!desktop) break;
      const name = op === "create-folder" ? $("folder-name").value.trim() : undefined;
      if (name === "") return notify("请先输入新目录名称。");
      target.disabled = true;
      try {
        const ws = await rpc("workspace.add", { name });
        if (ws) {
          upsertWorkspaceLocal(ws);
          useWorkspace(ws);
        }
      } finally {
        target.disabled = false;
      }
      break;
    }
    case "pin-workspace":
      await pinWorkspace(target.dataset.id, target.dataset.pinned !== "1");
      break;
    case "move-workspace":
      await moveWorkspace(target.dataset.id, target.dataset.dir);
      break;
    case "unregister":
      if (!desktop) break;
      dialog(
        "撤销目录授权？",
        `<p>磁盘文件会保留。使用此目录的会话和计划将无法继续读写，已经运行的进程不受影响。</p><div class="actions">${btn("project", "返回", "", "soft")}${btn("remove-folder", "撤销授权", "", "danger", `data-id="${esc(target.dataset.id)}"`)}</div>`
      );
      break;
    case "remove-folder":
      if (!desktop) break;
      s.workspaces = await rpc("workspace.remove", { id: target.dataset.id });
      if (s.workspaceId === target.dataset.id) {
        s.workspaceId = "";
        s.project = "";
      }
      render();
      await projectDialog();
      break;
    case "attach":
      if (modal.open) modal.close();
      $("file")?.click();
      break;
    case "node-accounts":
      return configureNodeAccounts();
    case "team-setup":
      return setupTeam();
    case "use-team-draft":
      if (!heldTeamDraft()) return;
      s.teamDraftTargets.delete(s.id);
      rememberDraft(draftKey(),s.draft);
      updateSubmit();
      return $("prompt")?.focus();
    case "team-instruct":
      if (!collaborating(s.detail) || !chooseTeamRecipient(s, "steer:" + target.dataset.task))
        return notify("该任务已结束，请重新选择发送目标。");
      updateSubmit();
      return $("prompt")?.focus();
    case "send":
      if (heldTeamDraft()) return notify("请先将草稿转为普通消息。");
      if (collaborating(s.detail)) {
        const route = teamComposer(s);
        if (route.disabled) return notify(route.hint);
        return teamUI.amend(s.draft, route);
      }
      if (s.mode !== "team" && teamPrefix.test(s.draft.trim())) return setupTeam();
      if (s.followRecommendation && !s.taskOptions) {
        const suggestion = draftRecommendation(s, workspaceSelection(s));
        if (suggestion?.mode === "team") return setupTeam({ suggested: true });
      }
      await mutate("send");
      break;
    case "cmd": {
      const cmd = target.dataset.cmd;
      if (s.plan?.dirty) return notify("请先保存或撤销工作流修改。");
      const { revision } = s.detail,
        id = s.id;
      if (["confirm", "cancel", "review"].includes(cmd))
        promptChoice(
          { confirm: "执行这份计划？", cancel: "停止工作流？", review: "独立复核这段会话？" }[cmd],
          {
            confirm:
              (s.detail.workspace_id ? "将授权执行节点读写所选项目目录。" : "") +
              "按依赖顺序调用各节点的模型，可能消耗模型额度。",
            cancel:
              s.detail.status === "generating"
                ? "将停止生成工作流计划。"
                : "进行中的节点会收到中断请求，未开始的节点将取消。",
            review:
              "使用 " +
              agents[s.detail.provider] +
              " 的独立会话复核，模型为" +
              (s.detail.model ? " " + s.detail.model : "默认模型") +
              "，可能消耗模型额度。",
          }[cmd],
          () => {
            if (id === s.id && revision === s.detail.revision) void mutate(cmd);
            else notify("任务状态已改变，请重新核对。");
          },
          "确认"
        );
      else await mutate(cmd);
      break;
    }
    case "handoff":
      await handoff();
      break;
    case "recover-chat": {
      const session = s.detail;
      if (!session?.recovery || sending || s.offline) break;
      const { session_id: id, revision, provider, mode } = session;
      const fresh = document.createElement("input");
      fresh.type = "checkbox";
      const scope = receiptScope();
      promptChoice("继续原任务？", "将使用原 Agent 的普通权限核对进度并继续剩余工作。不会重发附件或自动执行排队消息。", async () => {
        if (scope !== receiptScope() || s.offline) return notify("连接已变化，请重新核对主机。");
        if (sending || id !== s.id || s.detail?.revision !== revision) return notify("会话已变化，请刷新后重试。");
        sending = true;
        try {
          const body = { id, revision, provider, mode: mode === "full" ? "default" : mode,
            action: "send", recover: true, ...(fresh.checked && {fresh_context:true}), request_id: crypto.randomUUID(), tail_turns: pageTurns };
          await (s.sendReceipts ? decisions.send(body) : rpc("session.command",body));
        } catch (error) { notify(error.message || "未收到续作回执，请先核对会话进度。"); }
        finally { sending = false; schedule(0); }
      }, "核对并继续");
      if (session.recovery.can_start_fresh) {
        const choice = document.createElement("label");
        choice.className = "remember-grant";
        choice.append(fresh, "原生会话已失效，改用新会话并交接近期上下文");
        modal.querySelector(".actions")?.before(choice);
      }
      break;
    }
    case "reuse-message": {
      const lastUser = s.detail?.events?.findLast((e) => e.kind === "user");
      const text = lastUser ? (splitUserAttachmentDisplay(lastUser).text || lastUser.text) : "";
      if (!text || !$("prompt")) break;
      const fill = () => {
        $("prompt").value = text;
        writePrompt();
        $("prompt").focus();
      };
      if ($("prompt").value.trim())
        promptChoice("替换草稿？", "会把上次输入的内容放回输入框，已有草稿将被覆盖。", fill, "替换草稿");
      else fill();
      break;
    }
    case "connection-info": {
      const info = mobile?.connection;
      if (!info) return;
      const label = info.emqx ? "国内中继 · EMQX" : info.line ? "公网中继 · 线路 " + info.line + " / " + info.count : document.body.dataset.link;
      const routeCount = info.count + (info.hasEmqx ? 1 : 0);
      dialog("连接详情", `<div class="connection-info"><strong>${esc(document.body.dataset.computer)}</strong>
        <p>${esc(label)} · 建立连接用时 ${info.elapsed} 毫秒</p>
        <p>${routeCount > 1 ? "已启用自动切换。当前线路中断时，会尝试另一条中继。" : routeCount === 1 ? "当前电脑提供一条中继线路。" : "当前使用直连。"}</p>
        ${btn("logout", "切换电脑", "monitor", "soft")}</div>`);
      break;
    }
    case "logout":
      await draftVault?.close(true);
      draftVault=mountedDraft=undefined;
      rememberPosition("","");
      await logout();
      break;
    case "pair":
      await connect($("pair-code").value.trim());
      modal.close();
      await boot();
      break;
    case "pair-e2ee": {
      const link = ($("pair-e2ee-link")?.value || "").trim();
      await connectBrowserE2EE({ invite: link });
      modal.close();
      await boot();
      break;
    }
    case "pair-e2ee-host": {
      await connectBrowserE2EE({ hostId: target.dataset.id || "" });
      modal.close();
      await boot();
      break;
    }
    case "forget-e2ee-host": {
      await forgetBrowserHost(target.dataset.id || "");
      showPairing();
      break;
    }
    default:
      if (op.startsWith("phone")) await phoneDialog(op.split("-")[1], target.dataset.id);
  }
}
document.addEventListener("change",e=>{
  const t = /** @type {HTMLSelectElement} */ (e.target);
  if(t.id!=="attention-project") return;
  s.inboxProject=t.value;
  $("results").innerHTML=list(s,$("filter").value);
});
document.addEventListener("click", (e) => {
  const target = /** @type {HTMLElement | null} */ (/** @type {Element} */ (e.target).closest("[data-do]"));
  if (target) {
    e.preventDefault();
    click(target).catch((err) => {
      if (target.dataset.do === "pair" || target.dataset.do === "pair-e2ee" || target.dataset.do === "pair-e2ee-host") {
        if ($("pair-issue")) $("pair-issue").textContent = err.message;
        else notify(err.message);
      } else notify(err.message);
    });
  }
  if (e.target === modal && active) {
    const box = modal.getBoundingClientRect();
    if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom)
      modal.close();
  }
});
document.addEventListener("compositionstart", (event) => {
  if (event.target === $("prompt")) {
    promptHistory.cancelPending();
    composingPrompt = event.target;
  }
});
function finishComposition(event) {
  if (event.target !== composingPrompt) return;
  composingPrompt = undefined;
  if (!redrawAfterComposition) return;
  redrawAfterComposition = false;
  // The final input event can follow compositionend in Android WebView.
  requestAnimationFrame(() => {
    if (event.target === $("prompt") && !composingPrompt) { writePrompt(); render(); }
  });
}
document.addEventListener("compositionend",finishComposition);
document.addEventListener("focusout",finishComposition);
document.addEventListener("input", (e) => {
  const t = /** @type {HTMLInputElement | HTMLTextAreaElement} */ (e.target);
  if (canEdit() && ["node-name", "node-task"].includes(t.id)) {
    const node = s.plan.nodes.find((n) => n.id === s.plan.selected);
    if (t.id === "node-name") {
      node.name = t.value;
      document.querySelector('.step[aria-pressed="true"] strong').textContent = node.name || "未命名节点";
    } else node.instruction = t.value;
    changedPlan(false);
  }
  if (t.id === "prompt") editPrompt();
  if (t.classList?.contains("queue-edit") && s.queueUI?.edit?.id === t.dataset.item)
    s.queueUI.edit.text = t.value;
  if (t.id === "filter") $("results").innerHTML = list(s, t.value.trim());
});
document.addEventListener("change", async (e) => {
  const t = /** @type {HTMLInputElement} */ (e.target);
  if (t.id === "tm-auto-route") {
    s.followRecommendation = t.checked;
    updateSubmit();
    try { localStorage.setItem("ade.followRecommendation", t.checked ? "1" : "0"); }
    catch { notify("设置仅在当前页面生效。"); }
  }
  if (t.id === "tm-compose-target" && collaborating(s.detail)) {
    chooseTeamRecipient(s, t.value);
    updateSubmit();
  }
  if (canEdit() && t.id === "workflow-parallelism") {
    s.plan.parallelism = Number(t.value);
    planDrafts.set(s.id, s.plan);
  }
  if (canEdit() && t.name === "upstream") {
    const node = s.plan.nodes.find((n) => n.id === s.plan.selected);
    node.depends_on = [.../** @type {NodeListOf<HTMLInputElement>} */ (document.querySelectorAll('input[name="upstream"]:checked'))].map((el) => el.value);
    changedPlan();
  }
  if (t.id === "file" && t.files?.length) {
    const files = [...t.files];
    t.value = "";
    void uploadFiles(files);
  }
});
document.addEventListener("dragover", (e) => {
  if (!e.dataTransfer?.types?.includes("Files")) return;
  const composerEl = /** @type {HTMLElement | null} */ (/** @type {Element | null} */ (e.target)?.closest?.(".composer"));
  if (!composerEl || !$("file")) return;
  e.preventDefault();
  composerEl.classList.add("drag-over");
});
document.addEventListener("dragleave", (e) => {
  const composerEl = /** @type {HTMLElement | null} */ (/** @type {Element | null} */ (e.target)?.closest?.(".composer"));
  if (composerEl && !composerEl.contains(/** @type {Node | null} */ (e.relatedTarget))) {
    composerEl.classList.remove("drag-over");
  }
});
document.addEventListener("drop", (e) => {
  const composerEl = /** @type {HTMLElement | null} */ (/** @type {Element | null} */ (e.target)?.closest?.(".composer"));
  if (!composerEl || !$("file")) return;
  composerEl.classList.remove("drag-over");
  if (!e.dataTransfer?.files?.length) return;
  e.preventDefault();
  void uploadFiles([...e.dataTransfer.files]);
});
let dragWsId = "";
/** @type {{ targetId: string; pos: "before" | "after" } | null} */
let dragDropTarget = null;
function clearWsDropMarks() {
  for (const el of $("rail")?.querySelectorAll(".ws-drop-before, .ws-drop-after") || []) {
    el.classList.remove("ws-drop-before", "ws-drop-after");
  }
}
function clearWsDragState() {
  dragWsId = "";
  dragDropTarget = null;
  clearWsDropMarks();
  for (const el of $("rail")?.querySelectorAll(".ws-dragging") || []) {
    el.classList.remove("ws-dragging");
  }
}
document.addEventListener("dragstart", (e) => {
  const el = /** @type {Element | null} */ (e.target);
  if (el?.closest?.("button")) return;
  const sum = /** @type {HTMLElement | null} */ (el?.closest?.("summary[data-rail-workspace]"));
  if (!sum) return;
  const id = sum.dataset.railWorkspace || "";
  if (!id || s.offline) {
    e.preventDefault();
    return;
  }
  dragWsId = id;
  dragDropTarget = null;
  sum.closest("[data-ws-group]")?.classList.add("ws-dragging");
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/x-ade-workspace", id);
  }
});
document.addEventListener("dragover", (e) => {
  if (!dragWsId) return;
  const groupEl = /** @type {HTMLElement | null} */ (/** @type {Element | null} */ (e.target)?.closest?.("#rail [data-ws-group]"));
  if (!groupEl) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
  const targetId = groupEl.dataset.wsGroup || "";
  if (!targetId || targetId === dragWsId) {
    clearWsDropMarks();
    dragDropTarget = null;
    return;
  }
  const sumRect = (groupEl.querySelector("summary") || groupEl).getBoundingClientRect();
  /** @type {"before" | "after"} */
  const pos = e.clientY < sumRect.top + sumRect.height / 2 ? "before" : "after";
  const dragPinned = Boolean(s.workspaces.find((w) => w.id === dragWsId)?.pinned);
  const targetPinned = groupEl.dataset.wsPinned === "1";
  let indicatorEl = groupEl;
  /** @type {"before" | "after"} */
  let indicatorPos = pos;
  if (!dragPinned && targetPinned) {
    const firstUnpinned = /** @type {HTMLElement | null} */ ($("rail")?.querySelector('[data-ws-group][data-ws-pinned="0"]'));
    if (firstUnpinned) {
      indicatorEl = firstUnpinned;
      indicatorPos = "before";
    }
  } else if (dragPinned && !targetPinned) {
    const pinnedEls = [...($("rail")?.querySelectorAll('[data-ws-group][data-ws-pinned="1"]') || [])];
    const lastPinned = /** @type {HTMLElement | null} */ (pinnedEls[pinnedEls.length - 1] || null);
    if (lastPinned) {
      indicatorEl = lastPinned;
      indicatorPos = "after";
    }
  }
  clearWsDropMarks();
  indicatorEl.classList.add(indicatorPos === "before" ? "ws-drop-before" : "ws-drop-after");
  dragDropTarget = { targetId, pos };
});
document.addEventListener("drop", (e) => {
  if (!dragWsId) return;
  const rail = /** @type {Element | null} */ (e.target)?.closest?.("#rail");
  const dragged = dragWsId;
  const info = dragDropTarget;
  clearWsDragState();
  if (!rail || !info) return;
  e.preventDefault();
  const nextIds = reorderWorkspaceIds(s.workspaces, dragged, info.targetId, info.pos);
  if (nextIds) void reorderWorkspaces(nextIds);
});
document.addEventListener("dragend", () => {
  if (dragWsId) clearWsDragState();
});
document.addEventListener("paste", (e) => {
  const target = /** @type {HTMLElement | null} */ (e.target);
  if (target?.id !== "prompt" || !$("file") || !e.clipboardData?.files?.length) return;
  e.preventDefault();
  void uploadFiles([...e.clipboardData.files]);
});
document.addEventListener("keydown", (e) => {
  const t = /** @type {HTMLElement} */ (e.target);
  if (e.isComposing || e.keyCode === 229 || (composingPrompt && t === composingPrompt)) return;
  if (document.querySelector("dialog[open]:not(#modal)")) return;
  if (modal.open) {
    if (e.key === "Enter" && t.matches("input")) /** @type {HTMLElement | null} */ (modal.querySelector(".primary"))?.click();
    return;
  }
  if (controls.keydown(e)) return;
  if (t.id === "prompt" && (e.key === "ArrowUp" || e.key === "ArrowDown") &&
      prefs().shortcuts && s.detail?.session_id && !collaborating(s.detail) && !heldTeamDraft() && !sending) {
    return void promptHistory.navigate(e, s.detail);
  }
  if (t.classList?.contains("queue-edit")) {
    if (e.key === "Escape") {
      e.preventDefault();
      return invoke("queue-cancel");
    }
    if (e.key === "Enter" && !e.shiftKey &&
        (e.ctrlKey || e.metaKey || (prefs().submit === "enter" && !matchMedia("(pointer:coarse)").matches))) {
      e.preventDefault();
      /** @type {HTMLElement | null} */ (t.closest(".queue-line")?.querySelector('[data-value="edit"]'))?.click();
    }
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key === ",") {
    e.preventDefault();
    return invoke("settings");
  }
  if (prefs().shortcuts && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "l" && $("prompt")) {
    e.preventDefault();
    return $("prompt").focus();
  }
  if (
    e.key === "Enter" &&
    !e.shiftKey &&
    t.id === "prompt" &&
    (e.ctrlKey || e.metaKey || (prefs().submit === "enter" && !matchMedia("(pointer:coarse)").matches))
  ) {
    e.preventDefault();
    /** @type {HTMLElement | null} */ (document.querySelector(".submit"))?.click();
  }
  if (prefs().shortcuts && (e.ctrlKey || e.metaKey) && e.key === "\\") {
    e.preventDefault();
    toggleWorkbench(s, wbActions());
    return;
  }
  if (prefs().shortcuts && (e.ctrlKey || e.metaKey) && ["n", "k"].includes(e.key.toLowerCase())) {
    e.preventDefault();
    /** @type {HTMLElement | null} */ (document.querySelector(e.key.toLowerCase() === "n" ? '[data-do="new"]' : '[data-do="search"]'))?.click();
  }
});
modal.addEventListener("cancel", (e) => {
  if (!active || returnToSheet()) e.preventDefault();
});
modal.addEventListener("close", () => {
  if (modal.open) return;
  if ($("team-dialog")?.open) teamUI.sync();
  lastLog = "";
  $("timeline")?.replaceChildren();
});
if (mobile) window.adeBack = () => {
  if (surfaceBack() || exitChart()) return true;
  if (modal.open && $("model-list")?.hasAttribute("data-team-picker")) { modal.close(); return true; }
  if (continuity?.closeReader()) return true;
  if (closePreview()) return true;
  if (deliveryBack()) return true;
  if (railMenu.back()) return true;
  if (teamUI.back()) return true;
  if (deskBack()) return true;
  if (returnToSheet() || settingsBack() || controls.back()) return true;
  if (modal.open && active) { modal.close(); return true; }
  if (document.body.classList.contains("drawer")) { document.body.classList.remove("drawer"); return true; }
  if (workbenchBack()) return true;
  if (reviewBack()) return true;
  if (!active) return false;
  if (s.page === "session" || s.page === "plan") { change("all"); return true; }
  if (s.page !== "new" || s.mode !== "single") { change("new"); return true; }
  return false;
};
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) { schedule(0); void reconcileSend(true); }
});
androidPort(async (route, data) => {
  if (route === "team") {
    drafts.set("new:team", data?.goal || drafts.get("new:team") || "");
    if (data?.goal) draftVault?.save(s.workspaceId || "","new:team",data.goal);
    loadBoard(await rpc("overview"));
    change("new", null, "team");
  } else if (route === "history") change("all");
  else if (route !== "legacy") await openRecord(data.id);
});
async function boot() {
  unsubscribe?.();
  // Native Android uses its opt-in Keystore cache. HTTP, E2EE browser and
  // desktop renderers use a local, non-extractable per-origin IDB key.
  draftVault = window.AdePhone ? continuity?.draftVault : await chatDrafts(receiptScope(),{warning:notify});
  const resume = activeDraft() || continuity?.position();
  active = true;
  document.body.classList.remove("unpaired");
  change("new");
  unsubscribe = sessionUpdates(receive, (ready) => {
    const wasLive = live;
    live = ready;
    if (mobile && !ready) {
      clearTimeout(timer);
      urgent = false;
      markOffline();
      return;
    }
    if (ready && mobile) { refreshRail(); void reconcileSend(true); }
    // Returning to the foreground asks for a forced sync before the Android
    // link is back. That leaves `urgent` set with nothing scheduled, which
    // would make a plain request here a no-op. A reconnect always syncs.
    if (ready !== wasLive && !desktop) requestSync(!!mobile);
  });
  await sync();
  if (resume && !continuity?.routed() && s.page==="new" && !sending && !s.offline && !opening &&
      (!resume.workspace || s.workspaces.some(w=>w.id===resume.workspace))) {
    if (resume.id.startsWith("new:")) {
      s.workspaceId=resume.workspace;
      s.project=s.workspaces.find(w=>w.id===resume.workspace)?.name || "";
      change("new",null,resume.id==="new:team"?"team":"single");
    } else if (s.rows.some(row=>row.session_id===resume.id && (row.workspace_id || "")===resume.workspace && !row.archived)) {
      await openRecord(resume.id).catch(()=>notify("原会话暂时无法打开，草稿已保留。"));
    }
  }
  if (s.page==="new" && s.mode==="single" && !s.workspaceId && s.sendReceipts) {
    const key=draftKey(), draft=s.draft;
    const prior=await receipts.priorWorkspace(key,draft);
    const project=s.workspaces.find(w=>w.id===prior);
    if (project && s.page==="new" && !s.workspaceId && draftKey()===key && draft===s.draft) {
      s.workspaceId=project.id;
      s.project=project.name;
      render();
    }
  }
  if(desktop) await openPending();
  if (desktop && s.page === "new" && !s.draft && !s.workspaceId) {
    const id = await rpc("workspace.initial").catch(() => "");
    const project = s.workspaces.find(w => w.id === id);
    if (project && s.page === "new" && !s.draft && !s.workspaceId) {
      s.workspaceId = id;
      s.project = project.name;
      render();
    }
  }
}
function clearWorkspace() {
  promptHistory.reset();
  railMenu.close();
  teamUI.close();
  teamPending = null;
  controls.clear();
  closeWorkbench(false);
  clearReview();
  recentSessions.clear();
  menus.clear();
  closePreview();
  unsubscribe?.();
  unsubscribe = null;
  live = false;
  cancelPaint();
  generation++;
  active = false;
  urgent = false;
  opening = 0;
  lastBoard = "";
  lastLog = "";
  pending = null;
  void draftVault?.close(true);
  draftVault = mountedDraft = undefined;
  rememberPosition("","");
  draftScopes.clear();
  parkedChips.clear();
  draftAttachments.clear();
  draftContextChips.clear();
  drafts.clear();
  s.teamDraftTargets.clear();
  s.sendReceipts = false;
  s.taskOptions = undefined;
  s.branchTask = s.temporaryProfile = s.accountProfiles = false;
  lastDecisionCheck = 0;
  composingPrompt = undefined;
  redrawAfterComposition = false;
  adjustKeyboard();
  planDrafts.clear();
  clearTimeout(timer);
  clearTimeout(notice);
  $("toast").hidden = true;
  $("toast").textContent = "";
  modal.close();
  modal.replaceChildren();
  Object.assign(s, {
    id: "",
    permissions: [],
    responding: new Set(),
    rows: [],
    agents: [],
    detail: null,
    project: "",
    workspaceId: "",
    workspaces: [],
    plan: null,
    models: {},
    draft: "",
    offline: false,
  });
  for (const name of ["top", "page", "rail"]) $(name).replaceChildren();
  $("shell").classList.remove("offline");
}
function showPairing() {
  clearWorkspace();
  document.body.classList.add("unpaired");
  const isIosBrowser = /iPhone|iPad|iPod/i.test(navigator.userAgent || "") && !window.AdePhone;
  const isStandalone = matchMedia("(display-mode: standalone)").matches || Boolean(/** @type {any} */ (navigator).standalone);
  const iosPwaTip = isIosBrowser && !isStandalone
    ? '<p style="margin:8px 0 0;color:var(--muted);font-size:12px">提示：在 Safari 点击「分享 → 添加到主屏幕」即可全屏 PWA 使用。</p>'
    : "";
  const e2eeSection = browserE2EEAvailable()
    ? '<hr style="margin:16px 0;border:0;border-top:1px solid var(--line)">' +
      '<div id="pair-e2ee-section">' +
      '<h3 style="margin:0 0 6px;font-size:14px">跨网 E2EE 直连（iOS / 浏览器免装 App）</h3>' +
      '<p style="margin:0 0 8px;color:var(--muted);font-size:12.5px">粘贴电脑「手机连接」或 <code>ade serve --e2ee</code> 生成的 <code>mymate://pair#...</code> 链接，使用端到端加密中继或 EMQX 直连电脑。</p>' +
      '<div id="pair-e2ee-saved"></div>' +
      '<input class="field" id="pair-e2ee-link" autocomplete="off" placeholder="mymate://pair#...">' +
      '<div class="actions">' + btn("pair-e2ee", "E2EE 链接配对", "shield", "soft") + '</div>' +
      iosPwaTip +
      '</div>'
    : !desktop && !window.AdePhone
      ? '<p style="margin:12px 0 0;color:var(--muted);font-size:12px">当前为非 HTTPS 网页，可使用上方 8 位配对码；如需 iOS / PWA 跨网 E2EE 持久化，请通过 HTTPS 或 localhost 打开。</p>' + iosPwaTip
      : "";
  dialog(
    "连接 My Mate ADE",
    '<p>在桌面端打开「手机连接」（或查看 ade serve 终端输出），输入 8 位一次性配对码。</p><input class="field" id="pair-code" autocomplete="one-time-code" maxlength="8" inputmode="numeric" placeholder="配对码" autofocus><p id="pair-issue" class="warn"></p><div class="actions">' +
      btn("pair", "连接电脑", "phone", "primary") +
      "</div>" +
      e2eeSection
  );
  modal.querySelector(".square").remove();
  if (browserE2EEAvailable()) {
    void listBrowserHosts().then((hosts) => {
      const box = $("pair-e2ee-saved");
      if (!box || !hosts.length) return;
      box.innerHTML =
        '<div style="display:grid;gap:6px;margin-bottom:10px">' +
        hosts.map((h) =>
          `<div class="row" style="justify-content:space-between;padding:6px 8px;border:1px solid var(--line);border-radius:10px">` +
          `<span><strong>${esc(h.name)}</strong><small style="display:block;color:var(--muted)">${h.emqx ? "国内中继 + E2EE" : "端到端加密连接"}</small></span>` +
          `<div class="row" style="gap:4px">${btn("pair-e2ee-host", "连接", "phone", "primary", `data-id="${esc(h.id)}"`)}${btn("forget-e2ee-host", "移除", "", "quiet", `data-id="${esc(h.id)}"`)}</div>` +
          `</div>`
        ).join("") +
        "</div>";
    }).catch(() => {});
  }
}
window.addEventListener("ade-unpaired", showPairing);
window.addEventListener("pagehide",()=>{void draftVault?.flush();});
window.addEventListener("ade-locked", (/** @type {any} */ event) => {
  railMenu.close();
  teamUI.close();
  controls.clear();
  closeWorkbench(false);
  clearReview();
  recentSessions.clear();
  menus.clear();
  closePreview();
  deliveryBack(true);
  deskBack(true);
  if (event.detail?.terminal) clearWorkspace();
});
try {
  await connect();
  continuity?.restore();
  await boot();
} catch (e) {
  if (mobile && window.AdePhone) {
    dialog(
      "连接失败",
      "<p>请更新 Android System WebView 并核对配对链接后重试。</p>" +
        btn("logout", "返回电脑列表", "back", "primary")
    );
    modal.querySelector(".square").remove();
  } else if (desktop) notify(e.message);
  else showPairing();
}
