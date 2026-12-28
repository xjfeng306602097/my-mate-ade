import test from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, randomBytes, verify } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { webPushClient } from "../web/web-push.js";
import { WebPush, subscriptionEndpoint } from "../dist/phone/web-push.js";
import { createPassphraseCodec } from "../dist/phone/devices.js";

const contact="mailto:owner@example.invalid";
const endpoint="https://web.push.apple.com/abcdefghijklmnopqrstuv_12345";
const task="private-session", device="paired-client", devices=[{id:device}];
const event={id:task,done:true,revision:8,replyCompleted:true};
const state=()=>({status:"idle",approval:false,queuePaused:false,queued:false});
function fixture(t,send) {
  const root=mkdtempSync(join(tmpdir(),"ade-push-"));
  const codec=createPassphraseCodec(root,randomBytes(20).toString("hex"));
  const instances=[];
  const make=(address=contact)=>{
    const push=new WebPush(root,codec,address,send);
    instances.push(push);
    return push;
  };
  t.after(()=>{for (const instance of instances) instance.close(); rmSync(root,{recursive:true,force:true,maxRetries:4});});
  return {make,root};
}
function subscribe(push) {
  const key=push.rpc("push.key",{},device).key;
  push.rpc("push.enable",{key,endpoint,confirmed:true},device);
  return key;
}

test("browser service endpoint policy rejects arbitrary targets, credentials, nonstandard ports and path confusion",()=>{
  for (const value of [endpoint,"https://fcm.googleapis.com/fcm/send/abcdefghijklm:123-ASD_",
    "https://updates.push.services.mozilla.com/wpush/v2/abcdefghijklm_12345",
    "https://wns2-par02p.notify.windows.com/w/?token=long-encoded-token%3d"])
    assert.equal(subscriptionEndpoint(value).href,value);
  for (const target of ["http://web.push.apple.com/0123456789abcdef","https://127.0.0.1/push/abcdefghijklm",
    "https://foo.web.push.apple.com.evil.invalid/123456789012",endpoint+"#secret",endpoint+"?data=raw",
    endpoint.replace(".com/",".com:8080/"),endpoint.replace("web.","evil@web."),endpoint.replace(".com/",".com/../"),
    "https://fcm.googleapis.com/other/0123456789abcdef","https://web.push.apple.com.evil.invalid/abcdefghijklm"])
    assert.equal(subscriptionEndpoint(target),undefined,target);
});

test("encrypted, opt-in payload-free push has a verifiable VAPID header, no event details and a durable receipt",async t=>{
  const calls=[];
  const {make,root}=fixture(t,async (url,headers)=>{calls.push({url,headers});return {status:201};});
  const file=join(root,"web-push.bin");
  const disabled=make("");
  assert.equal(disabled.rpc("push.status",{},device).supported,false);
  assert.throws(()=>disabled.rpc("push.key",{},device));
  assert.equal(existsSync(file),false);
  const push=make();
  assert.equal(push.rpc("push.status",{},device).enabled,false);
  assert.equal(existsSync(file),false);
  const key=push.rpc("push.key",{},device).key;
  for (const extra of [{endpoint:"https://localhost/x"},{confirmed:false},{key:"incorrect"}])
    assert.throws(()=>push.rpc("push.enable",{key,endpoint,confirmed:true,...extra},device),{status:400});
  subscribe(push);
  const raw=readFileSync(file,"utf8");
  for (const secret of [key,device,endpoint,"PRIVATE KEY"]) assert.equal(raw.includes(secret),false);
  assert.ok(!JSON.stringify(push.rpc("push.status",{},device)).includes(endpoint));
  push.publish(event,[],state);
  push.publish(event,devices,()=>({...state(),archived:true}));
  push.publish(event,devices,()=>({...state(),queued:true}));
  await delay(230);
  assert.equal(calls.length,0);
  push.publish(event,devices,state);
  push.publish(event,devices,state);
  await delay(320);
  assert.equal(calls.length,1);
  const {url,headers}=calls[0];
  assert.equal(url.href,endpoint);
  assert.equal(headers["Content-Length"],"0");
  assert.doesNotMatch(JSON.stringify(headers),/private-session|paired-client|complete|status|queued/);
  assert.match(headers.Topic,/^[\w-]{24}$/);
  const [,part1,part2,signature,k]=headers.Authorization.match(/^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/);
  assert.equal(k,key);
  const decode=token=>JSON.parse(Buffer.from(token,"base64url"));
  const {sub,exp,aud}=decode(part2);
  assert.equal(sub,contact);
  assert.equal(aud,"https://web.push.apple.com");
  assert.ok(exp>Date.now()/1000 && exp<=Date.now()/1000+86400);
  assert.equal(decode(part1).alg,"ES256");
  const bytes=Buffer.from(key,"base64url");
  const pub=createPublicKey({format:"jwk",key:{kty:"EC",crv:"P-256",x:bytes.subarray(1,33).toString("base64url"),
    y:bytes.subarray(33).toString("base64url")}});
  assert.equal(verify("sha256",Buffer.from(part1+"."+part2),{key:pub,dsaEncoding:"ieee-p1363"},Buffer.from(signature,"base64url")),true);
  push.close();
  const restarted=make();
  assert.equal(restarted.rpc("push.key",{},device).key,key);
  assert.equal(restarted.rpc("push.status",{endpoint},device).matched,true);
  assert.ok(restarted.rpc("push.status",{},device).last_accepted_at);
  restarted.publish(event,devices,state);
  await delay(275);
  assert.equal(calls.length,1);
  restarted.rpc("push.disable",{},device);
  assert.equal(make().rpc("push.status",{},device).enabled,false);
});

test("provider backoff reuses one opaque topic, permanent expiry removes registration and revocation cancels pending work",async t=>{
  const headers=[];
  const {make}=fixture(t,async (_url,h)=>{headers.push(h);return headers.length===1?{status:429,retry:1000}:{status:410};});
  const push=make();
  subscribe(push);
  push.publish(event,devices,()=>({...state(),approval:true}));
  await delay(1450);
  assert.equal(headers.length,2);
  assert.equal(headers[0].Topic,headers[1].Topic);
  assert.equal(push.rpc("push.status",{},device).enabled,false);
  subscribe(push);
  push.publish({...event,revision:9},devices,()=>({...state(),status:"failed"}));
  push.revoke(device);
  await delay(300);
  assert.equal(headers.length,2);
});

test("an update during an in-flight push gets its own receipt after the rate limit",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:1_800_000_000_000});
  const topics=[];
  let delivered;
  const {make}=fixture(t,async (_url,h)=>{
    topics.push(h.Topic);
    return new Promise(resolve=>{delivered=()=>resolve({status:201});});
  });
  const newer={...event,revision:event.revision+1};
  const push=make();
  subscribe(push);
  push.publish(event,devices,state);
  t.mock.timers.tick(200);
  assert.equal(topics.length,1);
  push.publish(newer,devices,state);
  delivered();
  await new Promise(resolve=>setImmediate(resolve));
  t.mock.timers.tick(14_999);
  assert.equal(topics.length,1);
  t.mock.timers.tick(1);
  assert.equal(topics.length,2);
  assert.notEqual(topics[0],topics[1]);
  delivered();
  await new Promise(resolve=>setImmediate(resolve));
  push.close();
  make().publish(newer,devices,state);
  t.mock.timers.tick(60_000);
  assert.equal(topics.length,2);
});

test("PWA reconciles a lost acknowledgement without changing another host's existing subscription",async t=>{
  const {make}=fixture(t,async()=>assert.fail("No notifications in registration test"));
  const push=make();
  let current=null,enables=0,granted=true,valid=true;
  const manager={getSubscription:async()=>current,subscribe:async opts=>{
    assert.equal(opts.userVisibleOnly,true);
    current={endpoint,options:opts,unsubscribe:async()=>{current=null;return true;}};
    return current;
  }};
  const client=webPushClient({registration:async()=>({pushManager:manager}),permission:async()=>granted?"granted":"denied",
    valid:()=>valid,call:async(method,body)=>{
      const data=push.rpc(method,body,device);
      if (method==="push.enable") {enables++;throw Error("simulated lost acknowledgement");}
      return data;
    }});
  granted=false;
  await assert.rejects(client.enable(),/未授权/);
  granted=true;
  await client.enable();
  assert.equal(enables,1);
  assert.equal((await client.status()).state.matched,true);
  const key=current.options.applicationServerKey;
  current.options.applicationServerKey=new Uint8Array(65);
  await assert.rejects(client.enable(),/其他主机/);
  assert.equal(enables,1);
  current.options.applicationServerKey=key;
  valid=false;
  await assert.rejects(client.disable(),/已切换主机/);
  valid=true;
  await client.disable();
  assert.equal(current,null);
});

test("service worker ignores supplied push content and click destinations; only the local app may receive focus",async()=>{
  const handlers={},alerts=[],opened=[],messages=[];
  const home="https://ade.example.invalid/";
  let clients=[{url:"https://other.example.invalid/",focus(){assert.fail();}}];
  const self={registration:{scope:home,showNotification:(...args)=>alerts.push(args)},
    clients:{matchAll:async()=>clients,openWindow:url=>opened.push(url)},
    addEventListener:(name,action)=>{handlers[name]=action;}};
  runInNewContext(readFileSync("web/sw.js","utf8"),{self,URL});
  let wait;
  const args={waitUntil:promise=>{wait=promise;},notification:{close(){},data:{url:"https://other.example.invalid/"}}};
  handlers.push({...args,get data(){assert.fail("must not read push data");}});
  await wait;
  assert.equal(alerts.length,1);
  assert.equal(alerts[0][1].tag,"ade-attention");
  handlers.notificationclick(args);await wait;
  assert.deepEqual(opened,[home]);
  clients=[{url:home,focus:async()=>{},postMessage:data=>messages.push(data.type)}];
  handlers.notificationclick(args);await wait;
  assert.deepEqual(messages,["ade-notification"]);
  assert.equal(opened.length,1);
});
