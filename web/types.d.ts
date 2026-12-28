/**
 * Shared frontend domain types checked by `tsc -p tsconfig.web.json --noEmit`.
 * Keeps field contracts aligned with backend RPC responses (`src/core.ts`, `src/agents/`, `src/dag/`).
 */

export interface EntryAttachment {
  id?: string;
  name: string;
  mime?: string;
  size?: number;
  sizeLabel?: string;
  is_text?: boolean;
  is_image?: boolean;
  lines?: number;
  legacy?: boolean;
}

export interface SessionEvent {
  sequence?: number;
  kind?: "user" | "assistant" | "supervisor" | "error" | "tool" | "message" | string;
  role?: "user" | "assistant" | "supervisor" | "error" | "tool" | string;
  text?: string;
  created_at?: string;
  at?: string;
  provider?: string;
  steering?: boolean;
  attachments?: EntryAttachment[];
}

export interface RemoteSessionDetail {
  session_id?: string;
  id?: string;
  title?: string;
  provider?: string;
  project?: string;
  workspace_id?: string;
  status?: string;
  revision?: number;
  events?: SessionEvent[];
}

export interface HostWorkspaceItem {
  host_id?: string;
  workspace_id: string;
  name: string;
  display_name?: string;
}

export interface HostSessionSummary {
  host_id?: string;
  host_name?: string;
  session_id: string;
  id?: string;
  workspace_id?: string;
  project?: string;
  title?: string;
  provider?: string;
  status?: string;
  team_phase?: string;
  team_review_revision?: number;
  revision?: number;
  round?: number;
  approval?: boolean;
  queued?: number;
  queue_paused?: boolean;
  archived?: boolean;
  active_node_id?: string;
  spent_calls?: number;
  spent_tokens?: number;
}

export interface HostSummary {
  id: string;
  host_binding?: string;
  name: string;
  online: boolean;
  revoked?: boolean;
  connection_state?: string;
  active_route?: string;
  workspaces?: HostWorkspaceItem[];
  sessions?: HostSessionSummary[];
}

export interface PendingRecoverySummary {
  op_id: string;
  workspace_id: string;
  status: "applying" | "rollback_incomplete";
  unrecovered_paths: string[];
  applied_paths: string[];
  disk_changes?: Array<{ path: string; manual_edit_detected: boolean }>;
  started_at: string;
  last_error?: string;
}

export interface RewindPreviewResponse {
  to_sequence: number;
  removed_events: number;
  removed_turns: number;
  checkpoint_available: boolean;
  checkpoint_complete: boolean;
  recovery_scope: "exact_complete" | "partial_incomplete" | "none";
  degrade_reason?: string;
  file_diffs: Array<{ path: string; status: "modified" | "added_since" | "deleted_since" }>;
  manual_edits: string[];
  preview_token: string | null;
  pending_recovery?: PendingRecoverySummary | null;
  notice?: string;
}

export interface AdapterPreset {
  id: string;
  name: string;
  kind: "acp" | "openai_compat" | "anthropic_compat";
  description: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  distribution_kind?: "npx" | "uvx" | "binary" | "command" | "none";
  version?: string;
  base_url?: string;
  model?: string;
  api_key_env?: string;
  install_hint?: string;
  login_hint?: string;
  archive_url?: string;
  archive_cmd?: string;
  managed_binary_path?: string;
  can_auto_install?: boolean;
  ready?: boolean;
  runner_ready?: boolean;
  status_label?: string;
}

export interface AdapterItem {
  id: string;
  name: string;
  kind: "acp" | "openai_compat" | "anthropic_compat";
  enabled: boolean;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  base_url?: string;
  model?: string;
  api_key_env?: string;
  api_key_present?: boolean;
}

export interface OpsPanelContext {
  sendRemote: (host: string, body: Record<string, any>, valid: () => boolean, binding?: string) => Promise<any>;
  s: Record<string, any>;
  rpc: (method: string, body?: Record<string, any>) => Promise<any>;
  dialog: (title: string, content: string, sheet?: string) => void;
  modal: HTMLDialogElement;
  $: (id: string) => any;
  esc: (value: any) => string;
  notify: (text: string) => void;
  change: (page: string, detail?: any, extra?: any) => void;
  schedule: (ms?: number) => void;
  workspaceSelection: (state: any) => { id?: string };
}

declare global {
  interface Window {
    adeClientBuild?: {version: string; source_fingerprint: string};
    mate?: any;
    AdePhone?: any;
    AdeMonitor?: any;
    myMateWorkbench?: any;
    adeBack?: () => boolean;
  }
}
