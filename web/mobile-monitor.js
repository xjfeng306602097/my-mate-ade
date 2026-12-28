// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
// Executed only by the APK's isolated notification service. It never loads
// the composer, issues actions or requests a conversation or project file.
import { MobileClient } from "./remote.js";
import { monitorTasks } from "./mobile-continuity.js";

const bridge = window.AdeMonitor;
const settings = JSON.parse(bridge.opening());
const client = new MobileClient(bridge, state => {
  bridge.linkState(state === "online");
  if (state === "unverified") bridge.denied();
});
const tasks = monitorTasks(client,bridge,() => settings,true);
client.subscribe(tasks.event,online=>{ if (online) void tasks.refresh(true); });
window.addEventListener("ade-monitor",tasks.pulse);
window.addEventListener("online",()=>client.wake());
window.addEventListener("ade-network-change",()=>client.wake(1800));
void client.start();
