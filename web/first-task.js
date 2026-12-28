// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
// Only suggest commands maintained by ADE. A remote provider's status or
// display name must never become a command to run or copy.
export const agentSetupHints = {
  codex: { install: "npm install -g @openai/codex", login: "codex login" },
  claude: { install: "npm install -g @anthropic-ai/claude-code", login: "claude auth login" },
  gemini: { install: "npm install -g @google/gemini-cli", login: "gemini" },
  antigravity: { install: "安装 Google Antigravity (agy CLI)", login: "agy auth login" },
};

export function firstTask(s, target, workspace, desktop) {
  const selected = s.agents.find(a => a.id === target.provider);
  const ready = s.agents.filter(a => a.available);
  const usable = selected?.available || (selected?.status === "needs_sign_in" && s.taskOptions?.account);
  if (s.scanning || s.mode === "team") return;
  if (s.offline) return { step: "offline", note: "与主机的连接已断开。恢复连接后可继续，草稿会保留。" };
  if (!usable) {
    if (ready.length) return { step:"switch", note: selected?.reason || "当前 Agent 不可用，请选择一个可用的 Agent。" };
    const login = s.agents.find(a => !a.extension && a.status === "needs_sign_in" && agentSetupHints[a.id]);
    const reason = s.agents.find(a => a.extension && a.reason)?.reason;
    const command = login ? agentSetupHints[login.id].login : !reason ? agentSetupHints.codex.install : "";
    return {step:"setup", login: !!login, command,
      note: login ? "在电脑终端登录后重新检测。" : reason || "未检测到可用的 Agent。可在电脑终端安装 Codex，再运行 codex login，或接入其他服务。"};
  }
  if (workspace.missing) return {step:"revoked", note:"原目录授权已失效，请重新选择项目。"};
  if (s.onboardingDismissed || (s.rows?.length && !s.showWelcomeGuide)) return;
  const chatOnly = selected.readonly && selected.kind !== "acp";
  if (chatOnly) return {step:"prompt", chatOnly:true, selected,
    note:"此模型仅处理你提供的内容。可直接提问，或切换到能访问项目的 Agent。"};
  if (!workspace.id) {
    const single = s.workspaces?.length === 1 ? s.workspaces[0] : undefined;
    return {step:"project", selected, single,
      note: !desktop && !s.workspaces?.length ? "尚无授权目录。请先在电脑添加项目，也可以直接对话。" :
        "选择项目目录，启用 Agent 模式。按所选权限访问，也可以直接对话。"};
  }
  return {step:"prompt", selected, note:"输入目标后发送。示例只会填入输入框，你可以先修改。"};
}
