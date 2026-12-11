import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { env as transformersEnv, pipeline, type FeatureExtractionPipeline } from '@huggingface/transformers';
import type { AppConfig } from '../config/env.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Stored inside apps/api/.cache/transformers so Render build slugs preserve it when rootDir=apps/api
const DEFAULT_CACHE_DIR = path.resolve(__dirname, '../../.cache/transformers');

export type EmbeddingDtype = 'q8' | 'fp32' | 'fp16' | 'q4';

export interface EmbeddingBatchResult {
  embeddings: number[][];
  provider: 'local' | 'cloudflare';
  model: string;
}

export interface LocalEmbeddingOptions {
  model?: string;
  dtype?: EmbeddingDtype;
  cacheDir?: string;
  pooling?: 'cls' | 'mean';
}

let cachedExtractorKey: string | null = null;
let cachedExtractorPromise: Promise<FeatureExtractionPipeline> | null = null;

/**
 * Normalizes a vector to unit L2 length so pgvector cosine distance works consistently.
 */
export function l2Normalize(vec: number[]): number[] {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    sumSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(sumSq);
  if (norm === 0) return vec.slice();
  return vec.map((v) => v / norm);
}

/**
 * Computes cosine similarity between two equal-length vectors.
 */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) {
    throw new Error(`Vector dimension mismatch: ${a.length} vs ${b.length}`);
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

async function getLocalExtractor(
  model: string,
  dtype: EmbeddingDtype,
  cacheDir: string
): Promise<FeatureExtractionPipeline> {
  const key = `${model}::${dtype}::${cacheDir}`;
  if (cachedExtractorPromise && cachedExtractorKey === key) {
    return cachedExtractorPromise;
  }

  transformersEnv.cacheDir = cacheDir;
  transformersEnv.allowLocalModels = true;

  cachedExtractorKey = key;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  cachedExtractorPromise = (pipeline as any)('feature-extraction', model, {
    dtype,
  }) as Promise<FeatureExtractionPipeline>;

  try {
    return await cachedExtractorPromise;
  } catch (err) {
    cachedExtractorPromise = null;
    cachedExtractorKey = null;
    throw err;
  }
}

/**
 * Generates normalized 384-d embeddings locally using Transformers.js.
 * Processes small batches to bound peak RAM on memory-constrained hosts.
 */
export async function embedWithLocalTransformers(
  texts: string[],
  options: LocalEmbeddingOptions = {}
): Promise<number[][]> {
  if (texts.length === 0) return [];

  const model = options.model ?? 'Xenova/bge-small-en-v1.5';
  const dtype = options.dtype ?? 'q8';
  const cacheDir = options.cacheDir ?? process.env.TRANSFORMERS_CACHE ?? DEFAULT_CACHE_DIR;
  // Verified empirically against Cloudflare @cf/baai/bge-small-en-v1.5 (mean=0.9904 vs cls=0.9495)
  const pooling = options.pooling ?? 'mean';

  const extractor = await getLocalExtractor(model, dtype, cacheDir);
  const results: number[][] = [];
  const batchSize = 8;

  for (let i = 0; i < texts.length; i += batchSize) {
    const batch = texts.slice(i, i + batchSize);
    const output = await extractor(batch, { pooling, normalize: true });
    const rows = output.tolist() as number[][];
    for (const row of rows) {
      results.push(l2Normalize(row));
    }
  }

  return results;
}

/**
 * Generates normalized 384-d embeddings via Cloudflare Workers AI (@cf/baai/bge-small-en-v1.5).
 */
export async function embedWithCloudflare(
  texts: string[],
  config: Pick<AppConfig, 'cloudflareAccountId' | 'cloudflareApiToken' | 'cloudflareEmbeddingModel'>
): Promise<number[][]> {
  if (texts.length === 0) return [];
  if (!config.cloudflareAccountId || !config.cloudflareApiToken) {
    throw new Error('Cloudflare account ID and API token are required for Cloudflare embeddings.');
  }

  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${config.cloudflareAccountId}/ai/run/${config.cloudflareEmbeddingModel}`;
  const results: number[][] = [];
  const batchSize = 25;

  for (let i = 0; i < texts.length; i += batchSize) {
    const batch = texts.slice(i, i + batchSize);
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.cloudflareApiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: batch }),
    });

    const payload = (await response.json()) as {
      success?: boolean;
      result?: { data?: number[][] };
      errors?: Array<{ message?: string }>;
    };

    if (!response.ok || !payload.success || !payload.result?.data) {
      const msg = payload.errors?.[0]?.message || `HTTP ${response.status}`;
      throw new Error(`Cloudflare embedding error: ${msg}`);
    }

    for (const vec of payload.result.data) {
      results.push(l2Normalize(vec));
    }
  }

  return results;
}

/**
 * Embeds texts using configured primary provider with automatic fallback when available.
 */
export async function generateEmbeddings(
  texts: string[],
  config: AppConfig,
  options: { dtype?: EmbeddingDtype } = {}
): Promise<EmbeddingBatchResult> {
  if (texts.length === 0) {
    return {
      embeddings: [],
      provider: config.embeddingProvider,
      model:
        config.embeddingProvider === 'cloudflare'
          ? config.cloudflareEmbeddingModel
          : config.embeddingModel,
    };
  }

  if (config.embeddingProvider === 'cloudflare') {
    const embeddings = await embedWithCloudflare(texts, config);
    return {
      embeddings,
      provider: 'cloudflare',
      model: config.cloudflareEmbeddingModel,
    };
  }

  try {
    const embeddings = await embedWithLocalTransformers(texts, {
      model: config.embeddingModel,
      dtype: options.dtype ?? 'q8',
    });
    return {
      embeddings,
      provider: 'local',
      model: config.embeddingModel,
    };
  } catch (localErr) {
    if (config.cloudflareAccountId && config.cloudflareApiToken) {
      const embeddings = await embedWithCloudflare(texts, config);
      return {
        embeddings,
        provider: 'cloudflare',
        model: config.cloudflareEmbeddingModel,
      };
    }
    throw localErr;
  }
}
