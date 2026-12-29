"use strict";

const scope = new URL(self.registration.scope);
const prefix = scope.pathname === "/" ? "arcanblade-shell-" : `arcanblade-shell:${scope.pathname}:`;
const CACHE = prefix + "pocket-12";
const SHELL = ["./","local.js","zip.min.js", "player.css", "player.js","mp4-muxer.js","hme.js", "portrait.jpg",
  "offline-store.js", "offline-download.js", "offline-zip.js", "offline-transfer-receiver.js"].map(path => new URL(path, scope).href);

const extras = ["manifest.webmanifest","apple-touch-icon-v4.png","icon-192.png?v=4","icon-512.png?v=4"].map(path=>new URL(path,scope).href);
self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE).then(async cache => {
    await cache.addAll(SHELL.map(url => new Request(url, {cache:"reload"})));
    // Keep the browser bookmark in sync without requesting standalone display on iOS 18.
    const home=await cache.match(scope.href);
    const html=(await home.text()).replace(/<link rel="manifest"[^>]+>/g,"")
      .replace("<title>Arcanblade 随身离线库</title>","<title>Arcanblade 浏览器版</title>");
    await cache.put(new URL("browser.html",scope).href,new Response(html,{headers:{"Content-Type":"text/html; charset=utf-8"}}));
    await self.skipWaiting();
    await Promise.allSettled(extras.map(url=>cache.add(new Request(url,{signal:AbortSignal.timeout?.(5000)}))));
  }));
});

self.addEventListener("message", e=>{ if(e.data==="activate-v10") e.waitUntil(self.skipWaiting()); });
self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key !== CACHE && key.startsWith(prefix)) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;
  if (event.request.mode === "navigate" && [scope.pathname, scope.pathname+"index.html"].includes(url.pathname)) url.href = scope.href;
  if (url.pathname === scope.pathname+"browser.html") url.search="";
  else if (!SHELL.includes(url.href) && !extras.includes(url.href)) return;
  event.respondWith(caches.open(CACHE).then(async cache => (await cache.match(url.href)) || fetch(event.request)));
});
