// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { acceptanceSteps, type Step } from "./live-actions.js";
import { checkText } from "./preview.js";
import { extname, join, relative, resolve } from "node:path";
import { AdeError, clean } from "./agents/index.js";

const ID_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/i;
const ALLOWED_PERMS = new Set(["skills", "playbooks", "mcp_templates", "hook_templates", "preview_checks"] as const);
const BLOCKED_EXT = new Set([".js", ".cjs", ".mjs", ".ts", ".ps1", ".bat", ".cmd", ".sh", ".exe", ".dll", ".so", ".dylib"]);

export type PluginPermission = "skills" | "playbooks" | "mcp_templates" | "hook_templates" | "preview_checks";

export type PluginManifest = {
  id: string;
  name: string;
  version: string;
  description: string;
  permissions: PluginPermission[];
};

export type InstalledPlugin = PluginManifest & {
  enabled: boolean;
  installed_at: string;
  digest?: string;
  counts: {
    skills: number;
    playbooks: number;
    mcp_templates: number;
    hook_templates: number;
    preview_checks?: number;
  };
};

type PreviewCheck = {id:string; name:string; steps:Step[]};
function previewChecks(data:string):PreviewCheck[] {
  const invalid=():never=>{throw new AdeError(400,"checks.json 仅支持 1 至 12 份带唯一 ID、名称与验收步骤的模板。");};
  checkText(data);
  let list:unknown;
  try { list=JSON.parse(data); } catch { return invalid(); }
  if (!Array.isArray(list) || !list.length || list.length>12) return invalid();
  const ids=new Set<string>();
  return list.map(item=>{
    if (!item || typeof item!=="object" || typeof item.id!=="string" || !ID_RE.test(item.id) || ids.has(item.id) ||
        typeof item.name!=="string" || !item.name.trim() || item.name.length>80 || clean(item.name)!==item.name ||
        Object.keys(item).some(key=>!["id","name","steps"].includes(key))) return invalid();
    ids.add(item.id);
    const steps=acceptanceSteps(item.steps);
    if (steps.some(step=>step.action==="go" && /[?#]/.test(step.path)))
      throw new AdeError(400,"模板中的访问路径不能包含查询串或片段。");
    for (const step of steps) for (const value of Object.values(step)) checkText(value);
    return {id:item.id,name:item.name.trim(),steps};
  });
}

function validateManifest(raw: unknown): PluginManifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new AdeError(400, "plugin.json 格式无效。");
  const obj = raw as Record<string, unknown>;
  if ("main" in obj || "scripts" in obj || "entry" in obj) {
    throw new AdeError(400, "ADE 插件包仅支持纯声明式内容，禁止包含可执行入口（main / scripts / entry）。");
  }
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  if (!ID_RE.test(id) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id)) throw new AdeError(400, "插件 ID 须为 2-48 位字母数字及 - _。");
  const name = typeof obj.name === "string" ? clean(obj.name.trim()).slice(0, 80) : "";
  if (!name) throw new AdeError(400, "请提供插件名称。");
  const version = typeof obj.version === "string" && /^\d+\.\d+\.\d+/.test(obj.version.trim()) ? obj.version.trim().slice(0, 24) : "0.1.0";
  const description = typeof obj.description === "string" ? clean(obj.description.trim()).slice(0, 300) : "";
  const permissions = Array.isArray(obj.permissions)
    ? [...new Set(obj.permissions.filter((p): p is PluginPermission => typeof p === "string" && ALLOWED_PERMS.has(p as PluginPermission)))]
    : [];
  return { id, name, version, description, permissions };
}

function scanDeclarativeDir(rootDir: string) {
  const abs = resolve(rootDir);
  const st = lstatSync(abs, { throwIfNoEntry: false });
  if (!st || !st.isDirectory() || st.isSymbolicLink()) throw new AdeError(400, "找不到有效的插件目录。");
  const manifestPath = join(abs, "plugin.json");
  const mst = lstatSync(manifestPath, { throwIfNoEntry: false });
  if (!mst || !mst.isFile() || mst.nlink!==1 || mst.isSymbolicLink() || mst.size > 32 * 1024) {
    throw new AdeError(400, "插件目录缺少有效的 plugin.json 清单。");
  }
  const manifest = validateManifest(JSON.parse(readFileSync(manifestPath, "utf8")));
  const files: Array<{ rel: string; kind: PluginPermission }> = [];

  const walk = (sub: string, allowedExt: string, kind: PluginPermission, depth = 0) => {
    if (depth > 3) return;
    const full = join(abs, sub);
    const dirSt = lstatSync(full, { throwIfNoEntry: false });
    if (!dirSt || !dirSt.isDirectory() || dirSt.isSymbolicLink()) return;
    for (const entry of readdirSync(full, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      const rel = join(sub, entry.name);
      const itemFull = join(abs, rel);
      const itemSt = lstatSync(itemFull, { throwIfNoEntry: false });
      if (!itemSt || itemSt.isSymbolicLink()) continue;
      if (itemSt.isDirectory()) {
        walk(rel, allowedExt, kind, depth + 1);
      } else if (itemSt.isFile()) {
        const ext = extname(entry.name).toLowerCase();
        if (BLOCKED_EXT.has(ext)) {
          throw new AdeError(400, "插件包包含被禁止的可执行脚本文件：" + rel);
        }
        if (ext === allowedExt && itemSt.size <= 128 * 1024) {
          files.push({ rel, kind });
        }
      }
    }
  };

  walk("skills", ".md", "skills");
  walk("playbooks", ".json", "playbooks");

  const mcpFile = join(abs, "mcp.json");
  const mcpSt = lstatSync(mcpFile, { throwIfNoEntry: false });
  let mcpCount = 0;
  if (mcpSt && mcpSt.isFile() && !mcpSt.isSymbolicLink() && mcpSt.size <= 64 * 1024) {
    const parsed = JSON.parse(readFileSync(mcpFile, "utf8")) as Record<string, unknown>;
    const servers = (parsed.mcpServers ?? parsed.servers) as Record<string, unknown> | undefined;
    mcpCount = servers && typeof servers === "object" ? Object.keys(servers).length : 0;
    files.push({ rel: "mcp.json", kind: "mcp_templates" });
  }

  const hooksFile = join(abs, "hooks.json");
  const hooksSt = lstatSync(hooksFile, { throwIfNoEntry: false });
  let hooksCount = 0;
  if (hooksSt && hooksSt.isFile() && !hooksSt.isSymbolicLink() && hooksSt.size <= 64 * 1024) {
    const parsed = JSON.parse(readFileSync(hooksFile, "utf8")) as { hooks?: unknown[] };
    hooksCount = Array.isArray(parsed.hooks) ? parsed.hooks.length : 0;
    files.push({ rel: "hooks.json", kind: "hook_templates" });
  }

  const checksPath=join(abs,"checks.json");
  const checksSt=lstatSync(checksPath,{throwIfNoEntry:false});
  let checks:PreviewCheck[]=[];
  if (checksSt) {
    if (!checksSt.isFile() || checksSt.nlink!==1 || checksSt.size>64*1024 || checksSt.isSymbolicLink())
      throw new AdeError(400,"验收模板应为不超过 64 KiB 的普通文件。");
    files.push({rel:"checks.json",kind:"preview_checks"});
  }
  const bytes=new Map<string,Buffer>();
  const root=realpathSync.native(abs);
  let total=0;
  if (files.length>256) throw new AdeError(400,"插件包文件数超过 256 个。");
  for (const file of files.sort((a,b)=>a.rel<b.rel?-1:a.rel>b.rel?1:0)) {
    const path=join(root,file.rel), stat=lstatSync(path);
    if (!stat.isFile() || stat.nlink!==1 || relative(realpathSync.native(path),path) ||
        stat.size>128*1024 || (total+=stat.size)>4*1024*1024) throw new AdeError(400,"插件文件不符合要求或总内容超过 4 MiB。");
    const content=readFileSync(path);
    if (content.length!==stat.size) throw new AdeError(409,"插件文件已变化，请重新预览。");
    bytes.set(file.rel,content);
  }
  if (checksSt) checks=previewChecks(bytes.get("checks.json")!.toString("utf8"));
  const counts = {
    skills: files.filter(f => f.kind === "skills").length,
    playbooks: files.filter(f => f.kind === "playbooks").length,
    mcp_templates: mcpCount,
    hook_templates: hooksCount,
    preview_checks: checks.length,
  };
  const effectivePermissions = new Set<PluginPermission>(manifest.permissions);
  if (counts.skills) effectivePermissions.add("skills");
  if (counts.playbooks) effectivePermissions.add("playbooks");
  if (counts.mcp_templates) effectivePermissions.add("mcp_templates");
  if (counts.hook_templates) effectivePermissions.add("hook_templates");
  if (checks.length) effectivePermissions.add("preview_checks");
  const normalized = { ...manifest, permissions:[...effectivePermissions] };
  const hash=createHash("sha256").update(JSON.stringify(normalized));
  for (const [path,content] of bytes) hash.update(JSON.stringify([path.replaceAll("\\","/"),content.length])).update(content);

  return {
    abs,
    manifest:normalized, digest:hash.digest("hex"), checks, bytes,
    files,
    counts,
  };
}

export type PluginCatalogEntry = PluginManifest & {
  category: string;
  installed: boolean;
  skills: Array<{ filename: string; content: string }>;
  playbooks: Array<{ filename: string; content: Record<string, unknown> }>;
  checks?: PreviewCheck[];
};

export const CURATED_PLUGIN_CATALOG: readonly Omit<PluginCatalogEntry, "installed">[] = [
  {
    id: "cn-team-delivery",
    name: "国内研发团队交付套件",
    version: "1.0.0",
    category: "国内团队协作",
    description: "内置中文代码审查规范技能与严格验收交付蓝图，适配飞书/钉钉/企微审批闭环。",
    permissions: ["skills", "playbooks"],
    skills: [
      {
        filename: "cn-pr-checklist.md",
        content: "# 中文 PR 与验收检查清单\n\n- 确认变更仅覆盖需求声明的模块范围\n- 核对中文报错文案清晰且不暴露内部堆栈或密钥\n- 补充可重复执行的单元测试并贴出运行证据\n",
      },
    ],
    playbooks: [
      {
        filename: "cn-strict-delivery.json",
        content: {
          id: "cn-strict-delivery",
          name: "中文团队严格交付（设计审核 → 实施 → 验收）",
          description: "适合配合飞书/钉钉审核通知的严格蓝图流程。",
          default_mode: "strict",
          reviewPolicy: "key",
          parallelWrites: true,
          nodes: [
            { id: "plan_review", name: "技术方案评审", kind: "inspect", agent: "codex", depends_on: [], review_after: true, instruction: "梳理模块影响面与接口契约，等待人工审核确认。" },
            { id: "dev", name: "按方案编码实现", kind: "write", agent: "codex", depends_on: ["plan_review"], instruction: "严格按评审方案实施最小化代码改动。" },
            { id: "qa", name: "测试补齐与自验", kind: "write", agent: "claude", depends_on: ["dev"], review_after: true, instruction: "补齐单元与回归测试，输出可核验结果。" },
          ],
        },
      },
    ],
  },
  {
    id: "security-hardening-pack",
    name: "安全与合规审计套件",
    version: "1.0.0",
    category: "安全审计",
    description: "提供路径越界、命令注入、凭据泄露与权限绕过排查技能及双路只读审计蓝图。",
    permissions: ["skills", "playbooks"],
    skills: [
      {
        filename: "security-audit-guide.md",
        content: "# 安全边界审计指南\n\n1. 检查所有文件路径解析是否校验根目录边界（防 `..` 与符号链接逃逸）\n2. 检查外部输入是否经过白名单校验，禁止拼接 shell 命令\n3. 检查日志、错误信息和导出文件是否脱敏凭据/Token\n",
      },
    ],
    playbooks: [
      {
        filename: "strict-security-review.json",
        content: {
          id: "strict-security-review",
          name: "严格只读安全审计流水线",
          description: "零代码改动，并行完成输入边界审计与依赖/凭据审计。",
          default_mode: "strict",
          reviewPolicy: "auto",
          parallelWrites: false,
          nodes: [
            { id: "boundary", name: "权限与输入边界排查", kind: "inspect", agent: "claude", depends_on: [], instruction: "排查鉴权绕过、路径遍历、SSRF 与命令注入风险。" },
            { id: "secrets", name: "密钥与隐私泄露排查", kind: "inspect", agent: "codex", depends_on: [], instruction: "检查配置、日志、打包清单与导出流程是否存在敏感信息泄露。" },
          ],
        },
      },
    ],
  },
  {
    id: "frontend-qa-kit",
    name: "前端响应式与无障碍验收包",
    version: "1.1.0",
    category: "前端体验",
    description: "提供桌面/移动端（360px-1440px）响应式检查与交互可达性验收技能。",
    permissions: ["skills","preview_checks"],
    checks:[{id:"landing",name:"首页加载与请求错误",steps:[{action:"go",path:"/"},{action:"clean"}]}],
    skills: [
      {
        filename: "responsive-a11y.md",
        content: "# 响应式与无障碍验收标准\n\n- 360px 窄屏与 1440px 宽屏均无横向溢出\n- 按钮与表单项具备明确 `aria-label` 与键盘焦点样式\n- 抽屉/弹窗支持 Escape 关闭且不锁死页面滚动\n",
      },
    ],
    playbooks: [],
  },
];

export class PluginManager {
  private readonly dir: string;
  private readonly indexFile: string;
  private registry: InstalledPlugin[] = [];

  constructor(storeDir: string) {
    this.dir = join(storeDir, "plugins");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.indexFile = join(this.dir, "registry.json");
    this.load();
  }

  private load() {
    try {
      const st = lstatSync(this.indexFile, { throwIfNoEntry: false });
      if (!st || !st.isFile() || st.nlink !== 1 || st.size > 256 * 1024) return;
      const raw = JSON.parse(readFileSync(this.indexFile, "utf8"));
      if (Array.isArray(raw)) this.registry = raw.filter(p => p && typeof p.id === "string" && ID_RE.test(p.id));
    } catch { /* start empty */ }
  }

  private save() {
    const tmp = this.indexFile + "." + randomUUID();
    const data = JSON.stringify(this.registry, null, 2) + "\n";
    if (Buffer.byteLength(data) > 256*1024) throw new AdeError(413,"已安装插件清单过大，请先卸载不使用的插件。");
    writeFileSync(tmp, data, { mode: 0o600, flag:"wx" });
    renameSync(tmp, this.indexFile);
  }

  list() {
    return {
      items: structuredClone(this.registry),
      catalog: this.listCatalog(),
    };
  }

  listCatalog() {
    const installedIds = new Set(this.registry.map((p) => p.id));
    return CURATED_PLUGIN_CATALOG.map(({ skills, playbooks, checks, ...meta }) => ({
      ...meta,
      installed: installedIds.has(meta.id),
      counts: {
        skills: skills.length,
        playbooks: playbooks.length,
        mcp_templates: 0,
        hook_templates: 0,
        preview_checks:checks?.length ?? 0,
      },
    }));
  }

  installFromCatalog(catalogId: string): InstalledPlugin {
    const entry = CURATED_PLUGIN_CATALOG.find((c) => c.id === catalogId);
    if (!entry) throw new AdeError(404, `插件目录中找不到：${catalogId}`);
    const stageDir = mkdtempSync(join(this.dir, ".catalog-"));
    try {
      writeFileSync(
        join(stageDir, "plugin.json"),
        JSON.stringify(
          {
            id: entry.id,
            name: entry.name,
            version: entry.version,
            description: entry.description,
            permissions: entry.permissions,
          },
          null,
          2
        ) + "\n",
        { mode: 0o600 }
      );
      if (entry.skills.length) {
        mkdirSync(join(stageDir, "skills"), { recursive: true, mode: 0o700 });
        for (const sk of entry.skills) {
          writeFileSync(join(stageDir, "skills", sk.filename), sk.content, { mode: 0o600 });
        }
      }
      if (entry.playbooks.length) {
        mkdirSync(join(stageDir, "playbooks"), { recursive: true, mode: 0o700 });
        for (const pb of entry.playbooks) {
          writeFileSync(join(stageDir, "playbooks", pb.filename), JSON.stringify(pb.content, null, 2) + "\n", { mode: 0o600 });
        }
      }
      if (entry.checks) writeFileSync(join(stageDir,"checks.json"),JSON.stringify(entry.checks),{mode:0o600});
      return this.install(stageDir, this.preview(stageDir).digest);
    } finally {
      rmSync(stageDir, { recursive: true, force: true });
    }
  }

  preview(sourceDir: string) {
    const scanned = scanDeclarativeDir(sourceDir);
    return {
      manifest: scanned.manifest, digest:scanned.digest, checks:scanned.checks,
      counts: scanned.counts,
      files: scanned.files.map(f => f.rel.replace(/\\/g, "/")),
      notice: "声明式插件包不会运行任意脚本；包含的 MCP 与通知 Hook 模板默认保持关闭，需单独授权启用。",
    };
  }

  install(sourceDir: string, expected?:unknown): InstalledPlugin {
    const scanned = scanDeclarativeDir(sourceDir);
    if ((scanned.checks.length || expected!==undefined) && expected!==scanned.digest) throw new AdeError(409,"插件内容已变化，请重新预览。");
    const id=scanned.manifest.id;
    const current=this.registry.find(p=>p.id.toLowerCase()===id.toLowerCase());
    const dst=join(this.dir,id);
    if ((current && current.id!==id) || (existsSync(dst) && (!current || lstatSync(dst).isSymbolicLink())))
      throw new AdeError(409,"目标插件目录存在冲突，请核对插件 ID。");
    const entry: InstalledPlugin = {
      ...scanned.manifest,
      digest:scanned.digest,
      enabled:current?.enabled ?? true,
      installed_at:new Date().toISOString(),
      counts:scanned.counts,
    };
    const stage=mkdtempSync(join(this.dir,".install-"));
    const backup=join(this.dir,".previous-"+randomUUID());
    const previous=this.registry;
    let moved=false, activated=false;
    try {
      writeFileSync(join(stage,"plugin.json"),JSON.stringify(scanned.manifest,null,2)+"\n",{mode:0o600});
      for (const [rel,bytes] of scanned.bytes) {
        const target=join(stage,rel);
        mkdirSync(join(target,".."),{recursive:true,mode:0o700});
        writeFileSync(target,bytes,{mode:0o600,flag:"wx"});
      }
      if (scanDeclarativeDir(stage).digest!==scanned.digest) throw new AdeError(409,"插件副本校验失败。");
      if (existsSync(dst)) { renameSync(dst,backup); moved=true; }
      renameSync(stage,dst);
      activated=true;
      this.registry=[...previous.filter(p=>p.id!==id),entry];
      this.save();
    } catch (error) {
      this.registry=previous;
      if (activated) renameSync(dst,stage);
      if (moved) renameSync(backup,dst);
      throw error;
    } finally {
      if (!activated || this.registry===previous) rmSync(stage,{recursive:true,force:true});
    }
    if (moved) { try { rmSync(backup,{recursive:true,force:true}); } catch { /* old copy is inactive */ } }
    return structuredClone(entry);
  }

  enabledChecks() {
    const templates:Array<PreviewCheck & {plugin:string; plugin_id:string}> = [];
    const skipped:string[]=[];
    for (const plugin of this.registry) {
      if (!plugin.enabled || !plugin.counts?.preview_checks || !plugin.digest) continue;
      try {
        const scanned=scanDeclarativeDir(join(this.dir,plugin.id));
        if (scanned.digest!==plugin.digest) throw Error();
        for (const check of scanned.checks) templates.push({...check,plugin:plugin.name,plugin_id:plugin.id});
      } catch { skipped.push(plugin.id); }
    }
    return {templates,skipped};
  }

  toggle(id: string, enabled: boolean): InstalledPlugin {
    const item = this.registry.find(p => p.id === id);
    if (!item) throw new AdeError(404, "找不到该插件包。");
    item.enabled = Boolean(enabled);
    this.save();
    return structuredClone(item);
  }

  uninstall(id: string) {
    if (!ID_RE.test(id)) throw new AdeError(400, "无效的插件 ID。");
    const before = this.registry.length;
    this.registry = this.registry.filter(p => p.id !== id);
    if (this.registry.length === before) throw new AdeError(404, "找不到该插件包。");
    rmSync(join(this.dir, id), { recursive: true, force: true });
    this.save();
    return { deleted: true, id };
  }

  enabledSkillDirs(): Array<{ pluginId: string; dir: string }> {
    return this.registry
      .filter(p => p.enabled && existsSync(join(this.dir, p.id, "skills")))
      .map(p => ({ pluginId: p.id, dir: join(this.dir, p.id, "skills") }));
  }

  enabledPlaybookDirs(): Array<{ pluginId: string; dir: string }> {
    return this.registry
      .filter(p => p.enabled && existsSync(join(this.dir, p.id, "playbooks")))
      .map(p => ({ pluginId: p.id, dir: join(this.dir, p.id, "playbooks") }));
  }

  enabledMcpFiles(): Array<{ pluginId: string; file: string }> {
    return this.registry
      .filter(p => p.enabled && existsSync(join(this.dir, p.id, "mcp.json")))
      .map(p => ({ pluginId: p.id, file: join(this.dir, p.id, "mcp.json") }));
  }
}
