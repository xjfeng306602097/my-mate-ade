// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { AdeError } from "./agents/index.js";
import { noSecrets, validatePlaybook, validatePublication, type Playbook, type PlaybookStore } from "./playbooks.js";
import { compareSemver } from "./version.js";

const format = "ade.playbook/v1";
const fallback = {version:"1.0.0",author:"未署名",tags:[]};
const invalid = (message:string): never => { throw new AdeError(400,message); };
function canonical(value: unknown, depth=0): string {
  if (depth > 10) return invalid("模板嵌套过深。");
  if (Array.isArray(value)) return "["+value.map(item=>canonical(item,depth+1)).join(",")+"]";
  if (value && typeof value === "object") {
    const object = value as Record<string,unknown>;
    return "{"+Object.keys(object).sort().map(key=>JSON.stringify(key)+":"+canonical(object[key],depth+1)).join(",")+"}";
  }
  if (typeof value === "string" && (!noSecrets(value) ||
      /(?:\b(?:password|token|api[_-]?key)\s*[:=]\s*\S{6,}|https?:\/\/[^/\s]+:[^/\s]+@|mymate:\/\/pair#|(?:^|\s)[A-Za-z]:[\\/]|(?:^|\s)\/(?:Users|home|root|private)\/)/i.test(value)))
    return invalid("模板包含疑似凭据、配对信息或个人目录，请先移除。");
  return JSON.stringify(value);
}
const checksum = (value:unknown) => createHash("sha256").update(canonical(value)).digest("hex");

function portable(raw:unknown) {
  const input = raw as Record<string,any>;
  if (input?.schema_version !== undefined && input.schema_version !== 1) return invalid("不支持此蓝图格式版本。");
  if (Array.isArray(input?.nodes)) for (const node of input.nodes) {
    if (node?.kind !== undefined && !["inspect","write"].includes(node.kind))
      return invalid("蓝图节点类型无效。");
    const scope = node?.write_scope;
    if (scope !== undefined && (!Array.isArray(scope) || scope.length>16 || scope.some(path=>
      typeof path !== "string" || !path.trim() || path.trim() !== path || /[\\:\x00-\x1f]|^\//.test(path)
      || path.includes("..") || /(?:^|\/)\.(?:\/|$)/.test(path))))
      return invalid("模板写入范围只能包含项目内的相对路径。");
  }
  const {source:_,updated_at:__,publication:___,plugin_id:____,...body}=validatePlaybook(raw);
  return {schema_version:1 as const,...body};
}

export function bundlePlaybook(item: Playbook, metadata?: unknown) {
  const bare = item.id.replace(/^(?:project|plugin:[^:]+):/,"");
  // A shared copy of a built-in must never shadow the receiving host's built-in.
  const id = item.source === "builtin" ? (bare.slice(0,58)+"-copy") : bare;
  const publication = validatePublication(metadata ?? item.publication ?? fallback);
  const playbook = portable({...item,id});
  const content = {format,publication,playbook};
  const digest = checksum(content);
  if (Buffer.byteLength(JSON.stringify(content))>448*1024) return invalid("模板包过大。");
  return {...content,sha256:digest};
}

export function previewBundle(store: PlaybookStore, raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
      Buffer.byteLength(JSON.stringify(raw))>448*1024) return invalid("请导入 448 KiB 以内的 JSON 模板。");
  const file=raw as Record<string,unknown>;
  const packaged = Object.hasOwn(file,"format") || Object.hasOwn(file,"sha256") || Object.hasOwn(file,"playbook");
  if (packaged && file.format !== format) return invalid("不支持此模板包版本。");
  const playbook = portable(packaged ? file.playbook : raw);
  const publication = validatePublication(packaged ? file.publication : fallback);
  const content = {format,publication,playbook};
  const sha256 = checksum(content);
  if (packaged && (file.sha256 !== sha256 || canonical(file) !== canonical({...content,sha256})))
    return invalid("模板校验失败，内容与导出时不同。");
  const old = store.list().find(item=>item.id.toLowerCase() === playbook.id.toLowerCase());
  if (old && (old.source !== "user" || old.id !== playbook.id)) return invalid("与保留蓝图 ID 冲突，请使用新 ID。");
  store.assertInstallTarget(playbook.id,!!old);
  const previous = old ? bundlePlaybook(old) : undefined;
  const identical = previous?.sha256 === sha256;
  // Legacy JSON receives the default version. It cannot silently replace a
  // newer published template just because it omits the package envelope.
  const downgrade = previous && compareSemver(publication.version,previous.publication.version)<0;
  const writes = playbook.nodes.filter(node=>node.kind==="write")
    .map(node=>({node:node.id,paths:node.write_scope ?? []}));
  const skills = [...new Set(playbook.nodes.flatMap(node=>node.skills||[]))];
  const servers = [...new Set(playbook.nodes.flatMap(node=>node.mcp_servers||[]))];
  const action = identical ? "unchanged" : downgrade ? "downgrade" : old ? "replace" : "add";
  return {bundle:{...content,sha256},packaged,action,previous:previous?.sha256,previous_version:previous?.publication.version,
    writes,skills,mcp_servers:servers,review_steps:playbook.nodes.filter(node=>node.review_after).map(node=>node.id)};
}

export function installBundle(store: PlaybookStore, request:Record<string,unknown>) {
  const preview = previewBundle(store,request.file);
  if (request.sha256 !== preview.bundle.sha256 || (request.previous ?? undefined)!==preview.previous)
    throw new AdeError(409,"模板或本机版本已变化，请重新预览并确认。");
  if (preview.action==="downgrade") throw new AdeError(409,"不允许覆盖更高版本的模板，请另存为新 ID。");
  if (preview.action==="unchanged") return {installed:false,id:preview.bundle.playbook.id,sha256:preview.bundle.sha256};
  const saved = store.save({...preview.bundle.playbook,publication:preview.bundle.publication});
  return {installed:true,id:saved.id,sha256:preview.bundle.sha256,playbook:saved};
}
