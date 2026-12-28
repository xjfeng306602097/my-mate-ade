// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { esc } from "./views.js";

const location = anchor => anchor.path + " · " + (anchor.side === "LEFT" ? "原文件" : "新文件") + " L" + anchor.line;
const anchorAt = (file, row) => ({path:file.path, line:row.line, side:row.side});
const header = pull => "PR #" + pull.number + " · " + pull.sha.slice(0, 10);

export function gitHubReview({call, show, confirm, btn, section, hint, field, read, getPull, getRepo}) {
  let state, cursor = null, history = [], selected;
  const identity = () => ({number:getPull().number, sha:getPull().sha});
  const target = t => ({...identity(), base_sha:state.base_sha, ...anchorAt(t,t), cursor, thread_id:t.id,
    thread_revision:t.revision, comment_count:t.count, was_resolved:t.resolved});
  const page = html => show(html, true);
  const full = () => btn("pr", "刷新最新提交", getPull().number) +
    btn("gh-lines", "逐行审阅") + btn("gh-threads", "讨论线程");
  const toolbar = () => '<div class="gd-actions">' + full() + '</div>';
  const title = anchor => getRepo() + " · " + header(getPull()) + "\n" + location(anchor);
  const input = (verb, anchors) => field(verb,"inline", "",true) + '<div class="gd-actions">' +
    btn("gh-cancel","取消") + btn("gh-post","核对并" + verb, "", "primary", !anchors.open) + '</div>';

  function renderLines() {
    const body = state.files.map((file, index) => {
      const rows = file.rows.map((row, i) => {
        const kind = !row.line ? "hunk" : row.text.startsWith("+") ? "ins" : row.side === "LEFT" ? "del" : "";
        const number = row.line && state.open ? '<button type="button" data-git="gh-line" data-key="' + index + '.' + i +
          '" aria-label="评论 ' + esc(location(anchorAt(file,row))) + '">+ ' + row.line + '</button>' :
          '<span>' + esc(row.line || "") + '</span>';
        return '<div class="gd-code-line ' + kind + '">' + number + '<code>' + esc(row.text) + '</code></div>';
      }).join("");
      return section(file.path, (file.truncated ? hint("仅展示部分内容。请在 GitHub 核对完整差异。") : "") +
        (rows || hint("此文件没有可定位的文本差异。")));
    }).join("");
    page(toolbar() + section(header(getPull()),hint("点击行号评论。删除行使用原文件行号，新增行和上下文使用新文件行号。")) +
      (body || hint("本页没有更多文件。")) + '<div class="gd-actions">' +
      (state.page > 1 ? btn("gh-page","上一页", state.page - 1) : "") +
      (state.next ? btn("gh-page","下一页", state.page + 1) : "") + '</div>');
  }

  function renderThreads() {
    const body = state.threads.map((thread,i) => {
      const flags = [thread.resolved ? "已解决" : "未解决", thread.outdated && "行已过期",
        thread.original_sha && thread.original_sha !== state.sha && "来自旧提交 " + thread.original_sha.slice(0,10),
        thread.count + " 条"].filter(Boolean).join(" · ");
      const comments = thread.comments.map(c => '<div class="gd-reply"><strong>' + esc(c.author) +
        '</strong> <small>' + esc(c.at) + '</small>' + hint(c.body) + '</div>').join("");
      const more = thread.next_comment
        ? btn("gh-more","加载更多评论（已显示 " + thread.comments.length + " 条）",i) : "";
      const actions = thread.outdated || !state.open ? "" : '<div class="gd-actions">' +
        (thread.can_reply ? btn("gh-reply","回复",i) : "") +
        (thread.can_toggle ? btn("gh-toggle",thread.resolved ? "重新打开" : "标记解决",i) : "") + '</div>';
      return section(location(thread),hint(flags)+comments+more+actions);
    }).join("");
    page(toolbar() + section(header(getPull()),hint("过期行仅供回顾。操作前将再次核验提交和讨论。")) +
      (body || hint("暂无行级讨论。")) + '<div class="gd-actions">' +
      (history.length ? btn("gh-prev","上一页") : "") + (state.next ? btn("gh-next","下一页") : "") + '</div>');
  }
  async function threads(after, previous) {
    const next = await call("prThreads", {...identity(), cursor:after});
    state = next; history = previous; cursor = after;
    renderThreads();
  }
  const reload = () => threads(null,[]);
  async function perform(op, key) {
    if (op === "gh-lines" || op === "gh-page") {
      state = await call("prLines",{...identity(),page:op === "gh-page" ? Number(key) : 1});
      return renderLines();
    }
    if (op === "gh-threads") return reload();
    if (op === "gh-next") return threads(state.next, [...history, cursor]);
    if (op === "gh-prev") return threads(history.at(-1), history.slice(0,-1));
    if (op === "gh-more") {
      const thread = state.threads[Number(key)];
      const previous = thread.next_comment;
      const page = await call("prThreads",{...target(thread),comment_cursor:previous});
      if (page.thread_id !== thread.id || !state.threads?.includes(thread) || thread.next_comment !== previous) return;
      thread.comments.push(...page.comments);
      thread.next_comment = page.next_comment;
      return renderThreads();
    }
    if (op === "gh-cancel") return state.files ? renderLines() : renderThreads();
    const current = {...identity(),base_sha:state.base_sha};
    if (op === "gh-line") {
      const [fileIndex,rowIndex] = key.split(".").map(Number);
      const file = state.files[fileIndex], row = file.rows[rowIndex];
      selected = {...current,...anchorAt(file,row),page:state.page};
      page(section(title(selected),hint(row.text) + input("发表评论",state)));
    }
    if (op === "gh-reply" || op === "gh-toggle") {
      const thread = state.threads[Number(key)];
      selected = target(thread);
      if (op === "gh-toggle") return confirm("prResolve", thread.resolved ? "重新打开讨论" : "解决讨论",
        title(selected) + "\n" + thread.comments[0]?.body, {...selected,resolve:!thread.resolved});
      page(section(title(selected),hint(thread.comments[0]?.body) + input("回复",state)));
    }
    if (op === "gh-post") {
      const feedback = read("inline");
      if (!feedback) throw Error("请填写评论内容。");
      return confirm(selected.thread_id ? "prReply" : "prLineComment", selected.thread_id ? "回复讨论" : "发布行级评论",
        title(selected) + "\n" + feedback, {...selected,feedback});
    }
  }
  return {perform, reload};
}
