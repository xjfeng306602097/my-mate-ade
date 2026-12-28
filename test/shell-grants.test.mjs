import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ShellGrants } from "../dist/phone/shell-grants.js";
import { ProjectAccess } from "../dist/project-access.js";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "ade-shell-grants-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // Stand-in for the host's OS key service. No actual paired device or
  // Electron APIs are used by these tests.
  const codec = {
    isEncryptionAvailable: () => true,
    encryptString: text => Buffer.from(text).reverse(),
    decryptString: bytes => bytes.reverse().toString(),
  };
  const open = () => new ShellGrants(root,codec);
  const [a,b,x,y] = Array.from({length:4},() => randomUUID());
  function restored(devices = [a,b], projects = [x,y]) {
    const rows = [];
    open().restore(devices,projects,(device,project) => rows.push([device,project]));
    return rows;
  }
  return {root,codec,open,restored,a,b,x,y,file:join(root,"shell-grants.bin")};
}

test("restoration requires remembered consent, an existing paired device and an existing workspace", t => {
  const {open,root,file,restored,a,b,x,y} = fixture(t);
  assert.deepEqual(restored(),[]);
  open().set(a,x,false);
  assert.deepEqual(readdirSync(root),[]);
  for (const [device,project] of [[a,x],[a,x],[a,y],[b,x]]) open().set(device,project,true);
  assert.deepEqual(readdirSync(root),["shell-grants.bin"]);
  const bytes = readFileSync(file);
  for (const id of [a,b,x,y]) assert.equal(bytes.includes(id),false);
  assert.equal(open().has(a,x),true);
  assert.equal(open().has(b,y),false);
  assert.deepEqual(restored([a],[x]),[[a,x]]);
  assert.deepEqual(restored([b],[y]),[]);
  assert.deepEqual(restored([], [x,y]),[]);
  assert.deepEqual(restored([a,b], []),[]);
  assert.deepEqual(restored(),[[a,x],[a,y],[b,x]]);
});

test("upgrading a saved v1 terminal permission preserves it, with no promotion of lower levels",t=>{
  const {open,codec,file,a,b,x,y}=fixture(t);
  const legacy = {format:"ade-phone-shell-v1",grants:[{device:a,workspace:x}]};
  writeFileSync(file,codec.encryptString(JSON.stringify(legacy)));
  const boot = () => {
    const access=new ProjectAccess();
    open().restore([a,b],[x,y],(d,w,l)=>access.set(d,w,l));
    return access;
  };
  assert.equal(boot().level(a,x),"shell");
  open().set(a,y,true,"read");
  open().set(b,x,true,"edit");
  const restored=boot();
  assert.equal(restored.level(a,x),"shell");
  assert.equal(restored.level(a,y),"read");
  assert.equal(restored.level(b,x),"edit");
  assert.equal(restored.level(b,y),"none");
  assert.ok(open().has(a,y,"read"));
  assert.equal(open().has(a,y,"shell"),false);
  restored.check(a,y,"project.list");
  assert.throws(()=>restored.check(a,y,"project.save"));
  restored.check(b,x,"project.save");
  assert.throws(()=>restored.check(b,x,"terminal.open"));
  open().set(a,x,true,"read");
  assert.equal(boot().level(a,x),"read");
  open().set(a,x,false,"edit");
  assert.equal(boot().level(a,x),"none");
  open().revokeDevice(b);
  assert.equal(boot().level(b,x),"none");
  open().revokeWorkspace(y);
  assert.equal(boot().level(a,y),"none");
});

test("invalid saved levels never default to shell including after upgrade",t=>{
  const {open,codec,file,a,x,restored}=fixture(t);
  for (const level of ["none","superuser",null,3,false]) assert.throws(()=>open().set(a,x,true,level));
  for (const [format,level] of [["ade-phone-project-v2",undefined],["ade-phone-project-v2","superuser"],["ade-phone-shell-v1","read"]]) {
    writeFileSync(file,codec.encryptString(JSON.stringify({format,grants:[{device:a,workspace:x,level}]})));
    assert.deepEqual(restored(),[]);
  }
});

test("downgrade, unpair, project removal and full reset persist across restart", t => {
  const {root,open,restored,a,b,x,y} = fixture(t);
  const store = open();
  for (const device of [a,b]) for (const project of [x,y]) store.set(device,project,true);
  store.set(a,x,false);
  assert.deepEqual(restored(),[[a,y],[b,x],[b,y]]);
  store.revokeDevice(b);
  assert.deepEqual(restored(),[[a,y]]);
  store.set(b,x,true);
  store.revokeWorkspace(y);
  assert.deepEqual(restored(),[[b,x]]);
  store.clear();
  assert.deepEqual(restored(),[]);
  assert.deepEqual(readdirSync(root),[]);
});

test("unavailable or insecure storage cannot create a plaintext fallback or revive a revoked grant", t => {
  const {root,open,codec,restored,a,x} = fixture(t);
  const encrypt = codec.encryptString;
  codec.encryptString = text => Buffer.from(text);
  assert.throws(() => open().set(a,x,true),/无法安全保存/);
  assert.deepEqual(readdirSync(root),[]);
  codec.encryptString = encrypt;
  open().set(a,x,true);
  codec.isEncryptionAvailable = () => false;
  assert.equal(open().has(a,x),false);
  assert.deepEqual(restored(),[]);
  assert.throws(() => open().set(a,x,true));
  open().revokeDevice(a);
  codec.isEncryptionAvailable = () => true;
  assert.deepEqual(restored(),[]);
});

test("invalid entries, duplicates, corruption, oversized data and hard links fail closed without blocking boot", t => {
  const {root,open,codec,restored,a,x,file} = fixture(t);
  assert.throws(() => open().set("",x,true));
  assert.throws(() => open().set(a,"../project",true));
  assert.throws(() => open().set(a,x,"yes"));
  open().set(a,x,true);
  const original = readFileSync(file);
  const data = JSON.parse(codec.decryptString(Buffer.from(original)));
  const seal = value => codec.encryptString(JSON.stringify(value));
  for (const invalid of [
    Buffer.from("bad"), Buffer.from(JSON.stringify(data)), Buffer.alloc(256*1024+1),
    seal({...data,format:"other"}), seal({...data,grants:[...data.grants,null]}),
    seal({...data,grants:[...data.grants,...data.grants]}),
  ]) {
    writeFileSync(file,invalid);
    assert.deepEqual(restored(),[]);
    assert.equal(open().has(a,x),false);
  }
  writeFileSync(file,original);
  linkSync(file,join(root,"link.bin"));
  assert.deepEqual(restored(),[]);
});

test("a failed encryption attempt preserves previous consent and leaves no temporary file", t => {
  const {root,open,codec,restored,a,b,x,y} = fixture(t);
  open().set(a,x,true);
  codec.encryptString = () => { throw Error("key service failed"); };
  assert.throws(() => open().set(b,y,true),/无法安全保存/);
  assert.deepEqual(restored(),[[a,x]]);
  assert.deepEqual(readdirSync(root),["shell-grants.bin"]);
});
