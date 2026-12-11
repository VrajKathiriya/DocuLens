import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PDFDocument } from 'pdf-lib';
import { createApp } from '../src/app.js';
import { parseConfig } from '../src/config/env.js';
import { chunkExtractedBlocks } from '../src/ingestion/chunker.js';
import { extractPdfLayout, PdfExtractionError, type ExtractedBlock } from '../src/ingestion/pdfExtractor.js';
import {
  hasPdfMagicBytes,
  inspectPdfMetadata,
  sanitizeDocumentTitle,
} from '../src/ingestion/validatePdf.js';
import type { TypedSupabaseClient } from '../src/lib/supabase.js';
import type { AuthVerifier } from '../src/middleware/auth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FIXTURES_PDF_DIR = path.resolve(__dirname, '../../../fixtures/pdfs');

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

test('hasPdfMagicBytes and sanitizeDocumentTitle guard against non-PDF payloads and unsafe filenames', () => {
  assert.equal(hasPdfMagicBytes(Buffer.from('%PDF-1.7\n...')), true);
  assert.equal(hasPdfMagicBytes(Buffer.from('   %PDF-1.4\n...')), true);
  assert.equal(hasPdfMagicBytes(Buffer.from('<html>not a pdf</html>')), false);
  assert.equal(hasPdfMagicBytes(Buffer.from('MZ\x90\x00')), false);

  assert.equal(sanitizeDocumentTitle('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeDocumentTitle('  My   Policy\x00.pdf  '), 'My Policy.pdf');
  assert.equal(sanitizeDocumentTitle(''), 'Untitled.pdf');
});

test('inspectPdfMetadata rejects corrupt PDFs and PDFs exceeding page limit', async () => {
  await assert.rejects(
    () => inspectPdfMetadata(Buffer.from('%PDF-1.7\ncorrupt garbage'), { maxPages: 10 }),
    (err: unknown) => err instanceof PdfExtractionError && err.code === 'INVALID_PDF'
  );

  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  doc.addPage([612, 792]);
  doc.addPage([612, 792]);
  const threePagePdf = await doc.save();

  const ok = await inspectPdfMetadata(threePagePdf, { maxPages: 3 });
  assert.equal(ok.pageCount, 3);

  await assert.rejects(
    () => inspectPdfMetadata(threePagePdf, { maxPages: 2 }),
    (err: unknown) => err instanceof PdfExtractionError && err.code === 'PAGE_LIMIT_EXCEEDED'
  );
});

test('chunkExtractedBlocks splits oversized tables along row boundaries and repeats headers', () => {
  const header = '| SKU | Description | Price |';
  const sep = '| --- | --- | --- |';
  const rows = Array.from(
    { length: 12 },
    (_, i) => `| SKU-${i + 1} | Enterprise Compute Node Tier ${i + 1} | $${(i + 1) * 100}.00 |`
  );
  const tableBlock: ExtractedBlock = {
    kind: 'table',
    pageNumber: 2,
    content: [header, sep, ...rows].join('\n'),
  };

  const chunks = chunkExtractedBlocks([tableBlock], { maxChunkChars: 240 });
  assert.ok(chunks.length >= 3, 'Expected table to be split into multiple chunks');

  let recoveredRowCount = 0;
  for (const chunk of chunks) {
    assert.equal(chunk.kind, 'table');
    assert.equal(chunk.pageStart, 2);
    assert.equal(chunk.pageEnd, 2);
    const lines = chunk.content.split('\n');
    assert.equal(lines[0], header);
    assert.equal(lines[1], sep);
    for (const rowLine of lines.slice(2)) {
      assert.match(rowLine, /^\| SKU-\d+ \| .* \| \$\d+\.00 \|$/);
      recoveredRowCount += 1;
    }
  }
  assert.equal(recoveredRowCount, 12);
});

test('chunkExtractedBlocks chunks all 3 demo PDFs cleanly with valid table headers', async () => {
  const files = [
    '01_acme_cloud_sla_pricing.pdf',
    '02_q4_financial_ledger_report.pdf',
    '03_employee_security_handbook.pdf',
  ];

  for (const file of files) {
    const bytes = await fs.readFile(path.join(FIXTURES_PDF_DIR, file));
    const extracted = await extractPdfLayout(bytes);
    const chunks = chunkExtractedBlocks(extracted.blocks, {
      maxChunkChars: 600,
      overlapChars: 80,
    });
    assert.ok(chunks.length > 0);
    const tableChunks = chunks.filter((c) => c.kind === 'table');
    assert.ok(tableChunks.length > 0);
    for (const tc of tableChunks) {
      const lines = tc.content.split('\n');
      assert.ok(lines.length >= 3);
      assert.match(lines[0], /^\| .* \|$/);
      assert.match(lines[1], /^\| --- \|/);
    }
  }
});

test('POST /api/documents rejects spoofed non-PDF files and oversized files before storage', async (t) => {
  const verifier: AuthVerifier = {
    async verifyToken() {
      return { userId: 'user-1', email: 'u@example.com' };
    },
    createUserClient() {
      return {} as TypedSupabaseClient;
    },
  };

  const smallConfig = parseConfig({
    NODE_ENV: 'test',
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_ANON_KEY: 'test-anon',
    MAX_FILE_SIZE_MB: '1',
  });

  const app = createApp({ config: smallConfig, authVerifier: verifier });
  const srv = await startTestServer(app);
  t.after(srv.close);

  // 1. Unauthenticated upload rejected
  const formUnauth = new FormData();
  formUnauth.append(
    'file',
    new Blob(['%PDF-1.4\n'], { type: 'application/pdf' }),
    'test.pdf'
  );
  const unauthRes = await fetch(`${srv.baseUrl}/api/documents`, {
    method: 'POST',
    body: formUnauth,
  });
  assert.equal(unauthRes.status, 401);

  // 2. Spoofed HTML file disguised as .pdf rejected by magic bytes check
  const formFake = new FormData();
  formFake.append(
    'file',
    new Blob(['<html><script>alert(1)</script></html>'], { type: 'application/pdf' }),
    'spoofed.pdf'
  );
  const fakeRes = await fetch(`${srv.baseUrl}/api/documents`, {
    method: 'POST',
    headers: { Authorization: 'Bearer valid' },
    body: formFake,
  });
  assert.equal(fakeRes.status, 400);
  const fakeJson = (await fakeRes.json()) as { code?: string };
  assert.equal(fakeJson.code, 'INVALID_PDF');

  // 3. Oversized >1 MB upload rejected with 413
  const bigBuffer = new Uint8Array(1024 * 1024 + 512);
  bigBuffer.set(Buffer.from('%PDF-1.4\n'));
  const formBig = new FormData();
  formBig.append(
    'file',
    new Blob([bigBuffer], { type: 'application/pdf' }),
    'huge.pdf'
  );
  const bigRes = await fetch(`${srv.baseUrl}/api/documents`, {
    method: 'POST',
    headers: { Authorization: 'Bearer valid' },
    body: formBig,
  });
  assert.equal(bigRes.status, 413);
});
