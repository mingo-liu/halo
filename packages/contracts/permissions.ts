import { z } from 'zod';

export const permissionMode = z.enum(['allow', 'ask', 'deny']);
export const permissions = z.object({
  web: permissionMode.default('allow'),
  github: permissionMode.default('ask'),
  gmail: permissionMode.default('ask'),
  calendar: permissionMode.default('ask'),
  notes: z.enum(['ask', 'deny']).default('ask'),
}).strict();
export const accessRequest = z.object({
  id: z.uuid(), runId: z.uuid(), group: z.enum(['web', 'github', 'gmail', 'calendar']),
  tool: z.enum(['search_web', 'read_source', 'github_read', 'gmail_read', 'google_calendar_read']), scope: z.string(),
  expiresAt: z.number(), status: z.enum(['pending', 'approved', 'rejected', 'expired', 'applied', 'cancelled']),
});
export type Permissions = z.infer<typeof permissions>;
export type AccessRequest = z.infer<typeof accessRequest>;
