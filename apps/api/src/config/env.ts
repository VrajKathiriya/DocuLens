import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Load environment variables from apps/api/.env and fallback to workspace root .env.
 * Existing process.env values take precedence.
 */
export function loadDotenvFiles(): void {
  const apiEnvPath = path.resolve(__dirname, '../../.env');
  const rootEnvPath = path.resolve(__dirname, '../../../../.env');
  dotenv.config({ path: apiEnvPath, quiet: true });
  dotenv.config({ path: rootEnvPath, quiet: true });
}

const positiveInt = (fallback: number) =>
  z.preprocess(
    (v) => (v === undefined || v === '' ? fallback : Number(v)),
    z.number().int().positive()
  );

const unitFloat = (fallback: number) =>
  z.preprocess(
    (v) => (v === undefined || v === '' ? fallback : Number(v)),
    z.number().min(0).max(1)
  );

const envSchema = z.object({
  PORT: positiveInt(4000),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  FRONTEND_ORIGIN: z.string().optional().default(''),
  SUPABASE_URL: z.string().optional().default(''),
  SUPABASE_ANON_KEY: z.string().optional().default(''),
  SUPABASE_SERVICE_ROLE_KEY: z.string().optional().default(''),
  GROQ_API_KEY: z.string().optional().default(''),
  GROQ_MODEL: z.string().optional().default('openai/gpt-oss-120b'),
  CLOUDFLARE_ACCOUNT_ID: z.string().optional().default(''),
  CLOUDFLARE_API_TOKEN: z.string().optional().default(''),
  CLOUDFLARE_LLM_MODEL: z.string().optional().default('@cf/meta/llama-3.1-8b-instruct'),
  EMBEDDING_PROVIDER: z.enum(['local', 'cloudflare']).default('local'),
  EMBEDDING_MODEL: z.string().optional().default('Xenova/bge-small-en-v1.5'),
  CLOUDFLARE_EMBEDDING_MODEL: z.string().optional().default('@cf/baai/bge-small-en-v1.5'),
  MAX_FILE_SIZE_MB: positiveInt(20),
  MAX_PDF_PAGES: positiveInt(300),
  MAX_DOCS_PER_USER: positiveInt(20),
  MAX_CHUNKS_PER_USER: positiveInt(5000),
  EXTRACTION_TIMEOUT_MS: positiveInt(60000),
  RETRIEVAL_TOP_K: positiveInt(6),
  RETRIEVAL_MIN_VECTOR_SIM: unitFloat(0.45),
  RETRIEVAL_MIN_FTS_RANK: unitFloat(0.03),
  RATE_LIMIT_WINDOW_MS: positiveInt(60000),
  RATE_LIMIT_UPLOAD_MAX: positiveInt(10),
  RATE_LIMIT_CHAT_MAX: positiveInt(12),
});

export interface AppConfig {
  port: number;
  nodeEnv: 'development' | 'test' | 'production';
  allowedOrigins: string[];
  supabaseUrl: string;
  supabaseAnonKey: string;
  supabaseServiceRoleKey: string;
  supabaseConfigured: boolean;
  groqApiKey: string;
  groqModel: string;
  cloudflareAccountId: string;
  cloudflareApiToken: string;
  cloudflareLlmModel: string;
  embeddingProvider: 'local' | 'cloudflare';
  embeddingModel: string;
  cloudflareEmbeddingModel: string;
  limits: {
    maxFileSizeBytes: number;
    maxPdfPages: number;
    maxDocsPerUser: number;
    maxChunksPerUser: number;
    extractionTimeoutMs: number;
  };
  retrieval: {
    topK: number;
    minVectorSimilarity: number;
    minFtsRank: number;
  };
  rateLimits: {
    windowMs: number;
    uploadMax: number;
    chatMax: number;
  };
}

/**
 * Parse and validate backend configuration from process.env (or provided record).
 */
export function parseConfig(rawEnv: Record<string, string | undefined> = process.env): AppConfig {
  const parsed = envSchema.parse(rawEnv);

  const configuredOrigins = parsed.FRONTEND_ORIGIN.split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean);

  const allowedOrigins =
    configuredOrigins.length > 0
      ? configuredOrigins
      : parsed.NODE_ENV === 'production'
        ? []
        : ['http://localhost:3000'];

  const supabaseUrl = parsed.SUPABASE_URL.trim();
  const supabaseAnonKey = parsed.SUPABASE_ANON_KEY.trim();
  const supabaseServiceRoleKey = parsed.SUPABASE_SERVICE_ROLE_KEY.trim();
  const supabaseConfigured = Boolean(supabaseUrl && supabaseAnonKey);

  if (parsed.NODE_ENV === 'production' && !supabaseConfigured) {
    throw new Error('SUPABASE_URL and SUPABASE_ANON_KEY must be set in production.');
  }

  return {
    port: parsed.PORT,
    nodeEnv: parsed.NODE_ENV,
    allowedOrigins,
    supabaseUrl,
    supabaseAnonKey,
    supabaseServiceRoleKey,
    supabaseConfigured,
    groqApiKey: parsed.GROQ_API_KEY.trim(),
    groqModel: parsed.GROQ_MODEL.trim(),
    cloudflareAccountId: parsed.CLOUDFLARE_ACCOUNT_ID.trim(),
    cloudflareApiToken: parsed.CLOUDFLARE_API_TOKEN.trim(),
    cloudflareLlmModel: parsed.CLOUDFLARE_LLM_MODEL.trim(),
    embeddingProvider: parsed.EMBEDDING_PROVIDER,
    embeddingModel: parsed.EMBEDDING_MODEL.trim(),
    cloudflareEmbeddingModel: parsed.CLOUDFLARE_EMBEDDING_MODEL.trim(),
    limits: {
      maxFileSizeBytes: parsed.MAX_FILE_SIZE_MB * 1024 * 1024,
      maxPdfPages: parsed.MAX_PDF_PAGES,
      maxDocsPerUser: parsed.MAX_DOCS_PER_USER,
      maxChunksPerUser: parsed.MAX_CHUNKS_PER_USER,
      extractionTimeoutMs: parsed.EXTRACTION_TIMEOUT_MS,
    },
    retrieval: {
      topK: Math.min(parsed.RETRIEVAL_TOP_K, 6),
      minVectorSimilarity: parsed.RETRIEVAL_MIN_VECTOR_SIM,
      minFtsRank: parsed.RETRIEVAL_MIN_FTS_RANK,
    },
    rateLimits: {
      windowMs: parsed.RATE_LIMIT_WINDOW_MS,
      uploadMax: parsed.RATE_LIMIT_UPLOAD_MAX,
      chatMax: parsed.RATE_LIMIT_CHAT_MAX,
    },
  };
}
