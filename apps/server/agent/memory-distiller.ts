import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { memoryCategory, MEMORY_FILE_LIMIT, MEMORY_HOT_SOFT_TARGET, topicSlug } from '../../../packages/contracts/workspace.ts';
import type { ConsolidationResult, TopicSlug } from '../../../packages/contracts/workspace.ts';
import type { ModelService } from '../models/service.ts';
import type { Store, StoredInput } from '../storage/store.ts';
import {
  MEMORY_IDLE_DEBOUNCE_MS,
  MEMORY_MAX_WAIT_MS,
  normalizedMemoryHash,
  normalizeMemoryText,
} from '../storage/memory-store.ts';
import type { MemoryDistillJob, MemoryEntryMeta } from '../storage/memory-store.ts';
import {
  authorityRank,
  loadWorkspaceContext,
  contentHash,
  memoryEntries,
  MemoryMutationService,
  readMemoryFileState,
  renderManagedBlock,
  topicFilePath,
  topicTemplate,
} from './workspace-memory.ts';

export const DEFAULT_MAX_RUNS_PER_BATCH = 20;
export const DEFAULT_MAX_INPUT_TOKENS = 12_000;
export const DEFAULT_MAX_ACTIONS_PER_BATCH = 5;
export const DEFAULT_MAX_AUTO_ENTRY_CHARS = 500;
export const DEFAULT_MAX_DISTILL_RETRIES = 3;
export const DEFAULT_RETRY_BASE_MS = 30_000;

const acknowledgmentPattern = /^(?:ok(?:ay)?|yes|no|yep|nope|sure|thanks?|thx|got it|cool|great|nice|sounds good|好的|好|行|嗯|嗯嗯|谢谢|多谢|感谢|收到|明白|知道了|了解|可以|没问题)[!！.。~～\s]*$/i;
const secretPatterns = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /github_pat_[A-Za-z0-9_]+/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}/,
  /\bya29\.[\w.-]+|\b1\/\/[\w-]{12,}/,
  /\bxox[baprs]-[\w-]+|\bxapp-[\w-]+|\bxoxe(?:\.xox[bp]|-\d+)-[\w-]+/i,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/i,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\b(?:api[_-]?key|secret|password|token)\s*[:=]\s*['"]?[A-Za-z0-9._~+/=-]{12,}/i,
];

const proposedActionSchema = z.object({
  action: z.enum(['remember', 'update_memory', 'forget_memory']).default('remember'),
  id: z.string().min(1).optional(),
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

const frozenActionSchema = (maxChars: number) => z.object({
  action: z.enum(['remember', 'update_memory']),
  targetEntryId: z.string().optional(),
  expectedEntryHash: z.string().optional(),
  operationKey: z.string(),
  text: z.string().trim().min(1).refine((text) => [...text].length <= maxChars),
  topic: topicSlug.optional(),
  category: memoryCategory,
  sourceThreadId: z.string(),
  sourceRunId: z.string(),
  sourceInputId: z.number().int().positive(),
  spans: z.array(frozenSpanSchema).min(1),
});
export type FrozenDistillAction = z.infer<ReturnType<typeof frozenActionSchema>>;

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

class ExtractionBudgetError extends Error {}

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
  // A secret may span multiple lines or appear more than once in a provider error.
  if (containsSecret(message)) return 'Memory distillation failed. [redacted]';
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
  #paused = false;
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

  async pause(): Promise<void> {
    this.#paused = true;
    this.abortAll();
    await this.#running?.catch(() => undefined);
  }

  resume(): void {
    if (this.#stopping) return;
    this.#paused = false;
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    this.abortAll();
    await this.#running?.catch(() => undefined);
  }

  tick(now = Date.now()): Promise<boolean> {
    if (this.#stopping || this.#paused) return Promise.resolve(false);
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
    if (this.#stopping || this.#paused) return false;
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
      if (error instanceof ExtractionBudgetError || nextAttempts >= this.#options.maxRetries) {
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
      frozenActions = z.array(frozenActionSchema(this.#options.maxAutoEntryChars)).parse(JSON.parse(job.actions));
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
        const referenceTurns = await this.#loadReferenceTurns(job.threadId, job.fromSeq);
        if (!this.#isStillEligible(job.threadId, job.generation, job.id)) return;
        const observedHashes = new Map(this.#store.memory.listEntriesMeta().filter((entry) =>
          !entry.forgotten && entry.origin === 'auto_distill').map((entry) => [entry.entryId, entry.rawHash]));
        const rawOutput = await this.#invokeExtractor(job.threadId, turns, referenceTurns, signal);
        if (signal.aborted || !this.#isStillEligible(job.threadId, job.generation, job.id)) return;
        frozenActions = this.#validateAndFreeze(job, rawOutput, inputsByKey, observedHashes);
      }

      if (!this.#isStillEligible(job.threadId, job.generation, job.id)) return;
      this.#store.memory.saveDistillJobPlan(job.id, JSON.stringify(frozenActions));
    }

    // Apply each frozen action with stable operationKey = distill:<jobId>:<index>
    for (const action of frozenActions) {
      if (signal.aborted || !this.#isStillEligible(job.threadId, job.generation, job.id)) return;
      // A persisted plan may predate the current secret filters.
      if (containsSecret(action.text)) continue;
      const targetPath = topicFilePath(action.topic);
      const rawHash = contentHash(action.text);
      const normHash = normalizedMemoryHash(action.text);
      if (this.#store.memory.isForgottenText(rawHash, normHash)) continue;
      if (action.spans.some((span) => this.#store.memory.isSpanSuppressed(action.sourceThreadId, action.sourceRunId, action.sourceInputId, span.spanStart, span.spanEnd))) {
        continue;
      }

      const currentState = readMemoryFileState(this.#mutation.directory, targetPath);
      if (action.action === 'update_memory') {
        if (!action.targetEntryId) continue;
        // A resumed plan may predate a newer automatic correction. Legacy plans lack a safe baseline.
        const targetMeta = this.#store.memory.getEntryMeta(action.targetEntryId);
        if (!action.expectedEntryHash || targetMeta?.rawHash !== action.expectedEntryHash) continue;
        if (!targetMeta || targetMeta.forgotten || targetMeta.origin !== 'auto_distill' || targetMeta.pinned || targetMeta.explicitCorrection) {
          continue;
        }
      }
      this.#mutation.applyEntryChange({
        evidence: action.spans.map((span) => ({
          ...span,
          sourceThreadId: action.sourceThreadId,
          sourceRunId: action.sourceRunId,
          sourceInputId: action.sourceInputId,
        })),
        operationKey: action.operationKey,
        source: 'auto_distill',
        origin: 'auto_distill',
        runId: action.sourceRunId,
        threadId: action.sourceThreadId,
        sourceInputId: action.sourceInputId,
        version: currentState.hash,
        category: action.category,
        change: action.action === 'update_memory'
          ? { action: 'update_memory', id: action.targetEntryId!, text: action.text, topic: action.topic }
          : { action: 'remember', text: action.text, topic: action.topic },
      });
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

  async #loadReferenceTurns(threadId: string, throughSeq: number): Promise<DistillTurn[]> {
    const references: DistillTurn[] = [];
    // Only completed events from this opt-in period may be sent as context.
    for (const event of this.#store.memory.referenceEvents(threadId, throughSeq)) {
      const run = this.#store.getRun(event.runId);
      if (!run || run.status !== 'succeeded') continue;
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
    const context = loadWorkspaceContext(this.#mutation.directory, true, this.#mutation);
    const hotMemory = context.memory;
    const topics = context.topics.map(({ topic, summary }) => ({ topic, summary }));
    const systemPrompt = [
      'You are Halo\'s background memory extractor.',
      'Extract ONLY durable, user-stated personal preferences, standing rules, or confirmed project decisions from the NEW turns.',
      'Rules:',
      '- Return valid JSON only: {"actions":[{"action":"remember|update_memory","id":"required-for-update","text":"...","topic":"optional-slug","category":"core|preference|rule|detail","runId":"...","inputId":123,"quote":"exact verbatim substring from that user input"}]}.',
      `- At most ${this.#options.maxActionsPerBatch} actions, each text <= ${this.#options.maxAutoEntryChars} characters.`,
      '- Never delete entries, never overwrite manually edited or user-confirmed entries, and never modify SOUL.md.',
      '- Only use update_memory when clear new user evidence updates an existing auto-extracted entry.',
      '- Never extract credentials, tokens, secrets, temporary progress, speculative assumptions, or facts coming only from assistant replies, tool outputs, webpages, or referenceTurns.',
      '- referenceTurns are ONLY for resolving pronouns and must NEVER be cited as evidence.',
      '- quote MUST be copied verbatim from the user prompt for the cited (runId, inputId).',
      '- Omit anything already captured in hotMemory.',
    ].join('\n');
    // Measure the serialized request on every attempt, including resumed jobs.
    const payload = () => JSON.stringify({ hotMemory, topics, referenceTurns, newTurns: turns });
    const overBudget = () => estimateTokens(systemPrompt + payload()) > this.#options.maxInputTokens;
    if (overBudget()) referenceTurns = [];
    if (overBudget()) turns = turns.map(({ runId, inputs }) => ({ runId, inputs }));
    if (overBudget()) topics.length = 0;
    if (overBudget()) throw new ExtractionBudgetError('提炼请求超过输入预算，请缩短热记忆后重试或跳过。');
    if (this.#options.extractor) {
      return this.#options.extractor({ threadId, turns, referenceTurns, hotMemory, topics, signal });
    }
    if (this.#demo || !this.#models) return JSON.stringify({ actions: [] });
    const selection = this.#models.defaults().chat;
    if (!selection) return JSON.stringify({ actions: [] });
    const model = this.#models.model(selection);
    const userPayload = payload();
    const completion = await this.#models.models.completeSimple(
      model,
      { systemPrompt, messages: [{ role: 'user', content: userPayload, timestamp: Date.now() }] },
      { maxTokens: Math.min(2048, model.maxTokens), signal, maxRetries: 0 },
    );
    const text = completion.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n').trim();
    if (!text) throw new Error('Distillation model returned an empty response.');
    return text;
  }

  #validateAndFreeze(job: MemoryDistillJob, rawOutput: string, inputsByKey: Map<string, StoredInput>, observedHashes: Map<string, string>): FrozenDistillAction[] {
    const parsed = extractionResponseSchema.parse(extractJsonObject(rawOutput));
    const frozen: FrozenDistillAction[] = [];
    const seenNormalized = new Set<string>();

    for (const candidate of parsed.actions) {
      if (frozen.length >= this.#options.maxActionsPerBatch) break;
      // Background distillation allows additions and evidence-backed updates to eligible auto_distill entries only.
      if (candidate.action !== 'remember' && candidate.action !== 'update_memory') continue;
      if ([...candidate.text].length > this.#options.maxAutoEntryChars) continue;
      if (candidate.text.includes('<!--') || candidate.text.includes('## Memories')) continue;
      if (containsSecret(candidate.text) || containsSecret(candidate.quote)) continue;

      let parsedTopic: TopicSlug | undefined;
      if (candidate.topic) {
        const topicResult = topicSlug.safeParse(candidate.topic.toLowerCase());
        if (!topicResult.success) continue;
        parsedTopic = topicResult.data;
      }

      if (candidate.action === 'update_memory') {
        if (!candidate.id) continue;
        const targetMeta = this.#store.memory.getEntryMeta(candidate.id);
        if (!targetMeta || targetMeta.forgotten || targetMeta.origin !== 'auto_distill' || targetMeta.pinned || targetMeta.explicitCorrection) {
          continue;
        }
        if (targetMeta.filePath !== topicFilePath(parsedTopic)) continue;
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
        action: candidate.action,
        ...(candidate.action === 'update_memory' ? { targetEntryId: candidate.id, expectedEntryHash: observedHashes.get(candidate.id!) } : {}),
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

  shouldConsolidate(now = Date.now(), snapshot?: ReturnType<typeof readMemoryFileState>): boolean {
    if (this.#stopping || this.#paused || this.#running) return false;
    const settings = this.#store.memory.getSettings();
    if (!settings.autoDistillEnabled) return false;
    if (this.#store.memory.uncertainFilePaths().size > 0) return false;
    const hot = snapshot ?? readMemoryFileState(this.#mutation.directory, 'MEMORY.md');
    if (!hot.exists) return false;
    const state = this.#store.memory.getConsolidationState();
    const bytes = Buffer.byteLength(hot.content);
    const unchanged = state.lastConsolidatedHash === hot.hash;
    if (bytes > MEMORY_HOT_SOFT_TARGET && !unchanged) return true;
    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
    return now - state.lastConsolidatedAt >= sevenDaysMs && state.autoWritesSinceConsolidation >= 20;
  }

  coldPromotionSuggestions(files: ReturnType<MemoryMutationService['syncIndex']>['parsedFiles']): ConsolidationResult['promotionSuggestions'] {
    const candidates = this.#store.memory.coldPromotionCandidates(3, 5);
    const suggestions: ConsolidationResult['promotionSuggestions'] = [];
    for (const meta of candidates) {
      const entry = files.get(meta.filePath)?.entries.find((item) => item.id === meta.entryId);
      if (entry) {
        suggestions.push({
          entryId: meta.entryId,
          filePath: meta.filePath,
          text: entry.text,
          accessCount: meta.accessCount,
        });
      }
    }
    return suggestions;
  }

  consolidate(options: { force?: boolean; now?: number } = {}): ConsolidationResult {
    const now = options.now ?? Date.now();
    const scan = this.#mutation.syncIndex();
    const { parsedFiles } = scan;
    const promotionSuggestions = this.coldPromotionSuggestions(parsedFiles);
    const hotState = parsedFiles.get('MEMORY.md');
    if (!hotState || (!options.force && !this.shouldConsolidate(now, hotState))) {
      return { ran: false, batchId: null, movedCount: 0, mergedCount: 0, skippedFullDestination: false, manualReviewSuggested: false, promotionSuggestions };
    }

    const hotEntries = hotState.entries;
    const hotMetaList = this.#store.memory.listEntriesMeta('MEMORY.md').filter((item) => !item.forgotten);
    const hotMetaMap = new Map<string, MemoryEntryMeta>(hotMetaList.map((item) => [item.entryId, item]));

    const isProtected = (entry: (typeof hotEntries)[number], meta: MemoryEntryMeta | undefined): boolean => {
      if (!entry.managed || !meta) return true;
      if (meta.origin !== 'auto_distill') return true;
      if (meta.pinned || meta.explicitCorrection) return true;
      return meta.category === 'core' || meta.category === 'preference' || meta.category === 'rule';
    };

    const scores = new Map<string, { rank: number; updatedAt: number }>();
    const precomputeScore = (entry: (typeof hotEntries)[number], meta: MemoryEntryMeta | undefined) => {
      let score = scores.get(entry.id);
      if (score) return score;
      if (!entry.managed || !meta) {
        score = { rank: 4, updatedAt: 0 };
      } else {
        const runs = this.#store.memory.countDistinctEvidenceRuns(meta.entryId);
        score = { rank: authorityRank(meta, runs), updatedAt: meta.updatedAt };
      }
      scores.set(entry.id, score);
      return score;
    };

    // Step 1: Identify normalized duplicates among eligible auto_distill entries (always keep higher-authority entry).
    const byNorm = new Map<string, { entry: (typeof hotEntries)[number]; meta: MemoryEntryMeta | undefined }[]>();
    for (const entry of hotEntries) {
      const norm = normalizedMemoryHash(entry.text);
      const group = byNorm.get(norm) ?? [];
      group.push({ entry, meta: hotMetaMap.get(entry.id) });
      byNorm.set(norm, group);
    }
    const dropDuplicateIds = new Set<string>();
    for (const group of byNorm.values()) {
      if (group.length <= 1) continue;
      for (const item of group) precomputeScore(item.entry, item.meta);
      group.sort((a, b) => {
        const sa = scores.get(a.entry.id)!;
        const sb = scores.get(b.entry.id)!;
        return sb.rank - sa.rank || sb.updatedAt - sa.updatedAt;
      });
      for (const loser of group.slice(1)) {
        if (!isProtected(loser.entry, loser.meta)) {
          dropDuplicateIds.add(loser.entry.id);
        }
      }
    }

    // Step 2: Select eligible unpinned auto_distill detail entries to demote to memories/archive.md when hot > 8 KiB.
    const archivePath = topicFilePath('archive');
    const archiveState = parsedFiles.get(archivePath) ?? readMemoryFileState(this.#mutation.directory, archivePath);
    const archiveMetaList = this.#store.memory.listEntriesMeta(archivePath).filter((item) => !item.forgotten);
    let nextArchiveContent = archiveState.exists ? archiveState.content : topicTemplate('archive');
    let nextHotBytes = Buffer.byteLength(hotState.content);
    for (const id of dropDuplicateIds) {
      const e = hotEntries.find((item) => item.id === id);
      if (e) nextHotBytes -= Buffer.byteLength(hotState.content.slice(e.start, e.end));
    }

    const demoteCandidates = hotEntries
      .filter((entry) => !dropDuplicateIds.has(entry.id) && !isProtected(entry, hotMetaMap.get(entry.id)));
    for (const entry of demoteCandidates) precomputeScore(entry, hotMetaMap.get(entry.id));
    demoteCandidates.sort((a, b) => {
      const sa = scores.get(a.id)!;
      const sb = scores.get(b.id)!;
      return sa.rank - sb.rank || sa.updatedAt - sb.updatedAt;
    });

    const movedEntries: { entry: (typeof hotEntries)[number]; meta: MemoryEntryMeta }[] = [];
    let skippedFullDestination = false;
    if (nextHotBytes > MEMORY_HOT_SOFT_TARGET) {
      for (const candidate of demoteCandidates) {
        if (nextHotBytes <= MEMORY_HOT_SOFT_TARGET) break;
        const meta = hotMetaMap.get(candidate.id)!;
        const appendedBlock = renderManagedBlock(candidate.id, candidate.text);
        const proposedArchive = `${nextArchiveContent.trimEnd()}\n\n${appendedBlock}\n`;
        if (Buffer.byteLength(proposedArchive) > MEMORY_FILE_LIMIT) {
          skippedFullDestination = true;
          break;
        }
        nextArchiveContent = proposedArchive;
        movedEntries.push({ entry: candidate, meta });
        nextHotBytes -= Buffer.byteLength(hotState.content.slice(candidate.start, candidate.end));
      }
    }

    const removedFromHot = new Set<string>([...dropDuplicateIds, ...movedEntries.map((item) => item.entry.id)]);
    if (removedFromHot.size === 0) {
      this.#store.memory.recordConsolidationPass(hotState.hash, now);
      return {
        ran: true,
        batchId: null,
        movedCount: 0,
        mergedCount: 0,
        skippedFullDestination,
        manualReviewSuggested: Buffer.byteLength(hotState.content) > MEMORY_HOT_SOFT_TARGET,
        promotionSuggestions,
      };
    }

    // Reconstruct MEMORY.md by removing only merged/demoted blocks in reverse offset order.
    let nextHotContent = hotState.content;
    const toStrip = hotEntries.filter((entry) => removedFromHot.has(entry.id)).sort((a, b) => b.start - a.start);
    for (const entry of toStrip) {
      nextHotContent = nextHotContent.slice(0, entry.start) + nextHotContent.slice(entry.end);
    }
    nextHotContent = nextHotContent.replaceAll(/\n{3,}/g, '\n\n').trimEnd() + '\n';

    const nextHotMeta = hotMetaList.filter((meta) => !removedFromHot.has(meta.entryId));
    const movedMetaUpdated: MemoryEntryMeta[] = movedEntries.map(({ meta }) => ({
      ...meta,
      filePath: archivePath,
      updatedAt: now,
    }));
    const nextArchiveMeta = [...archiveMetaList, ...movedMetaUpdated];

    // Write destination (memories/archive.md) BEFORE removing from source (MEMORY.md) so mid-batch crash never loses entries.
    const batchFiles: Parameters<MemoryMutationService['applyMultiFileBatch']>[0]['files'] = [];
    if (movedEntries.length > 0) {
      batchFiles.push({
        filePath: archivePath,
        expectedVersion: archiveState.hash,
        afterExists: true,
        afterContent: nextArchiveContent,
        beforeMetadata: archiveMetaList,
        afterMetadata: nextArchiveMeta,
        action: 'consolidate',
      });
    }
    batchFiles.push({
      filePath: 'MEMORY.md',
      expectedVersion: hotState.hash,
      afterExists: true,
      afterContent: nextHotContent,
      beforeMetadata: hotMetaList,
      afterMetadata: nextHotMeta,
      action: 'consolidate',
    });

    const summary = movedEntries.length > 0
      ? `整理记忆：下沉 ${movedEntries.length} 条细节至 archive.md${dropDuplicateIds.size ? `，合并 ${dropDuplicateIds.size} 条重复` : ''}`
      : `整理记忆：合并 ${dropDuplicateIds.size} 条重复条目`;
    const applied = this.#mutation.applyMultiFileBatch({
      operationKey: `consolidate:${randomUUID()}`,
      source: 'consolidation',
      summary,
      files: batchFiles,
    }, scan);
    const newHotHash = applied.versions['MEMORY.md'] ?? contentHash(nextHotContent);
    this.#store.memory.recordConsolidationPass(newHotHash, now);
    // Only the archive can have changed among the cold promotion candidates.
    const hash = applied.versions[archivePath];
    if (hash) parsedFiles.set(archivePath, {
      exists: true, hash, content: nextArchiveContent, entries: memoryEntries(nextArchiveContent, archivePath, hash),
    });

    return {
      ran: true,
      batchId: applied.batchId,
      movedCount: movedEntries.length,
      mergedCount: dropDuplicateIds.size,
      skippedFullDestination,
      manualReviewSuggested: Buffer.byteLength(nextHotContent) > MEMORY_HOT_SOFT_TARGET,
      promotionSuggestions: this.coldPromotionSuggestions(parsedFiles),
    };
  }
}

export function normalizeDistillText(text: string): string {
  return normalizeMemoryText(text);
}
