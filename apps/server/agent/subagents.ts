import { defineDoc, defineSignal, defineTool } from '@earendil-works/pi-durable';
import type { ConversationId } from '@earendil-works/pi-durable';
import { bool, obj, oneOf, str } from '@earendil-works/pi-schema';
import { isTerminal } from '../../../packages/contracts/index.ts';
import { catalogChildToolNames } from '../connectors/catalog.ts';
import { HttpError, required } from '../errors.ts';
import type { Store, StoredRun } from '../storage/store.ts';

export const subagentDone = defineSignal({ name: 'halo.subagent.done', version: 1, schema: obj({ done: bool() }) });
export const childReceipt = defineDoc<{ conversationId: ConversationId | null }>({
  kind: 'halo.subagent', scope: 'task', version: 1,
  initial: () => ({ conversationId: null }), checkpointWhen: () => true,
});
export const childToolNames = new Set(['search_web', 'read_source', 'read_attachment', 'analyze_pdf', 'create_report', 'reuse_operation', ...catalogChildToolNames()]);

export function subagentTool(store: Store, currentRun: (conversationId: number) => StoredRun) {
  return defineTool({
    name: 'subagent', replay: 'safe', executionMode: 'sequential',
    description: 'Delegate a self-contained research or attachment analysis task with isolated context. Provide all requirements explicitly; the child sees only this task and a snapshot of attachments. Use foreground when this reply needs the result (waits); use background for independent lengthy work so the user can keep chatting (returns a task receipt; Halo delivers the final result later). Children cannot write files, run shell commands, or delegate again. At most three children per parent task. Do not delegate simple questions.',
    parameters: obj({ mode: oneOf(['foreground', 'background']), title: str({ minLength: 1, maxLength: 120 }), task: str({ minLength: 1, maxLength: 12_000 }) }),
    async execute(args, api, context) {
      const parent = currentRun(api.conversationId);
      const child = store.subagentForTask(api.taskId) ?? store.createSubagent(parent, api.taskId, args);
      const conversationId = await api.commit(async (tx) => {
        const state = await tx.doc(childReceipt, api.taskId);
        if (state.conversationId === null) {
          const conversation = await tx.createConversation({ ownership: args.mode === 'foreground'
            ? { kind: 'task', taskId: api.taskId } : { kind: 'ownerless' } });
          state.conversationId = conversation.id;
        }
        return state.conversationId;
      }, context);
      store.setConversation(child.childThreadId, conversationId);
      if (args.mode === 'background') return { output: [{ type: 'text', text: required(store.toolReceipt(api.taskId)) }] };
      const run = required(store.getRun(child.childRunId));
      if (!isTerminal(run.status)) return { kind: 'sleep', signals: [subagentDone.key('done')] };
      // Older versions could deliver 'done' before the parent recorded that it had resumed.
      if (currentRun(api.conversationId).status === 'waiting_approval') return { kind: 'sleep', signals: [subagentDone.key('resume')] };
      if (child.result === null) throw new HttpError(409, '子代理结果尚未准备好。');
      const text = store.finishForegroundTool(parent.id, api.taskId, JSON.stringify({ taskId: run.id, title: child.title, status: run.status, result: child.result,
        reports: store.artifactsForRun(run.id).map(({ id, title }) => ({ id, title })) }));
      return { output: [{ type: 'text', text }], isError: run.status !== 'succeeded' };
    },
  });
}
