// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { esc } from "./views.js";
import { playbookFile } from "./team-state.js";

const TABS = [
  ["playbooks", "DAG 蓝图"],
  ["mcp", "受控 MCP"],
  ["hooks", "通知 Hooks"],
  ["adapters", "扩展 Agent"],
  ["plugins", "插件包"],
];

const CHANNEL_LABELS = {
  feishu: "飞书机器人",
  dingtalk: "钉钉机器人",
  wecom: "企业微信",
  webhook: "自定义 Webhook",
};

const SOURCE_LABELS = {
  builtin: "内置",
  user: "自定义",
  project: "项目 .ade",
  plugin: "插件包",
};

/** @param {unknown} raw */
export function isRunnableCliCommand(raw) {
  if (typeof raw !== "string") return false;
  const cmd = raw.trim();
  if (!cmd || cmd.length > 260 || /[\r\n\0\t]/.test(cmd) || !/^[\x20-\x7E]+$/.test(cmd)) return false;
  return !/^https?:\/\//i.test(cmd) && !/[|;&<>`$%]/.test(cmd);
}

/**
 * Rewrites a bare leading CLI name to the managed binary path when installed outside PATH.
 * @param {{ command?: string, managed_binary_path?: string } | undefined} target
 * @param {string} rawCmd
 * @param {boolean} [isWindows]
 */
export function resolveAdapterTerminalCommand(
  target,
  rawCmd,
  isWindows = /Windows/i.test(globalThis.navigator?.userAgent || "")
) {
  const cmd = String(rawCmd || "").trim();
  const managed = target?.managed_binary_path || (target?.command && /[\\/]/.test(target.command) ? target.command : "");
  if (!managed || !cmd) return cmd;
  const parts = cmd.split(/\s+/);
  const first = parts[0].toLowerCase().replace(/\.(?:exe|cmd|bat|bin)$/i, "");
  const binBase = managed.replace(/^.*[\\/]/, "").toLowerCase().replace(/\.(?:exe|cmd|bat|bin)$/i, "");
  if (!first || first !== binBase) return cmd;
  const entry = /\s/.test(managed) ? (isWindows ? `& "${managed}"` : `"${managed}"`) : managed;
  return [entry, ...parts.slice(1)].join(" ");
}

// A discovered program, runner or environment variable is not a successful model call.
export function adapterSetup(item, preset = item, failedTest = false) {
  const m = item.matrix || {};
  const v = item.verification;
  const acp = item.kind === "acp";
  const saved = typeof item.enabled === "boolean";
  const key = item.api_key_env;
  const runner = m.runner_command || (["uvx", "npx"].includes(item.command) ? item.command : "");
  const step = (action, label, hint) => ({ action, label, hint });
  if (saved && !item.enabled) return step("enable", "已暂停", "启用后可继续检查接入状态。");
  if (item.probe_restricted || v?.probe_restricted || item.readiness_state === "probe_restricted")
    return step("probe", "探测受限", acp ? "当前环境限制启动命令。请在允许启动该程序的主机上重试。" : "当前环境限制网络探测。请检查主机网络与代理后重试。");
  if (key && (item.auth_rejected || (v?.status === "error" && (v.auth_rejected || [401, 403].includes(v.http_status)))))
    return step("key", "凭据被拒绝", `请核对主机环境变量 ${key} 与服务权限，重启 ADE 后重新探测。`);
  if (key && !(item.api_key_present ?? item.auth_configured ?? false))
    return step("key", "缺少凭据", `在电脑上设置环境变量 ${key}，重启 ADE 后再探测。无需在这里粘贴密钥。`);
  if (acp && runner && !(item.binary_present ?? item.runner_ready ?? m.runner_available))
    return step("runner", "缺少启动工具", `请先安装 ${runner === "npx" ? "Node.js（含 npx）" : "uv（含 uvx）"}，再刷新检测。`);
  if (acp && !runner && !(item.binary_present ?? item.command_found ?? m.install_detected ?? m.managed_installed))
    return step("install", "待安装", preset?.archive_url && !preset.can_auto_install
      ? "下载并解压后，用「自定义」填写可执行文件路径。" : "在电脑上安装 CLI，完成后刷新检测。");
  if (item.verification_stale) return step("probe", "验证已失效", "请重新探测当前配置。");
  if (saved && failedTest && (!v || v.status === "verified")) return step("retry", "首答未通过", acp
    ? "请确认 CLI 已登录并支持当前模型，重新探测或重试首答。" : "请核对模型、服务地址和访问权限，重新探测或重试首答。");
  if (v?.status === "verified" && m.protocol_verified === true) {
    if (!saved) return step("add", "协议已通过", "添加到 ADE 后，可用一次真实对话确认模型能否回复。");
    if (m.task_verified === true) return step("use", "已验证首答", "在新会话的模型列表中选择此 Agent。");
    return step("test", "协议已通过", "请测试首答，确认当前模型能回复。测试将发送一条简短消息，可能计费。");
  }
  if (acp && runner) return step("probe", "按需启动", `探测时 ${runner} 可能下载并运行软件包。请先在详情中核对来源。`);
  if (acp && isRunnableCliCommand(preset?.login_hint))
    return step("login", v?.status === "partial" ? "握手未通过" : "已发现命令", "首次使用请先登录。已登录可直接探测，确认 CLI 支持 ACP。");
  if (!acp && !key && item.id === "ollama-local")
    return step("probe", item.service_reachable === false ? "服务未连接" : "待检查服务", `请在电脑上启动 Ollama 并准备模型 ${item.model}，再探测本机服务。`);
  return step("probe", v && v.status !== "verified" ? "探测未通过" : key ? "已发现凭据" : acp ? "已发现命令" : "待探测",
    acp ? "完成 CLI 所需的授权后，探测 ACP 协议。" : "探测将请求服务的模型列表，验证端点是否可访问。");
}

export function adapterCatalog({ items = [], presets = [], top_ids = [] }, failed = new Set()) {
  const savedById = new Map(items.map(a => [a.id, a]));
  const presetById = new Map(presets.map(p => [p.id, p]));
  const ids = new Set([...savedById.keys(), ...top_ids, ...presetById.keys()]);
  return [...ids].flatMap(id => {
    const saved = savedById.get(id);
    const preset = presetById.get(id);
    const item = saved || preset;
    if (!item) return [];
    const setup = adapterSetup(item, preset, failed.has(id));
    const suggested = Boolean(saved || top_ids.includes(id) || item.command_found || item.auth_configured || item.verification);
    return [{ item, preset, saved: Boolean(saved), suggested, setup }];
  });
}

export function templatePreview(result) {
  const {bundle:{playbook:pb,publication,sha256},action,previous_version}=result;
  const label = {add:"确认安装",replace:"替换本机版本",downgrade:"本机版本较新",unchanged:"已安装相同版本"}[action];
  const list = (items, fallback="无") => items.length ? items.map(esc).join("、") : fallback;
  const blocked = action === "unchanged" || action === "downgrade";
  return '<article class="tm-perm-row template-preview"><h3>'+esc(pb.name)+'</h3><p>'+esc(pb.description)+'</p>'+
    '<small>'+esc(publication.author)+' · v'+esc(publication.version)+' · '+list(publication.tags,"无标签")+'</small>'+
    '<p class="tm-note">'+(result.packaged ? "已校验包内容。作者信息由分享者填写，未认证。" : "旧版蓝图没有原始校验值，请检查以下内容。")+
    ' 安装只保存蓝图，不启动任务或授予权限。</p>'+
    (previous_version ? '<p>本机版本 v'+esc(previous_version)+' · '+esc(label)+'</p>' : "")+
    '<p><strong>申请写入</strong> '+(result.writes.map(row=>esc(row.node)+"（"+list(row.paths,"未限定路径")+"）").join("、") || "无")+'</p>'+
    '<p><strong>Skills</strong> '+list(result.skills)+'　<strong>MCP</strong> '+list(result.mcp_servers)+'</p>'+
    '<p><strong>逐节点审核</strong> '+list(result.review_steps)+'　<strong>审核策略</strong> '+esc(pb.reviewPolicy)+'</p>'+
    '<ol>'+pb.nodes.map(n=>'<li><strong>'+esc(n.name)+'</strong> · '+(n.kind==="write" ? "写入" : "检查")+' · '+esc(n.agent||"按任务选择")+
      '<div>'+esc(n.instruction)+'</div><small>上游 '+list(n.depends_on)+'</small></li>').join("")+'</ol>'+
    '<details><summary>完整模板与 SHA-256</summary><pre>'+esc(JSON.stringify(result.bundle,null,2))+'</pre></details>'+
    '<code>'+esc(sha256)+'</code><div class="tm-actions">'+
    '<button type="button" class="soft" data-pb-back>返回目录</button>'+
    '<button type="button" class="primary" data-pb-confirm '+(blocked ? "disabled" : "")+'>'+esc(label)+'</button></div></article>';
}

function downloadPlaybook(file,name) {
  const blob = new Blob([JSON.stringify(file,null,2)+"\n"], {type:"application/json"});
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href=url; a.download=name; a.click();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}

export function openEcosystem({ s, rpc, dialog, notify, applyPlaybook, desktop, initialTab = "playbooks", onChanged, runInTerminal = null }) {
  const failedTests = new Set();
  let adapterSearch = "", adapterFilter = "suggested";
  let adapterRevision = 0;
  let tab = TABS.some(([id]) => id === initialTab) ? initialTab : "playbooks";
  let selectedWs = s.detail?.workspace_id || s.workspaceId || s.workspaces?.[0]?.id || "";
  /** @type {HTMLDialogElement | null} */
  const modal = /** @type {HTMLDialogElement | null} */ (document.getElementById("modal"));
  /** @param {string} id */
  const field = (id) => /** @type {HTMLInputElement | HTMLSelectElement | null} */ (document.getElementById(id));
  /** @param {string} id */
  const fieldVal = (id) => (field(id)?.value || "").trim();
  /** @param {string} id */
  const checked = (id) => Boolean(/** @type {HTMLInputElement | null} */ (document.getElementById(id))?.checked);

  async function renderTab() {
    const nav = `<div class="tm-seg eco-tabs" role="tablist" aria-label="扩展生态分类">${TABS.map(([id, label]) =>
      `<button type="button" role="tab" data-eco-tab="${id}" aria-selected="${tab === id}">${label}</button>`
    ).join("")}</div>`;
    dialog("扩展生态", `<div class="ops-modal ops-wide">${nav}<div id="eco-body" class="tm-list"><p class="tm-note">正在加载…</p></div></div>`);
    for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (modal.querySelectorAll("[data-eco-tab]"))) {
      b.onclick = () => { tab = b.dataset.ecoTab || "playbooks"; void renderTab(); };
    }
    const body = document.getElementById("eco-body");
    if (!body) return;
    try {
      if (tab === "playbooks") await drawPlaybooks(body);
      else if (tab === "mcp") await drawMcp(body);
      else if (tab === "hooks") await drawHooks(body);
      else if (tab === "adapters") await drawAdapters(body);
      else await drawPlugins(body);
    } catch (err) {
      if (body.isConnected) body.innerHTML = `<p class="tm-note">${esc(err.message || "加载失败。")}</p>`;
    }
  }

  async function drawPlaybooks(body) {
    const { items = [] } = await rpc("playbook.list", selectedWs ? { workspace_id: selectedWs } : {});
    const rows = items.map(pb =>
      `<div class="tm-perm-row" data-pb-item="${esc(pb.id)}"><div class="tm-row-head"><strong>${esc(pb.name)}</strong>
      <span class="tm-badges"><span class="pill">${esc(SOURCE_LABELS[pb.source] || pb.source)}</span><span class="pill">${pb.nodes.length} 节点</span></span></div>
      <small>${esc(pb.description || "声明式多 Agent 协作模板")}</small>
      ${pb.publication ? '<small>'+esc(pb.publication.author)+' · v'+esc(pb.publication.version)+' · '+esc(pb.publication.tags.join(" / "))+'</small>' : ""}
      <div class="tm-actions">
        <button type="button" class="primary" data-pb-use="${esc(pb.id)}">一键套用</button>
        <button type="button" class="soft" data-pb-pack="${esc(pb.id)}">制作分享包</button>
        <button type="button" class="soft" data-pb-export="${esc(pb.id)}">导出 .ade-playbook.json</button>
        ${pb.source === "user" ? `<button type="button" class="danger" data-pb-del="${esc(pb.id)}">删除</button>` : ""}
      </div></div>`
    ).join("") || '<p class="tm-note">暂无可用蓝图（可导入 <code>.ade-playbook.json</code> 或放入项目 <code>.ade/playbooks/</code>）。</p>';
    body.innerHTML = `<div class="tm-actions">
      <input type="search" id="pb-query" placeholder="搜索名称、作者、标签或 Agent" aria-label="搜索蓝图">
      <button type="button" class="soft" id="pb-import-btn">导入并预览</button>
      <span role="status" id="pb-count">${items.length} 个模板</span>
      <input type="file" id="pb-import-file" accept=".json,application/json" hidden>
    </div>${rows}`;
    const query=field("pb-query");
    query.oninput=()=>{
      const search=query.value.trim().toLowerCase();
      let count=0;
      for (const card of body.querySelectorAll("[data-pb-item]")) {
        const pb=items.find(item=>item.id===card.dataset.pbItem);
        const text=[pb.name,pb.id,pb.description,pb.publication?.author,...(pb.publication?.tags||[]),...pb.nodes.map(n=>n.agent)].join(" ").toLowerCase();
        card.hidden=!text.includes(search);
        if (!card.hidden) count++;
      }
      document.getElementById("pb-count").textContent=count+" 个模板";
    };
    const importBtn = document.getElementById("pb-import-btn");
    const importInput = /** @type {HTMLInputElement | null} */ (document.getElementById("pb-import-file"));
    if (importBtn && importInput) {
      importBtn.onclick = () => importInput.click();
      importInput.onchange = async () => {
        const file = importInput.files?.[0];
        if (!file) return;
        try {
          if (file.size>448*1024) throw Error("请选择 448 KiB 内的模板。");
          const parsed = JSON.parse(await file.text());
          const result=await rpc("playbook.preview",{file:parsed});
          if (!body.isConnected) return;
          body.innerHTML=templatePreview(result);
          body.querySelector("[data-pb-back]").onclick=()=>drawPlaybooks(body);
          const confirm=body.querySelector("[data-pb-confirm]");
          confirm.onclick=async()=>{
            confirm.disabled=true;
            try {
              await rpc("playbook.install",{file:parsed,sha256:result.bundle.sha256,previous:result.previous});
              notify("已安装蓝图「"+result.bundle.playbook.name+"」");
              onChanged?.();
              await drawPlaybooks(body);
            } catch(error) { notify(error.message || "模板安装失败，请重新导入并核对。"); }
          };
        } catch (err) {
          notify(/** @type {any} */ (err)?.message || "导入蓝图失败，请检查 JSON 格式。");
        } finally {
          importInput.value = "";
        }
      };
    }
    for (const b of /** @type {NodeListOf<HTMLElement>} */ (body.querySelectorAll("[data-pb-use]"))) {
      b.onclick = () => {
        const pb = items.find(x => x.id === b.dataset.pbUse);
        if (!pb) return;
        modal.close();
        applyPlaybook?.(pb);
      };
    }
    for (const b of body.querySelectorAll("[data-pb-pack]")) {
      b.onclick=()=>{
        const selected=items.find(item=>item.id===b.dataset.pbPack);
        if (!selected) return;
        body.innerHTML='<section class="tm-perm-row template-preview"><h3>'+esc(selected.name)+'</h3>'+
          '<label class="tm-input">分享版本<input id="pb-version" value="'+esc(selected.publication?.version||"1.0.0")+'"></label>'+
          '<label class="tm-input">作者<input id="pb-author" maxlength="60" value="'+esc(selected.publication?.author||"未署名")+'"></label>'+
          '<label class="tm-input">标签（以逗号分隔）<input id="pb-tags" value="'+esc((selected.publication?.tags||[]).join(", "))+'"></label>'+
          '<p class="tm-note">只下载到本机。分享前请确认下方指令不含敏感信息。</p>'+
          '<pre>'+esc(JSON.stringify(playbookFile(selected),null,2))+'</pre><div class="tm-actions">'+
          '<button type="button" class="soft" data-pb-back>取消</button><button type="button" class="primary" data-pb-build>下载分享包</button></div></section>';
        body.querySelector("[data-pb-back]").onclick=()=>drawPlaybooks(body);
        body.querySelector("[data-pb-build]").onclick=async()=>{
          const publication={version:fieldVal("pb-version"),author:fieldVal("pb-author"),
            tags:fieldVal("pb-tags").split(/[,，]/).map(t=>t.trim()).filter(Boolean)};
          try {
            const {bundle}=await rpc("playbook.bundle",{id:selected.id,workspace_id:selectedWs,publication});
            downloadPlaybook(bundle,bundle.playbook.id+"-"+bundle.publication.version+".ade-template.json");
            await drawPlaybooks(body);
          } catch (err) { notify(err.message || "无法导出模板包。"); }
        };
      };
    }
    for (const b of /** @type {NodeListOf<HTMLElement>} */ (body.querySelectorAll("[data-pb-export]"))) {
      b.onclick = () => {
        const pb = items.find(x => x.id === b.dataset.pbExport);
        if (!pb) return;
        const cleanPb = playbookFile(pb);
        downloadPlaybook(cleanPb,cleanPb.id+".ade-playbook.json");
        notify(`已导出 ${cleanPb.id}.ade-playbook.json`);
      };
    }
    for (const b of /** @type {NodeListOf<HTMLElement>} */ (body.querySelectorAll("[data-pb-del]"))) {
      b.onclick = async () => {
        try {
          await rpc("playbook.delete", { id: b.dataset.pbDel });
          notify("已删除自定义蓝图");
          onChanged?.();
          await drawPlaybooks(body);
        } catch (err) { notify(/** @type {any} */ (err).message); }
      };
    }
  }

  async function drawMcp(body) {
    const wsOpts = (s.workspaces || []).map(w =>
      `<option value="${esc(w.id)}"${w.id === selectedWs ? " selected" : ""}>${esc(w.name)}</option>`
    ).join("");
    const data = await rpc("mcp.list", selectedWs ? { workspace_id: selectedWs } : {});
    const servers = data.servers || [];
    const rows = servers.map(srv =>
      `<div class="tm-perm-row">
        <div class="tm-row-head">
          <label class="tm-check-pill">
            <input type="checkbox" data-mcp-id="${esc(srv.id)}" ${srv.enabled_for_workspace ? "checked" : ""} ${selectedWs ? "" : "disabled"}>
            <strong>${esc(srv.name)}</strong>
          </label>
          <span class="tm-badges">
            <span class="pill">${esc(srv.transport)}</span>
            ${srv.browser ? '<span class="pill">浏览器</span>' : ""}
            <span class="pill ${srv.read_only ? "completed" : "paused"}">${srv.read_only ? "只读" : "读写"}</span>
            ${srv.source !== "ade" ? `<span class="pill">${esc(srv.source)}</span>` : ""}
          </span>
        </div>
        <small>${esc(srv.url || [srv.command, ...(srv.args || [])].join(" "))}${srv.env_keys?.length ? " · 环境变量：" + esc(srv.env_keys.join(", ")) : ""}</small>
        ${srv.source === "ade" ? `<div class="tm-actions"><button type="button" class="danger" data-mcp-del="${esc(srv.id)}">移除</button></div>` : ""}
      </div>`
    ).join("") || '<p class="tm-note">暂未注册 MCP Server（默认禁用，按所选项目单独勾选放行）。</p>';
    body.innerHTML = `
      ${wsOpts
        ? `<div class="tm-row-2"><label class="tm-input">授权项目<select id="mcp-ws">${wsOpts}</select></label>${selectedWs && servers.length ? '<div><button type="button" id="mcp-save-grant" class="primary">保存项目放行清单</button></div>' : ""}</div>`
        : '<p class="tm-note">请先授权项目目录后再配置 MCP 放行清单。</p>'}
      ${rows}
      <details class="tm-section"${!servers.length ? " open" : ""}><summary>＋ 注册 MCP Server</summary>
        <div class="tm-form">
          <div class="tm-row-2">
            <label class="tm-input">标识 ID<input id="mcp-id" type="text" placeholder="如：context7" maxlength="64"></label>
            <label class="tm-input">显示名称<input id="mcp-name" type="text" placeholder="如：Context7 文档" maxlength="80"></label>
          </div>
          <div class="tm-row-2">
            <label class="tm-input">连接方式<select id="mcp-transport"><option value="http">HTTPS / 本机 HTTP</option><option value="stdio">本机 stdio 命令</option></select></label>
            <label class="tm-input"><span id="mcp-target-label">服务地址</span><input id="mcp-target" type="text" placeholder="https://..." maxlength="256"></label>
          </div>
          <label class="tm-input" id="mcp-args-box" hidden>启动参数（空格分隔）<input id="mcp-args" type="text" placeholder="-y @upstash/context7-mcp" maxlength="256"></label>
          <div class="tm-actions">
            <label class="tm-check-pill"><input type="checkbox" id="mcp-ro" checked> 只读工具（允许验收节点调用）</label>
            <label class="tm-check-pill"><input type="checkbox" id="mcp-browser"> 浏览器工具（项目放行后默认可用）</label>
            <button type="button" id="mcp-add" class="primary">添加 MCP</button>
          </div>
        </div>
      </details>`;
    const syncMcpTransport = () => {
      const stdio = field("mcp-transport")?.value === "stdio";
      const argsBox = document.getElementById("mcp-args-box");
      const targetLabel = document.getElementById("mcp-target-label");
      const targetEl = field("mcp-target");
      if (argsBox) argsBox.hidden = !stdio;
      if (targetLabel) targetLabel.textContent = stdio ? "可执行命令" : "服务地址";
      if (targetEl instanceof HTMLInputElement) targetEl.placeholder = stdio ? "如：npx 或 uvx" : "https://...";
    };
    const browser = field("mcp-browser"), readOnly = field("mcp-ro");
    if (browser instanceof HTMLInputElement && readOnly instanceof HTMLInputElement) browser.onchange = () => {
      if (browser.checked) readOnly.checked = false;
      readOnly.disabled = browser.checked;
    };
    const trSel = field("mcp-transport");
    if (trSel) trSel.onchange = syncMcpTransport;
    syncMcpTransport();
    const wsSel = field("mcp-ws");
    if (wsSel) wsSel.onchange = () => { selectedWs = wsSel.value; void drawMcp(body); };
    const saveBtn = document.getElementById("mcp-save-grant");
    if (saveBtn) {
      saveBtn.onclick = async () => {
        const ids = [.../** @type {NodeListOf<HTMLElement>} */ (body.querySelectorAll("[data-mcp-id]:checked"))].map(el => el.dataset.mcpId);
        try {
          await rpc("mcp.grant", { workspace_id: selectedWs, server_ids: ids });
          onChanged?.();
          notify("已更新项目 MCP 白名单（" + ids.length + " 项）");
          await drawMcp(body);
        } catch (err) { notify(err.message); }
      };
    }
    document.getElementById("mcp-add").onclick = async () => {
      const id = fieldVal("mcp-id");
      const name = fieldVal("mcp-name") || id;
      const transport = field("mcp-transport")?.value || "http";
      const target = fieldVal("mcp-target");
      const args = fieldVal("mcp-args").split(/\s+/).filter(Boolean);
      const read_only = checked("mcp-ro");
      try {
        await rpc("mcp.register", {
          id, name, transport, read_only, browser: checked("mcp-browser"),
          ...(transport === "http" ? { url: target } : { command: target, args }),
        });
        notify("已注册 MCP · " + name);
        onChanged?.();
        await drawMcp(body);
      } catch (err) { notify(err.message); }
    };
    for (const b of body.querySelectorAll("[data-mcp-del]")) {
      b.onclick = async () => {
        try {
          await rpc("mcp.remove", { id: b.dataset.mcpDel });
          onChanged?.();
          await drawMcp(body);
        } catch (err) { notify(err.message); }
      };
    }
  }

  async function drawHooks(body) {
    const { items = [], deliveries = [] } = await rpc("hook.list");
    const EVENT_LABELS = {
      review_waiting: "等待审核",
      step_failed: "执行受阻",
      team_ready: "协作待验收",
      plan_ready: "计划待确认",
    };
    const rows = items.map(h =>
      `<div class="tm-perm-row">
      <div class="tm-row-head"><strong>${esc(h.name)}</strong>
      <span class="tm-badges"><span class="pill">${esc(CHANNEL_LABELS[h.channel] || h.channel)}</span>
      <span class="pill ${h.enabled ? "completed" : ""}">${h.enabled ? "启用中" : "已暂停"}</span></span></div>
      <small>${esc(h.masked_url)} · ${esc((h.events || []).map(ev => EVENT_LABELS[ev] || ev).join("、"))}</small>
      <div class="tm-actions">
        <button type="button" class="soft" data-hk-test="${esc(h.id)}">测试推送</button>
        <button type="button" class="soft" data-hk-toggle="${esc(h.id)}" data-enabled="${!h.enabled}">${h.enabled ? "暂停" : "启用"}</button>
        <button type="button" class="danger" data-hk-del="${esc(h.id)}">删除</button>
      </div></div>`
    ).join("");
    const recent = deliveries.slice(0, 5).map(d =>
      `<small>${esc(d.hook_name)} · ${esc(EVENT_LABELS[d.event] || d.event)} · ${d.ok ? "送达" : "失败 (" + esc(d.error || d.status) + ")"}</small>`
    ).join("<br>");
    body.innerHTML = `${rows}
      ${recent ? `<div class="tm-perm-row"><strong>最近推送</strong>${recent}</div>` : ""}
      <details class="tm-section"${!items.length ? " open" : ""}><summary>＋ 新增飞书 / 钉钉 / 企微通知</summary>
        <div class="tm-form">
          <div class="tm-row-2">
            <label class="tm-input">名称<input id="hk-name" type="text" placeholder="如：研发群审核提醒" maxlength="80"></label>
            <label class="tm-input">推送通道<select id="hk-channel">
              <option value="feishu">飞书机器人</option><option value="dingtalk">钉钉机器人</option>
              <option value="wecom">企业微信</option><option value="webhook">通用 HTTPS Webhook</option>
            </select></label>
          </div>
          <label class="tm-input">Webhook HTTPS 地址<input id="hk-url" type="text" placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..." maxlength="512"></label>
          <div class="tm-input"><span>推送时机</span>
            <div class="tm-chips">
              <label class="tm-check-pill"><input type="checkbox" name="hk-ev" value="review_waiting" checked> 等待审核</label>
              <label class="tm-check-pill"><input type="checkbox" name="hk-ev" value="step_failed" checked> 执行受阻</label>
              <label class="tm-check-pill"><input type="checkbox" name="hk-ev" value="team_ready" checked> 协作待验收</label>
              <label class="tm-check-pill"><input type="checkbox" name="hk-ev" value="plan_ready"> 计划待确认</label>
            </div>
          </div>
          <div class="tm-actions"><button type="button" id="hk-add" class="primary">保存通知 Hook</button></div>
        </div>
      </details>`;
    document.getElementById("hk-add").onclick = async () => {
      const name = fieldVal("hk-name");
      const channel = field("hk-channel")?.value || "feishu";
      const url = fieldVal("hk-url");
      const events = [.../** @type {NodeListOf<HTMLInputElement>} */ (body.querySelectorAll('[name="hk-ev"]:checked'))].map(el => el.value);
      try {
        await rpc("hook.save", { name, channel, url, events, enabled: true });
        notify("已保存通知 Hook");
        await drawHooks(body);
      } catch (err) { notify(err.message); }
    };
    for (const b of body.querySelectorAll("[data-hk-toggle]")) {
      b.onclick = async () => {
        try { await rpc("hook.toggle", { id: b.dataset.hkToggle, enabled: b.dataset.enabled === "true" }); await drawHooks(body); }
        catch (err) { notify(err.message); }
      };
    }
    for (const b of body.querySelectorAll("[data-hk-test]")) {
      b.onclick = async () => {
        b.disabled = true;
        try {
          const { delivery } = await rpc("hook.test", { id: b.dataset.hkTest });
          notify(delivery.ok ? "测试通知已送达" : "发送失败：" + (delivery.error || delivery.status));
          await drawHooks(body);
        } catch (err) { notify(err.message); b.disabled = false; }
      };
    }
    for (const b of body.querySelectorAll("[data-hk-del]")) {
      b.onclick = async () => {
        try { await rpc("hook.delete", { id: b.dataset.hkDel }); await drawHooks(body); }
        catch (err) { notify(err.message); }
      };
    }
  }

  async function drawAdapters(body, resetForm = false) {
    if (!body.isConnected) return;
    const revision = ++adapterRevision;
    const data = await rpc("adapter.list");
    if (!body.isConnected || revision !== adapterRevision) return;
    const { items = [], presets = [], last_sync: lastSync = null } = data;
    const catalog = adapterCatalog(data, failedTests);
    const verified = catalog.filter(row => row.setup.action === "use").length;
    const detectedPresets = catalog.filter(row => row.setup.action === "add").map(row => row.item);
    const presetById = new Map(presets.map(p => [p.id, p]));
    const autoBanner = detectedPresets.length > 1
      ? `<div class="tm-actions"><button type="button" class="soft" id="ad-auto-enable">添加全部已通过协议探测的预设（${detectedPresets.length}）</button><small>${esc(detectedPresets.map(p => p.name).join("、"))}</small></div>`
      : "";
    const syncSummary = lastSync
      ? `<details class="tm-perm-row"><summary><strong>最近官方目录同步（${esc(lastSync.platform || "")}）</strong> · 远程 ${esc(lastSync.total_remote)} 项：新增 ${esc(lastSync.synced_count)} · 已覆盖 ${esc(lastSync.duplicate_count)} · 平台不兼容 ${esc(lastSync.incompatible_count)} · 跳过 ${esc(lastSync.skipped_count)}</summary>` +
        `<div style="margin-top:6px;max-height:180px;overflow:auto">${(lastSync.entries || []).map(e =>
          `<small style="display:block;margin:2px 0"><strong>${esc(e.name)}</strong> (${esc(e.id)}) · ${esc(e.status === "imported" ? "已导入" : e.status === "duplicate" ? "已覆盖" : e.status === "incompatible" ? "平台不兼容" : "已跳过")} — ${esc(e.reason)}</small>`
        ).join("")}</div></details>`
      : "";
    function adapterCard({ item: a, saved, suggested, setup, preset: p }) {
      const id = esc(a.id);
      const isAcp = a.kind === "acp";
      const m = a.matrix || {};
      const v = a.verification;
      const action = setup.action;
      const primary = [];
      const more = [];
      const button = (main, attrs, label, style = "soft") =>
        (main ? primary : more).push(`<button type="button" class="${main && !primary.length ? "primary" : style}" ${attrs}>${label}</button>`);
      const command = (main, raw, kind, label) => {
        if (!isRunnableCliCommand(raw)) return;
        const cmd = kind === "login" ? resolveAdapterTerminalCommand(a, raw) : raw;
        if (desktop && runInTerminal) {
          button(main, `data-ad-term-cmd="${esc(cmd)}" data-ad-term-label="${esc(label + " " + a.name)}" data-ad-term-kind="${kind}"`, "终端" + label);
        }
        button(main && !(desktop && runInTerminal), `data-ad-copy-cmd="${esc(cmd)}"`, "复制" + label + "命令");
      };
      const canInstall = !saved && p?.can_auto_install && desktop;
      if (canInstall && action === "install") button(true, `data-ad-preset-install="${id}"`, "下载并安装");
      if (isAcp && !m.runner_command) command(!canInstall && action === "install", p?.install_hint, "install", "安装");
      if (p?.archive_url) button(!canInstall && action === "install", `data-ad-copy-url="${esc(p.archive_url)}"`, "复制下载链接");
      if (isAcp) command(action === "login" || action === "retry", p?.login_hint, "login", "登录");
      if (saved) button(action === "enable", `data-ad-toggle="${id}" data-enabled="${!a.enabled}"`, a.enabled ? "暂停" : "启用");
      else button(action === "add", `data-ad-preset-add="${id}"`, "添加到 ADE");
      if (saved && a.enabled) button(["test", "retry"].includes(action), `data-ad-test="${id}"`, "测试首答（可能计费）");
      button(["probe", "login", "retry"].includes(action), `data-ad-probe="${id}"`, v ? "重新探测" : "探测兼容性");
      if (p) button(action === "install" && !primary.length, `data-ad-preset-fill="${id}"`, saved ? "从预设新建" : "自定义");
      if (saved) button(false, `data-ad-del="${id}"`, "删除", "danger");
      const target = isAcp ? [a.command, ...(a.args || [])].join(" ") : [a.base_url, a.model, a.api_key_env].filter(Boolean).join(" · ");
      const keywords = [a.id, a.name, p?.description, a.kind, a.model, isAcp ? "ACP CLI" : "HTTP API"].join(" ").toLowerCase();
      const recent = !a.verification_stale && !(failedTests.has(a.id) && v?.status === "verified") && v?.summary;
      return `<article class="tm-perm-row" data-preset-card data-saved="${saved}" data-ready="${action === "use"}" data-suggested="${suggested}" data-keywords="${esc(keywords)}">
        <div class="tm-row-head"><strong>${esc(a.name)}</strong>
          <span class="tm-badges"><span class="pill">${isAcp ? "ACP" : "HTTP · 只读"}</span>
          <span class="pill ${action === "use" ? "completed" : ""}">${esc(setup.label)}</span></span></div>
        <small>${esc(setup.hint)}</small>
        ${action === "install" && p?.install_hint ? `<small><code>${esc(p.install_hint)}</code></small>` : ""}
        ${recent && v.status !== "verified" ? `<small class="warn">${esc(recent)}</small>` : ""}
        ${primary.length ? `<div class="tm-actions">${primary.join("")}</div>` : ""}
        <details><summary>${saved ? "已添加 · " : ""}${p?.source === "registry" ? "官方目录 · " : ""}详情与更多操作</summary>
          <div class="ad-details">
            ${p?.description ? `<small>${esc(p.description)}</small>` : ""}
            <small><code>${esc(target)}</code></small>
            ${p?.install_explanation ? `<small>${esc(p.install_explanation)}</small>` : ""}
            ${p?.login_hint ? `<small>登录说明 <code>${esc(p.login_hint)}</code></small>` : ""}
            ${p?.archive_url ? `<small>下载地址 <code>${esc(p.archive_url)}</code></small>` : ""}
            ${recent && v.status === "verified" ? `<small>上次验证 · ${esc(recent)}</small>` : ""}
            ${v?.diagnostic?.is_tls ? `<small>${esc(v.diagnostic.summary)} ${esc(v.diagnostic.guidance)}</small>` : ""}
            <small>${m.can_write ? "配置允许写入" : "仅只读对话与规划"}${m.can_resume_session ? " · 支持续聊" : ""}${m.managed_installed ? " · 托管安装" : ""}${v?.version ? " · v" + esc(v.version) : ""}</small>
            ${m.limitations?.map(note => `<small>${esc(note)}</small>`).join("") || ""}
            <div class="tm-actions">${more.join("")}</div>
          </div>
        </details>
      </article>`;
    }
    const oldForm = !resetForm && body.querySelector("#ad-form-box");
    const draft = oldForm && [...oldForm.querySelectorAll("input,select")].map(el => [el.id, el.value]);
    body.innerHTML = `<div class="tm-row-head">
        <strong>已添加 ${items.length} 个 · 已启用且验证过首答 ${verified} 个</strong>
        <div class="tm-actions"><button type="button" class="soft" id="ad-refresh">刷新检测</button></div>
      </div>
      <p class="tm-note">先安装并登录 CLI，或配置 API。探测通过后添加，再测试首答。</p>
      <div class="tm-actions"><button type="button" class="tm-link" data-do="usage-tab" data-value="quota">Codex 等内置 Agent 安装与登录</button></div>
      <div class="tm-row-2">
        <label class="tm-input">搜索 Agent<input id="ad-search" type="search" placeholder="名称、模型或协议" value="${esc(adapterSearch)}"></label>
        <label class="tm-input">显示范围<select id="ad-filter">
          <option value="suggested">常用与本机发现</option><option value="saved">已添加</option>
          <option value="pending">已添加待处理</option><option value="ready">已启用且验证过首答</option>
          <option value="all">全部 ${catalog.length} 项</option>
        </select></label>
      </div>
      <div class="tm-actions">
        <button type="button" class="soft" id="ad-probe-top5">探测前 5 高频 Agent 兼容性</button>
        <button type="button" class="soft" id="ad-sync-registry">同步官方 ACP 目录</button>
      </div>
      ${syncSummary}${autoBanner}
      <div id="ad-preset-list">${catalog.map(adapterCard).join("")}</div>
      <p id="ad-empty" class="tm-note" role="status" hidden>此范围没有匹配项，请切换到「全部」或修改搜索词。</p>
      <details id="ad-form-box" class="tm-section"><summary>＋ 自定义扩展 Agent</summary>
        <div class="tm-form">
          <div class="tm-row-2">
            <label class="tm-input">标识 ID<input id="ad-id" type="text" placeholder="如：deepseek-lite 或 opencode" maxlength="48"></label>
            <label class="tm-input">显示名称<input id="ad-name" type="text" placeholder="如：DeepSeek 规划" maxlength="80"></label>
          </div>
          <label class="tm-input">接入协议<select id="ad-kind">
            <option value="openai_compat">OpenAI 兼容 API（DeepSeek / Qwen / Ollama）</option>
            <option value="anthropic_compat">Anthropic 兼容 API</option>
            <option value="acp">通用 ACP CLI（OpenCode / Copilot 等）</option>
          </select></label>
          <label class="tm-input"><span id="ad-url-label">API 基础地址</span><input id="ad-url" type="text" placeholder="https://api.deepseek.com/v1" maxlength="256"></label>
          <label class="tm-input" id="ad-args-box" hidden>ACP 启动参数（空格分隔）<input id="ad-args" type="text" placeholder="acp 或 --acp" value="acp" maxlength="256"></label>
          <div class="tm-row-2" id="ad-http-box">
            <label class="tm-input">模型 ID<input id="ad-model" type="text" placeholder="deepseek-chat" maxlength="128"></label>
            <label class="tm-input">API Key 环境变量名<input id="ad-env" type="text" placeholder="DEEPSEEK_API_KEY（本地可留空）" maxlength="64"></label>
          </div>
          <div class="tm-actions"><button type="button" id="ad-add" class="primary">保存适配器</button></div>
        </div>
      </details>`;
    const syncAdapterKind = () => {
      const isAcp = field("ad-kind")?.value === "acp";
      const argsBox = document.getElementById("ad-args-box");
      const httpBox = document.getElementById("ad-http-box");
      const urlLabel = document.getElementById("ad-url-label");
      const urlEl = field("ad-url");
      if (argsBox) argsBox.hidden = !isAcp;
      if (httpBox) httpBox.hidden = isAcp;
      if (urlLabel) urlLabel.textContent = isAcp ? "ACP 可执行命令" : "API 基础地址";
      if (urlEl instanceof HTMLInputElement) urlEl.placeholder = isAcp ? "如：opencode 或 copilot" : "https://api.deepseek.com/v1 或 http://127.0.0.1:11434/v1";
    };
    const kindSel = field("ad-kind");
    if (kindSel) kindSel.onchange = syncAdapterKind;
    if (draft) {
      for (const [id, value] of draft) {
        const el = field(id);
        if (el) el.value = value;
      }
      body.querySelector("#ad-form-box").open = oldForm.open;
    }
    syncAdapterKind();
    const searchEl = /** @type {HTMLInputElement} */ (document.getElementById("ad-search"));
    const filterEl = /** @type {HTMLSelectElement} */ (document.getElementById("ad-filter"));
    filterEl.value = adapterFilter;
    const filterPresets = () => {
      adapterSearch = searchEl.value;
      adapterFilter = filterEl.value;
      const query = adapterSearch.trim().toLowerCase();
      let count = 0;
      for (const card of /** @type {NodeListOf<HTMLElement>} */ (body.querySelectorAll("[data-preset-card]"))) {
        const ready = card.dataset.ready === "true";
        const saved = card.dataset.saved === "true";
        const show = adapterFilter === "suggested" ? Boolean(query) || card.dataset.suggested === "true"
          : adapterFilter === "ready" ? ready
          : adapterFilter === "saved" ? saved
          : adapterFilter === "pending" ? saved && !ready : true;
        card.hidden = !show || !(card.dataset.keywords || "").includes(query);
        if (!card.hidden) count++;
      }
      document.getElementById("ad-empty").hidden = count > 0;
    };
    searchEl.oninput = filterPresets;
    filterEl.onchange = filterPresets;
    filterPresets();
    document.getElementById("ad-refresh").onclick = async () => {
      try { await drawAdapters(body); onChanged?.(); }
      catch (err) { notify(err.message || "检测失败。"); }
    };
    const savePreset = p => rpc("adapter.save", {
      id: p.id, name: p.name, kind: p.kind, enabled: true, capabilities: p.capabilities,
      ...(p.kind === "acp"
        ? { command: p.command, args: Array.isArray(p.args) ? p.args : ["acp"], ...(p.env ? { env: p.env } : {}) }
        : { base_url: p.base_url, model: p.model, ...(p.api_key_env ? { api_key_env: p.api_key_env } : {}) }),
    });
    const autoBtn = /** @type {HTMLButtonElement | null} */ (document.getElementById("ad-auto-enable"));
    if (autoBtn) {
      autoBtn.onclick = async () => {
        autoBtn.disabled = true;
        let added = 0;
        try {
          for (const p of detectedPresets) {
            await savePreset(p);
            added++;
          }
          notify(`已添加 ${added} 个扩展 Agent，请逐项测试首答。`);
          onChanged?.();
          await drawAdapters(body);
        } catch (err) {
          notify(/** @type {any} */ (err)?.message || "自动启用失败。");
          autoBtn.disabled = false;
        }
      };
    }
    for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (body.querySelectorAll("[data-ad-copy-cmd]"))) {
      b.onclick = async () => {
        const cmd = b.dataset.adCopyCmd || "";
        try {
          await navigator.clipboard.writeText(cmd);
          notify("已复制命令：" + cmd);
        } catch {
          notify("请在终端运行：" + cmd);
        }
      };
    }
    for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (body.querySelectorAll("[data-ad-copy-url]"))) {
      b.onclick = async () => {
        const url = b.dataset.adCopyUrl || "";
        try {
          await navigator.clipboard.writeText(url);
          notify("已复制二进制下载链接");
        } catch {
          notify("下载地址：" + url);
        }
      };
    }
    for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (body.querySelectorAll("[data-ad-term-cmd]"))) {
      b.onclick = async () => {
        const command = b.dataset.adTermCmd || "";
        if (!runInTerminal || !command) return;
        const kind = b.dataset.adTermKind || "login";
        const label = b.dataset.adTermLabel || "Agent 终端";
        const note = kind === "install"
          ? "已预填安装命令，请先核对来源与参数，确认后按回车执行。完成后返回「扩展 Agent」，刷新检测并按提示登录。"
          : "已预填登录命令，核对后按回车完成授权。完成后返回「扩展 Agent」探测兼容性。";
        modal?.close();
        try {
          await runInTerminal({ command, label, tab: "acp-setup", note });
        } catch (err) {
          notify(/** @type {any} */ (err)?.message || "无法打开内置终端。");
        }
      };
    }
    for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (body.querySelectorAll("[data-ad-preset-install]"))) {
      b.onclick = async () => {
        const pid = b.dataset.adPresetInstall;
        if (!pid) return;
        b.disabled = true;
        b.textContent = "下载安装中…";
        try {
          const res = await rpc("adapter.install", { id: pid });
          const matched = presetById.get(pid);
          const loginSuffix = isRunnableCliCommand(matched?.login_hint) ? "（如需授权，可点击「终端登录」）" : "";
          notify((res.message || "已安装扩展适配器。") + loginSuffix);
          onChanged?.();
          await drawAdapters(body);
        } catch (err) {
          notify(/** @type {any} */ (err)?.message || "自动下载安装失败。");
          b.disabled = false;
          b.textContent = "下载并安装";
        }
      };
    }
    for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (body.querySelectorAll("[data-ad-preset-add]"))) {
      b.onclick = async () => {
        const p = presetById.get(b.dataset.adPresetAdd);
        if (!p) return;
        b.disabled = true;
        try {
          await savePreset(p);
          notify("已一键添加适配器 · " + p.name);
          onChanged?.();
          await drawAdapters(body);
        } catch (err) {
          notify(/** @type {any} */ (err)?.message || "添加预设失败。");
          b.disabled = false;
        }
      };
    }
    for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (body.querySelectorAll("[data-ad-preset-fill]"))) {
      b.onclick = () => {
        const p = presetById.get(b.dataset.adPresetFill);
        if (!p) return;
        const set = (id, v) => { const el = field(id); if (el) el.value = v || ""; };
        set("ad-id", p.installed ? "" : p.id);
        set("ad-name", p.name);
        set("ad-kind", p.kind);
        set("ad-url", p.kind === "acp" ? p.command : p.base_url);
        set("ad-args", p.kind === "acp" ? (p.args || ["acp"]).join(" ") : "");
        set("ad-model", p.model || "");
        set("ad-env", p.api_key_env || "");
        syncAdapterKind();
        const box = /** @type {HTMLDetailsElement | null} */ (document.getElementById("ad-form-box"));
        if (box) { box.open = true; box.scrollIntoView({ behavior: "smooth", block: "nearest" }); }
        notify("已将「" + p.name + "」填入下方表单，可修改模型或参数后保存。");
      };
    }
    document.getElementById("ad-add").onclick = async () => {
      const id = fieldVal("ad-id");
      const name = fieldVal("ad-name") || id;
      const kind = field("ad-kind")?.value || "openai_compat";
      const urlOrCmd = fieldVal("ad-url");
      const acpArgs = fieldVal("ad-args").split(/\s+/).filter(Boolean);
      const model = fieldVal("ad-model");
      const api_key_env = fieldVal("ad-env");
      try {
        await rpc("adapter.save", {
          id, name, kind, enabled: true,
          ...(kind === "acp" ? { command: urlOrCmd, args: acpArgs.length ? acpArgs : ["acp"] } : { base_url: urlOrCmd, model, ...(api_key_env ? { api_key_env } : {}) }),
        });
        notify("已保存扩展适配器 · " + name);
        onChanged?.();
        failedTests.delete(id);
        await drawAdapters(body, true);
      } catch (err) { notify(err.message); }
    };
    for (const b of body.querySelectorAll("[data-ad-toggle]")) {
      b.onclick = async () => {
        try { await rpc("adapter.toggle", { id: b.dataset.adToggle, enabled: b.dataset.enabled === "true" }); onChanged?.(); await drawAdapters(body); }
        catch (err) { notify(err.message); }
      };
    }
    const syncBtn = /** @type {HTMLButtonElement | null} */ (document.getElementById("ad-sync-registry"));
    if (syncBtn) {
      syncBtn.onclick = async () => {
        syncBtn.disabled = true;
        try {
          const res = await rpc("adapter.registry.sync");
          notify(res.message || "已完成 ACP 目录同步。");
          await drawAdapters(body);
        } catch (err) {
          notify(/** @type {any} */ (err)?.message || "同步官方 ACP 目录失败。");
          syncBtn.disabled = false;
        }
      };
    }
    const top5Btn = /** @type {HTMLButtonElement | null} */ (document.getElementById("ad-probe-top5"));
    if (top5Btn) {
      top5Btn.onclick = async () => {
        top5Btn.disabled = true;
        top5Btn.textContent = "正在探测 5 项…";
        try {
          const { results = [] } = await rpc("adapter.probe", { top5: true });
          const okCount = results.filter((r) => r.status === "verified").length;
          notify(`前 5 高频 Agent 探测完成：${okCount}/${results.length} 项通过协议验证。`);
          onChanged?.();
          await drawAdapters(body);
        } catch (err) {
          notify(/** @type {any} */ (err)?.message || "批量探测失败。");
          top5Btn.disabled = false;
          top5Btn.textContent = "探测前 5 高频 Agent 兼容性";
        }
      };
    }
    for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (body.querySelectorAll("[data-ad-probe]"))) {
      b.onclick = async () => {
        b.disabled = true;
        try {
          const { result } = await rpc("adapter.probe", { id: b.dataset.adProbe });
          notify(result?.summary || "探测完成。");
          onChanged?.();
          await drawAdapters(body);
        } catch (err) {
          notify(/** @type {any} */ (err)?.message || "探测失败。");
          b.disabled = false;
        }
      };
    }
    for (const b of body.querySelectorAll("[data-ad-test]")) {
      b.onclick = async () => {
        b.disabled = true;
        const id = b.dataset.adTest;
        try {
          const { result } = await rpc("adapter.test", { id });
          if (result?.ok !== true) throw new Error("首答测试未通过。");
          failedTests.delete(id);
          notify("首答测试通过，可在新会话中选择该 Agent。");
          onChanged?.();
        } catch (err) {
          failedTests.add(id);
          notify(err.message || "首答测试未通过。");
        }
        try { await drawAdapters(body); }
        catch (err) { b.disabled = false; notify(err.message || "刷新检测失败。"); }
      };
    }
    for (const b of body.querySelectorAll("[data-ad-del]")) {
      b.onclick = async () => {
        try { await rpc("adapter.delete", { id: b.dataset.adDel }); failedTests.delete(b.dataset.adDel); onChanged?.(); await drawAdapters(body); }
        catch (err) { notify(err.message); }
      };
    }
  }

  async function drawPlugins(body) {
    const { items = [], catalog = [] } = await rpc("plugin.list");
    const rows = items.map(p =>
      `<div class="tm-perm-row">
      <div class="tm-row-head"><strong>${esc(p.name)} <small>v${esc(p.version)}</small></strong>
      <span class="pill ${p.enabled ? "completed" : ""}">${p.enabled ? "启用中" : "已暂停"}</span></div>
      <small>${esc(p.description || p.id)} · 技能 ${p.counts.skills} · 蓝图 ${p.counts.playbooks} · MCP ${p.counts.mcp_templates} · Hook ${p.counts.hook_templates} · 验收模板 ${p.counts.preview_checks || 0}</small>
      <div class="tm-actions">
        <button type="button" class="soft" data-pl-toggle="${esc(p.id)}" data-enabled="${!p.enabled}">${p.enabled ? "暂停" : "启用"}</button>
        <button type="button" class="danger" data-pl-del="${esc(p.id)}">卸载</button>
      </div></div>`
    ).join("") || '<p class="tm-note">暂无已安装的声明式插件包，可从下方精选目录一键安装。</p>';
    const catalogBox = catalog.length
      ? `<details class="tm-section" open><summary>精选声明式插件目录（${catalog.length} 项 · 零脚本安全安装）</summary><div class="tm-form">` +
        catalog.map(c =>
          `<div class="tm-perm-row">
          <div class="tm-row-head"><strong>${esc(c.name)} <small>v${esc(c.version)}</small></strong>
          <span class="tm-badges"><span class="pill">${esc(c.category || "扩展")}</span>
          ${c.installed ? '<span class="pill completed">已安装</span>' : ""}</span></div>
          <small>${esc(c.description)} · 技能 ${c.counts?.skills || 0} · 蓝图 ${c.counts?.playbooks || 0} · 验收模板 ${c.counts?.preview_checks || 0}</small>
          <div class="tm-actions">
            ${c.installed
              ? '<button type="button" class="soft" disabled>已安装</button>'
              : `<button type="button" class="primary" data-pl-catalog-install="${esc(c.id)}">一键安装</button>`}
          </div></div>`
        ).join("") + `</div></details>`
      : "";
    const installBox = desktop
      ? `<details class="tm-section"${!items.length && !catalog.length ? " open" : ""}><summary>＋ 导入本地插件包</summary>
          <div class="tm-form">
            <label class="tm-input">插件目录路径<input id="pl-dir" type="text" placeholder="如：C:\\plugins\\my-team-pack" maxlength="400"></label>
            <div class="tm-actions">
              <button type="button" id="pl-preview" class="soft">预览清单</button>
              <button type="button" id="pl-install" class="primary" disabled>安装已预览的内容</button>
            </div>
            <div id="pl-preview-out"></div>
          </div>
        </details>`
      : '<p class="tm-note">支持从上方目录一键安装，或在桌面端导入自定义本地插件包。</p>';
    body.innerHTML = rows + catalogBox + installBox;
    for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (body.querySelectorAll("[data-pl-catalog-install]"))) {
      b.onclick = async () => {
        b.disabled = true;
        try {
          const { plugin } = await rpc("plugin.install_catalog", { catalog_id: b.dataset.plCatalogInstall });
          notify("已从插件目录安装 · " + plugin.name);
          onChanged?.();
          await drawPlugins(body);
        } catch (err) {
          notify(/** @type {any} */ (err)?.message || "安装失败。");
          b.disabled = false;
        }
      };
    }
    if (desktop) {
      const install = /** @type {HTMLButtonElement} */ (body.querySelector("#pl-install"));
      const out = body.querySelector("#pl-preview-out");
      let digest = "", folder = "", revision = 0;
      function resetPreview() {
        revision++;
        folder = digest = "";
        install.disabled = true;
        out.replaceChildren();
      }
      body.querySelector("#pl-dir").addEventListener("input", resetPreview);
      document.getElementById("pl-preview").onclick = async () => {
        resetPreview();
        const request = revision;
        const source_dir = fieldVal("pl-dir");
        if (!source_dir) return notify("请输入插件目录路径。");
        try {
          const info = await rpc("plugin.preview", { source_dir });
          if (revision !== request || !out.isConnected || source_dir !== fieldVal("pl-dir")) return;
          out.innerHTML =
            `<div class="tm-perm-row"><strong>${esc(info.manifest.name)} v${esc(info.manifest.version)}</strong>
            <small>声明权限：${esc(info.manifest.permissions.join("、") || "无")} · 文件：${esc(info.files.join("、"))}</small>
            ${info.checks?.length ? '<details><summary>查看 ' + info.checks.length + ' 份验收模板</summary><pre style="white-space:pre-wrap;overflow-wrap:anywhere">' + esc(JSON.stringify(info.checks, null, 2)) + '</pre></details>' : ""}
            <p class="tm-note">${esc(info.notice)}</p></div>`;
          folder = source_dir;
          digest = info.digest;
          install.disabled = !digest;
        } catch (err) { notify(err.message); }
      };
      install.onclick = async () => {
        const source_dir = fieldVal("pl-dir");
        if (!digest || source_dir !== folder) return notify("请先预览该目录的插件清单。");
        install.disabled = true;
        try {
          const { plugin } = await rpc("plugin.install", { source_dir, digest });
          notify("已安装声明式插件包 · " + plugin.name);
          onChanged?.();
          await drawPlugins(body);
        } catch (err) { resetPreview(); notify(err.message); }
      };
    }
    for (const b of body.querySelectorAll("[data-pl-toggle]")) {
      b.onclick = async () => {
        try { await rpc("plugin.toggle", { id: b.dataset.plToggle, enabled: b.dataset.enabled === "true" }); await drawPlugins(body); }
        catch (err) { notify(err.message); }
      };
    }
    for (const b of body.querySelectorAll("[data-pl-del]")) {
      b.onclick = async () => {
        try { await rpc("plugin.uninstall", { id: b.dataset.plDel }); notify("已卸载插件包"); await drawPlugins(body); }
        catch (err) { notify(err.message); }
      };
    }
  }

  void renderTab();
}
