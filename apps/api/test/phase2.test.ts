import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PDFDocument } from 'pdf-lib';
import { parseConfig } from '../src/config/env.js';
import { extractPdfLayout, PdfExtractionError } from '../src/ingestion/pdfExtractor.js';
import { generateGroundedAnswer, parseGroundedJson } from '../src/llm/provider.js';
import {
  ABSTAIN_MESSAGE,
  verifyGroundedReply,
  type ContextChunk,
} from '../src/llm/quoteVerifier.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FIXTURES_PDF_DIR = path.resolve(__dirname, '../../../fixtures/pdfs');

test('extractPdfLayout extracts multi-page tables and right-aligned columns cleanly', async () => {
  const slaBytes = await fs.readFile(path.join(FIXTURES_PDF_DIR, '01_acme_cloud_sla_pricing.pdf'));
  const sla = await extractPdfLayout(slaBytes);
  assert.equal(sla.pageCount, 2);
  const slaTables = sla.blocks.filter((b) => b.kind === 'table');
  assert.equal(slaTables.length, 3);
  assert.match(slaTables[0].content, /\| SLA-CR-99\.95 \| 99\.90% to < 99\.95% \| 10% of fee \|/);
  assert.match(slaTables[2].content, /\| AUD-LOG \| Immutable Audit Stream \|/);

  const finBytes = await fs.readFile(path.join(FIXTURES_PDF_DIR, '02_q4_financial_ledger_report.pdf'));
  const fin = await extractPdfLayout(finBytes);
  assert.equal(fin.pageCount, 2);
  const finTables = fin.blocks.filter((b) => b.kind === 'table');
  assert.equal(finTables[0].headers?.length, 7);
  assert.match(finTables[0].content, /\| APAC \| SMB \| 0\.45 \| 0\.44 \| 0\.39 \| 0\.41 \| -2\.4% \|/);
});

test('extractPdfLayout detects blank/scanned PDFs without text layer', async () => {
  const blank = await PDFDocument.create();
  blank.addPage([612, 792]);
  const bytes = await blank.save();

  await assert.rejects(
    () => extractPdfLayout(bytes),
    (err: unknown) => err instanceof PdfExtractionError && err.code === 'SCANNED_PDF'
  );
});

test('verifyGroundedReply keeps valid table/text citations and drops hallucinated quotes', () => {
  const chunks: ContextChunk[] = [
    {
      chunkId: 'c-1',
      documentId: 'doc-1',
      documentTitle: 'handbook.pdf',
      versionNo: 1,
      pageStart: 1,
      pageEnd: 1,
      kind: 'table',
      content: '| P0 | Cross-tenant leak or active breach | 15 minutes | CISO & VP Eng |',
    },
  ];

  const verified = verifyGroundedReply(
    {
      answer: 'P0 response SLA is 15 minutes.',
      abstained: false,
      citations: [
        { chunk_id: 'c-1', quote: 'P0 | Cross-tenant leak or active breach | 15 minutes' },
        { chunk_id: 'c-1', quote: 'This quote does not exist anywhere in the chunk' },
      ],
    },
    chunks
  );

  assert.equal(verified.abstained, false);
  assert.equal(verified.citations.length, 1);
  assert.equal(verified.droppedCitationCount, 1);

  // If all citations fail verification, answer must become abstention
  const downgraded = verifyGroundedReply(
    {
      answer: 'Fabricated answer.',
      abstained: false,
      citations: [{ chunk_id: 'c-1', quote: 'Nonexistent sentence' }],
    },
    chunks
  );
  assert.equal(downgraded.abstained, true);
  assert.equal(downgraded.answer, ABSTAIN_MESSAGE);
  assert.equal(downgraded.citations.length, 0);
});

test('parseGroundedJson parses fenced JSON cleanly', () => {
  const parsed = parseGroundedJson(
    '```json\n{"answer":"30 days","abstained":false,"citations":[{"chunk_id":"c1","quote":"30 days notice"}]}\n```'
  );
  assert.equal(parsed.answer, '30 days');
  assert.equal(parsed.citations.length, 1);
});

test('generateGroundedAnswer falls back to Cloudflare when Groq returns 429', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;

  globalThis.fetch = (async (input: string | URL) => {
    calls += 1;
    const url = String(input);
    if (url.includes('api.groq.com')) {
      return new Response('rate limited', { status: 429 });
    }
    return new Response(
      JSON.stringify({
        success: true,
        result: {
          response: {
            answer: '15 minutes',
            abstained: false,
            citations: [{ chunk_id: 'c-1', quote: '15 minutes' }],
          },
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const config = parseConfig({
      NODE_ENV: 'test',
      GROQ_API_KEY: 'test-groq',
      CLOUDFLARE_ACCOUNT_ID: 'test-acct',
      CLOUDFLARE_API_TOKEN: 'test-cf',
    });

    const result = await generateGroundedAnswer(
      'What is the P0 SLA?',
      [
        {
          chunkId: 'c-1',
          documentId: 'd-1',
          documentTitle: 'sec.pdf',
          versionNo: 1,
          pageStart: 1,
          pageEnd: 1,
          kind: 'table',
          content: '| P0 | 15 minutes |',
        },
      ],
      config
    );

    assert.equal(calls, 2);
    assert.equal(result.provider, 'cloudflare');
    assert.equal(result.fallbackUsed, true);
    assert.equal(result.reply.answer, '15 minutes');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
