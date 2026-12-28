import assert from "node:assert/strict";
import test from "node:test";
import { sessionWindow, earlierEvents, reconcileSession, pageTurns, sessionQuery, eventIndex, reusableSession } from "../web/history.js";

globalThis.window = { mate: {} };
const { applyEntry } = await import("../web/client.js");
const { conversationRows } = await import("../web/views.js");
const full = (count = 21) => ({
  session_id:"ade_some", revision:12, status:"idle", turns:count,
  events:Array.from({length:count},(_,i)=>[
    {sequence:i*3+1,kind:"user",text:"q"+i},
    {sequence:i*3+2,kind:"assistant",text:"r"+i},
    {sequence:i*3+3,kind:"supervisor",text:"review"+i,review:true},
  ]).flat()
});

test("session windows support hosts with or without server paging, without splitting or losing a turn",()=>{
  const record = full();
  for (const paged of [false,true]) {
    let current = sessionWindow(record);
    assert.equal(current.event_offset,39);
    assert.equal(current.events.length,3*pageTurns);
    assert.equal(conversationRows(current.events)[0].event.text,"q13");
    assert.equal(sessionWindow(current),current);
    while(current.event_offset) {
      const end = current.event_offset;
      const offset = Math.max(0,end-pageTurns*3);
      const incoming = paged ? {...record,event_offset:offset,events:record.events.slice(offset,end)} : record;
      const page = earlierEvents(current,incoming);
      assert.equal(page.events.at(-1).sequence,end);
      current = {...current,events:page.events.concat(current.events),event_offset:page.event_offset || 0};
    }
    assert.deepEqual(current.events,record.events);
    assert.deepEqual(reconcileSession(current,sessionWindow(record)).events,record.events);
    assert.deepEqual(reconcileSession(current,sessionWindow(full(22))).events,full(22).events);
  }
});

test("history loads reject stale and noncontiguous responses",()=>{
  const current = sessionWindow(full());
  for (const input of [{session_id:"ade_other"},{revision:4},{event_offset:68},{events:[]},
    {events:[{sequence:2,kind:"user"}],event_offset:38}])
    assert.throws(()=>earlierEvents(current,{...full(),...input}));
  assert.deepEqual(reconcileSession(current,full(50)),sessionWindow(full(50)));
});

test("stream updates, offsets, gaps and control events all retain original sequence IDs",()=>{
  const current = sessionWindow({...full(),status:"running"});
  const send = (sequence,text,offset) => applyEntry(current,{
    id:current.session_id,revision:current.revision,entry:{sequence,text,kind:"assistant"},offset
  });
  assert.equal(send(2,"old"),"ignore");
  assert.equal(send(62,"+",3),"paint");
  assert.equal(current.events[eventIndex(current,62)].text,"r20+");
  assert.equal(send(62,"?",3),"sync");
  assert.equal(send(65,"gap"),"sync");
  assert.equal(send(64,"next"),"paint");
  assert.equal(current.events.at(-1).text,"next");
  assert.equal(current.events.length,25);
  assert.equal(send(64,"next"),"ignore");
});

test("reuse is revision-scoped and host permissions are rechecked for sensitive tool targets",()=>{
  const current = sessionWindow(full());
  assert.deepEqual(sessionQuery(current.session_id,current),{id:current.session_id,tail_turns:8,if_revision:12});
  assert.equal(sessionQuery(current.session_id,current,true).if_revision,undefined);
  assert.equal(reusableSession(current,current,false),true);
  for(const diff of [{revision:66},{status:"running"},{archived:true},{session_id:"ade_other"}])
    assert.equal(reusableSession(current,{...current,...diff},false),false);
  const running = {...current,status:"running"};
  assert.equal(sessionQuery(running.session_id,running).if_revision,undefined);
  assert.equal(reusableSession(running,running,true),false);
  current.events[2].tool = {targets:["docs"]};
  assert.equal(reusableSession(current,current,false),false);
  assert.equal(reusableSession(current,current,true),true);
});
