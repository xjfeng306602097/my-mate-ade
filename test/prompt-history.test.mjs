import assert from "node:assert/strict";
import test from "node:test";
import { earlierEvents, sessionWindow } from "../web/history.js";

globalThis.window = { mate: {} };
const { createPromptHistory } = await import("../web/composer.js");

const user = text => ({ kind:"user", text });
const chat = entries => ({
  session_id:"ade_a", workspace_id:"project", revision:1,
  events:entries.map((entry,index) => ({...entry, sequence:index+1})),
});

function fixture(t, session, draft = "", loadEarlier = () => false) {
  const input = {
    value:draft, selectionStart:0, selectionEnd:0,
    setSelectionRange(start,end) { this.selectionStart=start; this.selectionEnd=end; },
  };
  globalThis.document = { activeElement:input };
  t.after(() => { delete globalThis.document; });
  const writes = [], notices = [];
  const history = createPromptHistory({
    loadEarlier, notify:message => notices.push(message),
    writePrompt:() => writes.push([input.value,history.showing(session,input.value)]),
  });
  async function key(key, modifiers = {}) {
    let prevented = false;
    await history.navigate({key, target:input, preventDefault() { prevented=true; }, ...modifiers},session);
    return prevented;
  }
  return { input, history, key, writes, notices };
}

test("arrows recall user text in order, skip replies and bare attachments, then restore the exact draft", async t => {
  const session = chat([
    user("first"), {kind:"assistant",text:"answer"},
    {kind:"activity",steering:true,text:"本轮已接收纠偏指令 · adjust"},
    {kind:"activity",tool:{},text:"tool"}, {kind:"supervisor",text:"review"},
    {...user("one\r\ntwo\n\n📎 image.png (2 KB)"),attachments:[{name:"image.png",size:2048}]},
    user("📎 old.txt (8 B)"), user(" "), {kind:"error",text:"failed"},
  ]);
  session.queue = [{prompt:"not sent"}];
  const saved = structuredClone(session);
  const {key,input,writes,history} = fixture(t,session,"  未发\n草稿  ");
  assert.equal(await key("ArrowDown"),false);
  for (const arrow of ["Up","Up","Up","Up","Down","Down","Down"])
    assert.equal(await key("Arrow"+arrow),true);
  assert.deepEqual(writes,[
    ["one\ntwo",true],["adjust",true],["first",true],["adjust",true],["one\ntwo",true],["  未发\n草稿  ",false],
  ]);
  assert.equal(input.selectionStart,0);
  assert.equal(input.selectionEnd,0);
  assert.equal(history.active,false);
  assert.equal(await key("ArrowDown"),false);
  assert.deepEqual(session,saved);
});

test("normal editing, text selections, IME and modified arrows keep native behavior", async t => {
  const {key,input,writes,history} = fixture(t,chat([user("a\nb\nc")]),"first\nsecond");
  input.setSelectionRange(8,8);
  assert.equal(await key("ArrowUp"),false);
  input.setSelectionRange(0,2);
  assert.equal(await key("ArrowUp"),false);
  input.setSelectionRange(0,0);
  for (const flag of ["isComposing","defaultPrevented","shiftKey","ctrlKey","metaKey","altKey"])
    assert.equal(await key("ArrowUp",{[flag]:true}),false);
  assert.equal(writes.length,0);
  await key("ArrowUp");
  input.setSelectionRange(3,3);
  assert.equal(await key("ArrowDown"),false);
  assert.equal(await key("ArrowUp"),false);
  input.value = "edited";
  history.reset();
  assert.equal(await key("ArrowDown"),false);
  assert.equal(input.value,"edited");
});

test("a stable sequence survives streaming, but not a rewind or a different project or session", async t => {
  const session = chat([user("a"),user("b")]);
  const {key,input,history} = fixture(t,session);
  await key("ArrowUp");
  session.events.push({...user("c"),sequence:3});
  assert.ok(history.showing(session,"b"));
  assert.ok(!history.showing({...session,session_id:"ade_b"},"b"));
  assert.ok(!history.showing({...session,workspace_id:"other"},"b"));
  assert.ok(!history.showing(chat([user("a"),user("replacement")]),"b"));
  await key("ArrowDown");
  assert.equal(input.value,"c");
  await key("ArrowDown");
  assert.equal(input.value,"");
});

test("older pages load on demand and skip pages containing only attachment captions", async t => {
  const full = chat([user("oldest"),...Array(8).fill(user("📎 f.txt (3 B)")),...Array.from({length:8},(_,i)=>user("q"+i))]);
  const session = sessionWindow(full);
  let reads = 0;
  const {key,input} = fixture(t,session,"",async () => {
    reads++;
    const page = earlierEvents(session,full);
    session.events = page.events.concat(session.events);
    session.event_offset = page.event_offset || 0;
    return true;
  });
  for (let i=7; i>=0; i--) {
    await key("ArrowUp");
    assert.equal(input.value,"q"+i);
  }
  assert.equal(reads,0);
  await key("ArrowUp");
  assert.equal(reads,2);
  assert.equal(input.value,"oldest");
  await key("ArrowDown");
  assert.equal(input.value,"q0");
});

test("a delayed older page cannot replace text after typing, sending, changing focus or reversing direction", async t => {
  for (const action of ["edit","send","blur","down"]) {
    const session = {...chat([user("older"),user("latest")]),event_offset:1};
    const older = session.events.shift();
    const request = Promise.withResolvers();
    const {key,input,history} = fixture(t,session,"",()=>request.promise);
    await key("ArrowUp");
    const delayed = key("ArrowUp");
    if (action==="edit") { history.reset(); input.value="edited"; }
    if (action==="send") history.cancelPending();
    if (action==="blur") document.activeElement=null;
    if (action==="down") await key("ArrowDown");
    const value = input.value;
    session.events.unshift(older);
    session.event_offset=0;
    request.resolve(true);
    await delayed;
    assert.equal(input.value,value,action);
  }
});
