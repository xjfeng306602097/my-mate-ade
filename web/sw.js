// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
const CACHE_NAME = "ade-shell-v6";
const SHELL_ASSETS = ["./", "./logo.svg", "./apple-touch-icon.png", "./icon-192.png", "./manifest.webmanifest", "./style.css", "./sheets.css", "./sheets.js", "./browser-vault.js", "./build-info.js", "./app.js"];
const sw = /** @type {any} */ (self);

sw.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS).catch(() => {}))
      .then(() => sw.skipWaiting())
  );
});

sw.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("ade-shell-") && k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => sw.clients.claim())
  );
});

sw.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== sw.location.origin || url.search || url.pathname.startsWith("/rpc") || url.pathname.startsWith("/remote/") ||
      !(url.pathname==="/" || /\.(?:html|js|css|svg|png|webmanifest|woff2?)$/i.test(url.pathname))) {
    return;
  }
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.status === 200) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
        }
        return res;
      })
      .catch(() =>
        caches.match(req).then((hit) => {
          if (hit) return hit;
          const isHtmlNav = req.mode === "navigate" || (req.headers.get("accept") || "").includes("text/html");
          return isHtmlNav ? caches.match("./") : Response.error();
        })
      )
  );
});

// Never interpret notification data as a URL or a command. The authenticated
// app refreshes from its own host after the user opens the reminder.
sw.addEventListener("push",event=>{
  event.waitUntil(sw.registration.showNotification("My Mate ADE",{
    body:"任务状态已更新，请打开应用查看。",tag:"ade-attention",
    icon:"./icon-192.png",badge:"./icon-192.png",
  }));
});
sw.addEventListener("notificationclick",event=>{
  event.notification.close();
  event.waitUntil((async()=>{
    const clients=await sw.clients.matchAll({type:"window",includeUncontrolled:false});
    const home=new URL("./",sw.registration.scope);
    const page=clients.find(c=>{
      const url=new URL(c.url);
      return url.origin===home.origin && [home.pathname,home.pathname+"index.html"].includes(url.pathname);
    });
    if (page) { await page.focus(); page.postMessage({type:"ade-notification"}); }
    else await sw.clients.openWindow(home.href);
  })());
});
