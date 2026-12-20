import * as webpush from 'web-push';
import { z } from 'zod';
import type { Store } from './storage/store.ts';

export const endpoint = z
  .url()
  .max(4096)
  .refine((value) => {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.port &&
      ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com', 'notify.windows.com'].some(
        (domain) => url.hostname === domain || url.hostname.endsWith('.' + domain),
      )
    );
  });
export const subscription = z.object({
  endpoint,
  keys: z.object({ auth: z.base64url().max(128), p256dh: z.base64url().max(256) }),
});
export function keys(store: Store) {
  return store.plans.vapidKeys(webpush.generateVAPIDKeys);
}

export function dispatchPush(store: Store, send = webpush.sendNotification) {
  for (const { event, endpoint, attempt, subscription: raw } of store.plans.dueDeliveries(Date.now())) {
    const remove = () => store.plans.removeDelivery(event, endpoint);
    if (attempt >= 6) {
      remove();
      continue;
    }
    store.plans.deferDelivery(event, endpoint, Date.now() + 60000 * 2 ** attempt);
    const sub = subscription.parse(JSON.parse(raw));
    // A response can arrive after workspace reset. Never apply it to a replacement database.
    void send(sub, JSON.stringify({ event }), {
      TTL: 86400,
      timeout: 10000,
      vapidDetails: { subject: 'mailto:halo@localhost.localdomain', ...keys(store) },
    }).then(
      () => {
        if (store.isOpen) remove();
      },
      (err: unknown) => {
        if (store.isOpen && err instanceof webpush.WebPushError && [404, 410].includes(err.statusCode))
          unsubscribe(store, endpoint);
      },
    );
  }
}
export function unsubscribe(store: Store, url: string) {
  store.plans.unsubscribe(url);
}
