import type { FastifyInstance } from 'fastify';
import { readConfig } from './config.ts';
import { createServer } from './http.ts';

process.umask(0o077);
const config = readConfig(process.env);
let stopping = false;
const server = await createServer(config, {
  logger: true,
  onFatal(app) { process.exitCode = 1; shutdown(app); },
});

function shutdown(app: FastifyInstance): void {
  if (stopping) return;
  stopping = true;
  // Do not keep a drained process alive, but bound shutdown if any handle stalls.
  setTimeout(() => {
    app.log.error('Shutdown timed out after 30 seconds');
    process.exit(1);
  }, 30_000).unref();
  void app.close().catch((error: unknown) => {
    app.log.error({ type: error instanceof Error ? error.name : 'unknown' }, 'Shutdown failed');
    process.exitCode = 1;
  });
}

for (const signal of ['SIGINT', 'SIGTERM'] satisfies NodeJS.Signals[]) process.once(signal, () => shutdown(server));
try {
  await server.listen({ host: config.host, port: config.port });
} catch (error) {
  await server.close();
  throw error;
}
