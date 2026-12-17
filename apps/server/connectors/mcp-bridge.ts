import { defineTool } from '@earendil-works/pi-durable';
import type { ToolRegistration } from '@earendil-works/pi-durable';
import { CONNECTOR_TOOLS } from './catalog.ts';
import type { ConnectorToolSpec } from './catalog.ts';
import type { ConnectorManager } from './manager.ts';

function textResult(text: string) {
  const type: 'text' = 'text';
  return { output: [{ type, text }] };
}

export function buildConnectorTools(
  connectors: ConnectorManager,
  ensureRun: (conversationId: number) => void,
  permitted: <T>(group: string, taskId: number, action: () => Promise<T>) => Promise<T>,
  claimWrite: (
    spec: ConnectorToolSpec,
    args: Record<string, unknown>,
    api: { conversationId: number; taskId: number; callId: string },
  ) => void,
): ToolRegistration[] {
  return CONNECTOR_TOOLS.map((spec) => defineTool({
    name: spec.haloName,
    replay: spec.replay,
    ...(spec.mode === 'write' ? { executionMode: 'sequential' as const } : {}),
    description: spec.modelDescription,
    parameters: spec.parameters,
    async execute(args, api, context) {
      if (spec.mode === 'write') {
        claimWrite(spec, args, api);
        const output = await connectors.callTool(spec.serviceId, spec.mcpName, args, context.abortSignal);
        return textResult(output);
      }
      ensureRun(api.conversationId);
      const output = await permitted(
        spec.permissionGroup,
        api.taskId,
        () => connectors.callTool(spec.serviceId, spec.mcpName, args, context.abortSignal),
      );
      return textResult(output);
    },
  }));
}
