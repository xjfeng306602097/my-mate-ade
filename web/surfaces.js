// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { icon } from './icons.js';
import { category } from './attention.js';

let current, nav, initialized = false;
const tableActions = new WeakMap();
const make = (tag, cls, text) => { const e=document.createElement(tag); if(cls)e.className=cls; if(text!=null)e.textContent=text; return e; };
const button = (label,action) => { const b=make('button','surface-button',label); b.type='button'; b.addEventListener('click',action); return b; };
function closeSurface() { if (!current) return false; current.close(); return true; }
export function surfaceBack() { return closeSurface(); }
function dialog(title, className, opener) {
  closeSurface();
  const d=make('dialog','surface-dialog '+className); d.setAttribute('aria-label',title);
  const head=make('header','surface-head'), h=make('h2','',title), close=button('关闭',()=>d.close());
  close.className='surface-close';head.append(h,close);d.append(head);
  d.addEventListener('close',()=>{if(current===d)current=undefined; d.remove(); if(opener?.isConnected)opener.focus({preventScroll:true});},{once:true});
  document.body.append(d); current=d;d.showModal();return d;
}
function selectable(select) {
  return select instanceof HTMLSelectElement && !select.matches(':disabled') && !select.multiple && select.size<=1 && !select.closest('.surface-dialog') && !select.hasAttribute('data-native-select');
}
function selectPanel(select) {
  if(!selectable(select)) return;
  const label=select.labels?.[0]?.cloneNode(true);
  label?.querySelectorAll('select,input,textarea,button').forEach(node=>node.remove());
  const title=select.getAttribute('aria-label') || select.title || label?.textContent?.trim() || '选择选项';
  const d=dialog(title,'surface-select',select), body=make('div','surface-select-body');
  let options=Array.from(select.options);
  const searchable=options.length>6;
  let query='', search;
  if(searchable) {
    search=make('input','surface-search');search.type='search';search.placeholder='搜索选项';search.setAttribute('aria-label','搜索'+title);d.append(search);
  }
  const list=make('div','surface-options'+(!searchable?' short':''));list.setAttribute('role','listbox');list.setAttribute('aria-label',title);body.append(list);d.append(body);
  function choose(index,option,value,text) {
    if (!select.isConnected || !selectable(select)) { d.close(); return; }
    if (select.options[index]!==option || option.value!==value || option.textContent!==text) { options=Array.from(select.options);draw();return; }
    if(option.hidden || option.parentElement?.hidden || option.disabled || option.parentElement?.disabled) return;
    const changed=select.selectedIndex!==index;select.selectedIndex=index;d.close();
    if(changed){select.dispatchEvent(new Event('input',{bubbles:true}));select.dispatchEvent(new Event('change',{bubbles:true}));}
  }
  function draw() {
    list.replaceChildren(); let lastGroup;
    options.forEach((option,index)=>{
      if(option.hidden || option.parentElement?.hidden) return;
      const group=option.parentElement instanceof HTMLOptGroupElement?option.parentElement.label:'';
      if(query && !(option.textContent+' '+group).toLocaleLowerCase().includes(query))return;
      if(group && group!==lastGroup){const label=make('div','surface-option-group',group);list.append(label);lastGroup=group;}
      const value=option.value, text=option.textContent;
      const item=button(text,()=>choose(index,option,value,text));item.className='surface-option';item.dataset.index=String(index);
      item.setAttribute('role','option');item.setAttribute('aria-selected',String(index===select.selectedIndex));
      item.disabled=option.disabled || !!option.parentElement?.disabled;list.append(item);
    });
    if(!list.querySelector('button'))list.append(make('p','surface-empty','没有匹配的选项'));
  }
  draw();
  const observer=new MutationObserver(()=>{options=Array.from(select.options);draw();});
  observer.observe(select,{childList:true,subtree:true,attributes:true,characterData:true});
  d.addEventListener('close',()=>observer.disconnect(),{once:true});
  if(search){search.addEventListener('input',()=>{query=search.value.trim().toLocaleLowerCase();draw();});search.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();list.querySelector('button:not(:disabled)')?.click();}});if(!matchMedia('(max-width: 820px)').matches)search.focus();else d.querySelector('.surface-close').focus();}
  else (list.querySelector('[aria-selected="true"]:not(:disabled)') || list.querySelector('button:not(:disabled)'))?.focus();
  d.addEventListener('keydown',e=>{
    if(!['ArrowDown','ArrowUp'].includes(e.key))return;
    const choices=Array.from(list.querySelectorAll('button:not(:disabled)'));if(!choices.length)return;
    e.preventDefault();const i=choices.indexOf(document.activeElement);const next=e.key==='ArrowDown'?Math.min(i+1,choices.length-1):(i<0?choices.length-1:Math.max(0,i-1));
    choices[next].focus();
  });
}
function readContent(source,kind,opener){
  const title=kind==='table'?'查看表格':'阅读代码'; const d=dialog(title,'surface-reader',opener);
  const body=make('div','surface-read-body md'); body.tabIndex=0;
  if(kind==='table') {
    const wrap=make('div','surface-read-table');const table=source.querySelector('table')?.cloneNode(true);if(table)wrap.append(table);body.append(wrap);
  } else {
    const pre=source.querySelector('pre')?.cloneNode(true);if(pre)body.append(pre);
  }
  d.append(body);body.focus();
}
function enhance(root=document){
  root.querySelectorAll('.md-code').forEach(block=>{
    const bar=block.querySelector('.md-code-bar');if(!bar || bar.querySelector('[data-surface-read]'))return;
    const b=button('全屏',()=>readContent(block,'code',b));b.dataset.surfaceRead='code';b.setAttribute('aria-label','全屏阅读代码');bar.append(b);
  });
  root.querySelectorAll('.md-table').forEach(table=>{
    let b=tableActions.get(table);
    if(!b){b=button('查看表格',()=>readContent(table,'table',b));b.className='surface-table-action';b.dataset.surfaceTable='';b.setAttribute('aria-label','全屏查看表格');tableActions.set(table,b);}
    if(table.previousElementSibling!==b)table.before(b);
  });
}
export function syncSurfaces(state) {
  if(!nav)return;
  const page=state?.page, total=(state?.rows||[]).filter(item=>!item.archived && category(item)).length;
  for(const b of nav.querySelectorAll('button')) {
    const key=b.dataset.do, selected=key==='all'?['all','session'].includes(page):key==='workflow'?['workflow','plan'].includes(page):key===page;
    if(selected)b.setAttribute('aria-current','page');else b.removeAttribute('aria-current');
    const badge=b.querySelector('.surface-count');if(badge){badge.hidden=!total;badge.textContent=total>99?'99+':String(total);}
  }
}
/** @param {{ getState?: () => any }} [opts] */
export function initSurfaces({getState}={}) {
  if(initialized)return; initialized=true;
  nav=make('nav','surface-nav');nav.setAttribute('aria-label','底部导航');
  for(const [action,label,glyph] of [['all','会话','chats'],['new','新建','plus'],['workflow','工作流','dag'],['inbox','待处理','inbox'],['settings','设置','settings']]) {
    const b=make('button','surface-nav-item');b.type='button';b.dataset.do=action;b.setAttribute('aria-label',label);b.innerHTML=icon(glyph,19);b.append(make('span','',label));
    if(action==='inbox'){const count=make('b','surface-count');count.hidden=true;b.append(count);}nav.append(b);
  }
  document.body.append(nav);syncSurfaces(getState?.());
  enhance();
  document.addEventListener('pointerdown',e=>{if(selectable(e.target))e.preventDefault();},true);
  document.addEventListener('mousedown',e=>{if(selectable(e.target))e.preventDefault();},true);
  document.addEventListener('click',e=>{if(!selectable(e.target))return;e.preventDefault();e.stopPropagation();selectPanel(e.target);},true);
  document.addEventListener('keydown',e=>{if(!selectable(e.target)||!['Enter',' ','ArrowDown','ArrowUp'].includes(e.key))return;e.preventDefault();e.stopPropagation();selectPanel(e.target);},true);
  new MutationObserver(records=>{for(const record of records){for(const raw of record.removedNodes)if(raw.nodeType===1){const node=/** @type {HTMLElement} */ (raw);const tables=[...(node.matches?.('.md-table')?[node]:[]),...node.querySelectorAll('.md-table')];for(const table of tables)if(!table.isConnected)tableActions.get(table)?.remove();}for(const raw of record.addedNodes)if(raw.nodeType===1){const node=/** @type {HTMLElement} */ (raw);if(node.matches?.('.md-code,.md-table'))enhance(/** @type {any} */ (node.parentElement||document));else if(node.querySelector?.('.md-code,.md-table'))enhance(/** @type {any} */ (node));}}}).observe(document.body,{childList:true,subtree:true});
}

