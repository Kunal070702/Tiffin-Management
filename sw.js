// Web page only: lets the widget open with no internet.
const CACHE = 'tiffin-12';
const FILES = ['./', 'app.js', 'style.css', 'app.webmanifest', 'icon-192.png', 'icon-512.png'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

// Reminders. The message is empty, so the words are chosen here.
self.addEventListener('push', event => {
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', hourCycle: 'h23' }).format(new Date()));
  event.waitUntil(self.registration.showNotification('The Tiffin Box', {
    body: hour < 17 ? 'Do you want tiffin today?' : 'Did you have tiffin today? Tap to save your answer.',
    icon: 'icon-192.png',
    tag: 'tiffin', // A new reminder replaces the old one
    renotify: true,
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = windows.find(client => client.url.startsWith(self.registration.scope));
    return open ? open.focus() : self.clients.openWindow('./');
  })());
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const response = await fetch(event.request);
      if (response.ok) await cache.put(event.request, response.clone());
      return response;
    } catch (error) {
      return (await cache.match(event.request, { ignoreSearch: true })) || cache.match('./');
    }
  })());
});
