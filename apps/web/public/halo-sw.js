self.addEventListener('push', event => {
  let tag;
  try {
    const payload = event.data?.json();
    if (typeof payload?.event === 'string') tag = payload.event;
  } catch {
    // Keep the notification generic even when a push has no usable data.
  }
  event.waitUntil(self.registration.showNotification('Halo', { tag, body: 'Halo · Inbox' }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(openInbox());
});

async function openInbox() {
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const inbox = windows.find(client => new URL(client.url).pathname === '/inbox');
  const target = inbox ?? windows.find(client => ['/', '/runs', '/schedules'].includes(new URL(client.url).pathname));
  if (target) {
    try {
      await target.focus();
      if (!inbox) target.postMessage('halo.openInbox');
      return;
    } catch {
      // The tab may have closed since matchAll.
    }
  }
  await self.clients.openWindow('/inbox');
}
