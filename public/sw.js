/* SeekOut service worker: shows push notifications and opens the game when tapped. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: 'SeekOut', body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || 'SeekOut', {
    body: d.body || '',
    tag: d.tag || 'seekout',
    renotify: true,
    icon: '/icon.svg',
    badge: '/icon.svg',
    vibrate: [80, 60, 80, 60, 160],
    data: { url: d.url || '/' },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/', self.location.origin).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if (w.url.startsWith(self.location.origin)) { await w.focus(); if (w.url !== url && 'navigate' in w) w.navigate(url).catch(() => {}); return; }
    }
    await self.clients.openWindow(url);
  })());
});
