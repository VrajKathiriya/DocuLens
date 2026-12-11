import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFDocument } from 'pdf-lib';
import { extractPdfLayout, PdfExtractionError } from '../ingestion/pdfExtractor.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PDF_DIR = path.resolve(__dirname, '../../../../fixtures/pdfs');

async function main(): Promise<void> {
  const files = (await fs.readdir(PDF_DIR)).filter((f) => f.endsWith('.pdf')).sort();
  if (files.length === 0) {
    throw new Error(`No demo PDFs found in ${PDF_DIR}`);
  }

  for (const file of files) {
    const bytes = await fs.readFile(path.join(PDF_DIR, file));
    const t0 = performance.now();
    const result = await extractPdfLayout(bytes, { maxPages: 300, timeoutMs: 30_000 });
    const elapsedMs = performance.now() - t0;

    console.log(`\n==================== ${file} ====================`);
    console.log(
      `pages=${result.pageCount}, blocks=${result.blocks.length}, tables=${result.blocks.filter((b) => b.kind === 'table').length}, chars=${result.totalCharacters}, elapsed=${elapsedMs.toFixed(1)}ms`
    );

    for (const block of result.blocks) {
      console.log(`\n[p.${block.pageNumber} | ${block.kind.toUpperCase()}]`);
      console.log(block.content);
    }
  }

  // Also verify blank/scanned PDF detection
  const blankDoc = await PDFDocument.create();
  blankDoc.addPage([612, 792]);
  const blankBytes = await blankDoc.save();
  try {
    await extractPdfLayout(blankBytes);
    throw new Error('Expected SCANNED_PDF error for blank PDF');
  } catch (err) {
    if (err instanceof PdfExtractionError && err.code === 'SCANNED_PDF') {
      console.log('\n[check] Blank/scanned PDF detection: PASS (SCANNED_PDF)');
    } else {
      throw err;
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
