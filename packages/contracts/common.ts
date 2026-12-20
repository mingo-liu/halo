import { z } from 'zod';

export const maxTimestamp = 253402300799999;

export const ianaTimezone = z.string().trim().min(1).max(100).refine((value) => {
  if (/^[+-]/.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}, '请使用 IANA 时区，例如 Asia/Singapore');

export function isNonDotSegment(value: string): boolean {
  return value !== '.' && value !== '..';
}

export const githubSegment = z.string().trim().regex(/^[A-Za-z0-9_.-]{1,100}$/, 'GitHub 仓库标识无效。')
  .refine(isNonDotSegment, 'GitHub 仓库标识无效。');
