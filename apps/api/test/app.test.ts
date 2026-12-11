import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { parseConfig } from '../src/config/env.js';
import type { TypedSupabaseClient } from '../src/lib/supabase.js';
import type { AuthVerifier } from '../src/middleware/auth.js';

function startTestServer(app: ReturnType<typeof createApp>): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Failed to bind test server');
      }
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}`,
        close: () =>
          new Promise<void>((res, rej) =>
            server.close((err) => (err ? rej(err) : res()))
          ),
      });
    });
  });
}

function createFakeSupabaseClient(docCount: number): TypedSupabaseClient {
  return {
    from(table: string) {
      assert.equal(table, 'documents');
      return {
        select(_columns: string, _opts?: unknown) {
          return Promise.resolve({ count: docCount, error: null });
        },
      };
    },
  } as unknown as TypedSupabaseClient;
}

const baseTestConfig = parseConfig({
  NODE_ENV: 'test',
  FRONTEND_ORIGIN: 'https://doculens.example.com',
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_ANON_KEY: 'test-anon-key',
});

test('GET /health returns 200 with service status', async (t) => {
  const app = createApp({ config: baseTestConfig });
  const srv = await startTestServer(app);
  t.after(srv.close);

  const res = await fetch(`${srv.baseUrl}/health`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.ok, true);
  assert.equal(body.service, 'doculens-api');
  assert.equal(body.db, 'skipped');
});

test('CORS allows configured frontend origin and rejects unknown origins', async (t) => {
  const app = createApp({ config: baseTestConfig });
  const srv = await startTestServer(app);
  t.after(srv.close);

  const allowedRes = await fetch(`${srv.baseUrl}/health`, {
    headers: { Origin: 'https://doculens.example.com' },
  });
  assert.equal(allowedRes.status, 200);
  assert.equal(
    allowedRes.headers.get('access-control-allow-origin'),
    'https://doculens.example.com'
  );

  const blockedRes = await fetch(`${srv.baseUrl}/health`, {
    headers: { Origin: 'https://evil.example.net' },
  });
  assert.equal(blockedRes.status, 403);
});

test('GET /api/me rejects missing or invalid bearer tokens with 401', async (t) => {
  const verifier: AuthVerifier = {
    async verifyToken() {
      return null;
    },
    createUserClient() {
      return createFakeSupabaseClient(0);
    },
  };

  const app = createApp({ config: baseTestConfig, authVerifier: verifier });
  const srv = await startTestServer(app);
  t.after(srv.close);

  const noHeader = await fetch(`${srv.baseUrl}/api/me`);
  assert.equal(noHeader.status, 401);

  const badToken = await fetch(`${srv.baseUrl}/api/me`, {
    headers: { Authorization: 'Bearer invalid-token' },
  });
  assert.equal(badToken.status, 401);
});

test('GET /api/me returns verified user identity and RLS-scoped document count', async (t) => {
  const verifier: AuthVerifier = {
    async verifyToken(token: string) {
      if (token !== 'valid-user-a-jwt') return null;
      return { userId: 'user-a-uuid', email: 'alice@example.com' };
    },
    createUserClient(token: string) {
      assert.equal(token, 'valid-user-a-jwt');
      return createFakeSupabaseClient(3);
    },
  };

  const app = createApp({ config: baseTestConfig, authVerifier: verifier });
  const srv = await startTestServer(app);
  t.after(srv.close);

  const res = await fetch(`${srv.baseUrl}/api/me`, {
    headers: { Authorization: 'Bearer valid-user-a-jwt' },
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    user: { id: string; email: string | null };
    documentCount: number;
  };
  assert.deepEqual(body, {
    user: { id: 'user-a-uuid', email: 'alice@example.com' },
    documentCount: 3,
  });
});
