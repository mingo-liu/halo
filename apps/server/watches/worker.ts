import { watchSourceUrl } from '../../../packages/contracts/watches.ts';
import type { WatchServiceId } from '../../../packages/contracts/watches.ts';
import type { Store } from '../storage/store.ts';
import type { ClaimedWatch, WatchCommitEvent, WatchConnectorSnapshot } from '../storage/watches.ts';
import { evaluateWatch, transientBackoffMs } from './evaluate.ts';
import { WatchSourceError } from './sources.ts';
import type { WatchSourceReader } from './sources.ts';

export const WATCH_SCAN_INTERVAL_MS = 5_000;
export const WATCH_LEASE_MS = 60_000;
export const WATCH_MAX_CONCURRENCY = 3;
const WATCH_CLEANUP_INTERVAL_MS = 3_600_000;
const RATE_LIMIT_DEGRADED_MS = 3_600_000;
const MAX_SUMMARY_CHARS = 1000;

function truncateSummary(text: string, fallback = '检查目标状态时发生错误。'): string {
  const trimmed = text.trim();
  if (!trimmed) return fallback;
  if (trimmed.length <= MAX_SUMMARY_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_SUMMARY_CHARS - 1)}…`;
}

export type WatchWorkerMetrics = {
  checks: number;
  eventsEmitted: number;
  staleDrops: number;
  errorsByCode: Record<string, number>;
  inFlight: number;
};

export type WatchWorkerOptions = {
  demo?: boolean;
  store: Store;
  reader: WatchSourceReader;
  connectorSnapshot: (serviceId: WatchServiceId) => WatchConnectorSnapshot;
  onAuthFailure?: (serviceId: WatchServiceId, serviceRevision: string, message: string) => void;
  clock?: () => number;
  jitter?: () => number;
  scanIntervalMs?: number;
  leaseMs?: number;
  maxConcurrency?: number;
  onReport?: (error: unknown, watchId?: string) => void;
};

export class WatchWorker {
  readonly #demo: boolean;
  readonly #store: Store;
  readonly #reader: WatchSourceReader;
  readonly #connectorSnapshot: (serviceId: WatchServiceId) => WatchConnectorSnapshot;
  readonly #onAuthFailure?: (serviceId: WatchServiceId, serviceRevision: string, message: string) => void;
  readonly #clock: () => number;
  readonly #jitter: () => number;
  readonly #scanIntervalMs: number;
  readonly #leaseMs: number;
  readonly #maxConcurrency: number;
  readonly #onReport?: (error: unknown, watchId?: string) => void;
  readonly #unsubscribeBlocked: () => void;

  readonly #inFlight = new Map<string, { slot: string; controller: AbortController; promise: Promise<void> }>();
  readonly #busySlots = new Set<string>();
  #scanTimer: ReturnType<typeof setInterval> | undefined;
  #lastCleanupAt = 0;
  #paused = false;
  #closed = false;
  #nudging = false;

  readonly metrics: WatchWorkerMetrics = {
    checks: 0,
    eventsEmitted: 0,
    staleDrops: 0,
    errorsByCode: {},
    inFlight: 0,
  };

  constructor(options: WatchWorkerOptions) {
    this.#demo = options.demo ?? false;
    this.#store = options.store;
    this.#reader = options.reader;
    this.#connectorSnapshot = options.connectorSnapshot;
    this.#onAuthFailure = options.onAuthFailure;
    this.#clock = options.clock ?? (() => Date.now());
    this.#jitter = options.jitter ?? (() => Math.random());
    this.#scanIntervalMs = options.scanIntervalMs ?? WATCH_SCAN_INTERVAL_MS;
    this.#leaseMs = options.leaseMs ?? WATCH_LEASE_MS;
    this.#maxConcurrency = options.maxConcurrency ?? WATCH_MAX_CONCURRENCY;
    this.#onReport = options.onReport;
    this.#unsubscribeBlocked = this.#store.onWatchesBlocked((watchIds) => {
      for (const watchId of watchIds) this.abortWatch(watchId);
    });
  }

  start(): void {
    if (this.#closed || this.#scanTimer) return;
    this.#scanTimer = setInterval(() => {
      void this.tick();
    }, this.#scanIntervalMs);
    this.nudge();
  }

  nudge(): void {
    if (this.#closed || this.#paused || this.#nudging) return;
    this.#nudging = true;
    queueMicrotask(() => {
      this.#nudging = false;
      void this.tick();
    });
  }

  abortWatch(watchId: string): void {
    this.#inFlight.get(watchId)?.controller.abort();
  }

  async pauseAndDrain(): Promise<void> {
    this.#paused = true;
    for (const active of this.#inFlight.values()) active.controller.abort();
    if (this.#inFlight.size > 0) {
      await Promise.allSettled([...this.#inFlight.values()].map((entry) => entry.promise));
    }
  }

  resume(): void {
    if (this.#closed) return;
    this.#paused = false;
    this.nudge();
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#paused = true;
    this.#unsubscribeBlocked();
    if (this.#scanTimer) {
      clearInterval(this.#scanTimer);
      this.#scanTimer = undefined;
    }
    await this.pauseAndDrain();
  }

  async tick(): Promise<number> {
    if (this.#closed || this.#paused || !this.#store.isOpen) return 0;
    const now = this.#clock();
    if (now - this.#lastCleanupAt >= WATCH_CLEANUP_INTERVAL_MS) {
      this.#lastCleanupAt = now;
      try {
        this.#store.watches.cleanup({ now });
      } catch (error) {
        this.#onReport?.(error);
      }
    }

    const available = this.#maxConcurrency - this.#inFlight.size;
    if (this.#demo || available <= 0) return 0;

    let claimed: ClaimedWatch[];
    try {
      claimed = this.#store.watches.claimDue({
        now,
        leaseMs: this.#leaseMs,
        busySlots: this.#busySlots,
        maxClaims: available,
      });
    } catch (error) {
      this.#onReport?.(error);
      return 0;
    }

    for (const item of claimed) {
      this.#launch(item);
    }
    return claimed.length;
  }

  async drain(): Promise<void> {
    while (this.#inFlight.size > 0) {
      await Promise.allSettled([...this.#inFlight.values()].map((entry) => entry.promise));
    }
  }

  #launch(claimed: ClaimedWatch): void {
    const slot = `${claimed.providerId}:${claimed.accountKey}:${claimed.serviceId}`;
    const controller = new AbortController();
    this.#busySlots.add(slot);
    const promise = this.#execute(claimed, controller.signal)
      .catch((error: unknown) => {
        this.#onReport?.(error, claimed.watch.id);
      })
      .finally(() => {
        this.#inFlight.delete(claimed.watch.id);
        this.#busySlots.delete(slot);
        this.metrics.inFlight = this.#inFlight.size;
        if (!this.#store.isOpen) return;
        try {
          // A normal commit clears the lease. Leave abandoned work for the next scan to avoid a retry loop.
          if (this.#store.watches.releaseLease(claimed)) return;
        } catch (error) {
          this.#onReport?.(error, claimed.watch.id);
          return;
        }
        if (!this.#closed && !this.#paused) this.nudge();
      });
    this.#inFlight.set(claimed.watch.id, { slot, controller, promise });
    this.metrics.inFlight = this.#inFlight.size;
  }

  async #execute(claimed: ClaimedWatch, signal: AbortSignal): Promise<void> {
    this.metrics.checks += 1;
    if (this.#closed || !this.#store.isOpen) return;

    const preConnector = this.#connectorSnapshot(claimed.serviceId);
    if (
      preConnector.demo
      || preConnector.permissionMode !== 'allow'
      || !preConnector.binding
      || preConnector.binding.providerId !== claimed.providerId
      || preConnector.binding.accountKey !== claimed.accountKey
      || preConnector.binding.subject !== claimed.subject
      || preConnector.binding.serviceRevision !== claimed.serviceRevision
    ) {
      this.metrics.staleDrops += 1;
      return;
    }

    try {
      const deadline = this.#store.followUps.deadline(claimed.watch.id);
      const observation = await this.#reader.observe({
        input: claimed.watch.input,
        etag: claimed.state.baseline && !(deadline && claimed.startedAt >= deadline) ? claimed.state.etag : null,
        expected: { subject: claimed.subject, serviceRevision: claimed.serviceRevision },
        signal,
        now: claimed.startedAt,
      });
      if (this.#closed || signal.aborted || !this.#store.isOpen) return;

      const observedAt = this.#clock();
      const gap = claimed.state.pausedAt !== null && claimed.state.lastSuccessAt !== null
        ? { from: claimed.state.lastSuccessAt, to: observedAt }
        : undefined;

      const evaluation = evaluateWatch({
        followUpDeadline: deadline,
        input: claimed.watch.input,
        baseline: claimed.state.baseline,
        etag: claimed.state.etag,
        observation,
        startedAt: claimed.startedAt,
        observedAt,
        gap,
        jitter: this.#jitter(),
      });

      const postConnector = this.#connectorSnapshot(claimed.serviceId);
      const result = this.#store.watches.commitCheck({
        claimed,
        now: observedAt,
        connector: postConnector,
        nextStatus: evaluation.nextStatus,
        statusReason: evaluation.statusReason,
        baseline: evaluation.baseline,
        etag: evaluation.etag,
        nextCheckAt: evaluation.nextCheckAt,
        lastSuccessAt: observedAt,
        clearPausedAt: true,
        failureCount: 0,
        degradedNotified: false,
        cooldownSince: null,
        errorCode: null,
        event: evaluation.event,
      });

      if (result.stale) {
        this.metrics.staleDrops += 1;
      } else if (result.event) {
        this.metrics.eventsEmitted += 1;
      }
    } catch (error) {
      if (this.#closed || signal.aborted || !this.#store.isOpen) return;
      const sourceError = error instanceof WatchSourceError
        ? error
        : new WatchSourceError({
          kind: 'transient',
          code: 'unexpected_error',
          message: '检查目标状态时发生临时错误。',
        });
      this.metrics.errorsByCode[sourceError.code] = (this.metrics.errorsByCode[sourceError.code] ?? 0) + 1;

      const now = this.#clock();
      let postConnector: WatchConnectorSnapshot;
      try {
        postConnector = this.#connectorSnapshot(claimed.serviceId);
      } catch (snapshotError) {
        this.#onReport?.(snapshotError, claimed.watch.id);
        return;
      }

      const commitError = (input: Parameters<Store['watches']['commitCheck']>[0]): void => {
        try {
          const committed = this.#store.watches.commitCheck(input);
          if (committed.stale) this.metrics.staleDrops += 1;
          else if (committed.event) this.metrics.eventsEmitted += 1;
        } catch (commitErr) {
          this.#onReport?.(commitErr, claimed.watch.id);
        }
      };

      if (sourceError.kind === 'auth_invalid') {
        try {
          this.#onAuthFailure?.(claimed.serviceId, claimed.serviceRevision, sourceError.userMessage);
        } catch (authError) {
          this.#onReport?.(authError, claimed.watch.id);
        }
        const event: WatchCommitEvent = {
          kind: 'blocked',
          observedAt: now,
          sourceAt: null,
          enqueuePush: true,
          delta: {
            title: claimed.watch.input.title,
            summary: truncateSummary(sourceError.userMessage),
            sourceUrl: watchSourceUrl(claimed.watch.input.rule),
            details: { reason: sourceError.code },
          },
        };
        commitError({
          claimed,
          now,
          connector: postConnector,
          nextStatus: 'blocked',
          statusReason: 'auth_invalid',
          baseline: claimed.state.baseline,
          etag: claimed.state.etag,
          nextCheckAt: null,
          lastSuccessAt: claimed.state.lastSuccessAt,
          failureCount: claimed.state.failureCount,
          degradedNotified: claimed.state.degradedNotified,
          cooldownSince: claimed.state.cooldownSince,
          errorCode: sourceError.code,
          event,
        });
        return;
      }

      if (sourceError.kind === 'blocked') {
        const event: WatchCommitEvent = {
          kind: 'blocked',
          observedAt: now,
          sourceAt: null,
          enqueuePush: true,
          delta: {
            title: claimed.watch.input.title,
            summary: truncateSummary(sourceError.userMessage),
            sourceUrl: watchSourceUrl(claimed.watch.input.rule),
            details: { reason: sourceError.code },
          },
        };
        commitError({
          claimed,
          now,
          connector: postConnector,
          nextStatus: 'blocked',
          statusReason: sourceError.code,
          baseline: claimed.state.baseline,
          etag: claimed.state.etag,
          nextCheckAt: null,
          lastSuccessAt: claimed.state.lastSuccessAt,
          failureCount: claimed.state.failureCount,
          degradedNotified: claimed.state.degradedNotified,
          cooldownSince: claimed.state.cooldownSince,
          errorCode: sourceError.code,
          event,
        });
        return;
      }

      if (sourceError.kind === 'rate_limited') {
        const retryAfterAt = sourceError.retryAfterAt ?? now + 60_000;
        const cooldownSince = claimed.state.cooldownSince ?? now;
        const shouldDegrade = !claimed.state.degradedNotified && now - cooldownSince >= RATE_LIMIT_DEGRADED_MS;
        const event: WatchCommitEvent | null = shouldDegrade
          ? {
            kind: 'degraded',
            observedAt: now,
            sourceAt: null,
            enqueuePush: false,
            delta: {
              title: claimed.watch.input.title,
              summary: '服务持续限流超过 1 小时，将继续按服务端要求冷却后重试。',
              sourceUrl: watchSourceUrl(claimed.watch.input.rule),
              details: { errorCode: sourceError.code, retryAfterAt },
            },
          }
          : null;
        commitError({
          claimed,
          now,
          connector: postConnector,
          nextStatus: 'active',
          baseline: claimed.state.baseline,
          etag: claimed.state.etag,
          nextCheckAt: retryAfterAt,
          lastSuccessAt: claimed.state.lastSuccessAt,
          failureCount: claimed.state.failureCount,
          degradedNotified: claimed.state.degradedNotified || shouldDegrade,
          cooldownSince,
          errorCode: sourceError.code,
          cooldownUntil: retryAfterAt,
          event,
        });
        return;
      }

      // Transient error: exponential backoff 1, 2, 4, 8 ... capped at 60m + small jitter.
      const nextFailureCount = claimed.state.failureCount + 1;
      const delayMs = transientBackoffMs(nextFailureCount, this.#jitter());
      const shouldDegrade = nextFailureCount >= 3 && !claimed.state.degradedNotified;
      const event: WatchCommitEvent | null = shouldDegrade
        ? {
          kind: 'degraded',
          observedAt: now,
          sourceAt: null,
          enqueuePush: false,
          delta: {
            title: claimed.watch.input.title,
            summary: truncateSummary(`连续 ${nextFailureCount} 次检查失败（${sourceError.userMessage}），Halo 会自动退避重试。`),
            sourceUrl: watchSourceUrl(claimed.watch.input.rule),
            details: { errorCode: sourceError.code, failureCount: nextFailureCount },
          },
        }
        : null;

      commitError({
        claimed,
        now,
        connector: postConnector,
        nextStatus: 'active',
        baseline: claimed.state.baseline,
        etag: claimed.state.etag,
        nextCheckAt: now + delayMs,
        lastSuccessAt: claimed.state.lastSuccessAt,
        failureCount: nextFailureCount,
        degradedNotified: claimed.state.degradedNotified || shouldDegrade,
        cooldownSince: claimed.state.cooldownSince,
        errorCode: sourceError.code,
        event,
      });
    }
  }
}
