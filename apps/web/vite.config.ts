import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  server: {
    host: '127.0.0.1',
    proxy: { '/api': 'http://127.0.0.1:8788', '/health': 'http://127.0.0.1:8788' },
  },
  build: { outDir: '../../dist/web', emptyOutDir: true },
});
