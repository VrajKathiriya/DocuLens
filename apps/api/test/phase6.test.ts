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

test('Per-user rate limiter throttles chat independently per user without blocking reads', async (t) => {
  const fakeSupabase = {
    from(table: string) {
      if (table === 'documents') {
        return {
          select() {
            return {
              order: async () => ({ data: [], error: null }),
            };
          },
        };
      }
      if (table === 'conversations') {
        return {
          select() {
            return {
              order() {
                return {
                  limit: async () => ({ data: [], error: null }),
                };
              },
            };
          },
          insert() {
            return {
              select() {
                return {
                  single: async () => ({
                    data: {
                      id: 'conv-1',
                      title: 'q',
                      created_at: '2026-12-11T00:00:00Z',
                      updated_at: '2026-12-11T00:00:00Z',
                    },
                    error: null,
                  }),
                };
              },
            };
          },
          update() {
            return { eq: async () => ({ error: null }) };
          },
        };
      }
      if (table === 'messages') {
        return {
          insert() {
            return {
              select() {
                return {
                  single: async () => ({
                    data: {
                      id: 'msg-1',
                      role: 'assistant',
                      content: "I couldn't find this in your documents.",
                      created_at: '2026-12-11T00:00:00Z',
                    },
                    error: null,
                  }),
                };
              },
            };
          },
        };
      }
      throw new Error(`Unexpected table ${table}`);
    },
    async rpc() {
      return { data: [], error: null };
    },
  } as unknown as TypedSupabaseClient;

  const verifier: AuthVerifier = {
    async verifyToken(token) {
      if (token === 'token-a') return { userId: 'user-a', email: 'a@example.com' };
      if (token === 'token-b') return { userId: 'user-b', email: 'b@example.com' };
      return null;
    },
    createUserClient() {
      return fakeSupabase;
    },
  };

  const config = parseConfig({
    NODE_ENV: 'test',
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_ANON_KEY: 'test-anon',
    RATE_LIMIT_WINDOW_MS: '60000',
    RATE_LIMIT_CHAT_MAX: '2',
    RATE_LIMIT_UPLOAD_MAX: '2',
  });

  const app = createApp({
    config,
    authVerifier: verifier,
    chatDeps: {
      retrievalDeps: { embedQuery: async () => Array(384).fill(0) },
    },
  });

  const srv = await startTestServer(app);
  t.after(srv.close);

  const sendChat = (token: string) =>
    fetch(`${srv.baseUrl}/api/chat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ question: 'test question' }),
    });

  // User A: 2 allowed, 3rd throttled with 429 + Retry-After
  assert.equal((await sendChat('token-a')).status, 200);
  assert.equal((await sendChat('token-a')).status, 200);
  const throttled = await sendChat('token-a');
  assert.equal(throttled.status, 429);
  assert.ok(Number(throttled.headers.get('retry-after')) >= 1);
  const throttledJson = (await throttled.json()) as { error: string };
  assert.match(throttledJson.error, /rate limit/i);

  // User A reads are NOT blocked by chat rate limit
  const docsRead = await fetch(`${srv.baseUrl}/api/documents`, {
    headers: { Authorization: 'Bearer token-a' },
  });
  assert.equal(docsRead.status, 200);

  // User B has a separate rate-limit bucket and succeeds
  assert.equal((await sendChat('token-b')).status, 200);
});
