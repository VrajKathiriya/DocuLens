import type { AppConfig } from '../config/env.js';
import { generateEmbeddings } from '../embeddings/provider.js';
import { createServiceRoleClient, type TypedSupabaseClient } from '../lib/supabase.js';
import { chunkExtractedBlocks } from './chunker.js';
import { extractPdfLayout, PdfExtractionError } from './pdfExtractor.js';

export interface IngestionJob {
  userId: string;
  documentId: string;
  versionId: string;
  storagePath: string;
}

export interface IngestionWorkerDeps {
  createAdminClient?: () => TypedSupabaseClient;
  extractPdf?: typeof extractPdfLayout;
  embedTexts?: (texts: string[]) => Promise<number[][]>;
}

function toSafeReadableError(err: unknown): string {
  if (err instanceof PdfExtractionError) {
    return err.message;
  }
  if (err instanceof Error) {
    // Strip unexpected multiline noise or URLs while keeping actionable error summaries
    const clean = err.message.replace(/\s+/g, ' ').trim();
    if (/chunk quota exceeded/i.test(clean)) {
      return clean;
    }
    if (/embedding|cloudflare|rate limit/i.test(clean)) {
      return 'Failed to generate document embeddings. Please try again shortly.';
    }
    if (/download|storage/i.test(clean)) {
      return 'Failed to read uploaded PDF from storage. Please retry upload.';
    }
    return clean.slice(0, 220) || 'Document ingestion failed.';
  }
  return 'Document ingestion failed.';
}

/**
 * Marks any document_versions left in 'processing' after an unexpected server
 * restart or deploy as 'failed' with a clear message.
 */
export async function recoverStuckIngestionJobs(config: AppConfig): Promise<number> {
  if (!config.supabaseConfigured || !config.supabaseServiceRoleKey) {
    return 0;
  }

  const admin = createServiceRoleClient(config);
  const { data, error } = await admin
    .from('document_versions')
    .update({
      status: 'failed',
      error: 'Server restarted during processing; please retry or re-upload.',
    })
    .eq('status', 'processing')
    .select('id');

  if (error) {
    console.error('Failed to recover stuck ingestion jobs:', error.message);
    return 0;
  }

  const recovered = data?.length ?? 0;
  if (recovered > 0) {
    console.log(`Recovered ${recovered} interrupted ingestion job(s) on startup.`);
  }
  return recovered;
}

/**
 * Executes a single ingestion job: download PDF -> layout/table extraction ->
 * structure-aware chunking -> embeddings -> chunk insert -> atomic version activation.
 */
export async function runIngestionJob(
  job: IngestionJob,
  config: AppConfig,
  deps: IngestionWorkerDeps = {}
): Promise<void> {
  if (!job.storagePath.startsWith(`${job.userId}/`)) {
    throw new Error('Invalid storage path prefix for user scope.');
  }

  const admin = deps.createAdminClient
    ? deps.createAdminClient()
    : createServiceRoleClient(config);

  // Confirm version is still in processing state (e.g., not deleted while queued)
  const { data: versionRow, error: verCheckErr } = await admin
    .from('document_versions')
    .select('id, status')
    .eq('id', job.versionId)
    .eq('document_id', job.documentId)
    .eq('user_id', job.userId)
    .maybeSingle();

  if (verCheckErr || !versionRow || versionRow.status !== 'processing') {
    return;
  }

  try {
    // 1. Download PDF bytes from private storage
    const { data: fileBlob, error: dlErr } = await admin.storage
      .from('documents')
      .download(job.storagePath);

    if (dlErr || !fileBlob) {
      throw new Error(`Storage download failed: ${dlErr?.message ?? 'missing file'}`);
    }

    const pdfBytes = new Uint8Array(await fileBlob.arrayBuffer());

    // 2. Layout & table extraction
    const extractFn = deps.extractPdf ?? extractPdfLayout;
    const extracted = await extractFn(pdfBytes, {
      maxPages: config.limits.maxPdfPages,
      timeoutMs: config.limits.extractionTimeoutMs,
    });

    // 3. Structure-aware chunking
    const chunks = chunkExtractedBlocks(extracted.blocks);
    if (chunks.length === 0) {
      throw new PdfExtractionError(
        'SCANNED_PDF',
        'No extractable text or table content was found in this PDF.'
      );
    }

    // 4. Enforce per-user chunk cap (excluding chunks of this document's soon-to-be-replaced version)
    const { count: totalUserChunks, error: countErr } = await admin
      .from('chunks')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', job.userId)
      .neq('document_id', job.documentId);

    if (countErr) {
      throw new Error(`Chunk count check failed: ${countErr.message}`);
    }

    const projected = (totalUserChunks ?? 0) + chunks.length;
    if (projected > config.limits.maxChunksPerUser) {
      throw new Error(
        `Chunk quota exceeded (${config.limits.maxChunksPerUser} chunks max per account). Delete unused documents and retry.`
      );
    }

    // 5. Generate 384-d embeddings
    const texts = chunks.map((c) => c.content);
    const vectors = deps.embedTexts
      ? await deps.embedTexts(texts)
      : (await generateEmbeddings(texts, config, { dtype: 'q8' })).embeddings;

    if (vectors.length !== chunks.length) {
      throw new Error('Embedding count mismatch during ingestion.');
    }

    // 6. Insert chunks in batches
    const batchSize = 50;
    for (let i = 0; i < chunks.length; i += batchSize) {
      const slice = chunks.slice(i, i + batchSize);
      const rows = slice.map((chunk, offset) => ({
        user_id: job.userId,
        document_id: job.documentId,
        version_id: job.versionId,
        page_start: chunk.pageStart,
        page_end: chunk.pageEnd,
        chunk_index: chunk.chunkIndex,
        kind: chunk.kind,
        content: chunk.content,
        embedding: `[${vectors[i + offset].join(',')}]`,
      }));

      const { error: insertErr } = await admin.from('chunks').insert(rows);
      if (insertErr) {
        throw new Error(`Chunk insert failed: ${insertErr.message}`);
      }
    }

    // 7. Atomically activate new version and mark any previous active version superseded
    const { data: supersededRows, error: actErr } = await admin.rpc(
      'activate_document_version',
      {
        p_user_id: job.userId,
        p_document_id: job.documentId,
        p_new_version_id: job.versionId,
        p_page_count: extracted.pageCount,
      }
    );

    if (actErr) {
      throw new Error(`Version activation failed: ${actErr.message}`);
    }

    // 8. Purge old chunks & storage files from superseded version(s)
    const superseded = Array.isArray(supersededRows)
      ? (supersededRows as Array<{
          superseded_version_id: string;
          superseded_storage_path: string;
        }>)
      : [];

    if (superseded.length > 0) {
      const oldVersionIds = superseded.map((r) => r.superseded_version_id);
      const oldPaths = superseded
        .map((r) => r.superseded_storage_path)
        .filter((p) => p.startsWith(`${job.userId}/`));

      await admin
        .from('chunks')
        .delete()
        .eq('user_id', job.userId)
        .in('version_id', oldVersionIds);

      if (oldPaths.length > 0) {
        await admin.storage.from('documents').remove(oldPaths);
      }
    }
  } catch (err) {
    // Roll back any partial chunks for this failed version; leave prior active version untouched
    await admin
      .from('chunks')
      .delete()
      .eq('user_id', job.userId)
      .eq('version_id', job.versionId);

    const { data: stillExists } = await admin
      .from('document_versions')
      .select('id')
      .eq('id', job.versionId)
      .eq('user_id', job.userId)
      .maybeSingle();

    if (!stillExists) {
      // Document/version was deleted while queued/running; clean up the storage object too
      await admin.storage.from('documents').remove([job.storagePath]);
      return;
    }

    await admin
      .from('document_versions')
      .update({
        status: 'failed',
        error: toSafeReadableError(err),
      })
      .eq('id', job.versionId)
      .eq('user_id', job.userId);
  }
}

/**
 * Bounded single-worker in-process ingestion queue (concurrency=1 keeps RSS safe
 * under Render free tier's 512 MB RAM ceiling).
 */
export class IngestionQueue {
  private readonly pending: IngestionJob[] = [];
  private running = false;
  private idleWaiters: Array<() => void> = [];

  constructor(
    private readonly config: AppConfig,
    private readonly deps: IngestionWorkerDeps = {}
  ) {}

  enqueue(job: IngestionJob): void {
    this.pending.push(job);
    if (!this.running) {
      void this.drain();
    }
  }

  get pendingCount(): number {
    return this.pending.length + (this.running ? 1 : 0);
  }

  onIdle(): Promise<void> {
    if (!this.running && this.pending.length === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  private async drain(): Promise<void> {
    this.running = true;
    try {
      while (this.pending.length > 0) {
        const nextJob = this.pending.shift();
        if (nextJob) {
          await runIngestionJob(nextJob, this.config, this.deps);
        }
      }
    } finally {
      this.running = false;
      const waiters = this.idleWaiters.splice(0, this.idleWaiters.length);
      for (const resolve of waiters) {
        resolve();
      }
    }
  }
}
