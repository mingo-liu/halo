import { createHash } from 'node:crypto';
import { defineTool } from '@earendil-works/pi-durable';
import type { ToolRegistration } from '@earendil-works/pi-durable';
import { HttpError } from '../errors.ts';
import type { Store, StoredRun } from '../storage/store.ts';
import { CONNECTOR_TOOLS } from './catalog.ts';
import type { ConnectorManager } from './manager.ts';

function textResult(text: string) {
  const type: 'text' = 'text';
  return { output: [{ type, text }] };
}

export function connectorWriteDigest(
  run: { id: string; revision: number },
  callId: string,
  toolName: string,
  args: unknown,
  serviceRevision: string,
): string {
  return createHash('sha256')
    .update(JSON.stringify([run.id, run.revision, callId, toolName, args, serviceRevision]))
    .digest('hex');
}

export function buildConnectorTools(
  connectors: ConnectorManager,
  store: Store,
  currentRun: (conversationId: number) => StoredRun,
  permitted: <T>(group: string, taskId: number, action: () => Promise<T>) => Promise<T>,
): ToolRegistration[] {
  return CONNECTOR_TOOLS.map((spec) => defineTool({
    name: spec.haloName,
    replay: spec.replay,
    ...(spec.mode === 'write' ? { executionMode: 'sequential' as const } : {}),
    description: spec.modelDescription,
    parameters: spec.parameters,
    async execute(args, api, context) {
      const run = currentRun(api.conversationId);
      if (spec.mode === 'write') {
        if (run.trigger !== 'manual' || run.scheduleId !== null || store.subagentForRun(run.id)) {
          throw new HttpError(403, '只有用户发起的主对话可以执行外部写入操作。');
        }
        if (store.getPermission(spec.permissionGroup) === 'deny') {
          throw new HttpError(403, '权限中心已禁止此操作。');
        }
        const revision = connectors.serviceRevision(spec.serviceId);
        if (revision === null) {
          throw new HttpError(409, '外部连接已更改，请重新发起操作。');
        }
        const digest = connectorWriteDigest(run, api.callId, spec.haloName, args, revision);
        if (!store.claimAccess(api.taskId, spec.permissionGroup, digest)) {
          throw new HttpError(403, '本次外部写入授权无效或已被使用。');
        }
        const output = await connectors.callTool(spec.serviceId, spec.mcpName, args, context.abortSignal);
        return textResult(output);
      }
      const output = await permitted(
        spec.permissionGroup,
        api.taskId,
        () => connectors.callTool(spec.serviceId, spec.mcpName, args, context.abortSignal),
      );
      return textResult(output);
    },
  }));
}
