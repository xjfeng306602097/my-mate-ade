// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { AdeError } from "./agents/index.js";

type Data = Record<string, unknown>;
export type Manual =
  | { action: "type"; value: string }
  | { action: "select"; index: number }
  | { action: "enter" | "tab" | "escape" }
  | { action: "go"; path: string };
export type Step =
  | { action: "go"; path: string }
  | { action: "click"; target: string }
  | { action: "fill" | "choose"; target: string; value: string }
  | { action: "expect"; text: string }
  | { action: "clean" };
type DomAction = Manual | Exclude<Step,{action:"clean"}> |
  { action: "point" | "inspect"; x: number; y: number } | { action: "field" };
export type Field = {kind:"text"|"password"|"textarea"} | {kind:"select";options:{label:string;index:number}[]};
export type InspectedElement = {
  tag: string;
  selector: string;
  text: string;
  role?: string;
  id?: string;
  classes?: string;
  placeholder?: string;
  ariaLabel?: string;
  testId?: string;
  name?: string;
  inputType?: string;
  path: string;
  rect: { x: number; y: number; w: number; h: number };
  size: { width: number; height: number };
  style: Record<string,string>;
};
export type Metrics = { consoleErrors:number; httpErrors:number; blocked:number; webSockets:number;
  clientErrors?:number; serverErrors?:number; transportErrors?:number };

const invalid = () => new AdeError(400,"验收步骤或交互指令不符合格式。请检查操作名称、字段和长度。");
const record = (v:unknown):v is Data => !!v && typeof v==="object" && !Array.isArray(v);
const exact = (obj:Data,...keys:string[]) =>
  Object.keys(obj).length===keys.length && keys.every(k=>Object.hasOwn(obj,k));
const text = (s:unknown,max=120):s is string =>
  typeof s==="string" && s.length<=max && !!s.trim() && !/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/u.test(s);
const route = (p:unknown):p is string =>
  text(p,400) && /^\/(?!\/)/.test(p) && !/[\\\s]/.test(p);

export function manualAction(item:unknown):Manual {
  if (!record(item)) throw invalid();
  const {action,path,index,value}=item;
  if (action==="go" && exact(item,"action","path") && route(path)) return {action,path};
  if (action==="type" && exact(item,"action","value") && typeof value==="string" &&
      value.length<=4096 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) return {action,value};
  if (action==="select" && exact(item,"action","index") && typeof index==="number" &&
      Number.isInteger(index) && index>=0 && index<10000) return {action,index};
  if ((action==="enter" || action==="tab" || action==="escape") && exact(item,"action")) return {action};
  throw invalid();
}

export function acceptanceSteps(raw:unknown):Step[] {
  if (!Array.isArray(raw) || !raw.length || raw.length>10) throw invalid();
  const steps=raw.map((v):Step=>{
    if (!record(v)) throw invalid();
    const {action,path,target,value}=v;
    if (action==="go" && exact(v,"action","path") && route(path)) return {action,path};
    if (action==="click" && exact(v,"action","target") && text(target)) return {action,target};
    if ((action==="fill" || action==="choose") && exact(v,"action","target","value") && text(target) && text(value,180))
      return {action,target,value};
    if (action==="expect" && exact(v,"action","text") && text(v.text,180)) return {action,text:v.text};
    if (action==="clean" && exact(v,"action")) return {action};
    throw invalid();
  });
  if (JSON.stringify(steps).length>1800) throw invalid();
  if (!["expect","clean"].includes(steps.at(-1)!.action))
    throw new AdeError(400,"请在最后添加 expect 文本检查或 clean 错误检查。");
  return steps;
}

export function describeSteps(steps:Step[]) {
  return steps.map((step,i)=>{
    const verb = {go:"访问路径",click:"点击",fill:"填写",choose:"选择",expect:"检查文本",clean:"检查本次连接中的控制台及请求错误"}[step.action];
    const args = Object.values(step).slice(1).map(x=>JSON.stringify(x)).join(" → ");
    return (i+1)+". "+verb+" "+args;
  }).join("\n");
}

// Runs in an isolated world without node, preload or OS user activation.
// Keep the function self-contained. Arguments are validated data, never source.
function dom(step:DomAction):Field | InspectedElement | null | boolean {
  const visible = (el:Element) => el.getClientRects().length>0 && getComputedStyle(el).visibility==="visible" &&
    !el.closest("[hidden],[inert],[disabled],[aria-disabled=true]");
  const fields = "input:not([type=file]),textarea,select,[contenteditable=true]";
  const clickable = "a,button,[role=button],input:not([type=file]),[role=tab],[role=link],summary";
  const current = document.activeElement;
  const field = (el:Element|null):Field|null=>{
    if (!el || !visible(el) || el.matches("[readonly]")) return null;
    if (el instanceof HTMLSelectElement) return {kind:"select",options:Array.from(el.options)
      .filter(o=>!o.disabled && !o.closest("optgroup[disabled]")).slice(0,100)
      .map(o=>({index:o.index,label:o.label.slice(0,96)}))};
    if (el instanceof HTMLInputElement && /^(text|email|number|password|search|tel|url|date|time|datetime-local|month|week|range|color)$/.test(el.type))
      return {kind:el.type==="password"?"password":"text"};
    if (el instanceof HTMLTextAreaElement || (el instanceof HTMLElement && el.isContentEditable))
      return {kind:"textarea"};
    return null;
  };
  const change = (el:Element) => {
    el.dispatchEvent(new Event("input",{bubbles:true}));
    el.dispatchEvent(new Event("change",{bubbles:true}));
    return true;
  };
  const activate = (el:Element|null)=>{
    if (!el || !visible(el) || el.closest("[download],input[type=file]")) return false;
    const t=el.closest(clickable+",textarea,[contenteditable=true]") || el;
    if (t instanceof HTMLLabelElement && t.control?.matches("input[type=file]")) return false;
    if (t instanceof HTMLElement) {
      t.focus({preventScroll:true});
      if (field(t)?.kind!=="select") t.click();
    } else t.dispatchEvent(new MouseEvent("click",{bubbles:true}));
    return true;
  };
  if (step.action==="field") return field(current);
  if (step.action==="inspect") {
    const raw=document.elementFromPoint(step.x,step.y);
    if (!raw) return null;
    const el=(raw.closest("svg") && !(raw instanceof SVGSVGElement)
      ? (raw.closest("button,a,[role=button],label") || raw.closest("svg")) : null) || raw;
    const sanitize=(v:string|null|undefined,max=140)=>(v||"")
      .replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]+/gu," ").trim().replace(/\s+/g," ").slice(0,max);
    const ident=(s:string)=>s.replace(/[^a-zA-Z0-9_-]/g,c=>"\\"+c);
    const seg=(node:Element)=>{
      const t=node.tagName.toLowerCase();
      const tid=sanitize(node.getAttribute("data-testid"),64);
      if (tid && !/["\\]/.test(tid)) return `${t}[data-testid="${tid}"]`;
      if (node.id && /^[a-zA-Z][\w-]{0,47}$/.test(node.id)) return `${t}#${ident(node.id)}`;
      const cls=Array.from(node.classList).filter(c=>/^[a-zA-Z][\w-]{0,36}$/.test(c)).slice(0,2).map(c=>"."+ident(c)).join("");
      const parent=node.parentElement;
      if (!parent) return t+cls;
      const same=Array.from(parent.children).filter(ch=>ch.tagName===node.tagName);
      const nth=same.length>1?`:nth-of-type(${same.indexOf(node)+1})`:"";
      return t+cls+nth;
    };
    const parts:string[]=[];
    let cur:Element|null=el;
    while (cur && cur!==document.body && cur!==document.documentElement && parts.length<4) {
      const piece=seg(cur);
      parts.unshift(piece);
      if (piece.includes("#") || piece.includes("[data-testid=")) break;
      cur=cur.parentElement;
    }
    const box=el.getBoundingClientRect();
    const vw=Math.max(1,window.innerWidth||document.documentElement.clientWidth||1);
    const vh=Math.max(1,window.innerHeight||document.documentElement.clientHeight||1);
    const clamp=(n:number)=>Math.max(0,Math.min(1000,Math.round(n)));
    const x=clamp((box.left/vw)*1000), y=clamp((box.top/vh)*1000);
    const w=Math.max(8,Math.min(1000-x,clamp((box.width/vw)*1000)));
    const h=Math.max(8,Math.min(1000-y,clamp((box.height/vh)*1000)));
    const isInput=el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement;
    // Never read typed form values (which could hold credentials); only read static labels/text.
    const editable = '[contenteditable]:not([contenteditable="false"]),[role=textbox],textarea';
    const safeLabel = (node: Element) => node.closest?.(editable) || node.querySelector?.(editable) ? "" :
      ((node as HTMLElement).innerText || node.textContent);
    const rawText=isInput
      ? Array.from((el as HTMLInputElement).labels||[]).map(safeLabel).join(" ")
      : safeLabel(el);
    // Never serialize cssText, generated content, custom properties or URL-valued styles.
    const css = getComputedStyle(el);
    const style:Record<string,string> = {};
    for (const name of ["display","position","boxSizing","margin","padding","gap","borderWidth","borderRadius",
      "overflow","alignItems","justifyContent","fontSize","fontWeight","lineHeight","fontFamily","color","backgroundColor"] as const) {
      const value=sanitize(css[name],90);
      if (value && !/url\s*\(|[<>{};?#\\]|:\/\//i.test(value)) style[name]=value;
    }
    const tag=el.tagName.toLowerCase();
    const role=sanitize(el.getAttribute("role"),40);
    const id=sanitize(el.id,64);
    const classes=sanitize(Array.from(el.classList).slice(0,5).join(" "),100);
    const placeholder=sanitize(el.getAttribute("placeholder"),100);
    const ariaLabel=sanitize(el.getAttribute("aria-label"),100);
    const testId=sanitize(el.getAttribute("data-testid"),64);
    const name=sanitize(el.getAttribute("name"),64);
    const inputType=el instanceof HTMLInputElement ? sanitize(el.type,24) : "";
    return {
      tag,
      selector:parts.join(" > ") || tag,
      text:sanitize(rawText,140),
      ...(role?{role}:{}),
      ...(id?{id}:{}),
      ...(classes?{classes}:{}),
      ...(placeholder?{placeholder}:{}),
      ...(ariaLabel?{ariaLabel}:{}),
      ...(testId?{testId}:{}),
      ...(name?{name}:{}),
      ...(inputType?{inputType}:{}),
      path:sanitize(location.pathname,240) || "/",
      rect:{x,y,w,h}, size:{width:Math.round(box.width),height:Math.round(box.height)}, style,
    };
  }
  if (step.action==="point") return activate(document.elementFromPoint(step.x,step.y));
  if (step.action==="go") {
    const target=new URL(step.path,location.origin);
    if (target.origin!==location.origin) return false;
    location.assign(target.href);
    return true;
  }
  if (step.action==="expect") return !!document.body?.innerText.includes(step.text);
  let el=current;
  if ("target" in step) {
    const candidates=Array.from(document.querySelectorAll(step.action==="click"?clickable:fields));
    const norm=(s:string|null|undefined)=>s?.trim().replace(/\s+/g," ");
    const found=candidates.filter(node=>{
      if (!(node instanceof HTMLElement) || !visible(node)) return false;
      const labels = node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement ||
        node instanceof HTMLSelectElement ? Array.from(node.labels||[]).map(l=>l.innerText) : [];
      return [node.getAttribute("data-testid"),node.getAttribute("aria-label"),node.getAttribute("placeholder"),
        node.getAttribute("name"),node.id?"#"+node.id:null,node.innerText,
        node.matches("input[type=submit],input[type=button]")?node.getAttribute("value"):null,...labels]
        .some(name=>norm(name)===norm(step.target));
    });
    if (found.length!==1) return false;
    el=found[0];
    el.scrollIntoView({block:"center",behavior:"instant"});
    if (step.action==="click") return activate(el);
    if (el instanceof HTMLElement) el.focus();
  }
  if (!el) return false;
  if (step.action==="fill" || step.action==="type") {
    const meta=field(el);
    if (!meta || meta.kind==="select" || (step.action==="fill" && meta.kind==="password")) return false;
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      el.value=step.value;
      if (el.value!==step.value && el.value!==step.value.replace(/\r\n?/g,"\n")) return false;
    } else el.textContent=step.value;
    return change(el);
  }
  if (step.action==="select" || step.action==="choose") {
    if (!(el instanceof HTMLSelectElement) || !visible(el)) return false;
    const matches=Array.from(el.options).filter(o=>!o.disabled && !o.closest("optgroup[disabled]") &&
      (step.action==="select"?o.index===step.index:o.label===step.value));
    if (matches.length!==1) return false;
    el.selectedIndex=matches[0].index;
    return change(el);
  }
  if (step.action==="tab") {
    const list=Array.from(document.querySelectorAll<HTMLElement>(fields+","+clickable+",[tabindex]"))
      .filter(x=>x.tabIndex>=0 && visible(x) && !x.matches("input[type=file]"));
    if (!list.length) return false;
    list[(list.indexOf(el as HTMLElement)+1)%list.length].focus();
    return true;
  }
  const key=step.action==="enter"?"Enter":"Escape";
  const init={key,code:key,cancelable:true,bubbles:true};
  const perform=el.dispatchEvent(new KeyboardEvent("keydown",init));
  if (perform && key==="Enter") {
    if (el instanceof HTMLInputElement && el.form && field(el)) el.form.requestSubmit();
    else if (el.matches(clickable)) activate(el);
  }
  el.dispatchEvent(new KeyboardEvent("keyup",init));
  return true;
}

export function isolatedAction(step:DomAction) {
  return "("+dom.toString()+")("+JSON.stringify(step)+")";
}
