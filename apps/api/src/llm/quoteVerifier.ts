export interface ContextChunk {
  chunkId: string;
  documentId: string;
  documentTitle: string;
  versionNo: number;
  pageStart: number;
  pageEnd: number;
  kind: 'text' | 'table';
  content: string;
}

export interface RawCitation {
  chunk_id: string;
  quote: string;
}

export interface RawGroundedReply {
  answer: string;
  abstained?: boolean;
  citations: RawCitation[];
}

export interface VerifiedCitation {
  chunkId: string;
  documentId: string;
  documentTitle: string;
  versionNo: number;
  pageStart: number;
  pageEnd: number;
  quote: string;
}

export interface VerifiedAnswerResult {
  answer: string;
  abstained: boolean;
  citations: VerifiedCitation[];
  droppedCitationCount: number;
}

export const ABSTAIN_MESSAGE = "I couldn't find this in your documents.";

/**
 * Normalizes whitespace and markdown table formatting (`|`, divider rows) so
 * verbatim quotes from prose or markdown tables match reliably without
 * permitting fabricated facts.
 */
export function normalizeForQuoteMatch(text: string): string {
  return text
    .replace(/\\([|*_`\\])/g, '$1')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\|/g, ' ')
    .replace(/(?:^|\s)-{3,}(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Checks whether a cited quote appears verbatim (after whitespace and table-pipe
 * normalization) inside the cited chunk content.
 */
export function quoteExistsInChunk(quote: string, chunkContent: string): boolean {
  const normQuote = normalizeForQuoteMatch(quote);
  if (normQuote.length < 4) return false;
  const normChunk = normalizeForQuoteMatch(chunkContent);
  return normChunk.includes(normQuote);
}

/**
 * Verifies every citation returned by the LLM against the retrieved chunks.
 * Unsupported citations are discarded; any non-abstained answer left with zero
 * valid citations is converted into the safe abstention response.
 */
export function verifyGroundedReply(
  reply: RawGroundedReply,
  chunks: ContextChunk[]
): VerifiedAnswerResult {
  const chunkMap = new Map(chunks.map((c) => [c.chunkId, c]));
  const verified: VerifiedCitation[] = [];
  const seen = new Set<string>();
  let dropped = 0;

  for (const rawCit of reply.citations ?? []) {
    if (!rawCit || typeof rawCit.chunk_id !== 'string' || typeof rawCit.quote !== 'string') {
      dropped += 1;
      continue;
    }

    const chunk = chunkMap.get(rawCit.chunk_id.trim());
    if (!chunk || !quoteExistsInChunk(rawCit.quote, chunk.content)) {
      dropped += 1;
      continue;
    }

    const cleanQuote = rawCit.quote.replace(/\s+/g, ' ').trim();
    const dedupeKey = `${chunk.chunkId}::${normalizeForQuoteMatch(cleanQuote)}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    verified.push({
      chunkId: chunk.chunkId,
      documentId: chunk.documentId,
      documentTitle: chunk.documentTitle,
      versionNo: chunk.versionNo,
      pageStart: chunk.pageStart,
      pageEnd: chunk.pageEnd,
      quote: cleanQuote,
    });
  }

  const trimmedAnswer = (reply.answer ?? '').trim();
  const modelAbstained =
    Boolean(reply.abstained) ||
    trimmedAnswer.length === 0 ||
    normalizeForQuoteMatch(trimmedAnswer).includes("couldn't find this in your documents") ||
    normalizeForQuoteMatch(trimmedAnswer).includes('could not find this in your documents');

  if (modelAbstained || verified.length === 0) {
    return {
      answer: ABSTAIN_MESSAGE,
      abstained: true,
      citations: [],
      droppedCitationCount: dropped,
    };
  }

  return {
    answer: trimmedAnswer,
    abstained: false,
    citations: verified,
    droppedCitationCount: dropped,
  };
}
