import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { TextItem } from 'pdfjs-dist/types/src/display/api.js';

export interface ExtractedBlock {
  kind: 'text' | 'table';
  pageNumber: number;
  content: string;
  headers?: string[];
  rows?: string[][];
}

export interface ExtractedPdfResult {
  pageCount: number;
  blocks: ExtractedBlock[];
  totalCharacters: number;
}

export class PdfExtractionError extends Error {
  readonly code:
    | 'INVALID_PDF'
    | 'ENCRYPTED_PDF'
    | 'PAGE_LIMIT_EXCEEDED'
    | 'SCANNED_PDF'
    | 'EXTRACTION_TIMEOUT';

  constructor(
    code:
      | 'INVALID_PDF'
      | 'ENCRYPTED_PDF'
      | 'PAGE_LIMIT_EXCEEDED'
      | 'SCANNED_PDF'
      | 'EXTRACTION_TIMEOUT',
    message: string
  ) {
    super(message);
    this.name = 'PdfExtractionError';
    this.code = code;
  }
}

interface PositionedSpan {
  text: string;
  isSpace: boolean;
  hadLeadingSpace: boolean;
  hadTrailingSpace: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface CellSegment {
  text: string;
  xStart: number;
  xEnd: number;
}

interface VisualRow {
  y: number;
  height: number;
  spans: PositionedSpan[];
  segments: CellSegment[];
  plainText: string;
}

interface ColumnBucket {
  xMin: number;
  xMax: number;
}

function isTextItem(item: unknown): item is TextItem {
  return typeof item === 'object' && item !== null && 'str' in item && 'transform' in item;
}

function median(values: number[], fallback: number): number {
  if (values.length === 0) return fallback;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/**
 * Splits a single visual row's horizontally-ordered spans into cell segments
 * whenever a horizontal gap exceeds the column-gap threshold.
 */
function buildRowSegments(spans: PositionedSpan[], rowHeight: number): {
  segments: CellSegment[];
  plainText: string;
} {
  const sorted = [...spans].sort((a, b) => a.x - b.x);
  const gapThreshold = Math.max(8.5, rowHeight * 0.95);
  const segments: CellSegment[] = [];

  let pendingSpace = false;

  for (const span of sorted) {
    if (span.isSpace) {
      pendingSpace = true;
      continue;
    }
    const cleaned = span.text.replace(/\s+/g, ' ').trim();
    if (!cleaned) {
      pendingSpace = true;
      continue;
    }

    const spanEnd = span.x + Math.max(span.width, cleaned.length * rowHeight * 0.42);
    const last = segments[segments.length - 1];

    if (!last) {
      pendingSpace = false;
      segments.push({
        text: cleaned,
        xStart: span.x,
        xEnd: spanEnd,
        prevEndedSpace: span.hadTrailingSpace,
      } as CellSegment & { prevEndedSpace?: boolean });
      continue;
    }

    const lastWithMeta = last as CellSegment & { prevEndedSpace?: boolean };
    const gap = span.x - last.xEnd;
    if (gap <= gapThreshold) {
      const punctuationJoin =
        /^[,.;:!?)\]\-]/.test(cleaned) || /[(\[\-\/]$/.test(last.text);
      const needsSpace =
        pendingSpace ||
        lastWithMeta.prevEndedSpace ||
        span.hadLeadingSpace ||
        (!punctuationJoin && gap > 0.15);
      last.text = needsSpace ? `${last.text} ${cleaned}` : `${last.text}${cleaned}`;
      last.xEnd = Math.max(last.xEnd, spanEnd);
      lastWithMeta.prevEndedSpace = span.hadTrailingSpace;
    } else {
      segments.push({
        text: cleaned,
        xStart: span.x,
        xEnd: spanEnd,
        prevEndedSpace: span.hadTrailingSpace,
      } as CellSegment & { prevEndedSpace?: boolean });
    }
    pendingSpace = false;
  }

  // Collapse a standalone leading bullet marker ('-', '*', '•') into the text segment
  // so bullet lists are treated as prose rather than fake 2-column tables.
  if (segments.length >= 2 && /^[-•*▪‣–]$/.test(segments[0].text)) {
    segments[1] = {
      text: `${segments[0].text} ${segments[1].text}`,
      xStart: segments[0].xStart,
      xEnd: segments[1].xEnd,
    };
    segments.shift();
  }

  return {
    segments,
    plainText: segments.map((s) => s.text).join(' ').replace(/\s+/g, ' ').trim(),
  };
}

/**
 * Groups raw pdfjs TextItems on a page into sorted top-to-bottom visual rows.
 */
function groupSpansIntoRows(items: unknown[], pageHeight: number): VisualRow[] {
  const spans: PositionedSpan[] = [];
  const heights: number[] = [];

  for (const raw of items) {
    if (!isTextItem(raw)) continue;
    const text = raw.str;
    if (!text) continue;

    const x = raw.transform[4] ?? 0;
    const y = raw.transform[5] ?? 0;
    const h = Math.abs(raw.transform[3] ?? raw.height ?? 10) || 10;
    const w = Math.max(0, raw.width ?? 0);
    const isSpace = text.trim().length === 0;

    spans.push({
      text,
      isSpace,
      hadLeadingSpace: /^\s/.test(text),
      hadTrailingSpace: /\s$/.test(text),
      x,
      y,
      width: w,
      height: h,
    });
    if (!isSpace) {
      heights.push(h);
    }
  }

  if (spans.length === 0) return [];

  const medianH = median(heights, 10);
  const yTol = Math.max(2.5, medianH * 0.45);

  spans.sort((a, b) => b.y - a.y || a.x - b.x);

  const rowGroups: Array<{ y: number; spans: PositionedSpan[] }> = [];
  for (const span of spans) {
    const current = rowGroups[rowGroups.length - 1];
    if (current && Math.abs(current.y - span.y) <= yTol) {
      current.spans.push(span);
    } else {
      rowGroups.push({ y: span.y, spans: [span] });
    }
  }

  const rows: VisualRow[] = [];
  for (const group of rowGroups) {
    const rowH = median(
      group.spans.map((s) => s.height),
      medianH
    );
    const { segments, plainText } = buildRowSegments(group.spans, rowH);
    if (!plainText) continue;

    // Skip isolated page-number footers near bottom of page
    const isFooter =
      group.y < Math.min(44, pageHeight * 0.07) &&
      /^page\s+\d+(\s+of\s+\d+)?$/i.test(plainText);
    if (isFooter) continue;

    rows.push({
      y: group.y,
      height: rowH,
      spans: group.spans,
      segments,
      plainText,
    });
  }

  return rows;
}

/**
 * Checks whether two horizontal segments overlap or lie within a small alignment tolerance.
 */
function overlapsBucket(seg: CellSegment, bucket: ColumnBucket, pad = 6): boolean {
  return seg.xStart <= bucket.xMax + pad && seg.xEnd >= bucket.xMin - pad;
}

function escapeMarkdownCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
}

/**
 * Reconstructs a contiguous group of multi-column VisualRows into aligned
 * Markdown table headers and data rows (preserving sparse/right-aligned cells).
 */
function buildMarkdownTable(tableRows: VisualRow[]): {
  headers: string[];
  rows: string[][];
  markdown: string;
} {
  // Prefer the row with the maximum column count (usually header) to seed column buckets
  let seedRow = tableRows[0];
  for (const row of tableRows) {
    if (row.segments.length > seedRow.segments.length) {
      seedRow = row;
    }
  }

  const buckets: ColumnBucket[] = seedRow.segments.map((seg) => ({
    xMin: seg.xStart,
    xMax: seg.xEnd,
  }));

  // Expand bucket bounds across all rows in the table block
  for (const row of tableRows) {
    for (const seg of row.segments) {
      let bestIdx = -1;
      let bestOverlapOrDist = Number.POSITIVE_INFINITY;

      for (let i = 0; i < buckets.length; i++) {
        const b = buckets[i];
        if (overlapsBucket(seg, b, 6)) {
          const bMid = (b.xMin + b.xMax) / 2;
          const sMid = (seg.xStart + seg.xEnd) / 2;
          const dist = Math.abs(bMid - sMid);
          if (dist < bestOverlapOrDist) {
            bestOverlapOrDist = dist;
            bestIdx = i;
          }
        }
      }

      if (bestIdx >= 0) {
        buckets[bestIdx].xMin = Math.min(buckets[bestIdx].xMin, seg.xStart);
        buckets[bestIdx].xMax = Math.max(buckets[bestIdx].xMax, seg.xEnd);
      } else {
        buckets.push({ xMin: seg.xStart, xMax: seg.xEnd });
        buckets.sort((a, b) => a.xMin - b.xMin);
      }
    }
  }

  // Merge accidentally overlapping adjacent buckets
  buckets.sort((a, b) => a.xMin - b.xMin);
  const mergedBuckets: ColumnBucket[] = [];
  for (const b of buckets) {
    const prev = mergedBuckets[mergedBuckets.length - 1];
    if (prev && b.xMin <= prev.xMax + 2) {
      prev.xMax = Math.max(prev.xMax, b.xMax);
    } else {
      mergedBuckets.push({ ...b });
    }
  }

  // Merge adjacent buckets that never co-occur in any row when left-aligned headers
  // sit beside right-aligned numeric columns (producing extra phantom columns).
  const assignRowToBuckets = (row: VisualRow, cols: ColumnBucket[]): string[] => {
    const cells = Array.from({ length: cols.length }, () => '');
    for (const seg of row.segments) {
      let targetIdx = 0;
      let bestScore = Number.POSITIVE_INFINITY;

      for (let i = 0; i < cols.length; i++) {
        const b = cols[i];
        const overlap = Math.min(seg.xEnd, b.xMax) - Math.max(seg.xStart, b.xMin);
        const dist = Math.abs((seg.xStart + seg.xEnd) / 2 - (b.xMin + b.xMax) / 2);
        const score = overlap > 0 ? -overlap : dist;
        if (score < bestScore) {
          bestScore = score;
          targetIdx = i;
        }
      }

      const cleaned = escapeMarkdownCell(seg.text);
      cells[targetIdx] = cells[targetIdx] ? `${cells[targetIdx]} ${cleaned}` : cleaned;
    }
    return cells;
  };

  const maxSegsInAnyRow = Math.max(...tableRows.map((r) => r.segments.length));
  while (mergedBuckets.length > maxSegsInAnyRow) {
    const provisionalGrid = tableRows.map((row) => assignRowToBuckets(row, mergedBuckets));
    let mergedIndex = -1;
    let smallestGap = Number.POSITIVE_INFINITY;

    for (let c = 0; c < mergedBuckets.length - 1; c++) {
      const coOccurs = provisionalGrid.some((r) => r[c] !== '' && r[c + 1] !== '');
      if (!coOccurs) {
        const gap = mergedBuckets[c + 1].xMin - mergedBuckets[c].xMax;
        if (gap < smallestGap) {
          smallestGap = gap;
          mergedIndex = c;
        }
      }
    }

    if (mergedIndex < 0) break;
    mergedBuckets[mergedIndex] = {
      xMin: Math.min(mergedBuckets[mergedIndex].xMin, mergedBuckets[mergedIndex + 1].xMin),
      xMax: Math.max(mergedBuckets[mergedIndex].xMax, mergedBuckets[mergedIndex + 1].xMax),
    };
    mergedBuckets.splice(mergedIndex + 1, 1);
  }

  const grid: string[][] = tableRows.map((row) => assignRowToBuckets(row, mergedBuckets));

  const headers = grid[0];
  const rows = grid.slice(1);
  const separator = headers.map(() => '---');
  const lines = [
    `| ${headers.join(' | ')} |`,
    `| ${separator.join(' | ')} |`,
    ...rows.map((r) => `| ${r.join(' | ')} |`),
  ];

  return {
    headers,
    rows,
    markdown: lines.join('\n'),
  };
}

/**
 * Converts a page's visual rows into ordered text paragraphs and markdown tables.
 */
function reconstructPageBlocks(rows: VisualRow[], pageNumber: number): ExtractedBlock[] {
  const blocks: ExtractedBlock[] = [];
  let i = 0;

  while (i < rows.length) {
    // Detect a run of consecutive multi-column rows (table candidate)
    if (rows[i].segments.length >= 2) {
      let j = i + 1;
      while (j < rows.length) {
        const gapY = rows[j - 1].y - rows[j].y;
        const maxRowGap = Math.max(rows[j - 1].height, rows[j].height) * 3.0;
        if (gapY > maxRowGap) break;
        if (rows[j].segments.length >= 2) {
          j += 1;
        } else {
          break;
        }
      }

      if (j - i >= 2) {
        const tableRows = rows.slice(i, j);
        const { headers, rows: bodyRows, markdown } = buildMarkdownTable(tableRows);
        // Require at least 2 real columns to avoid wrapping wrapped prose or single-column lists as tables
        if (headers.length >= 2) {
          blocks.push({
            kind: 'table',
            pageNumber,
            content: markdown,
            headers,
            rows: bodyRows,
          });
          i = j;
          continue;
        }
      }
    }

    // Group contiguous non-table lines into paragraph blocks based on vertical spacing
    const textLines: string[] = [rows[i].plainText];
    let j = i + 1;
    while (j < rows.length) {
      // Stop before a real multi-row, multi-column table
      if (
        rows[j].segments.length >= 2 &&
        j + 1 < rows.length &&
        rows[j + 1].segments.length >= 2
      ) {
        const probe = buildMarkdownTable(rows.slice(j, j + 2));
        if (probe.headers.length >= 2) {
          break;
        }
      }

      const gapY = rows[j - 1].y - rows[j].y;
      const paraBreakThreshold = Math.max(rows[j - 1].height, rows[j].height) * 1.75;
      if (gapY > paraBreakThreshold) {
        break;
      }

      textLines.push(rows[j].plainText);
      j += 1;
    }

    blocks.push({
      kind: 'text',
      pageNumber,
      content: textLines.join(' ').replace(/\s+/g, ' ').trim(),
    });
    i = j;
  }

  return blocks;
}

/**
 * Extracts layout-aware text and markdown table blocks from a PDF buffer.
 */
export async function extractPdfLayout(
  pdfBytes: Uint8Array,
  options: { maxPages?: number; timeoutMs?: number } = {}
): Promise<ExtractedPdfResult> {
  const maxPages = options.maxPages ?? 300;
  const timeoutMs = options.timeoutMs ?? 60_000;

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
        throw new PdfExtractionError('EXTRACTION_TIMEOUT', 'PDF extraction timed out.');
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

    if (doc.numPages > maxPages) {
      throw new PdfExtractionError(
        'PAGE_LIMIT_EXCEEDED',
        `PDF has ${doc.numPages} pages, exceeding the ${maxPages}-page limit.`
      );
    }

    const blocks: ExtractedBlock[] = [];
    let totalCharacters = 0;

    for (let pageNo = 1; pageNo <= doc.numPages; pageNo++) {
      if (timedOut) {
        throw new PdfExtractionError('EXTRACTION_TIMEOUT', 'PDF extraction timed out.');
      }

      const page = await doc.getPage(pageNo);
      const viewport = page.getViewport({ scale: 1 });
      const textContent = await page.getTextContent();
      const rows = groupSpansIntoRows(textContent.items, viewport.height);
      const pageBlocks = reconstructPageBlocks(rows, pageNo);

      for (const block of pageBlocks) {
        totalCharacters += block.content.replace(/\s+/g, '').length;
        blocks.push(block);
      }
    }

    if (totalCharacters < 20) {
      throw new PdfExtractionError(
        'SCANNED_PDF',
        'No selectable text layer was found in this PDF. Scanned/image-only PDFs require OCR, which is not supported in v1.'
      );
    }

    return {
      pageCount: doc.numPages,
      blocks,
      totalCharacters,
    };
  } finally {
    clearTimeout(timer);
    if (doc) {
      await doc.destroy().catch(() => undefined);
    }
  }
}
