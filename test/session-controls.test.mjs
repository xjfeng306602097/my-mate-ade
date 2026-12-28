import test from "node:test";
import assert from "node:assert/strict";

// Pure view functions, without a renderer or a live desktop.
globalThis.window = { mate: {} };
const { start, chatControls, list, sidebar, titlebar, recordActions, workspacePicker, workspaceSelection, turnProgress, elapsedTime } = await import(
  "../web/views.js"
);
const project = { id: "granted", name: "A & B", path: "C:/path/<hidden>" };
const session = {
  session_id: "ade_sample",
  title: "测试 <script>",
  provider: "antigravity",
  status: "idle",
  model: "sample",
  actions: ["workspace", "delete", "archive", "send"],
  events: [],
  turns: 1,
};
const state = {
  id: session.session_id,
  detail: session,
  workspaces: [project],
  workspaceId: project.id,
  project: project.name,
  agent: "antigravity",
  agents: [{ id: "antigravity", available: true }],
  draft: "未发送<草稿>",
  models: {},
};

test("the open conversation cannot inherit project privileges from an unrelated new draft", () => {
  assert.equal(workspaceSelection(state).id, "");
  const controls = chatControls(state);
  assert.match(controls, /data-do="project"[^>]*>.*仅对话/);
  assert.doesNotMatch(controls, /A &amp; B/);
  assert.match(controls, /未发送&lt;草稿&gt;/);
  const draft = { ...state, detail: null, id: "" };
  assert.match(start(draft), /Agent · A &amp; B/);
  assert.match(start({ ...draft, workspaceId: "" }), /选择项目目录，启用 Agent 模式/);
  assert.match(start({ ...draft, mode: "team" }), /规划时只处理文本/);
});

test("the current project, a revoked grant and running controls are distinct", () => {
  const bound = { ...state, detail: { ...session, project: project.name, workspace_id: project.id } };
  assert.match(chatControls(bound), /Agent · A &amp; B/);
  assert.match(chatControls({ ...bound, workspaces: [] }), /授权失效/);
  const busy = { ...state, detail: { ...session, status: "running", actions: ["interrupt"] } };
  assert.match(chatControls(busy), /data-do="project"[^>]*disabled/);
  assert.doesNotMatch(titlebar(busy), /delete-session/);
  const picker = workspacePicker([project], project.id);
  assert.match(picker, /data-id="granted"[^>]*aria-pressed="true"/);
  assert.match(picker, /data-id=""[^>]*aria-pressed="false"/);
  assert.doesNotMatch(picker, /<hidden>/);
});

test("compact chat actions retain accessible labels and a single set of composer controls", () => {
  const detail = { ...session, actions: [...session.actions, "review"] };
  const html = chatControls({ ...state, detail });
  for (const [selector, label] of [
    ['data-do="log"', "运行记录"],
    ['data-cmd="review"', "独立复核"],
    ['data-do="handoff"', "转为工作流"],
  ]) {
    const button = html.match(/<button\b[^>]*>.*?<\/button>/gs)?.find(b => b.includes(selector));
    assert.ok(button?.includes('aria-label="' + label + '"'));
    assert.ok(button.includes("<svg ") && button.includes("<span>" + label + "</span>"));
  }
  assert.ok(html.includes('id="review-anchor"'));
  for (const op of ["insert", "model", "send", "project", "effort", "mode"])
    assert.equal(html.split('data-do="' + op + '"').length - 1, 1, op);
  assert.doesNotMatch(html, /data-do="(?:dictate|speak)"|voice-button/);
  const dag = start({ ...state, mode:"team", detail:null, id:"" });
  assert.doesNotMatch(dag, /agent-input|data-do="mode"|data-do="effort"/);
  assert.match(dag, /data-do="project"/);
});

test("typing during a running turn swaps stop for queue-send, and the queue strip edits in place", () => {
  const queue = [{ id: "q1", text: "第一条 <b>" }, { id: "q2", text: "第二条" }];
  const detail = { ...session, status: "running", actions: ["interrupt"], live_steer: true, queue };
  const button = (html, re) => html.match(/<button\b[^>]*>/g).find(b => re.test(b));
  const idle = chatControls({ ...state, detail, chatQueue: true, draft: "" });
  assert.doesNotMatch(idle, /加入队列|queue-controls/);
  assert.doesNotMatch(button(idle, /data-cmd="interrupt"/), /hidden/);
  assert.match(button(idle, /data-value="add"/), /class="primary submit arrow".*hidden/);
  assert.match(button(idle, /data-value="steer"/), /hidden/);
  const typed = chatControls({ ...state, detail, chatQueue: true, draft: "补充" });
  assert.match(button(typed, /data-cmd="interrupt"/), /hidden/);
  assert.doesNotMatch(button(typed, /data-value="add"/), /hidden/);
  // The strip sits above the input, collapsed to a count and the next message.
  assert.ok(typed.indexOf("turn-queue") < typed.indexOf('id="prompt"'));
  assert.match(typed, /aria-expanded="false"[^]*排队中 · 2 条[^]*第一条 &lt;b&gt;/);
  assert.doesNotMatch(typed, /data-do="queue-edit"/);
  const open = chatControls({ ...state, detail, chatQueue: true, draft: "", queueUI: { open: true, edit: null } });
  assert.equal(open.split('data-do="queue-edit"').length - 1, 2);
  const editing = chatControls({ ...state, detail, chatQueue: true, draft: "",
    queueUI: { open: true, edit: { id: "q2", text: "改后 <i>" } } });
  assert.match(editing, /<textarea class="queue-edit" data-item="q2"[^>]*>改后 &lt;i&gt;<\/textarea>/);
  assert.match(editing, /data-value="edit" data-item="q2"/);
  const stale = chatControls({ ...state, detail, chatQueue: true, draft: "",
    queueUI: { open: true, edit: { id: "gone", text: "x" } } });
  assert.doesNotMatch(stale, /<textarea class="queue-edit"/);
});

test("a live turn stays visible across streaming, parallel tool calls, approval, interruption and reconnect", () => {
  const created_at = "2026-12-13T00:00:00Z";
  const receipt = { kind:"supervisor", sequence:2, created_at, lifecycle:{status:"running"} };
  const events = [{kind:"activity", tool:{kind:"execute",status:"running"}}, receipt];
  const detail = { ...session, status:"running", actions:["interrupt"], events };
  const active = { ...state, detail, permissions:[], rows:[detail] };
  const phase = () => turnProgress(active)?.phase;
  assert.equal(phase(),"正在启动");
  assert.equal(elapsedTime(turnProgress(active).started, Date.parse(created_at)+65200),"1m 5s");
  assert.equal(elapsedTime(NaN),"");
  receipt.lifecycle.bound_at = created_at;
  assert.equal(phase(),"正在处理");
  const reply = {kind:"assistant", sequence:3, text:"first"};
  events.push(reply);
  assert.equal(phase(),"正在回复");
  const tool = {kind:"activity", sequence:4, tool:{kind:"execute",status:"running"}, reply_sequence:3, reply_offset:5};
  events.push(tool,{kind:"activity",sequence:5,tool:{kind:"read",status:"completed"},reply_sequence:3,reply_offset:5});
  assert.equal(phase(),"正在运行命令");
  assert.match(chatControls(active),/id="turn-progress"[^>]*>[^]*正在运行命令/);
  assert.match(sidebar(active),/recent-live.*执行中/);
  active.permissions = [{owner_id:detail.session_id}];
  assert.equal(phase(),"等待授权");
  assert.match(chatControls(active),/data-waiting="true"/);
  active.permissions = [];
  tool.tool.status = "completed";
  assert.equal(phase(),"正在处理");
  reply.text += " streamed text";
  assert.equal(phase(),"正在回复");
  active.offline = true;
  assert.equal(phase(),undefined);
  active.offline = false;
  assert.equal(phase(),"正在回复");
  receipt.lifecycle.interrupt_requested_at = created_at;
  assert.equal(phase(),"正在中断");
  for (const status of ["idle","interrupted","failed"]) {
    detail.status = status;
    assert.equal(phase(),undefined);
    assert.match(chatControls(active),/id="turn-progress"[^>]*hidden/);
  }
});

test("running sessions keep a visible activity marker and an icon-only interrupt control", () => {
  for (const status of ["running", "reviewing"]) {
    const detail = { ...session, status, actions: ["interrupt"] };
    const active = { ...state, page: "session", detail, rows: [detail] };
    for (const view of [titlebar, sidebar, list]) assert.match(view(active), /session-live/);
    const button = chatControls(active).match(/<button[^>]*data-cmd="interrupt"[^>]*>.*?<\/button>/)?.[0];
    assert.ok(button);
    assert.match(button, /data-do="cmd"/);
    assert.match(button, /aria-label="中断"/);
    assert.match(button, /<svg /);
    assert.equal(button.replace(/<[^>]+>/g, "").trim(), "");
    assert.doesNotMatch(button, /disabled/);
    const offline = { ...active, offline: true };
    assert.match(chatControls(offline), /data-cmd="interrupt"[^>]*disabled/);
    for (const view of [titlebar, sidebar, list]) assert.doesNotMatch(view(offline), /session-live/);
    const waiting = { ...active, permissions: [{ owner_id: state.id }], rows: [{ ...detail, approval: true }] };
    for (const view of [titlebar, sidebar, list]) {
      assert.match(view(waiting), /待授权/);
      assert.doesNotMatch(view(waiting), /session-live/);
    }
  }
  for (const status of ["idle", "interrupted", "failed"]) {
    const detail = { ...session, status };
    const done = { ...state, detail, rows: [detail] };
    for (const view of [titlebar, sidebar, list]) assert.doesNotMatch(view(done), /session-live/);
    assert.doesNotMatch(chatControls(done), /data-cmd="interrupt"/);
    assert.match(chatControls(done), /data-do="send"/);
  }
});

test("the compact title reserves space for the title and moves record actions to a menu", () => {
  const heading = titlebar({ ...state, detail: session }, true);
  assert.match(heading, /data-do="record-actions"/);
  assert.doesNotMatch(heading, /data-cmd="archive"|data-do="delete-session"/);
  const menu = recordActions(session,true);
  assert.match(menu, /data-cmd="archive".*归档/);
  assert.match(menu, /data-do="delete-session".*删除会话/);
  assert.equal(recordActions({...session,status:"running",actions:["interrupt"]},true),"");
  assert.match(recordActions({...session,archived:true,actions:["restore"]},true),/data-cmd="restore".*恢复/);
});

test("only idle or archived conversations expose a delete control, separate from opening and archiving", () => {
  const archived = { ...session, archived: true, actions: ["restore", "delete"] };
  for (const detail of [session, archived]) {
    const heading = titlebar({ ...state, detail });
    assert.match(heading, /data-do="delete-session"[^>]*data-id="ade_sample"/);
    assert.match(heading, detail.archived ? /data-cmd="restore"/ : /data-cmd="archive"/);
    const collection = list({ page: detail.archived ? "archive" : "all", rows: [detail] });
    assert.match(collection, /<\/button><button[^>]+data-do="delete-session"/);
    assert.doesNotMatch(collection, /<script>/);
  }
  const workflow = { id: "flow", status: "completed", title: "Keep", actions: ["archive"] };
  assert.doesNotMatch(titlebar({ ...state, detail: workflow }), /delete-session/);
  assert.doesNotMatch(
    list({ page: "all", rows: [workflow, { ...session, status: "reviewing" }] }),
    /delete-session/
  );
});
