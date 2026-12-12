import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { retrieveRelevantChunks } from '../src/chat/retrieval.js';
import { rewriteFollowupQuestion } from '../src/chat/rewriteQuestion.js';
import { parseConfig } from '../src/config/env.js';
import type { TypedSupabaseClient } from '../src/lib/supabase.js';
import { LlmProviderError } from '../src/llm/provider.js';
import { verifyGroundedReply } from '../src/llm/quoteVerifier.js';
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

const testConfig = parseConfig({
  NODE_ENV: 'test',
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_ANON_KEY: 'test-anon',
  RETRIEVAL_MIN_VECTOR_SIM: '0.55',
  RETRIEVAL_MIN_FTS_RANK: '0.03',
  RETRIEVAL_TOP_K: '5',
});

test('rewriteFollowupQuestion skips LLM when no history exists and falls back gracefully on errors', async () => {
  let calls = 0;
  const fakeComplete = async () => {
    calls += 1;
    return {
      text: 'What is the claim window for clause SLA-CR-99.95?',
      parsedObject: null,
      provider: 'groq' as const,
      model: 'test',
      usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
      fallbackUsed: false,
    };
  };

  // No history -> zero LLM calls
  const noHist = await rewriteFollowupQuestion('What is SLA-CR-99.95?', [], testConfig, fakeComplete);
  assert.equal(calls, 0);
  assert.equal(noHist.rewritten, false);
  assert.equal(noHist.searchQuery, 'What is SLA-CR-99.95?');

  // With history -> rewritten standalone question
  const withHist = await rewriteFollowupQuestion(
    'What is its claim window?',
    [
      { role: 'user', content: 'Explain SLA-CR-99.95' },
      { role: 'assistant', content: 'It offers a 10% service credit.' },
    ],
    testConfig,
    fakeComplete
  );
  assert.equal(calls, 1);
  assert.equal(withHist.rewritten, true);
  assert.equal(withHist.searchQuery, 'What is the claim window for clause SLA-CR-99.95?');

  // Provider error -> graceful fallback to original question
  const failingComplete = async () => {
    throw new LlmProviderError('rate limited', { retryable: true, status: 429 });
  };
  const fallback = await rewriteFollowupQuestion(
    'What about claim window?',
    [{ role: 'user', content: 'SLA-CR-99.95' }],
    testConfig,
    failingComplete
  );
  assert.equal(fallback.rewritten, false);
  assert.equal(fallback.searchQuery, 'What about claim window?');
});

test('retrieveRelevantChunks gates abstention on raw vector similarity and FTS rank', async () => {
  const zeroVec = Array(384).fill(0);
  const makeClient = (rows: Array<Record<string, unknown>>) =>
    ({
      async rpc(fnName: string, params: Record<string, unknown>) {
        assert.equal(fnName, 'match_chunks_hybrid');
        assert.equal(params.p_final_limit, 5);
        return { data: rows, error: null };
      },
    }) as unknown as TypedSupabaseClient;

  // Low vector sim AND low FTS -> abstain before LLM
  const weak = await retrieveRelevantChunks(
    {
      userSupabase: makeClient([
        {
          chunk_id: 'c1',
          document_id: 'd1',
          version_id: 'v1',
          document_title: 'doc.pdf',
          version_no: 1,
          page_start: 1,
          page_end: 1,
          chunk_index: 0,
          kind: 'text',
          content: 'unrelated text',
          vector_similarity: 0.42,
          fts_rank: 0.0,
          rrf_score: 0.0164,
        },
      ]),
      searchQuery: 'dental insurance',
      config: testConfig,
    },
    { embedQuery: async () => zeroVec }
  );
  assert.equal(weak.abstainedBeforeLlm, true);

  // Borderline vector sim BUT strong exact FTS match -> pass through to LLM
  const strongFts = await retrieveRelevantChunks(
    {
      userSupabase: makeClient([
        {
          chunk_id: 'c2',
          document_id: 'd1',
          version_id: 'v1',
          document_title: 'doc.pdf',
          version_no: 1,
          page_start: 1,
          page_end: 1,
          chunk_index: 0,
          kind: 'text',
          content: 'Clause FIN-402 details GPU overrun',
          vector_similarity: 0.48,
          fts_rank: 0.08,
          rrf_score: 0.032,
        },
      ]),
      searchQuery: 'FIN-402',
      config: testConfig,
    },
    { embedQuery: async () => zeroVec }
  );
  assert.equal(strongFts.abstainedBeforeLlm, false);
});

test('POST /api/chat validates input, enforces auth, and returns friendly 503 if AI providers fail', async (t) => {
  const fakeSupabase = {
    async rpc() {
      return {
        data: [
          {
            chunk_id: 'chunk-1',
            document_id: 'doc-1',
            version_id: 'ver-1',
            document_title: 'policy.pdf',
            version_no: 1,
            page_start: 1,
            page_end: 1,
            chunk_index: 0,
            kind: 'text',
            content: 'Notice period is 30 days.',
            vector_similarity: 0.82,
            fts_rank: 0.1,
            rrf_score: 0.032,
          },
        ],
        error: null,
      };
    },
  } as unknown as TypedSupabaseClient;

  const verifier: AuthVerifier = {
    async verifyToken(token) {
      return token === 'valid' ? { userId: 'u1', email: 'u1@example.com' } : null;
    },
    createUserClient() {
      return fakeSupabase;
    },
  };

  const app = createApp({
    config: testConfig,
    authVerifier: verifier,
    chatDeps: {
      retrievalDeps: { embedQuery: async () => Array(384).fill(0) },
      generateAnswer: async () => {
        throw new LlmProviderError('Rate limited', { retryable: true, status: 429 });
      },
    },
  });

  const srv = await startTestServer(app);
  t.after(srv.close);

  const unauth = await fetch(`${srv.baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question: 'hi' }),
  });
  assert.equal(unauth.status, 401);

  const emptyQ = await fetch(`${srv.baseUrl}/api/chat`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer valid',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ question: '   ' }),
  });
  assert.equal(emptyQ.status, 400);

  const rateLimited = await fetch(`${srv.baseUrl}/api/chat`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer valid',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ question: 'What is the notice period?' }),
  });
  assert.equal(rateLimited.status, 503);
  const errJson = (await rateLimited.json()) as { error: string };
  assert.match(errJson.error, /rate-limited|try again/i);
});

test('verifyGroundedReply matches quotes across markdown-escaped pipes', () => {
  const verified = verifyGroundedReply(
    {
      answer: 'JavaScript, TypeScript, C, C++, HTML, CSS',
      abstained: false,
      citations: [
        {
          chunk_id: 'c-1',
          quote: 'Languages: JavaScript | TypeScript | C |C++ | HTML | CSS',
        },
      ],
    },
    [
      {
        chunkId: 'c-1',
        documentId: 'doc-1',
        documentTitle: 'resume.pdf',
        versionNo: 1,
        pageStart: 1,
        pageEnd: 1,
        kind: 'text',
        content: 'SKILLS - Languages: JavaScript \\| TypeScript \\| C \\|C++ \\| HTML \\| CSS',
      },
    ]
  );

  assert.equal(verified.abstained, false);
  assert.equal(verified.citations.length, 1);
});

test('verifyGroundedReply verifies ellipsis-joined verbatim spans in order and rejects fabricated spans', () => {
  const chunks = [
    {
      chunkId: 'c-1',
      documentId: 'doc-1',
      documentTitle: 'resume.pdf',
      versionNo: 1,
      pageStart: 1,
      pageEnd: 1,
      kind: 'text' as const,
      content:
        'Delivered features for Biziverse serving 45,000+ customers. Optimized frontend modules improving CRM page load speed from 10.9s to 3.6s.',
    },
  ];

  const validEllipsis = verifyGroundedReply(
    {
      answer: 'Improved load speed from 10.9s to 3.6s for 45,000+ customers.',
      abstained: false,
      citations: [
        {
          chunk_id: 'c-1',
          quote: 'serving 45,000+ customers... improving CRM page load speed from 10.9s to 3.6s',
        },
      ],
    },
    chunks
  );
  assert.equal(validEllipsis.abstained, false);
  assert.equal(validEllipsis.citations.length, 1);

  const fabricatedEllipsis = verifyGroundedReply(
    {
      answer: 'Fake claim',
      abstained: false,
      citations: [
        {
          chunk_id: 'c-1',
          quote: 'serving 45,000+ customers... invented metric 99.9%',
        },
      ],
    },
    chunks
  );
  assert.equal(fabricatedEllipsis.abstained, true);
  assert.equal(fabricatedEllipsis.citations.length, 0);
});
