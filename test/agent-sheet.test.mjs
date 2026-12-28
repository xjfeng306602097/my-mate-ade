import test from "node:test";
import assert from "node:assert/strict";

globalThis.window = { mate:{} };
const { strengthControl, modeControl, sheetIssue } = await import("../web/agent-sheet.js");
const { modelMenus } = await import("../web/client.js");
const { modelChoices, conversationRows, conversationMarkup, turnProgress } = await import("../web/views.js");
const { savePreferredModel, prefs } = await import("../web/settings.js");
const { harnessOptions } = await import("../dist/agents/harness.js");
const { createComposer } = await import("../web/composer.js");

function compactComposer(t) {
  const button = { querySelector: () => ({}), classList:{toggle(){}}, setAttribute(){} };
  globalThis.document = {
    addEventListener(){}, body:{classList:{contains:()=>true}}, querySelector:()=>button,
    getElementById:()=>({removeAttribute(){}})
  };
  window.addEventListener = () => {};
  t.after(() => { delete globalThis.document; delete window.addEventListener; });
}

test("a passive composer rebind during discovery keeps the active mobile request and selected effort",async t => {
  compactComposer(t);
  const reads = [], s = { id:"", models:{}, agent:"codex" };
  const composer = createComposer({
    s, menus:{peek:()=>null}, rpc:(_,query)=>new Promise(resolve=>reads.push({query,resolve}))
  });
  composer.bind();
  const pending = composer.sheetOptions();
  composer.bind();
  assert.deepEqual(reads.map(r=>r.query.discover),[false,true]);
  reads[1].resolve(harnessOptions("codex","",false,["high","ultra"]));
  const options = await pending;
  reads[0].resolve(harnessOptions("codex","",false,[]));
  assert.equal(options.choose("effort","ultra"),true);
  assert.equal(composer.values().effort,"ultra");
  assert.equal(options.choose("effort","invented"),false);
  assert.equal(composer.values().effort,"ultra");
});

test("Direct browser progress and older post-check data appear separately without producing links, markup or file preview actions",()=>{
  const start={kind:"supervisor",sequence:2,lifecycle:{chrome_running:true,status:"running"}};
  const detail={session_id:"test",status:"running",provider:"gemini",events:[start]};
  assert.equal(turnProgress({detail}).phase,"正在检查网页");
  start.lifecycle.browser_action="点击控件";
  assert.equal(turnProgress({detail}).phase,"浏览器 · 点击控件");
  const report={kind:"supervisor",text:"Browser receipt",sequence:5,created_at:new Date().toISOString(),
    chrome_report:"<img src=x> [bad](https://example.invalid/secret) \n report.ts"};
  const rows=conversationRows([{kind:"assistant",text:"main result",sequence:3},
    {kind:"supervisor",text:"usage",sequence:4},report]);
  assert.equal(rows.length,2);
  const html=conversationMarkup(detail,rows.at(-1));
  assert.match(html,/Chrome 检查.*历史记录.*&lt;img src=x&gt;/s);
  assert.doesNotMatch(html,/<img|<a\b|href=|data-do="preview/);
});

test("repeated native strength changes keep the same sheet, mode and model family without another RPC",async t => {
  compactComposer(t);
  const provider = "antigravity";
  const s = { id:"", workspaceId:"project", workspaces:[{id:"project"}], models:{new:{provider, model:"sample-low"}} };
  const catalog = { models:["sample-low","sample-medium","sample-high","different-high"].map(id=>({id})) };
  let granted = false, reads = 0;
  const notices = [];
  const composer = createComposer({
    s, menus:{peek:()=>catalog, get:async()=>catalog}, notify:msg=>notices.push(msg),
    rpc:async(method,body)=>{
      assert.equal(method,"harness.options");
      assert.equal(body.workspace_id,"project");
      reads++;
      const options = harnessOptions(provider,body.model,true);
      if (!granted) options.modes = options.modes.filter(m=>!m.elevated);
      return options;
    }
  });
  const state = await composer.sheetOptions();
  assert.equal(state.choose("mode","full"),false);
  assert.equal(state.choose("mode","plan"),true);
  for (const model of ["sample-high","sample-low","sample-medium"]) {
    assert.equal(state.choose("effort",model),true);
    assert.deepEqual(s.models.new,{provider,model});
    assert.equal(state.effort,model);
    assert.deepEqual(composer.values(),{effort:"default",mode:"plan"});
  }
  assert.equal(state.choose("effort","different-high"),false);
  assert.equal(reads,1);
  granted = true;
  const updated = await composer.sheetOptions();
  assert.equal(updated.mode,"plan");
  assert.equal(state.choose("mode","auto"),false);
  assert.equal(updated.choose("mode","full"),true);
  granted = false;
  const revoked = await composer.sheetOptions();
  assert.equal(revoked.mode,"default");
  assert.equal(composer.values().mode,"default");
  assert.match(notices[0],/Full access/);
  assert.equal(composer.switchModel("claude","opus"),true);
  assert.equal(revoked.choose("effort","sample-low"),false);
  assert.deepEqual(s.models.new,{provider:"claude",model:"opus"});
});

test("locked Full access explains the project grant without offering an actionable mode",()=>{
  const project = {id:"project",name:"<code>"};
  for (const provider of ["codex","claude","antigravity"]) {
    const options = harnessOptions(provider,"",true);
    const state = {modes:options.modes.filter(m=>!m.elevated)};
    const locked = modeControl(state,true,provider,project);
    assert.match(locked,/grant-lock.*Full access.*&lt;code&gt;.*编辑与终端.*检查授权/s);
    assert.doesNotMatch(locked,/data-mode="full"|<code>/);
    assert.doesNotMatch(modeControl(state,false,provider,project),/grant-lock/);
    assert.match(modeControl(state,true,provider,{}),/先在上方选择项目/);
    const granted = modeControl(options,true,provider,project);
    assert.match(granted,/data-mode="full" aria-pressed="false"/);
    assert.doesNotMatch(granted,/grant-lock/);
  }
  const gemini = modeControl(harnessOptions("gemini","",true),true,"gemini",project);
  assert.match(gemini,/不提供 Full access/);
  assert.doesNotMatch(gemini,/data-mode="full"|grant-lock/);
});

test("the compact slider uses only actual levels, including exact variant IDs and default", () => {
  const state = harnessOptions("codex","model",true,["low","high","xhigh"]);
  const slider = strengthControl({...state,effort:"high"},"codex");
  assert.match(slider,/type="range"[^>]+max="3" value="2"[^>]+aria-valuetext="high"/);
  assert.match(slider,/default.*xhigh/s);
  assert.deepEqual(state.efforts.map(e=>e.name),["default","low","high","xhigh"]);
  const variants = [{id:"neon-low",name:"低",level:"low"},{id:"neon-high",name:"高",level:"high"}];
  const acp = strengthControl({efforts:variants,effort:"neon-high"},"antigravity");
  assert.match(acp,/max="1" value="1"/);
  assert.match(acp,/aria-valuetext="high".*low.*high/s);
  assert.doesNotMatch(acp,/default|默认|低|高/);
  const gemini = strengthControl(harnessOptions("gemini","gemini",true),"gemini");
  assert.match(gemini,/由模型控制/);
  assert.doesNotMatch(gemini,/type="range"/);
  assert.match(strengthControl({efforts:[],unavailable:true},"antigravity"),/点按重试/);
});

test("mode rows are exactly the host grant, with a one-turn warning where elevated access is available", () => {
  const {modes} = harnessOptions("codex","gpt-5.4",true);
  const granted = modeControl({modes,mode:"read-only"},true);
  assert.match(granted,/data-mode="read-only" aria-pressed="true"/);
  assert.match(granted,/仅本轮.*发送时须确认/s);
  const restricted = modeControl({modes:modes.filter(item=>!item.elevated),mode:"default"},true);
  assert.doesNotMatch(restricted,/完全访问|data-mode="full"/);
  assert.doesNotMatch(modeControl({modes:[{id:'<x>',name:'<bad>',description:'<script>'}]},true),/<x>|<bad>|<script>/);
});

test("old hosts and failed catalogs get actionable, non-sensitive feedback and a retry", async () => {
  assert.match(sheetIssue(Error("手机端不支持此操作。")),/退出旧版 ADE/);
  let requests = 0;
  const menu = modelMenus(async () => {
    if (++requests===1) throw Error("超时 PRIVATE");
    return {source:"cli",models:[{id:"gpt-5.4",name:"GPT 5.4"}]};
  });
  menu.observe([{id:"codex",available:true,status:"signed_in"}]);
  const failed = await menu.get("codex");
  const html = modelChoices([{provider:"codex",...failed}],{});
  assert.match(html,/电脑未响应/);
  assert.doesNotMatch(html,/PRIVATE/);
  assert.equal(menu.peek("codex"),undefined);
  assert.equal((await menu.get("codex",true)).models[0].id,"gpt-5.4");
});

test("a mobile model preference never stores mode, workspace, or elevated access", async () => {
  let saved;
  globalThis.localStorage = {setItem:(_,data)=>{saved=data;}};
  assert.equal(await savePreferredModel({provider:"claude",model:"opus",mode:"full",workspace_id:"PRIVATE"}),true);
  assert.deepEqual(prefs().profile,{provider:"claude",model:"opus"});
  assert.doesNotMatch(saved,/full|PRIVATE/);
  assert.equal(await savePreferredModel(null),true);
  assert.equal(prefs().profile,null);
  delete globalThis.localStorage;
});
