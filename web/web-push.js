// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
// Browser subscriptions belong to one service worker scope. Never silently
// replace a subscription that was established with another ADE host's key.
function decodeKey(key) {
  if (typeof key!=="string" || !/^[A-Za-z0-9_-]{87}$/.test(key)) throw Error("主机通知公钥无效。");
  const bytes=Uint8Array.from(atob(key.replace(/-/g,"+").replace(/_/g,"/")+"="),ch=>ch.charCodeAt(0));
  if (bytes.length!==65 || bytes[0]!==4) throw Error("主机通知公钥无效。");
  return bytes;
}
export function webPushClient({call,registration,permission,valid}) {
  const check=()=>{ if (!valid()) throw Error("已切换主机，请重新打开通知设置。"); };
  async function status() {
    check();
    const manager=(await registration()).pushManager;
    const current=await manager.getSubscription();
    check();
    const state=await call("push.status",{endpoint:current?.endpoint});
    check();
    return {state,current,manager};
  }
  async function enable() {
    check();
    if (await permission()!=="granted") throw Error("浏览器通知未授权。请在系统设置中允许此主屏幕应用通知。");
    const {state,current,manager}=await status();
    if (!state.supported) throw Error(state.reason || "主机暂不支持网页推送。");
    const {key}=await call("push.key",{});
    check();
    const bytes=decodeKey(key);
    if (current) {
      const old=new Uint8Array(current.options?.applicationServerKey || []);
      if (old.length!==bytes.length || !bytes.every((v,i)=>old[i]===v))
        throw Error("此网页已绑定其他主机的通知。请先在原主机取消订阅。");
    }
    const sub=current || await manager.subscribe({userVisibleOnly:true,applicationServerKey:bytes});
    check();
    try {
      const result=await call("push.enable",{endpoint:sub.endpoint,key,confirmed:true});
      if (!result.enabled) throw Error("主机尚未确认订阅。");
      check();
    } catch (error) {
      // A lost response is ambiguous. Reconcile before altering the browser
      // subscription and never re-send the enable request automatically.
      check();
      const observed=await status().catch(()=>null);
      if (observed?.state.enabled && observed.state.matched) return;
      if (!current && error.hostRejected && observed && !observed.state.enabled) await sub.unsubscribe().catch(()=>{});
      throw error;
    }
  }
  async function disable() {
    const {state,current}=await status();
    const result=await call("push.disable",{});
    check();
    if (result.enabled!==false) throw Error("主机尚未确认取消订阅。");
    if (current && state.matched) await current.unsubscribe();
  }
  return {status,enable,disable};
}

export function mountWebPush(panel,client) {
  const info=panel.querySelector("[data-push-info]");
  const action=panel.querySelector("[data-push-toggle]");
  const api=globalThis.navigator?.serviceWorker;
  if (!globalThis.isSecureContext || !api || !globalThis.PushManager || !globalThis.Notification) {
    info.textContent="需要支持 Web Push 的 HTTPS 页面。iPhone 请先添加到主屏幕，再从主屏幕打开。";
    return;
  }
  const host=client.host?.id;
  const valid=()=>!!host && host===client.host?.id && client.connection && !client.stopped;
  const push=webPushClient({
    call:(method,body)=>client.rpc(method,body),
    permission:()=>Notification.requestPermission(),valid,
    registration:async()=>{
      const registration=await api.getRegistration();
      if (!registration?.active || !registration.pushManager) throw Error("通知服务尚未就绪，请刷新后再试。");
      return registration;
    },
  });
  async function refresh() {
    action.disabled=true;
    try {
      const {state}=await push.status();
      if (!panel.isConnected || !valid()) return;
      const on=state.enabled;
      info.textContent=state.problem || state.reason || (on ? state.matched ?
        "已订阅通用提醒。收到后打开 ADE，经加密连接查看任务。":"主机仍有订阅，本机记录已变化，请先取消再重新开启。":
        "系统仅收到通用提醒。主机加密保存此设备的订阅地址，不发送项目、任务或对话内容。");
      action.hidden=!state.supported && !on;
      action.textContent=on?"取消订阅":"启用推送";
      action.disabled=false;
      action.onclick=async()=>{
        if (action.disabled) return;
        action.disabled=true;
        try {
          if (on) await push.disable(); else await push.enable();
          await refresh();
        } catch (error) {
          info.textContent=error.message || "请重新打开通知设置核对状态。";
          action.disabled=false;
        }
      };
    } catch (error) { info.textContent=error.message || "无法读取主机通知设置。"; }
  }
  void refresh();
}
