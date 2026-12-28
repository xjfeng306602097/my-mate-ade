import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { Terminals } from "../dist/terminal.js";
import { Workspaces } from "../dist/workspaces.js";
import { ProjectAccess } from "../dist/project-access.js";
import { dropTerminal, restoreTerminalLayout } from "../web/terminal-layout.js";
import { terminalInput, terminalPlacement } from "../web/terminal.js";

function fixture() {
  const children = [];
  const service = new Terminals((path, size) => {
    const child = {
      path, size, input: [], killed: false,
      onData(fn) { this.emit = fn; },
      onExit(fn) { this.exit = fn; },
      write(data) { this.input.push(data); },
      resize(cols, rows) { this.size = { cols, rows }; },
      kill() { this.killed = true; },
    };
    children.push(child);
    return child;
  });
  const root = (id) => resolve("tmp", id);
  const call = (action, body = {}, auth = root) =>
    service.request("terminal." + action, { workspace_id: "project", ...body }, auth);
  return { service, children, call, root };
}

test("a project has one shared PTY and clients keep independent read positions", async () => {
  const { service, children, call, root } = fixture();
  const { id } = await call("open", { cols: 99, rows: 23 });
  assert.equal(service.hasRunning(), true);
  const [child] = children;
  assert.equal(child.path, root("project"));
  assert.deepEqual(child.size, { cols: 99, rows: 23 });
  const pending = call("read", { id, offset: 0, wait: true });
  child.emit("\x1b[31m早上好\x1b[0m");
  const first = await pending;
  const phone = await call("open");
  assert.deepEqual(phone, first);
  assert.equal(children.length, 1);
  await call("write", { id, data: "whoami\r" });
  await call("write", { id: phone.id, data: "\x03" });
  assert.deepEqual(child.input, ["whoami\r", "\x03"]);
  await call("resize", { id, cols: 54, rows: 12 });
  assert.deepEqual(child.size, { cols: 54, rows: 12 });
  child.emit("second");
  assert.equal((await call("read", { id, offset: first.offset })).data, "second");
  assert.equal((await call("read", { id })).data, first.data + "second");
  child.exit({ exitCode: 7 });
  assert.equal((await call("read", { id })).exitCode, 7);
  assert.equal(service.hasRunning(), false);
  const next = await call("open");
  assert.notEqual(next.id, id);
  assert.equal(next.data, "");
  await assert.rejects(call("write", { id, data: "x" }), { status: 409 });
  await assert.rejects(call("stop", { id }), { status: 409 });
  await call("stop", { id: next.id });
  assert.equal(children[1].killed, true);
  assert.equal(service.hasRunning(), false);
});

test("desktop grants gate attach, pending output, input and termination separately per workspace", async () => {
  const { service, children, call, root } = fixture();
  const access = new ProjectAccess();
  const phone = (verb, data) => call(verb, data, (workspace) => {
    access.check("mobile", workspace, "terminal." + verb);
    return root(workspace);
  });
  for (const mode of ["none", "read", "edit"]) {
    access.set("mobile", "project", mode);
    await assert.rejects(phone("open"), { status: 403 });
  }
  assert.equal(children.length, 0);
  const { id } = await call("open");
  access.set("mobile", "project", "shell");
  assert.equal((await phone("open")).id, id);
  const read = phone("read", { id, wait: true });
  access.removeDevice("mobile");
  children[0].emit("private");
  await assert.rejects(read, { status: 403 });
  await assert.rejects(phone("write", { id, data: "x" }), { status: 403 });
  await assert.rejects(phone("stop", { id }), { status: 403 });
  await assert.rejects(call("read", { id }, () => root("changed")), { status: 409 });
  await call("open", { workspace_id: "other" });
  await assert.rejects(call("read", { workspace_id: "other", id }), { status: 409 });
  const waiting = call("read", { id, offset: 7, wait: true });
  service.stop("project");
  await assert.rejects(waiting, { status: 409 });
  assert.deepEqual(children.map((child) => child.killed), [true, false]);
  service.stopAll();
  assert.equal(children[1].killed, true);
  assert.equal(service.hasRunning(), false);
});

test("invalid input, shell overrides and oversized terminal dimensions are rejected", async () => {
  const { children, call } = fixture();
  for (const body of [{ workspace_id: "" }, { cwd: "../" }, { path: "." }, { env: {} },
    { shell: "cmd" }, { cols: 0 }, { rows: 12000 }, { rows: 4.5 }])
    await assert.rejects(call("open", body), { status: 400 });
  await assert.rejects(call("open", {}, () => "relative"), { status: 403 });
  assert.equal(children.length, 0);
  const { id } = await call("open");
  for (const data of ["a".repeat(8193), "", false, undefined])
    await assert.rejects(call("write", { id, data }), { status: 400 });
  for (const offset of [-1, 0.1, 10, "x"])
    await assert.rejects(call("read", { id, offset }), { status: 400 });
  await assert.rejects(call("resize", { id, cols: 2000, rows: 5 }), { status: 400 });
  assert.deepEqual(children[0].input, []);
});

test("rolling output and page boundaries preserve whole Unicode characters", async () => {
  const { call, children } = fixture();
  const { id } = await call("open");
  const child = children[0];
  const value = "X" + "🙂".repeat(175000) + "终";
  child.emit(value);
  let page = await call("read", { id, offset: 0 });
  assert.equal(page.truncated, true);
  let output = "";
  do {
    assert.ok(page.data.length <= 24 * 1024 && page.data.isWellFormed());
    output += page.data;
    if (!page.more) break;
    page = await call("read", { id, offset: page.offset });
    assert.equal(page.truncated, false);
  } while (true);
  assert.ok(output.length <= 256 * 1024 && value.endsWith(output));
  assert.equal(page.offset, value.length);
  const late = await call("read", { id, offset: 1 });
  assert.ok(late.truncated && !late.more);
  assert.ok(late.data.isWellFormed() && value.endsWith(late.data));
  assert.equal(late.offset, value.length);
});

test("mobile keystrokes are batched in order, never repeated after a lost acknowledgement", async () => {
  const writes = [], errors = [];
  const queue = terminalInput(async (s) => {
    writes.push(s);
    if (s.includes("\r")) throw Error("lost");
  }, (error) => errors.push(error.message));
  assert.equal(queue.push("x".repeat(8193)), false);
  queue.push("ab");
  queue.push("c");
  queue.push("\r");
  await delay(120);
  assert.deepEqual(writes, ["ab", "c\r"]);
  assert.deepEqual(errors, ["lost"]);
  assert.equal(queue.push("next"), false);
});

test("closing the terminal discards keystrokes queued behind an in-flight write", async () => {
  const writes = [];
  const input = terminalInput(async (value) => { writes.push(value); }, assert.fail);
  input.push("print");
  input.push("\r");
  input.stop();
  await delay(120);
  assert.deepEqual(writes, ["print"]);
  assert.equal(input.push("again"), false);
});

test("Windows PowerShell in a temporary registered project supports attach, Ctrl+C and exit", {
  skip: process.platform !== "win32", timeout: 30000,
}, async (t) => {
  const tmp = resolve("tmp");
  mkdirSync(tmp, { recursive: true });
  const folder = mkdtempSync(join(tmp, "terminal-native-"));
  const terminal = new Terminals();
  t.after(() => {
    terminal.stopAll();
    rmSync(folder, { force: true, recursive: true, maxRetries: 5 });
  });
  const registry = new Workspaces(join(folder, "store"));
  const { id: workspace_id } = registry.add(folder, "测试项目");
  const call = (verb, data = {}) => terminal.request("terminal." + verb, { workspace_id, ...data },
    (id) => registry.resolve(id));
  // Isolate PowerShell history, temp files and profile from the actual user.
  const prior = process.env;
  let id;
  try {
    process.env = { ...prior, USERPROFILE: folder, HOME: folder, APPDATA: folder, LOCALAPPDATA: folder,
      TMP: folder, TEMP: folder };
    ({ id } = await call("open", { cols: 120, rows: 24 }));
  } finally {
    process.env = prior;
  }
  let offset = 0;
  async function until(pattern) {
    let result = "";
    const end = Date.now() + 9000;
    while (Date.now() < end) {
      const page = await call("read", { id, offset, wait: true });
      offset = page.offset;
      result += page.data;
      if (pattern.test(result)) return;
    }
    assert.fail("Expected shell output " + pattern);
  }
  await until(/测试项目>/);
  await call("write", { id, data: "$n=4200; Write-Output ('WAIT' + $n); Start-Sleep -Seconds 60\r" });
  await until(/WAIT4200/);
  const attached = await call("open");
  assert.equal(attached.id, id);
  assert.match(attached.data, /WAIT4200/);
  await call("write", { id, data: "\x03" });
  await until(/测试项目>/);
  await call("write", { id, data: "Write-Output ('DONE' + ($n + 31))\r" });
  await until(/DONE4231/);
  await call("write", { id, data: "exit 7\r" });
  const end = Date.now() + 6000;
  while (terminal.hasRunning() && Date.now() < end) await delay(75);
  assert.equal((await call("read", { id, offset })).exitCode, 7);
});

test("moving two live PowerShell PTYs preserves independent variables, scrollback and identities",{
  skip:process.platform!=="win32",timeout:30000,
},async t=>{
  const parent=resolve("tmp");
  mkdirSync(parent,{recursive:true});
  const folder=mkdtempSync(join(parent,"dock-pair-"));
  const registry=new Workspaces(join(folder,"store"));
  const {id:workspace_id}=registry.add(folder,"Dock");
  const service=new Terminals();
  t.after(async()=>{service.stopAll();await rm(folder,{recursive:true,force:true,maxRetries:12});});
  const call=(verb,data={})=>service.request("terminal."+verb,{workspace_id,...data},id=>registry.resolve(id));
  const env=process.env;
  const active=new Map();
  try {
    process.env={...env,USERPROFILE:folder,HOME:folder,APPDATA:folder,LOCALAPPDATA:folder,TMP:folder,TEMP:folder};
    for(const tab of ["","t2"]) active.set(tab,(await call("open",{tab,cols:120,rows:24})).id);
  } finally { process.env=env; }
  const output=new Map();
  async function until(tab,part) {
    const end=Date.now()+10000;
    const log=output.get(tab) || {text:"",offset:0};
    while(Date.now()<end) {
      const page=await call("read",{tab,id:active.get(tab),offset:log.offset,wait:true});
      log.text+=page.data;log.offset=page.offset;
      if(log.text.includes(part)) { output.set(tab,log);return; }
    }
    assert.fail("Missing expected terminal output: "+part);
  }
  for(const tab of active.keys()) {
    await until(tab,"Dock>");
    await call("write",{tab,id:active.get(tab),data:"$adeSlot="+(tab?"17":"53")+"; Write-Output ('READY'+$adeSlot)\r"});
    await until(tab,tab?"READY17":"READY53");
  }
  const {tabs}=await call("list");
  const swapped=dropTerminal(tabs,["","t2"],tabs.find(entry=>!entry.tab),1);
  assert.deepEqual(swapped,["t2",""]);
  for(const tab of swapped) {
    const id=active.get(tab);
    const view=await call("open",{tab,id});
    assert.equal(view.id,id);
    assert.ok(view.data.includes(tab?"READY17":"READY53"));
    await call("write",{tab,id,data:"Write-Output ('RETAINED'+($adeSlot+4))\r"});
    await until(tab,tab?"RETAINED21":"RETAINED57");
    assert.ok(!output.get(tab).text.includes(tab?"RETAINED57":"RETAINED21"));
  }
  assert.equal((await call("list")).tabs.filter(tab=>tab.alive).length,2);
  for(const [tab,id] of active) await call("write",{tab,id,data:"exit 0\r"});
  const end=Date.now()+6000;
  while(service.hasRunning() && Date.now()<end) await delay(60);
  assert.equal(service.hasRunning(),false);
});

test("terminal labels synchronize across clients and reject stale or unauthorized mutations", async () => {
  const { children, call } = fixture();
  const { id } = await call("open", {tab:"t2"});
  const access = new ProjectAccess();
  access.set("alice","project","edit");
  assert.throws(() => access.check("alice","project","terminal.rename"),{status:403});
  access.set("alice","project","shell");
  access.check("alice","project","terminal.rename");
  for(const label of ["","\n","a\x00b","a\rb","a\u202eb","🙂".repeat(25),42]) {
    await assert.rejects(call("rename",{tab:"t2",id,label}),{status:400});
  }
  await call("rename",{tab:"t2",id,label:"  测试  "});
  assert.equal((await call("list")).tabs[0].label,"测试");
  assert.equal((await call("read",{tab:"t2",id})).label,"测试");
  assert.equal((await call("open",{tab:"t2",label:"旧名"})).label,"测试");
  assert.equal(children.length,1);
  await call("stop",{id,tab:"t2"});
  const next=await call("open",{tab:"t2"});
  assert.equal(next.label,"测试");
  assert.notEqual(next.id,id);
  await assert.rejects(call("rename",{id,tab:"t2",label:"oops"}),{status:409});
  assert.equal(children.length,2);
  assert.deepEqual(children.map(c=>c.input),[[],[]]);
});

test("split panes restore safe sizes and move only live session IDs, never creating a shell on a stale drop", async () => {
  const { call, children } = fixture();
  assert.deepEqual(restoreTerminalLayout(["","t2"],true),{split:true,axis:"rows",ratio:50,tabs:["","t2"]});
  assert.deepEqual(restoreTerminalLayout({axis:"bad",ratio:1000,tabs:"bad"}),{split:false,axis:"rows",ratio:72,tabs:[]});
  const first = await call("open"), second = await call("open",{tab:"t2"});
  const {tabs} = await call("list");
  const swapped = dropTerminal(tabs,["","t2"],tabs[0],1);
  assert.deepEqual(swapped,["t2",""]);
  assert.equal(dropTerminal(tabs,swapped,{...tabs[0],id:second.id},0),null);
  for(const tab of swapped) {
    const id = tab ? second.id : first.id;
    assert.equal((await call("open",{tab,id})).id,id);
    await call("write",{tab,id,data:tab || "first"});
  }
  assert.deepEqual(children.map(c=>c.input),[["first"],["t2"]]);
  await call("stop",{id:second.id,tab:"t2"});
  await assert.rejects(call("open",{id:second.id,tab:"t2"}),{status:409});
  assert.equal(children.length,2);
  assert.equal(children[0].killed,false);
});

test("split pane restoration uses distinct live tabs without trusting saved labels or stale IDs", () => {
  const tabs=["","t2","t3"].map(tab=>({tab,alive:true}));
  tabs.push({tab:"dead",alive:false});
  assert.deepEqual(terminalPlacement(tabs,["t3",""]),["t3",""]);
  assert.deepEqual(terminalPlacement(tabs,["t2","t2"]),["t2",""]);
  assert.deepEqual(terminalPlacement(tabs,["dead","bad id"]),["","t2"]);
  assert.deepEqual(terminalPlacement([], ["dead","t3"]),["","t2"]);
  assert.deepEqual(terminalPlacement([tabs[1]], null),["t2",""]);
});
