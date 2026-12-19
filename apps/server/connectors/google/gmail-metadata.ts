// Preserve Gmail search order even when later metadata requests finish first.
export async function mapGmailMetadata<T, R>(
  messages: readonly T[], signal: AbortSignal, read: (message: T, signal: AbortSignal) => Promise<R>,
): Promise<R[]> {
  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal]);
  const results: R[] = [];
  const queue = messages.entries();
  async function worker() {
    for (const [index, message] of queue) {
      combined.throwIfAborted();
      try { results[index] = await read(message, combined); }
      catch (error) { controller.abort(error); throw error; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, messages.length) }, worker));
  return results;
}
