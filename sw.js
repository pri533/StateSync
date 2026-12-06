const CACHE = 'resumeboard-shell-v1';
const SHELL = ['/', '/app.js', '/style.css'];
self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(SHELL)));
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith('resumeboard-shell-') && name !== CACHE) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin || !SHELL.includes(url.pathname)) return;
  const path = url.pathname;
  event.respondWith((async () => {
    try {
      return await fetch(event.request);
    } catch {
      return (await caches.open(CACHE)).match(path);
    }
  })());
});
