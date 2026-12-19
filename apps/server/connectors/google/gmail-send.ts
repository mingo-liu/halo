import { readBoundedJson } from '../bounded-json.ts';
import { z } from 'zod';
import { mailAddress } from '../../../../packages/contracts/mail.ts';
import type { MailDrafts, MailSender, StoredMail } from '../../storage/mail-drafts.ts';
import { HttpError } from '../../errors.ts';

export type MailAuthProvider = {
  mailToken(expected: MailSender): Promise<string>;
};

const receipt = z.object({ id: z.string().min(1), threadId: z.string().min(1) });
const endpoint = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';

function encodeSubject(subject: string) {
  const words: string[] = [];
  let word = '';
  for (const character of subject) {
    if (Buffer.byteLength(word + character) > 42) {
      words.push(word);
      word = '';
    }
    word += character;
  }
  words.push(word);
  return words.map((value) => `=?UTF-8?B?${Buffer.from(value).toString('base64')}?=`).join('\r\n ');
}

function mime(draft: StoredMail) {
  const body = Buffer.from(draft.body.replace(/\r\n?|\n/g, '\r\n')).toString('base64');
  return Buffer.from([
    `From: ${mailAddress.parse(draft.from)}`,
    `To: ${draft.to.join(',\r\n ')}`,
    `Subject: ${encodeSubject(draft.subject)}`,
    `Date: ${new Date(draft.approvedAt ?? draft.updatedAt).toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${draft.id}.${draft.version}@halo.local>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    ...(body.match(/.{1,76}/g) ?? []),
    '',
  ].join('\r\n')).toString('base64url');
}

export async function dispatchMail(drafts: MailDrafts, auth: MailAuthProvider) {
  drafts.expire();
  const draft = drafts.next();
  if (!draft) return;

  let raw: string, token: string;
  try {
    raw = mime(draft);
    token = await auth.mailToken(draft);
  } catch (error) {
    drafts.failBeforeSend(draft, error instanceof HttpError && error.statusCode === 409 ? 'stale' : 'failed',
      error instanceof HttpError ? error.message : '无法准备 Gmail 发信请求。');
    return;
  }
  // Once claimed, an interrupted request may have reached Gmail. Recovery must never claim it again.
  if (!drafts.claim(draft)) return;

  let result: Parameters<MailDrafts['settle']>[1];
  try {
    const response = await fetch(endpoint, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ raw }), redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
    if (response.ok) {
      result = { state: 'submitted', ...receipt.parse(await readBoundedJson(response)) };
    } else {
      const refused = [400, 401, 403, 404, 413, 429].includes(response.status);
      await response.body?.cancel();
      result = { state: refused ? 'failed' : 'unknown', error: `Gmail HTTP ${response.status}` };
    }
  } catch {
    result = { state: 'unknown', error: 'Gmail 未返回可确认的发送回执。' };
  }
  drafts.settle(draft, result);
}
