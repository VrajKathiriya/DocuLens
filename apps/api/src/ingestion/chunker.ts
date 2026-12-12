import type { ExtractedBlock } from './pdfExtractor.js';

export interface DocumentChunk {
  chunkIndex: number;
  kind: 'text' | 'table';
  pageStart: number;
  pageEnd: number;
  content: string;
}

export interface ChunkOptions {
  maxChunkChars?: number;
  overlapChars?: number;
}

const DEFAULT_MAX_CHARS = 1100;
const DEFAULT_OVERLAP_CHARS = 120;

/**
 * Splits a markdown table block along row boundaries while repeating the
 * header and separator lines at the top of every chunk. Never splits a row.
 */
function chunkTableBlock(block: ExtractedBlock, maxChunkChars: number): string[] {
  const lines = block.content.split('\n').filter((l) => l.trim().length > 0);
  if (lines.length <= 2) {
    return lines.length > 0 ? [lines.join('\n')] : [];
  }

  const headerPrefix = `${lines[0]}\n${lines[1]}`;
  const dataRows = lines.slice(2);

  if (block.content.length <= maxChunkChars || dataRows.length <= 1) {
    return [block.content];
  }

  const chunks: string[] = [];
  let currentRows: string[] = [];
  let currentLen = headerPrefix.length;

  for (const row of dataRows) {
    const addedLen = 1 + row.length;
    if (currentRows.length > 0 && currentLen + addedLen > maxChunkChars) {
      chunks.push(`${headerPrefix}\n${currentRows.join('\n')}`);
      currentRows = [row];
      currentLen = headerPrefix.length + addedLen;
    } else {
      currentRows.push(row);
      currentLen += addedLen;
    }
  }

  if (currentRows.length > 0) {
    chunks.push(`${headerPrefix}\n${currentRows.join('\n')}`);
  }

  return chunks;
}

/**
 * Splits a long prose string cleanly along sentence or word boundaries
 * with bounded overlap so surrounding context is preserved.
 */
function splitLongText(text: string, maxChunkChars: number, overlapChars: number): string[] {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  if (clean.length <= maxChunkChars) return [clean];

  const parts: string[] = [];
  let start = 0;

  while (start < clean.length) {
    let end = Math.min(start + maxChunkChars, clean.length);

    if (end < clean.length) {
      // Prefer sentence boundary in the latter half of the window
      const slice = clean.slice(start, end);
      const minBreak = Math.floor(maxChunkChars * 0.45);
      const sentenceEnd = Math.max(
        slice.lastIndexOf('. '),
        slice.lastIndexOf('! '),
        slice.lastIndexOf('? ')
      );

      if (sentenceEnd >= minBreak) {
        end = start + sentenceEnd + 1;
      } else {
        const lastSpace = slice.lastIndexOf(' ');
        if (lastSpace >= minBreak) {
          end = start + lastSpace;
        }
      }
    }

    const segment = clean.slice(start, end).trim();
    if (segment) {
      parts.push(segment);
    }

    if (end >= clean.length) break;

    const nextStart = Math.max(start + 1, end - overlapChars);
    // Align overlap start to a word boundary when possible
    const spaceAfter = clean.indexOf(' ', nextStart);
    start = spaceAfter > nextStart && spaceAfter < end ? spaceAfter + 1 : nextStart;
  }

  return parts;
}

/**
 * Converts ordered page text & table blocks into structure-aware chunks ready
 * for embedding and hybrid pgvector + FTS indexing.
 */
export function chunkExtractedBlocks(
  blocks: ExtractedBlock[],
  options: ChunkOptions = {}
): DocumentChunk[] {
  const maxChunkChars = options.maxChunkChars ?? DEFAULT_MAX_CHARS;
  const overlapChars = Math.min(
    options.overlapChars ?? DEFAULT_OVERLAP_CHARS,
    Math.floor(maxChunkChars / 3)
  );

  const chunks: DocumentChunk[] = [];
  let textBuffer = '';
  let textPageStart = 0;
  let textPageEnd = 0;

  const pushChunk = (
    kind: 'text' | 'table',
    pageStart: number,
    pageEnd: number,
    content: string
  ) => {
    const trimmed = content.trim();
    if (!trimmed) return;
    chunks.push({
      chunkIndex: chunks.length,
      kind,
      pageStart,
      pageEnd,
      content: trimmed,
    });
  };

  const flushTextBuffer = () => {
    if (!textBuffer.trim()) {
      textBuffer = '';
      textPageStart = 0;
      textPageEnd = 0;
      return;
    }

    const segments = splitLongText(textBuffer, maxChunkChars, overlapChars);
    for (const seg of segments) {
      pushChunk('text', textPageStart, textPageEnd, seg);
    }

    textBuffer = '';
    textPageStart = 0;
    textPageEnd = 0;
  };

  for (const block of blocks) {
    if (block.kind === 'table') {
      flushTextBuffer();
      const tableChunks = chunkTableBlock(block, maxChunkChars);
      for (const tc of tableChunks) {
        pushChunk('table', block.pageNumber, block.pageNumber, tc);
      }
      continue;
    }

    const content = block.content.trim();
    if (!content) continue;

    if (!textBuffer) {
      textBuffer = content;
      textPageStart = block.pageNumber;
      textPageEnd = block.pageNumber;
      continue;
    }

    const combinedLen = textBuffer.length + 2 + content.length;
    if (combinedLen <= maxChunkChars) {
      textBuffer = `${textBuffer}\n\n${content}`;
      textPageEnd = Math.max(textPageEnd, block.pageNumber);
    } else if (textBuffer.trim().length <= 200) {
      // Keep short headings/lead-ins attached to the following long text block
      // rather than emitting tiny heading-only chunks.
      textBuffer = `${textBuffer}\n\n${content}`;
      textPageEnd = Math.max(textPageEnd, block.pageNumber);
      flushTextBuffer();
    } else {
      flushTextBuffer();
      textBuffer = content;
      textPageStart = block.pageNumber;
      textPageEnd = block.pageNumber;
    }
  }

  flushTextBuffer();
  return chunks;
}
