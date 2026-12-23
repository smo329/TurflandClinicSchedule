self.addEventListener('install', function (e) { self.skipWaiting(); });
self.addEventListener('activate', function (e) {
  e.waitUntil(Promise.all([
    self.clients.claim(),
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (k) { return caches.delete(k); }));
    })
  ]));
});
self.addEventListener('fetch', function (e) {
  e.respondWith(fetch(e.request, { cache: 'no-store' }).catch(function () {
    return caches.match(e.request);
  }));
});
