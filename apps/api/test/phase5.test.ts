import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { createApp } from '../src/app.js';
import { parseConfig } from '../src/config/env.js';
import { IngestionQueue, runIngestionJob } from '../src/ingestion/queue.js';
import { computeSha256 } from '../src/ingestion/validatePdf.js';
import type { TypedSupabaseClient } from '../src/lib/supabase.js';
import type { AuthVerifier } from '../src/middleware/auth.js';

async function makeSimplePdf(text: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  page.drawText(text, { x: 48, y: 720, size: 12, font });
  return doc.save();
}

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

const baseTestConfig = parseConfig({
  NODE_ENV: 'test',
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_ANON_KEY: 'test-anon',
});

test('POST /api/documents skips identical re-upload and blocks replace while processing', async (t) => {
  const pdfBytes = await makeSimplePdf('Identical policy text v1');
  const fileHash = computeSha256(pdfBytes);
  const docId = '11111111-1111-4111-8111-111111111111';
  const verId = '22222222-2222-4222-8222-222222222222';
  let currentStatus: 'active' | 'processing' = 'active';

  const fakeSupabase = {
    from(table: string) {
      if (table === 'documents') {
        return {
          select() {
            return {
              eq(col: string, val: string) {
                if (col === 'id') {
                  return {
                    maybeSingle: async () => ({
                      data:
                        val === docId
                          ? {
                              id: docId,
                              title: 'policy.pdf',
                              current_version_id: verId,
                              created_at: '2026-12-11T00:00:00Z',
                              updated_at: '2026-12-11T00:00:00Z',
                            }
                          : null,
                      error: null,
                    }),
                  };
                }
                // .eq('title', title)
                return Promise.resolve({
                  data: [{ id: docId, current_version_id: verId }],
                  error: null,
                });
              },
            };
          },
        };
      }
      if (table === 'document_versions') {
        return {
          select() {
            return {
              eq(col: string) {
                if (col === 'id') {
                  return {
                    maybeSingle: async () => ({
                      data: { file_hash: fileHash },
                      error: null,
                    }),
                  };
                }
                return Promise.resolve({
                  data: [
                    {
                      id: verId,
                      document_id: docId,
                      version_no: 1,
                      file_hash: fileHash,
                      file_size_bytes: pdfBytes.length,
                      status: currentStatus,
                      page_count: 1,
                      error: null,
                      created_at: '2026-12-11T00:00:00Z',
                    },
                  ],
                  error: null,
                });
              },
            };
          },
        };
      }
      throw new Error(`Unexpected table ${table}`);
    },
  } as unknown as TypedSupabaseClient;

  const verifier: AuthVerifier = {
    async verifyToken() {
      return { userId: 'user-a', email: 'a@example.com' };
    },
    createUserClient() {
      return fakeSupabase;
    },
  };

  const app = createApp({ config: baseTestConfig, authVerifier: verifier });
  const srv = await startTestServer(app);
  t.after(srv.close);

  // 1. Default create with identical title + active hash -> 200 skipped
  const f1 = new FormData();
  f1.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), 'policy.pdf');
  const r1 = await fetch(`${srv.baseUrl}/api/documents`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ok' },
    body: f1,
  });
  assert.equal(r1.status, 200);
  const j1 = (await r1.json()) as { skipped: boolean; reason: string };
  assert.equal(j1.skipped, true);
  assert.equal(j1.reason, 'identical_reupload');

  // 2. Replace with identical active hash -> 200 skipped
  const f2 = new FormData();
  f2.append('mode', 'replace');
  f2.append('replaceDocumentId', docId);
  f2.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), 'policy.pdf');
  const r2 = await fetch(`${srv.baseUrl}/api/documents`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ok' },
    body: f2,
  });
  assert.equal(r2.status, 200);
  const j2 = (await r2.json()) as { skipped: boolean };
  assert.equal(j2.skipped, true);

  // 3. Replace while processing -> 409 Conflict
  currentStatus = 'processing';
  const otherPdf = await makeSimplePdf('Different policy v2');
  const f3 = new FormData();
  f3.append('mode', 'replace');
  f3.append('replaceDocumentId', docId);
  f3.append('file', new Blob([otherPdf], { type: 'application/pdf' }), 'policy.pdf');
  const r3 = await fetch(`${srv.baseUrl}/api/documents`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ok' },
    body: f3,
  });
  assert.equal(r3.status, 409);
});

test('DELETE /api/documents/:id removes storage files, paired turns, and document record', async (t) => {
  const docId = '33333333-3333-4333-8333-333333333333';
  const convId = '44444444-4444-4444-8444-444444444444';
  const userId = '55555555-5555-4555-8555-555555555555';

  const deletedMessages: string[] = [];
  const removedStoragePaths: string[] = [];
  let deletedDocId: string | null = null;

  const fakeSupabase = {
    storage: {
      from() {
        return {
          async remove(paths: string[]) {
            removedStoragePaths.push(...paths);
            return { data: [], error: null };
          },
        };
      },
    },
    from(table: string) {
      if (table === 'documents') {
        return {
          select() {
            return {
              eq(_col: string, val: string) {
                return {
                  maybeSingle: async () => ({
                    data: val === docId ? { id: docId } : null,
                    error: null,
                  }),
                };
              },
            };
          },
          delete() {
            return {
              eq: async (_col: string, val: string) => {
                deletedDocId = val;
                return { error: null };
              },
            };
          },
        };
      }
      if (table === 'document_versions') {
        return {
          select() {
            return {
              eq: async () => ({
                data: [
                  { storage_path: `${userId}/${docId}/v1.pdf` },
                  { storage_path: `${userId}/${docId}/v2.pdf` },
                ],
                error: null,
              }),
            };
          },
        };
      }
      if (table === 'message_citations') {
        return {
          select() {
            return {
              eq: async () => ({
                data: [{ message_id: 'm-a1' }],
                error: null,
              }),
            };
          },
        };
      }
      if (table === 'messages') {
        return {
          select(cols: string) {
            if (cols === 'id, conversation_id') {
              return {
                in: async () => ({
                  data: [{ id: 'm-a1', conversation_id: convId }],
                  error: null,
                }),
              };
            }
            if (cols === 'id, role') {
              return {
                eq() {
                  return {
                    order() {
                      return {
                        order: async () => ({
                          data: [
                            { id: 'm-u1', role: 'user' },
                            { id: 'm-a1', role: 'assistant' },
                            { id: 'm-u2', role: 'user' },
                            { id: 'm-a2', role: 'assistant' },
                          ],
                          error: null,
                        }),
                      };
                    },
                  };
                },
              };
            }
            // remaining messages count check
            return {
              eq: async () => ({ count: 2, error: null }),
            };
          },
          delete() {
            return {
              in: async (_col: string, ids: string[]) => {
                deletedMessages.push(...ids);
                return { error: null };
              },
            };
          },
        };
      }
      throw new Error(`Unexpected table ${table}`);
    },
  } as unknown as TypedSupabaseClient;

  const verifier: AuthVerifier = {
    async verifyToken() {
      return { userId, email: 'user@example.com' };
    },
    createUserClient() {
      return fakeSupabase;
    },
  };

  const app = createApp({
    config: baseTestConfig,
    authVerifier: verifier,
    ingestionQueue: new IngestionQueue(baseTestConfig),
  });
  const srv = await startTestServer(app);
  t.after(srv.close);

  // Unowned/missing doc -> 404
  const notFound = await fetch(
    `${srv.baseUrl}/api/documents/99999999-9999-4999-8999-999999999999`,
    { method: 'DELETE', headers: { Authorization: 'Bearer ok' } }
  );
  assert.equal(notFound.status, 404);

  // Owned doc -> deletes both storage versions, paired turns m-u1 & m-a1 (preserving m-u2 & m-a2), and doc
  const res = await fetch(`${srv.baseUrl}/api/documents/${docId}`, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer ok' },
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    deleted: boolean;
    deletedFilesCount: number;
    deletedMessagesCount: number;
  };
  assert.equal(body.deleted, true);
  assert.equal(body.deletedFilesCount, 2);
  assert.equal(body.deletedMessagesCount, 2);
  assert.deepEqual(deletedMessages.sort(), ['m-a1', 'm-u1']);
  assert.equal(removedStoragePaths.length, 2);
  assert.equal(deletedDocId, docId);
});

test('runIngestionJob marks failed replacement version without touching active version', async () => {
  const userId = 'user-1';
  const docId = 'doc-1';
  const v2Id = 'ver-2';
  let markedStatus: string | null = null;
  let markedError: string | null = null;
  let rpcCalled = false;

  const blank = await PDFDocument.create();
  blank.addPage([612, 792]);
  const blankBytes = await blank.save();

  const fakeAdmin = {
    storage: {
      from() {
        return {
          async download() {
            return { data: new Blob([blankBytes]), error: null };
          },
          async remove() {
            return { data: [], error: null };
          },
        };
      },
    },
    async rpc() {
      rpcCalled = true;
      return { data: [], error: null };
    },
    from(table: string) {
      if (table === 'document_versions') {
        return {
          select(cols: string) {
            return {
              eq() {
                return {
                  eq() {
                    if (cols === 'id, status') {
                      return {
                        eq() {
                          return {
                            maybeSingle: async () => ({
                              data: { id: v2Id, status: 'processing' },
                              error: null,
                            }),
                          };
                        },
                      };
                    }
                    return {
                      maybeSingle: async () => ({
                        data: { id: v2Id },
                        error: null,
                      }),
                    };
                  },
                };
              },
            };
          },
          update(patch: { status: string; error: string }) {
            markedStatus = patch.status;
            markedError = patch.error;
            return {
              eq() {
                return { eq: async () => ({ error: null }) };
              },
            };
          },
        };
      }
      if (table === 'chunks') {
        return {
          delete() {
            return {
              eq() {
                return { eq: async () => ({ error: null }) };
              },
            };
          },
        };
      }
      throw new Error(`Unexpected table ${table}`);
    },
  } as unknown as TypedSupabaseClient;

  await runIngestionJob(
    {
      userId,
      documentId: docId,
      versionId: v2Id,
      storagePath: `${userId}/${docId}/${v2Id}.pdf`,
    },
    baseTestConfig,
    { createAdminClient: () => fakeAdmin }
  );

  assert.equal(rpcCalled, false);
  assert.equal(markedStatus, 'failed');
  assert.match(markedError ?? '', /scanned|text layer/i);
});
