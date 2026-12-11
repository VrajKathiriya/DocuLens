import type { AppConfig } from '../config/env.js';
import { generateEmbeddings } from '../embeddings/provider.js';
import type { TypedSupabaseClient } from '../lib/supabase.js';
import type { ContextChunk } from '../llm/quoteVerifier.js';

export interface HybridMatchRow {
  chunk_id: string;
  document_id: string;
  version_id: string;
  document_title: string;
  version_no: number;
  page_start: number;
  page_end: number;
  chunk_index: number;
  kind: 'text' | 'table';
  content: string;
  vector_similarity: number;
  fts_rank: number;
  rrf_score: number;
}

export interface RetrievalResult {
  chunks: ContextChunk[];
  maxVectorSimilarity: number;
  maxFtsRank: number;
  abstainedBeforeLlm: boolean;
}

export interface RetrievalDeps {
  embedQuery?: (query: string) => Promise<number[]>;
}

/**
 * Runs hybrid retrieval (top-20 pgvector + top-20 Postgres FTS fused via RRF)
 * via the caller's RLS-scoped Supabase client and applies the pre-LLM raw
 * relevance abstention gate.
 */
export async function retrieveRelevantChunks(
  params: {
    userSupabase: TypedSupabaseClient;
    searchQuery: string;
    documentId?: string;
    config: AppConfig;
  },
  deps: RetrievalDeps = {}
): Promise<RetrievalResult> {
  const { userSupabase, searchQuery, documentId, config } = params;

  const queryVec = deps.embedQuery
    ? await deps.embedQuery(searchQuery)
    : (await generateEmbeddings([searchQuery], config, { dtype: 'q8' })).embeddings[0];

  if (!queryVec || queryVec.length !== 384) {
    throw new Error('Failed to embed query into a 384-dimensional vector.');
  }

  const { data, error } = await userSupabase.rpc('match_chunks_hybrid', {
    p_query_embedding: `[${queryVec.join(',')}]`,
    p_query_text: searchQuery,
    p_document_id: documentId ?? null,
    p_vec_limit: 20,
    p_fts_limit: 20,
    p_rrf_k: 60,
    p_final_limit: config.retrieval.topK,
  });

  if (error) {
    throw new Error(`Hybrid retrieval failed: ${error.message}`);
  }

  const rows = (data ?? []) as HybridMatchRow[];
  const chunks: ContextChunk[] = rows.map((r) => ({
    chunkId: r.chunk_id,
    documentId: r.document_id,
    documentTitle: r.document_title,
    versionNo: r.version_no,
    pageStart: r.page_start,
    pageEnd: r.page_end,
    kind: r.kind,
    content: r.content,
  }));

  const maxVectorSimilarity = rows.reduce(
    (max, r) => Math.max(max, Number(r.vector_similarity) || 0),
    0
  );
  const maxFtsRank = rows.reduce(
    (max, r) => Math.max(max, Number(r.fts_rank) || 0),
    0
  );

  // Gate abstention on raw semantic similarity + FTS signal (not pure RRF rank)
  const abstainedBeforeLlm =
    rows.length === 0 ||
    (maxVectorSimilarity < config.retrieval.minVectorSimilarity &&
      maxFtsRank < config.retrieval.minFtsRank);

  return {
    chunks,
    maxVectorSimilarity,
    maxFtsRank,
    abstainedBeforeLlm,
  };
}
