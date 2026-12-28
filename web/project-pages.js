// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
// Keep offsets and hunk line counters only. Each navigation asks the host to
// validate access and confirm that the same revision is still being viewed.
export function projectPageHistory() {
  const positions = [{offset:0, context:{}}];
  let fingerprint, size;
  return {
    request(index) {
      const entry = positions[index];
      if (!entry) throw Error("页面位置无效，请重新打开。");
      return {paged:true,offset:entry.offset,...(fingerprint ? {fingerprint} : {})};
    },
    accept(index, page, render) {
      const current = positions[index];
      if (!current) throw Error("页面位置无效，请重新打开。");
      if (!page.fingerprint && !index && typeof page.diff === "string" && !fingerprint) {
        render(page,{});
        return {next:false,legacy:!!page.truncated};
      }
      const text = page.text ?? page.diff;
      if (!page.fingerprint || (fingerprint && (page.fingerprint !== fingerprint || page.size !== size)) ||
          !Number.isSafeInteger(page.size) || page.offset !== current.offset || typeof text !== "string" ||
          page.next !== page.offset + new TextEncoder().encode(text).byteLength ||
          page.next > page.size || (!text && page.size) || !!page.truncated !== (page.next < page.size))
        throw Error("分页内容或版本不一致，请重新打开。");
      const context = {...current.context};
      render(page,context);
      fingerprint = page.fingerprint;
      size = page.size;
      if (page.truncated) positions[index+1] = {offset:page.next,context};
      return {next:page.truncated,legacy:false};
    },
  };
}

function plain(view, page, _context) {
  const pre = document.createElement("pre");
  pre.className = "project-page-text";
  pre.tabIndex = 0;
  pre.textContent = page.text;
  view.replaceChildren(pre);
}

export async function mountProjectPages(parent, read, valid, paint = plain) {
  const pager = projectPageHistory();
  const frame = document.createElement("section");
  frame.className = "project-pages";
  frame.innerHTML = '<div class="project-page-actions"><button class="soft" type="button">上一页</button>' +
    '<span role="status"></span><button class="soft" type="button">下一页</button></div><div class="project-page-view"></div>';
  parent.append(frame);
  const [prev,next] = frame.querySelectorAll("button");
  const status = frame.querySelector("span"), view = frame.querySelector(".project-page-view");
  let current = 0, more = false, busy = false;
  async function load(index) {
    if (!valid() || busy || !frame.isConnected) return;
    busy = prev.disabled = next.disabled = true;
    status.textContent = "正在读取…";
    try {
      const page = await read(pager.request(index));
      if (!valid() || !frame.isConnected) return;
      const result = pager.accept(index,page,(data,context) => paint(view,data,context));
      more = result.next;
      current = index;
      view.scrollTop = 0;
      status.textContent = result.legacy ? "旧主机已截断，请更新主机后查看" :
        `第 ${index+1} 页 · ${Math.floor(100*page.next/(page.size || 1))}%${page.continuation ? " · 接上行" : ""}`;
      frame.querySelector(".project-page-actions").toggleAttribute("hidden",!index && !more && !result.legacy);
    } catch (error) {
      if (!valid() || !frame.isConnected) return;
      if ([403,404,409].includes(error?.status)) { view.replaceChildren(); more = false; current = 0; }
      status.textContent = error.message || "无法读取，请重新打开。";
      frame.querySelector(".project-page-actions").removeAttribute("hidden");
    } finally {
      busy = false;
      prev.disabled = current === 0;
      next.disabled = !more;
    }
  }
  prev.onclick = () => void load(current-1);
  next.onclick = () => void load(current+1);
  await load(0);
}
