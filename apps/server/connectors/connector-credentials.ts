import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { HttpError } from '../errors.ts';

const sealed = z.object({ iv: z.base64(), tag: z.base64(), data: z.base64() });

export class ConnectorCredentials {
  readonly #path: string;
  #cachedKey: Buffer | undefined;

  constructor(dataDir: string) { this.#path = join(dataDir, 'connector.key'); }

  #key(create: boolean): Buffer {
    if (this.#cachedKey) return this.#cachedKey;
    if (create && !existsSync(this.#path)) {
      try {
        const generated = randomBytes(32);
        writeFileSync(this.#path, generated, { flag: 'wx', mode: 0o600 });
        this.#cachedKey = generated;
        return generated;
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
          throw new HttpError(503, '无法读取连接密钥，请恢复 connector.key 或重新连接服务。');
        }
      }
    }
    try {
      const key = readFileSync(this.#path);
      if (key.length === 32) {
        this.#cachedKey = key;
        return key;
      }
    } catch {}
    throw new HttpError(503, '无法读取连接密钥，请恢复 connector.key 或重新连接服务。');
  }

  encrypt(value: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key(true), iv, { authTagLength: 16 });
    const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return JSON.stringify({ iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') });
  }

  decrypt(value: string): string {
    const key = this.#key(false);
    try {
      const parsed = sealed.parse(JSON.parse(value));
      const iv = Buffer.from(parsed.iv, 'base64');
      const tag = Buffer.from(parsed.tag, 'base64');
      if (iv.length !== 12 || tag.length !== 16) throw new Error('Invalid credential envelope');
      const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(Buffer.from(parsed.data, 'base64')), decipher.final()]).toString('utf8');
    } catch { throw new HttpError(503, '连接凭据无法解密，请重新连接服务。'); }
  }
}
