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
  const saved = store.plans.db.prepare("SELECT value FROM plan_settings WHERE name='vapid'").get();
  if (saved)
    return z.object({ publicKey: z.string(), privateKey: z.string() }).parse(JSON.parse(z.string().parse(saved.value)));
  const pair = webpush.generateVAPIDKeys();
  store.plans.db.prepare("INSERT INTO plan_settings VALUES('vapid',?)").run(JSON.stringify(pair));
  return pair;
}

export function dispatchPush(store: Store, send = webpush.sendNotification) {
  const db = store.plans.db;
  const jobs = db
    .prepare('SELECT * FROM deliveries JOIN devices USING(endpoint) WHERE retryAt<=? LIMIT 10')
    .all(Date.now());
  for (const job of jobs) {
    const {
      event,
      endpoint,
      attempt,
      subscription: raw,
    } = z.object({ event: z.uuid(), endpoint: z.string(), attempt: z.number(), subscription: z.string() }).parse(job);
    const remove = () => db.prepare('DELETE FROM deliveries WHERE event=? AND endpoint=?').run(event, endpoint);
    if (attempt >= 6) {
      remove();
      continue;
    }
    db.prepare('UPDATE deliveries SET attempt=attempt+1,retryAt=? WHERE event=? AND endpoint=?').run(
      Date.now() + 60000 * 2 ** attempt,
      event,
      endpoint,
    );
    const sub = subscription.parse(JSON.parse(raw));
    // A response can arrive after workspace reset. Never apply it to a replacement database.
    void send(sub, JSON.stringify({ event }), {
      TTL: 86400,
      timeout: 10000,
      vapidDetails: { subject: 'mailto:halo@localhost.localdomain', ...keys(store) },
    }).then(
      () => {
        if (db.isOpen) remove();
      },
      (err: unknown) => {
        if (db.isOpen && err instanceof webpush.WebPushError && [404, 410].includes(err.statusCode))
          unsubscribe(store, endpoint);
      },
    );
  }
}
export function unsubscribe(store: Store, url: string) {
  store.plans.tx(() => {
    store.plans.db.prepare('DELETE FROM deliveries WHERE endpoint=?').run(url);
    store.plans.db.prepare('DELETE FROM devices WHERE endpoint=?').run(url);
  });
}
