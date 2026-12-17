self.addEventListener('push', event => {
  const { event: tag } = event.data.json();
  event.waitUntil(self.registration.showNotification('Halo', { tag, body: 'Halo · Inbox' }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(self.clients.openWindow('/inbox'));
});
