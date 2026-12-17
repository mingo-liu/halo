import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { feishuCallbackPath, feishuOAuthConfig } from './connectors/auth/feishu-oauth.ts';
import { figmaCallbackPath, figmaOAuthConfig } from './connectors/auth/figma-oauth.ts';
import { githubCallbackPath, githubOAuthConfig } from './connectors/auth/github-oauth.ts';
import { googleCallbackPath, googleOAuthConfig } from './connectors/auth/google-oauth.ts';
import { slackCallbackPath, slackOAuthConfig } from './connectors/auth/slack-oauth.ts';

import { sandboxSettings } from './agent/sandbox-policy.ts';

const schema = z.object({
  HALO_DATA_DIR: z.string().default('data'),
  HALO_WORKSPACE_DIR: z.string().trim().transform((value) => value || undefined).optional(),
  HALO_SANDBOX_CONFIG: z.string().trim().optional(),
  HALO_HOST: z.string().default('127.0.0.1'),
  HALO_PORT: z.coerce.number().int().min(1).max(65535).default(8788),
  HALO_ORIGIN: z.url({ protocol: /^https?$/ }).transform((url) => new URL(url).origin).optional(),
  HALO_DEMO: z.enum(['0', '1']).default('0'),
  HALO_MAX_ACTIVE_RUNS: z.coerce.number().int().min(1).max(8).default(2),
  GOOGLE_CLIENT_ID: z.string().trim().transform((value) => value || undefined).optional(),
  GOOGLE_CLIENT_SECRET: z.string().trim().transform((value) => value || undefined).optional(),
  GITHUB_CLIENT_ID: z.string().trim().transform((value) => value || undefined).optional(),
  GITHUB_CLIENT_SECRET: z.string().trim().transform((value) => value || undefined).optional(),
  FIGMA_CLIENT_ID: z.string().trim().transform((value) => value || undefined).optional(),
  FIGMA_CLIENT_SECRET: z.string().trim().transform((value) => value || undefined).optional(),
  SLACK_CLIENT_ID: z.string().trim().transform((value) => value || undefined).optional(),
  SLACK_CLIENT_SECRET: z.string().trim().transform((value) => value || undefined).optional(),
  FEISHU_APP_ID: z.string().trim().transform((value) => value || undefined).optional(),
  FEISHU_APP_SECRET: z.string().trim().transform((value) => value || undefined).optional(),
});
export type Config = ReturnType<typeof readConfig>;

export function readConfig(env: NodeJS.ProcessEnv) {
  const value = schema.parse(env);
  const github = value.GITHUB_CLIENT_ID || value.GITHUB_CLIENT_SECRET ? githubOAuthConfig.parse({
    clientId: value.GITHUB_CLIENT_ID, clientSecret: value.GITHUB_CLIENT_SECRET,
    callbackUrl: `${value.HALO_ORIGIN ?? `http://${value.HALO_HOST}:${value.HALO_PORT}`}${githubCallbackPath}`,
  }) : undefined;
  const google = value.GOOGLE_CLIENT_ID || value.GOOGLE_CLIENT_SECRET ? googleOAuthConfig.parse({
    clientId: value.GOOGLE_CLIENT_ID, clientSecret: value.GOOGLE_CLIENT_SECRET,
    callbackUrl: `${value.HALO_ORIGIN ?? `http://${value.HALO_HOST}:${value.HALO_PORT}`}${googleCallbackPath}`,
  }) : undefined;
  const figma = value.FIGMA_CLIENT_ID || value.FIGMA_CLIENT_SECRET ? figmaOAuthConfig.parse({
    clientId: value.FIGMA_CLIENT_ID, clientSecret: value.FIGMA_CLIENT_SECRET,
    callbackUrl: `${value.HALO_ORIGIN ?? `http://${value.HALO_HOST}:${value.HALO_PORT}`}${figmaCallbackPath}`,
  }) : undefined;
  const slack = value.SLACK_CLIENT_ID || value.SLACK_CLIENT_SECRET ? slackOAuthConfig.parse({
    clientId: value.SLACK_CLIENT_ID, clientSecret: value.SLACK_CLIENT_SECRET,
    callbackUrl: `${value.HALO_ORIGIN ?? `http://${value.HALO_HOST}:${value.HALO_PORT}`}${slackCallbackPath}`,
  }) : undefined;
  const feishu = value.FEISHU_APP_ID || value.FEISHU_APP_SECRET ? feishuOAuthConfig.parse({
    appId: value.FEISHU_APP_ID, appSecret: value.FEISHU_APP_SECRET,
    callbackUrl: `${value.HALO_ORIGIN ?? `http://${value.HALO_HOST}:${value.HALO_PORT}`}${feishuCallbackPath}`,
  }) : undefined;
  const sandboxFile = value.HALO_SANDBOX_CONFIG ? resolve(value.HALO_SANDBOX_CONFIG) : undefined;
  const workspaceDir = value.HALO_WORKSPACE_DIR ? resolve(value.HALO_WORKSPACE_DIR) : undefined;
  const common = {
    ...(sandboxFile ? { sandbox: sandboxSettings.parse(JSON.parse(readFileSync(sandboxFile, 'utf8'))), sandboxFile } : {}),
    ...(workspaceDir ? { workspaceDir } : {}),
    ...(google ? { google } : {}),
    ...(github ? { github } : {}),
    ...(figma ? { figma } : {}),
    ...(slack ? { slack } : {}),
    ...(feishu ? { feishu } : {}),
    dataDir: resolve(value.HALO_DATA_DIR),
    host: value.HALO_HOST,
    port: value.HALO_PORT,
    origin: value.HALO_ORIGIN,
    concurrency: value.HALO_MAX_ACTIVE_RUNS,
  };
  return { ...common, demo: value.HALO_DEMO === '1' };
}
