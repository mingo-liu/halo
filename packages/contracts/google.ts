import { z } from 'zod';

export const googleService = z.enum(['gmail', 'calendar', 'gmailSend', 'drive', 'docs', 'sheets']);
export type GoogleService = z.infer<typeof googleService>;
export const gmailPermission = z.enum(['gmail', 'gmailSend']);
export type GmailPermission = z.infer<typeof gmailPermission>;
export const googleOAuthState = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const googleAuthorizationOutcome = z.enum(['connected', 'denied', 'expired', 'changed', 'failed']);
export const googleAuthorizationResult = z.object({ state: googleOAuthState, result: googleAuthorizationOutcome });
