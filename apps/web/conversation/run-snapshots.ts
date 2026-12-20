import { isTerminal, runView } from '../../../packages/contracts/index.ts';
import type { RunView } from '../../../packages/contracts/index.ts';
import { api, errorMessage } from '../shared/api.ts';

export type RunConnection = 'connected' | 'reconnecting' | 'connecting';

export function subscribeRunSnapshots(id: string, {
  terminal, minimumRevision, setView, setConnection, setError,
}: {
  terminal: boolean;
  minimumRevision: () => number;
  setView: (view: RunView) => void;
  setConnection: (connection: RunConnection) => void;
  setError: (error: string) => void;
}) {
  const abort = new AbortController();
  let events: EventSource | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let newestRevision = 0;
  let newestAttempt = 0;
  function accept(data: RunView): boolean {
    if (data.run.id !== id || (terminal && !isTerminal(data.run.status))) return false;
    if (data.run.revision < Math.max(minimumRevision(), newestRevision) || (data.run.attemptId ?? 0) < newestAttempt) return false;
    newestRevision = data.run.revision;
    newestAttempt = data.run.attemptId ?? 0;
    setView(data);
    return true;
  }
  function connect() {
    if (abort.signal.aborted) return;
    const source = new EventSource(`/api/runs/${id}/events`);
    events = source;
    source.addEventListener('snapshot', (event: MessageEvent<string>) => {
      if (events !== source || abort.signal.aborted) return;
      try {
        const data = runView.parse(JSON.parse(event.data));
        if (!accept(data)) return;
        setError('');
        setConnection('connected');
        if (isTerminal(data.run.status)) {
          events = undefined;
          source.close();
        }
      } catch { setError('暂时无法读取任务进度。'); }
    });
    source.addEventListener('error', () => {
      if (events !== source || abort.signal.aborted) return;
      setConnection('reconnecting');
      // CONNECTING retries automatically. CLOSED needs a fresh status check.
      if (source.readyState === EventSource.CLOSED) {
        events = undefined;
        retry = setTimeout(load, 3200);
      }
    });
  }
  async function load() {
    try {
      const data = await api(`/runs/${id}`, runView, { signal: abort.signal });
      if (abort.signal.aborted) return;
      if (accept(data) && isTerminal(data.run.status)) {
        setConnection('connected');
        setError('');
        return;
      }
    } catch (cause) {
      if (!abort.signal.aborted) setError(errorMessage(cause));
    }
    if (!terminal) connect();
  }
  void load();
  return () => { abort.abort(); clearTimeout(retry); events?.close(); };
}
