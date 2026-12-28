import assert from "node:assert/strict";
import test from "node:test";
import {randomUUID} from "node:crypto";
import {acceptanceSteps,describeSteps,manualAction} from "../dist/live-actions.js";
import {previewOperation,permitPreviewResource} from "../dist/live-preview.js";
import {ProjectAccess} from "../dist/project-access.js";

const id=randomUUID();
const req={workspace_id:"demo",id,frame:3};
const invalid={status:400};
const expect={action:"expect",text:"交付成功"};

test("interactive preview is explicit, frame-bound and requires a shell grant",()=>{
  const access=new ProjectAccess();
  const open={workspace_id:"demo",port:5050,viewport:"desktop"};
  assert.ok(!previewOperation("live.open",open).interactive);
  assert.equal(previewOperation("live.open",{...open,interactive:true}).interactive,true);
  for (const interactive of ["true",1,null,{},[]]) assert.throws(()=>previewOperation("live.open",{...open,interactive}),invalid);
  for (const method of ["live.interact","live.accept"]) {
    for(const level of ["none","read","edit"]) {
      access.set("phone","demo",level);
      assert.throws(()=>access.check("phone","demo",method),{status:403});
    }
    access.set("phone","demo","shell");
    access.check("phone","demo",method);
    const body={...req,...(method==="live.interact"?{input:{action:"enter"}}:{steps:[expect]})};
    assert.equal(previewOperation(method,body).frame,3);
    for (const change of [{frame:0},{id:""},{override:true},{url:"http://example.test"}])
      assert.throws(()=>previewOperation(method,{...body,...change}),invalid);
  }
});

test("interactive port admits HTTP mutations and WebSockets only on its approved origin",()=>{
  const port=5050, root="http://127.0.0.1:5050/", ws="ws://127.0.0.1:5050/";
  for(const verb of ["POST","PATCH","DELETE","PUT","OPTIONS"]) {
    assert.equal(permitPreviewResource(root,port,false,verb,"xhr"),false);
    assert.equal(permitPreviewResource(root,port,true,verb,"xhr"),true);
  }
  assert.ok(permitPreviewResource(ws+"app?hot=true",port,true,"GET","webSocket"));
  assert.ok(!permitPreviewResource(ws,port,false,"GET","webSocket"));
  assert.ok(!permitPreviewResource(ws,port,true,"GET","mainFrame"));
  assert.ok(!permitPreviewResource(root,port,true,"GET","subFrame"));
  assert.ok(!permitPreviewResource(root,port,true,"CONNECT","xhr"));
  for(const address of ["ws://127.0.0.1:5051/","ws://localhost:5050/","ws://127.0.0.1:5050@other.test/",
      "wss://127.0.0.1:5050/","http://127.0.0.1:5050@elsewhere/","file:///path","https://example.test/"])
    assert.ok(!permitPreviewResource(address,port,true,"GET",address.startsWith("ws")?"webSocket":"xhr"));
});

test("reviewed agent plans must terminate in an assertion and cannot carry arbitrary script, input or origin options",()=>{
  const plan=[{action:"go",path:"/dashboard?show=chart"},{action:"fill",target:"用户名",value:"演示"},
    {action:"choose",target:"#color",value:"蓝色"},{action:"click",target:"保存"},expect,{action:"clean"}];
  const normalized=acceptanceSteps(plan);
  assert.deepEqual(normalized,plan);
  assert.match(describeSteps(normalized),/5\. 检查文本 "交付成功"/);
  for(const sample of [[],null,{},Array(11).fill(expect),plan.slice(0,4),[{action:"enter"},expect],
    [{action:"fill",target:"用户名",value:"x".repeat(181)},expect],[{...expect,script:"alert()"}],
    [{action:"type",value:"user"},expect],[{action:"click",target:"yes\nno"},expect],
    [{action:"click",target:"yes\u202eno"},expect],[{action:"eval",code:"alert(1)"},expect]])
    assert.throws(()=>acceptanceSteps(sample),invalid);
  for(const path of ["//example.test/","javascript:void(0)","http://127.0.0.1:8080","/\\host","/\n/host","/a b"]) {
    assert.throws(()=>manualAction({action:"go",path}),invalid);
    assert.throws(()=>acceptanceSteps([{action:"go",path},expect]),invalid);
  }
});

test("manual actions have bounded input and no arbitrary key sequences",()=>{
  for(const item of [{action:"type",value:"测试\n第二行"},{action:"type",value:""},{action:"tab"},{action:"escape"},{action:"select",index:2}])
    assert.deepEqual(manualAction(item),item);
  for(const item of [{action:"type",value:"x".repeat(4097)},{action:"type",value:"\0"},{action:"enter",modifiers:["alt"]},
    {action:"select",index:-1},{action:"shortcut",value:"ctrl+v"}])
    assert.throws(()=>manualAction(item),invalid);
});
