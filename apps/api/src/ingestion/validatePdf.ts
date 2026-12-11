import crypto from 'node:crypto';
import path from 'node:path';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { PdfExtractionError } from './pdfExtractor.js';

const PDF_MAGIC = Buffer.from('%PDF-', 'ascii');

/**
 * Verifies PDF file signature by content (not extension or MIME header)
 * within the first 1024 bytes per PDF specification allowance.
 */
export function hasPdfMagicBytes(buffer: Uint8Array): boolean {
  if (buffer.byteLength < PDF_MAGIC.length) {
    return false;
  }
  const head = Buffer.from(buffer.subarray(0, Math.min(1024, buffer.byteLength)));
  return head.indexOf(PDF_MAGIC) !== -1;
}

/**
 * Computes lowercase hex SHA-256 hash of a file buffer.
 */
export function computeSha256(buffer: Uint8Array): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * Sanitizes an uploaded PDF filename into a safe display title.
 */
export function sanitizeDocumentTitle(rawName: string): string {
  const base = path.basename(rawName || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!base) {
    return 'Untitled.pdf';
  }
  return base.slice(0, 180);
}

/**
 * Quickly validates PDF structure, encryption status, and page count before
 * queueing background ingestion.
 */
export async function inspectPdfMetadata(
  pdfBytes: Uint8Array,
  options: { maxPages: number; timeoutMs?: number }
): Promise<{ pageCount: number }> {
  if (!hasPdfMagicBytes(pdfBytes)) {
    throw new PdfExtractionError(
      'INVALID_PDF',
      'File content does not start with a valid %PDF- signature.'
    );
  }

  const timeoutMs = options.timeoutMs ?? 15_000;
  let timedOut = false;
  let doc: pdfjsLib.PDFDocumentProxy | null = null;

  const timer = setTimeout(() => {
    timedOut = true;
    void doc?.destroy();
  }, timeoutMs);

  try {
    const loadingTask = pdfjsLib.getDocument({
      data: new Uint8Array(pdfBytes),
      verbosity: 0,
      useSystemFonts: false,
      isEvalSupported: false,
    });

    try {
      doc = await loadingTask.promise;
    } catch (err) {
      if (timedOut) {
        throw new PdfExtractionError('EXTRACTION_TIMEOUT', 'PDF validation timed out.');
      }
      const message = err instanceof Error ? err.message : String(err);
      if (/password/i.test(message)) {
        throw new PdfExtractionError(
          'ENCRYPTED_PDF',
          'Encrypted or password-protected PDFs are not supported.'
        );
      }
      throw new PdfExtractionError('INVALID_PDF', 'File is corrupt or not a valid PDF.');
    }

    if (doc.numPages <= 0) {
      throw new PdfExtractionError('INVALID_PDF', 'PDF contains zero pages.');
    }

    if (doc.numPages > options.maxPages) {
      throw new PdfExtractionError(
        'PAGE_LIMIT_EXCEEDED',
        `PDF has ${doc.numPages} pages, exceeding the ${options.maxPages}-page limit.`
      );
    }

    return { pageCount: doc.numPages };
  } finally {
    clearTimeout(timer);
    if (doc) {
      await doc.destroy().catch(() => undefined);
    }
  }
}
