import type { FastifyInstance } from 'fastify';
import { readConfig } from './config.ts';
import { createServer } from './http.ts';

process.umask(0o077);
const config = readConfig(process.env);
const server = await createServer(config, {
  logger: true,
  onFatal(app) { process.exitCode = 1; shutdown(app); },
});

function shutdown(app: FastifyInstance): void {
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
