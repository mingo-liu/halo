import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { createServer } from '../../apps/server/http.ts';

export async function connectFixtureGitHub(
  t: TestContext,
  server: Awaited<ReturnType<typeof createServer>>,
) {
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, options?: RequestInit) => {
    const url = input instanceof Request ? new URL(input.url) : new URL(input);
    if (url.hostname !== 'api.github.com') return originalFetch(input, options);
    if (url.pathname === '/user') return Response.json({ login: 'octocat' });
    return Response.json([{ full_name: 'octocat/fixture', description: null, private: true, html_url: 'https://github.com/octocat/fixture' }]);
  });
  const response = await server.inject({
    method: 'PUT',
    url: '/api/connectors/github/token',
    headers: { 'x-halo-request': '1' },
    payload: { token: 'github_pat_fixture' },
  });
  assert.equal(response.statusCode, 200, response.body);
}
