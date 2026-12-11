import { z } from 'zod';

export const permissionMode = z.enum(['allow', 'ask', 'deny']);
export const permissions = z.object({
  web: permissionMode.default('allow'),
  github: permissionMode.default('ask'),
  gmail: permissionMode.default('ask'),
  calendar: permissionMode.default('ask'),
}).strict();
export const executionMode = z.enum(['manual', 'full']);
export const executionModeUpdate = z.object({ mode: executionMode }).strict();
export const executionSecurity = z.object({
  mode: executionMode, srtAvailable: z.boolean(), workspace: z.string(), networkDomains: z.array(z.string()),
});
export const accessRequest = z.object({
  id: z.uuid(), runId: z.uuid(), group: z.enum(['web', 'github', 'gmail', 'calendar', 'sandbox', 'pdf']),
  tool: z.enum(['search_web', 'read_source', 'github_read', 'gmail_read', 'google_calendar_read', 'write', 'edit', 'bash', 'analyze_pdf']), scope: z.string(),
  expiresAt: z.number(), status: z.enum(['pending', 'approved', 'rejected', 'expired', 'applied', 'cancelled']),
});
export const sandboxAccessScope = z.object({
  cwd: z.string(), command: z.string().optional(), writePaths: z.array(z.string()), domains: z.array(z.string()),
});
export const pdfAccessScope = z.object({ name: z.string(), destination: z.string() });
export type Permissions = z.infer<typeof permissions>;
export type ExecutionMode = z.infer<typeof executionMode>;
export type ExecutionSecurity = z.infer<typeof executionSecurity>;
export type AccessRequest = z.infer<typeof accessRequest>;
