export type VisibilityTarget = {
  readonly visibilityState: DocumentVisibilityState;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
};

export type PollingOptions = {
  intervalMs: number;
  immediate?: boolean;
  poll: () => Promise<void>;
  target?: VisibilityTarget;
};

/**
 * Runs a periodic background poll only while the page is visible, skips ticks
 * when a previous background poll is still in flight, and triggers an immediate
 * poll when the page returns to the visible state.
 */
export function startVisibilityPolling({ intervalMs, poll, target = document, immediate = true }: PollingOptions): () => void {
  let timer: ReturnType<typeof setInterval> | undefined;
  let inFlight = false;
  let stopped = false;

  const stopTimer = () => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  const trigger = () => {
    if (stopped || inFlight || target.visibilityState === 'hidden') return;
    inFlight = true;
    let task: Promise<void>;
    try {
      task = poll();
    } catch {
      inFlight = false;
      return;
    }
    void task.catch(() => {}).finally(() => {
      inFlight = false;
    });
  };

  const startTimer = (pollNow: boolean) => {
    stopTimer();
    if (stopped || target.visibilityState === 'hidden') return;
    if (pollNow) trigger();
    timer = setInterval(() => {
      if (target.visibilityState === 'hidden') {
        stopTimer();
        return;
      }
      trigger();
    }, intervalMs);
  };

  const onVisibilityChange = () => {
    if (target.visibilityState === 'hidden') {
      stopTimer();
    } else {
      startTimer(true);
    }
  };

  startTimer(immediate);
  target.addEventListener('visibilitychange', onVisibilityChange);
  return () => {
    stopped = true;
    stopTimer();
    target.removeEventListener('visibilitychange', onVisibilityChange);
  };
}
