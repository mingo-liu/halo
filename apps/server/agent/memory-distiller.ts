import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { memoryCategory, topicSlug } from '../../../packages/contracts/workspace.ts';
import type { TopicSlug } from '../../../packages/contracts/workspace.ts';
import type { ModelService } from '../models/service.ts';
import type { Store, StoredInput } from '../storage/store.ts';
import {
  MEMORY_IDLE_DEBOUNCE_MS,
  MEMORY_MAX_WAIT_MS,
  normalizedMemoryHash,
  normalizeMemoryText,
} from '../storage/memory-store.ts';
import type { MemoryDistillJob } from '../storage/memory-store.ts';
import { contentHash, MemoryMutationService, readMemoryFileState, topicFilePath } from './workspace-memory.ts';

export const DEFAULT_MAX_RUNS_PER_BATCH = 20;
export const DEFAULT_MAX_INPUT_TOKENS = 12_000;
export const DEFAULT_MAX_ACTIONS_PER_BATCH = 5;
export const DEFAULT_MAX_AUTO_ENTRY_CHARS = 500;
export const DEFAULT_MAX_DISTILL_RETRIES = 3;
export const DEFAULT_RETRY_BASE_MS = 30_000;

const acknowledgmentPattern = /^(?:ok(?:ay)?|yes|no|yep|nope|sure|thanks?|thx|got it|cool|great|nice|sounds good|好的|好|行|嗯|嗯嗯|谢谢|多谢|感谢|收到|明白|知道了|了解|可以|没问题)[!！.。~～\s]*$/i;
const secretPatterns = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/i,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\b(?:api[_-]?key|secret|password|token)\s*[:=]\s*['"]?[A-Za-z0-9._~+/=-]{12,}/i,
];

const proposedActionSchema = z.object({
  action: z.enum(['remember', 'update_memory', 'forget_memory']).default('remember'),
  text: z.string().trim().min(1),
  topic: z.string().trim().optional(),
  category: memoryCategory.optional(),
  runId: z.string().min(1),
  inputId: z.number().int().positive(),
  quote: z.string().trim().min(1),
});

const extractionResponseSchema = z.object({
  actions: z.array(proposedActionSchema).default([]),
});

const frozenSpanSchema = z.object({
  spanStart: z.number().int().nonnegative(),
  spanEnd: z.number().int().positive(),
  spanHash: z.string(),
});

const frozenActionSchema = z.object({
  action: z.literal('remember'),
  operationKey: z.string(),
  text: z.string().trim().min(1).max(DEFAULT_MAX_AUTO_ENTRY_CHARS),
  topic: topicSlug.optional(),
  category: memoryCategory,
  sourceThreadId: z.string(),
  sourceRunId: z.string(),
  sourceInputId: z.number().int().positive(),
  spans: z.array(frozenSpanSchema).min(1),
});
export type FrozenDistillAction = z.infer<typeof frozenActionSchema>;

export type DistillTurn = {
  runId: string;
  inputs: { id: number; prompt: string; createdAt: number }[];
  assistantReply?: string;
};

export type DistillExtractor = (input: {
  threadId: string;
  turns: DistillTurn[];
  referenceTurns: DistillTurn[];
  hotMemory: string;
  topics: { topic: string; summary: string }[];
  signal: AbortSignal;
}) => Promise<string>;

export type MemoryDistillerOptions = {
  idleDebounceMs?: number;
  maxWaitMs?: number;
  maxRunsPerBatch?: number;
  maxInputTokens?: number;
  maxActionsPerBatch?: number;
  maxAutoEntryChars?: number;
  maxRetries?: number;
  retryBaseMs?: number;
  readAssistantReply?: (threadId: string, runId: string) => Promise<string | undefined>;
  extractor?: DistillExtractor;
  onReport?: (error: unknown) => void;
};

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 2);
}

function containsSecret(text: string): boolean {
  return secretPatterns.some((pattern) => pattern.test(text));
}

function isPureAcknowledgment(text: string): boolean {
  const trimmed = text.trim();
  return !trimmed || acknowledgmentPattern.test(trimmed);
}

function locateQuoteSpans(prompt: string, quote: string): { spanStart: number; spanEnd: number; spanHash: string }[] {
  const spans: { spanStart: number; spanEnd: number; spanHash: string }[] = [];
  if (!quote) return spans;
  let index = prompt.indexOf(quote);
  while (index !== -1) {
    const end = index + quote.length;
    // Validate UTF-16 surrogate pair boundaries so offsets never split a code point.
    const startCode = prompt.charCodeAt(index);
    const endCode = end < prompt.length ? prompt.charCodeAt(end) : 0;
    const validStart = !(startCode >= 0xdc00 && startCode <= 0xdfff);
    const validEnd = !(endCode >= 0xdc00 && endCode <= 0xdfff);
    if (validStart && validEnd && end > index) {
      spans.push({
        spanStart: index,
        spanEnd: end,
        spanHash: createHash('sha256').update(quote).digest('hex'),
      });
    }
    index = prompt.indexOf(quote, index + 1);
  }
  return spans;
}

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start !== -1 && end > start) return JSON.parse(candidate.slice(start, end + 1));
    throw new Error('Distillation model did not return valid JSON.');
  }
}

function sanitizeError(error: unknown): string {
  const message = error instanceof Error ? error.message : 'Memory distillation failed.';
  return message.replaceAll(/sk-[A-Za-z0-9_-]+|gh[pousr]_[A-Za-z0-9]+|Bearer\s+\S+/gi, '[redacted]').slice(0, 300);
}

export class MemoryDistiller {
  readonly #store: Store;
  readonly #mutation: MemoryMutationService;
  readonly #models: ModelService | undefined;
  readonly #demo: boolean;
  readonly #options: Required<Pick<MemoryDistillerOptions,
    'idleDebounceMs' | 'maxWaitMs' | 'maxRunsPerBatch' | 'maxInputTokens' | 'maxActionsPerBatch' | 'maxAutoEntryChars' | 'maxRetries' | 'retryBaseMs'>>
    & Pick<MemoryDistillerOptions, 'readAssistantReply' | 'extractor' | 'onReport'>;

  #running: Promise<boolean> | undefined;
  #inFlight: { threadId: string; generation: number; controller: AbortController } | undefined;
  #stopping = false;

  constructor(directory: string, store: Store, models?: ModelService, demo = false, options: MemoryDistillerOptions = {}) {
    this.#store = store;
    this.#mutation = new MemoryMutationService(directory, store);
    this.#models = models;
    this.#demo = demo;
    this.#options = {
      idleDebounceMs: options.idleDebounceMs ?? MEMORY_IDLE_DEBOUNCE_MS,
      maxWaitMs: options.maxWaitMs ?? MEMORY_MAX_WAIT_MS,
      maxRunsPerBatch: options.maxRunsPerBatch ?? DEFAULT_MAX_RUNS_PER_BATCH,
      maxInputTokens: options.maxInputTokens ?? DEFAULT_MAX_INPUT_TOKENS,
      maxActionsPerBatch: options.maxActionsPerBatch ?? DEFAULT_MAX_ACTIONS_PER_BATCH,
      maxAutoEntryChars: options.maxAutoEntryChars ?? DEFAULT_MAX_AUTO_ENTRY_CHARS,
      maxRetries: options.maxRetries ?? DEFAULT_MAX_DISTILL_RETRIES,
      retryBaseMs: options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS,
      readAssistantReply: options.readAssistantReply,
      extractor: options.extractor,
      onReport: options.onReport,
    };
  }

  abortThread(threadId: string): void {
    if (this.#inFlight?.threadId === threadId) {
      this.#inFlight.controller.abort(new Error('Thread distillation invalidated.'));
    }
  }

  abortAll(): void {
    this.#inFlight?.controller.abort(new Error('Automatic memory distillation disabled or stopping.'));
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    this.abortAll();
    await this.#running?.catch(() => undefined);
  }

  tick(now = Date.now()): Promise<boolean> {
    if (this.#stopping) return Promise.resolve(false);
    if (this.#running) return this.#running;
    this.#running = this.#processOne(now)
      .catch((error: unknown) => {
        this.#options.onReport?.(error);
        return false;
      })
      .finally(() => { this.#running = undefined; });
    return this.#running;
  }

  #isStillEligible(threadId: string, generation: number, jobId: string): boolean {
    if (this.#stopping) return false;
    const settings = this.#store.memory.getSettings();
    if (!settings.autoDistillEnabled || settings.generation !== generation) return false;
    if (!this.#store.getThread(threadId)) return false;
    const job = this.#store.memory.getDistillJob(jobId);
    return Boolean(job && (job.state === 'extracting' || job.state === 'planned'));
  }

  async #processOne(now: number): Promise<boolean> {
    const settings = this.#store.memory.getSettings();
    if (!settings.autoDistillEnabled) return false;

    const queueItem = this.#store.memory.nextDueDistillQueueItem(now);
    if (!queueItem) return false;
    if (queueItem.generation !== settings.generation || !this.#store.getThread(queueItem.threadId)) {
      this.#store.memory.invalidateThreadDistillation(queueItem.threadId, now);
      return false;
    }

    const threadId = queueItem.threadId;
    const fromSeq = this.#store.memory.getDistillCursor(threadId);
    let job = this.#store.memory.getActiveDistillJob(threadId);
    if (job && (job.state === 'parked' || job.generation !== settings.generation)) {
      return false;
    }

    let hasBudgetRemainder = false;
    if (!job) {
      const events = this.#store.memory.listDistillEvents(threadId, fromSeq, queueItem.targetSeq);
      if (!events.length) {
        this.#store.memory.completeDistillJob({
          jobId: randomUUID(),
          threadId,
          generation: settings.generation,
          fromSeq,
          targetSeq: queueItem.targetSeq,
          hasBudgetRemainder: false,
          debounceMs: this.#options.idleDebounceMs,
          maxWaitMs: this.#options.maxWaitMs,
          now,
        });
        return false;
      }

      const hotState = readMemoryFileState(this.#mutation.directory, 'MEMORY.md');
      const baseTokens = 800 + estimateTokens(hotState.content);
      const pinnedEvents = [];
      let usedTokens = baseTokens;
      for (const event of events.slice(0, this.#options.maxRunsPerBatch)) {
        const inputs = this.#store.inputsForRun(event.runId);
        const turnTokens = inputs.reduce((sum, input) => sum + estimateTokens(input.prompt) + 32, 0);
        if (pinnedEvents.length > 0 && usedTokens + turnTokens > this.#options.maxInputTokens) {
          hasBudgetRemainder = true;
          break;
        }
        if (pinnedEvents.length === 0 && usedTokens + turnTokens > this.#options.maxInputTokens) {
          // Single run exceeds budget even without optional reference context: park visibly instead of skipping.
          const oversizedJob = this.#store.memory.createDistillJob({
            id: randomUUID(),
            threadId,
            generation: settings.generation,
            fromSeq,
            targetSeq: event.seq,
            now,
          });
          this.#store.memory.parkDistillJob(oversizedJob.id, threadId, this.#options.maxRetries, '单次对话超出后台记忆提炼输入预算，已暂停，可手动重试或忽略。', now);
          return true;
        }
        pinnedEvents.push(event);
        usedTokens += turnTokens;
      }
      if (pinnedEvents.length < events.length) hasBudgetRemainder = true;
      const targetSeq = pinnedEvents.at(-1)!.seq;
      job = this.#store.memory.createDistillJob({
        id: randomUUID(),
        threadId,
        generation: settings.generation,
        fromSeq,
        targetSeq,
        now,
      });
    } else {
      const remaining = this.#store.memory.listDistillEvents(threadId, job.targetSeq, queueItem.targetSeq);
      hasBudgetRemainder = remaining.length > 0;
    }

    const controller = new AbortController();
    this.#inFlight = { threadId, generation: job.generation, controller };
    try {
      await this.#runJob(job, hasBudgetRemainder, queueItem.attempts, controller.signal);
      return true;
    } catch (error) {
      if (controller.signal.aborted || !this.#isStillEligible(threadId, job.generation, job.id)) {
        return false;
      }
      const nextAttempts = queueItem.attempts + 1;
      const message = sanitizeError(error);
      if (nextAttempts >= this.#options.maxRetries) {
        this.#store.memory.parkDistillJob(job.id, threadId, nextAttempts, message);
      } else {
        const delay = this.#options.retryBaseMs * (2 ** (nextAttempts - 1));
        this.#store.memory.scheduleDistillRetry(threadId, nextAttempts, Date.now() + delay, message);
      }
      return true;
    } finally {
      if (this.#inFlight?.controller === controller) this.#inFlight = undefined;
    }
  }

  async #runJob(job: MemoryDistillJob, hasBudgetRemainder: boolean, _attempts: number, signal: AbortSignal): Promise<void> {
    let frozenActions: FrozenDistillAction[];
    if (job.state === 'planned' && job.actions !== null) {
      frozenActions = z.array(frozenActionSchema).parse(JSON.parse(job.actions));
    } else {
      const events = this.#store.memory.listDistillEvents(job.threadId, job.fromSeq, job.targetSeq);
      const turns: DistillTurn[] = [];
      const inputsByKey = new Map<string, StoredInput>();
      for (const event of events) {
        const run = this.#store.getRun(event.runId);
        if (!run || run.status !== 'succeeded') continue;
        const inputs = this.#store.inputsForRun(event.runId);
        for (const input of inputs) inputsByKey.set(`${event.runId}:${input.id}`, input);
        const assistantReply = await this.#options.readAssistantReply?.(job.threadId, event.runId);
        turns.push({
          runId: event.runId,
          inputs: inputs.map(({ id, prompt, createdAt }) => ({ id, prompt, createdAt })),
          ...(assistantReply ? { assistantReply } : {}),
        });
      }

      const hasSubstantiveUserInput = turns.some((turn) => turn.inputs.some((input) => !isPureAcknowledgment(input.prompt)));
      if (!hasSubstantiveUserInput) {
        frozenActions = [];
      } else {
        const referenceTurns = await this.#loadReferenceTurns(job.threadId, events.map((event) => event.runId));
        if (!this.#isStillEligible(job.threadId, job.generation, job.id)) return;
        const rawOutput = await this.#invokeExtractor(job.threadId, turns, referenceTurns, signal);
        if (signal.aborted || !this.#isStillEligible(job.threadId, job.generation, job.id)) return;
        frozenActions = this.#validateAndFreeze(job, rawOutput, inputsByKey);
      }

      if (!this.#isStillEligible(job.threadId, job.generation, job.id)) return;
      this.#store.memory.saveDistillJobPlan(job.id, JSON.stringify(frozenActions));
    }

    // Apply each frozen action with stable operationKey = distill:<jobId>:<index>
    for (const action of frozenActions) {
      if (signal.aborted || !this.#isStillEligible(job.threadId, job.generation, job.id)) return;
      const targetPath = topicFilePath(action.topic);
      const rawHash = contentHash(action.text);
      const normHash = normalizedMemoryHash(action.text);
      if (this.#store.memory.isForgottenText(rawHash, normHash)) continue;
      if (action.spans.some((span) => this.#store.memory.isSpanSuppressed(action.sourceThreadId, action.sourceRunId, action.sourceInputId, span.spanStart, span.spanEnd))) {
        continue;
      }

      const currentState = readMemoryFileState(this.#mutation.directory, targetPath);
      const applied = this.#mutation.applyEntryChange({
        operationKey: action.operationKey,
        source: 'auto_distill',
        origin: 'auto_distill',
        runId: action.sourceRunId,
        threadId: action.sourceThreadId,
        sourceInputId: action.sourceInputId,
        version: currentState.hash,
        category: action.category,
        change: { action: 'remember', text: action.text, topic: action.topic },
      });

      // Record independent supporting evidence even on exact duplicate (noop).
      if (applied.entryId) {
        for (const span of action.spans) {
          this.#store.memory.addEvidence({
            entryId: applied.entryId,
            sourceThreadId: action.sourceThreadId,
            sourceRunId: action.sourceRunId,
            sourceInputId: action.sourceInputId,
            spanStart: span.spanStart,
            spanEnd: span.spanEnd,
            spanHash: span.spanHash,
          });
        }
      }
    }

    if (signal.aborted || !this.#isStillEligible(job.threadId, job.generation, job.id)) return;
    this.#store.memory.completeDistillJob({
      jobId: job.id,
      threadId: job.threadId,
      generation: job.generation,
      fromSeq: job.fromSeq,
      targetSeq: job.targetSeq,
      hasBudgetRemainder,
      debounceMs: this.#options.idleDebounceMs,
      maxWaitMs: this.#options.maxWaitMs,
    });
  }

  async #loadReferenceTurns(threadId: string, pinnedRunIds: readonly string[]): Promise<DistillTurn[]> {
    const pinnedSet = new Set(pinnedRunIds);
    const priorRuns = this.#store.listRuns()
      .filter((run) => run.threadId === threadId && run.status === 'succeeded' && run.trigger === 'manual' && run.scheduleId === null && !pinnedSet.has(run.id))
      .slice(0, 2)
      .reverse();
    const references: DistillTurn[] = [];
    for (const run of priorRuns) {
      const inputs = this.#store.inputsForRun(run.id);
      const assistantReply = await this.#options.readAssistantReply?.(threadId, run.id);
      references.push({
        runId: run.id,
        inputs: inputs.map(({ id, prompt, createdAt }) => ({ id, prompt, createdAt })),
        ...(assistantReply ? { assistantReply } : {}),
      });
    }
    return references;
  }

  async #invokeExtractor(threadId: string, turns: DistillTurn[], referenceTurns: DistillTurn[], signal: AbortSignal): Promise<string> {
    const hotMemory = readMemoryFileState(this.#mutation.directory, 'MEMORY.md').content;
    const topics = this.#mutation.listTopics().map(({ topic, summary }) => ({ topic, summary }));
    if (this.#options.extractor) {
      return this.#options.extractor({ threadId, turns, referenceTurns, hotMemory, topics, signal });
    }
    if (this.#demo || !this.#models) {
      return JSON.stringify({ actions: [] });
    }
    const selection = this.#models.defaults().chat;
    if (!selection) return JSON.stringify({ actions: [] });
    const model = this.#models.model(selection);
    const systemPrompt = [
      'You are Halo\'s background memory extractor.',
      'Extract ONLY durable, user-stated personal preferences, standing rules, or confirmed project decisions from the NEW turns.',
      'Rules:',
      '- Return valid JSON only: {"actions":[{"action":"remember","text":"...","topic":"optional-slug","category":"core|preference|rule|detail","runId":"...","inputId":123,"quote":"exact verbatim substring from that user input"}]}.',
      `- At most ${this.#options.maxActionsPerBatch} actions, each text <= ${this.#options.maxAutoEntryChars} characters.`,
      '- Phase 2 allows ONLY action "remember". Never delete or overwrite existing entries. Never modify SOUL.md.',
      '- Never extract credentials, tokens, secrets, temporary progress, speculative assumptions, or facts coming only from assistant replies, tool outputs, webpages, or referenceTurns.',
      '- referenceTurns are ONLY for resolving pronouns and must NEVER be cited as evidence.',
      '- quote MUST be copied verbatim from the user prompt for the cited (runId, inputId).',
      '- Omit anything already captured in hotMemory.',
    ].join('\n');
    const userPayload = JSON.stringify({ hotMemory, topics, referenceTurns, newTurns: turns });
    const completion = await this.#models.models.completeSimple(
      model,
      { systemPrompt, messages: [{ role: 'user', content: userPayload, timestamp: Date.now() }] },
      { maxTokens: Math.min(2048, model.maxTokens), signal, maxRetries: 0 },
    );
    const text = completion.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n').trim();
    if (!text) throw new Error('Distillation model returned an empty response.');
    return text;
  }

  #validateAndFreeze(job: MemoryDistillJob, rawOutput: string, inputsByKey: Map<string, StoredInput>): FrozenDistillAction[] {
    const parsed = extractionResponseSchema.parse(extractJsonObject(rawOutput));
    const frozen: FrozenDistillAction[] = [];
    const seenNormalized = new Set<string>();

    for (const candidate of parsed.actions) {
      if (frozen.length >= this.#options.maxActionsPerBatch) break;
      // Phase 2 strictly accepts additions only.
      if (candidate.action !== 'remember') continue;
      if ([...candidate.text].length > this.#options.maxAutoEntryChars) continue;
      if (candidate.text.includes('<!--') || candidate.text.includes('## Memories')) continue;
      if (containsSecret(candidate.text) || containsSecret(candidate.quote)) continue;

      let parsedTopic: TopicSlug | undefined;
      if (candidate.topic) {
        const topicResult = topicSlug.safeParse(candidate.topic.toLowerCase());
        if (!topicResult.success) continue;
        parsedTopic = topicResult.data;
      }

      const input = inputsByKey.get(`${candidate.runId}:${candidate.inputId}`);
      if (!input) continue;

      // Server-side verification of verbatim quote & UTF-16 span derivation.
      const spans = locateQuoteSpans(input.prompt, candidate.quote);
      if (!spans.length) continue;

      const rawHash = contentHash(candidate.text);
      const normHash = normalizedMemoryHash(candidate.text);
      if (seenNormalized.has(normHash)) continue;
      if (this.#store.memory.isForgottenText(rawHash, normHash)) continue;
      if (spans.some((span) => this.#store.memory.isSpanSuppressed(job.threadId, candidate.runId, candidate.inputId, span.spanStart, span.spanEnd))) {
        continue;
      }

      seenNormalized.add(normHash);
      const index = frozen.length;
      frozen.push({
        action: 'remember',
        operationKey: `distill:${job.id}:${index}`,
        text: candidate.text,
        topic: parsedTopic,
        category: candidate.category ?? 'detail',
        sourceThreadId: job.threadId,
        sourceRunId: candidate.runId,
        sourceInputId: candidate.inputId,
        spans,
      });
    }

    return frozen;
  }
}

export function normalizeDistillText(text: string): string {
  return normalizeMemoryText(text);
}
