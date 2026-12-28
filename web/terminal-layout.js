// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { openTerminal, terminalPlacement } from "./terminal.js";

export function restoreTerminalLayout(saved, initial = false) {
  return {
    split:typeof saved?.split === "boolean" ? saved.split : initial,
    axis:saved?.axis === "columns" ? "columns" : "rows",
    ratio:Number.isFinite(saved?.ratio) ? Math.min(72,Math.max(28,Math.round(saved.ratio))) : 50,
    tabs:Array.isArray(saved) ? saved : Array.isArray(saved?.tabs) ? saved.tabs : [],
  };
}

export function dropTerminal(tabs, current, item, at) {
  if (!item?.id || !tabs.some(t => t.alive && t.id === item.id && t.tab === item.tab) ||
      (at !== 0 && at !== 1) || current[at] === item.tab) return null;
  const next = current.slice();
  if (next[1-at] === item.tab) next[1-at] = next[at];
  next[at] = item.tab;
  return next;
}

export async function mountTerminalDock({body, workspace, rpc, key, initial, valid, changed, dispose, note, onDraft, onLocation}) {
  let saved;
  try { saved = JSON.parse(localStorage.getItem(key) || "null"); } catch {}
  const layout = restoreTerminalLayout(saved,initial);
  const list = async () => (await rpc("terminal.list",{workspace_id:workspace.id})).tabs || [];
  const tabs = await list();
  if (!valid()) return;
  layout.tabs = terminalPlacement(tabs,layout.tabs);
  body.innerHTML = '<div class="wb-term-bar"><span>拖动标签至另一栏，终端继续运行</span>' +
    '<button type="button" class="soft" data-direction></button>' +
    '<button type="button" class="soft" data-swap>交换</button>' +
    '<button type="button" class="soft" data-split></button></div>' +
    '<div class="wb-term-grid"><div class="wb-term-slot"></div>' +
    '<div class="wb-divider" role="separator" tabindex="0" aria-label="调整终端分栏" aria-valuemin="28" aria-valuemax="72"></div>' +
    '<div class="wb-term-slot"></div></div>';
  const grid = body.querySelector(".wb-term-grid");
  const divider = grid.querySelector(".wb-divider");
  const direction = body.querySelector("[data-direction]");
  const swap = body.querySelector("[data-swap]");
  const split = body.querySelector("[data-split]");
  let dragged, moving = false;
  const panes = [...grid.querySelectorAll(".wb-term-slot")].map(mount => ({
    mount, tab:undefined, close:undefined, refresh:undefined, other:undefined,
    remember(tab) {
      if (!valid()) return;
      layout.tabs[panes.indexOf(this)] = tab;
      persist();
      void this.other?.refresh?.();
    },
    drag(item) {
      dragged = item;
      grid.classList.toggle("moving", !!item);
      split.classList.toggle("drop-split", !!item && !layout.split);
      if (!item) for (const pane of panes) pane.mount.classList.remove("drop-here");
    },
  }));
  function persist() {
    if (!valid()) return;
    try { localStorage.setItem(key, JSON.stringify(layout)); } catch {}
  }
  function paint() {
    const vertical = layout.axis === "columns";
    grid.dataset.axis = layout.axis;
    grid.classList.toggle("split", layout.split);
    grid.style.setProperty("--terminal-ratio", layout.ratio + "%");
    for (const [index,pane] of panes.entries()) {
      pane.mount.style.order = String(index * 2);
      pane.mount.dataset.slot = String(index + 1);
      pane.mount.hidden = index === 1 && !layout.split;
      pane.other = layout.split ? panes[1-index] : undefined;
    }
    divider.setAttribute("aria-orientation", vertical ? "vertical" : "horizontal");
    divider.setAttribute("aria-valuenow", String(layout.ratio));
    divider.hidden = direction.hidden = swap.hidden = !layout.split;
    direction.textContent = vertical ? "改为上下" : "改为左右";
    split.textContent = layout.split ? "单栏终端" : "双终端分屏";
    split.setAttribute("aria-pressed", String(layout.split));
    changed(layout.split);
  }
  const open = (pane, tab, existingId = undefined) => openTerminal(workspace, rpc, {
    mount:pane.mount, slot:pane, tab, existingId, onDraft, onLocation,
  });
  function exchange() {
    if (!valid() || !layout.split) return;
    // Reorder the mounted surfaces without touching either input queue,
    // xterm buffer, PTY, scroll position or read cursor.
    panes.reverse();
    layout.tabs.reverse();
    paint();
    persist();
  }
  async function changeSplit(item = undefined) {
    if (!valid() || moving) return;
    moving = true;
    try {
      if (layout.split) {
        panes[1].close?.();
        layout.split = false;
        paint();
      } else {
        const live = await list();
        if (!valid()) return;
        const second = item ? dropTerminal(live,[panes[0].tab,undefined],item,1) :
          terminalPlacement(live,layout.tabs);
        if (!second || second[1] === panes[0].tab) return note("请拖入另一个运行中的终端标签。");
        layout.tabs = [panes[0].tab,second[1]];
        layout.split = true;
        paint();
        await open(panes[1],second[1],item?.id);
      }
      persist();
    } catch (err) { if (valid()) note(err.message); }
    finally { moving = false; }
  }
  async function drop(event, pane) {
    if (!dragged || !valid() || moving) return;
    event.preventDefault();
    event.stopPropagation();
    const source = dragged;
    panes[0].drag(null);
    if (!pane && !layout.split) return changeSplit(source);
    if (!pane || pane.tab === source.tab) return;
    moving = true;
    try {
      const live = await list();
      if (!valid()) return;
      const next = dropTerminal(live, panes.map(p=>p.tab), source, panes.indexOf(pane));
      if (!next) return note("终端已变化，请重新选择标签。");
      if (pane.other?.tab === source.tab) return exchange();
      pane.close?.();
      await open(pane,source.tab,source.id);
    } catch (err) { if (valid()) note(err.message); }
    finally { moving = false; }
  }
  for (const pane of panes) {
    pane.mount.ondragover = event => {
      if (!dragged || !valid()) return;
      event.preventDefault();
      if (pane.tab !== dragged.tab) pane.mount.classList.add("drop-here");
    };
    pane.mount.ondragleave = event => {
      if (!pane.mount.contains(event.relatedTarget)) pane.mount.classList.remove("drop-here");
    };
    pane.mount.ondrop = event => void drop(event,pane);
    dispose(() => pane.close?.());
  }
  split.ondragover = event => { if (dragged && !layout.split) event.preventDefault(); };
  split.ondrop = event => void drop(event,null);
  split.onclick = () => void changeSplit();
  direction.onclick = () => {
    layout.axis = layout.axis === "rows" ? "columns" : "rows";
    paint(); persist();
  };
  swap.onclick = () => { if (!moving) exchange(); };
  const resize = ratio => {
    layout.ratio = Math.max(28, Math.min(72,Math.round(ratio)));
    paint(); persist();
  };
  divider.onkeydown = event => {
    if (event.key === "Home") resize(50);
    else if (/^Arrow(Left|Right|Up|Down)$/.test(event.key)) resize(layout.ratio + (/Left|Up/.test(event.key) ? -3 : 3));
    else return;
    event.preventDefault();
  };
  divider.ondblclick = () => resize(50);
  divider.onpointerdown = event => {
    if (event.button !== 0) return;
    event.preventDefault();
    divider.setPointerCapture(event.pointerId);
  };
  divider.onpointermove = event => {
    if (!divider.hasPointerCapture(event.pointerId)) return;
    const rect = grid.getBoundingClientRect();
    if (rect.width && rect.height) resize(100 * (layout.axis === "columns" ?
      (event.clientX - rect.left) / rect.width : (event.clientY - rect.top) / rect.height));
  };
  paint();
  // Reserve the second slot before the asynchronous terminal.open call.
  if (layout.split) panes[1].tab = layout.tabs[1];
  moving = true;
  try {
    await open(panes[0], layout.tabs[0]);
    if (valid() && layout.split) await open(panes[1], layout.tabs[1]);
  } finally { moving = false; }
}
