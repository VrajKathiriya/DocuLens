import crypto from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import type { AppConfig } from '../config/env.js';
import { PdfExtractionError } from '../ingestion/pdfExtractor.js';
import type { IngestionQueue } from '../ingestion/queue.js';
import {
  computeSha256,
  inspectPdfMetadata,
  sanitizeDocumentTitle,
} from '../ingestion/validatePdf.js';
import { createServiceRoleClient, type TypedSupabaseClient } from '../lib/supabase.js';
import type { AuthenticatedRequest } from '../middleware/auth.js';
import { createUserRateLimiter } from '../middleware/rateLimit.js';

export type UiDocumentStatus = 'processing' | 'ready' | 'failed';

export interface DocumentVersionDto {
  id: string;
  versionNo: number;
  status: UiDocumentStatus;
  rawStatus: 'processing' | 'active' | 'superseded' | 'failed';
  pageCount: number | null;
  fileSizeBytes: number;
  fileHash: string;
  error: string | null;
  createdAt: string;
}

export interface DocumentSummaryDto {
  id: string;
  title: string;
  currentVersionId: string | null;
  status: UiDocumentStatus;
  activeVersion: DocumentVersionDto | null;
  latestVersion: DocumentVersionDto | null;
  createdAt: string;
  updatedAt: string;
}

interface DbDocumentRow {
  id: string;
  title: string;
  current_version_id: string | null;
  created_at: string;
  updated_at: string;
}

interface DbVersionRow {
  id: string;
  document_id: string;
  version_no: number;
  storage_path?: string;
  file_hash: string;
  file_size_bytes: number;
  status: 'processing' | 'active' | 'superseded' | 'failed';
  page_count: number | null;
  error: string | null;
  created_at: string;
}

const uuidSchema = z.string().uuid();
const uploadBodySchema = z.object({
  mode: z.enum(['create', 'replace', 'keep_separate']).optional().default('create'),
  replaceDocumentId: z.string().uuid().optional(),
});

const VERSION_SELECT_COLUMNS =
  'id, document_id, version_no, file_hash, file_size_bytes, status, page_count, error, created_at';

function mapStatus(raw: DbVersionRow['status']): UiDocumentStatus {
  if (raw === 'active' || raw === 'superseded') return 'ready';
  return raw;
}

function toVersionDto(row: DbVersionRow): DocumentVersionDto {
  return {
    id: row.id,
    versionNo: row.version_no,
    status: mapStatus(row.status),
    rawStatus: row.status,
    pageCount: row.page_count,
    fileSizeBytes: row.file_size_bytes,
    fileHash: row.file_hash,
    error: row.error,
    createdAt: row.created_at,
  };
}

function toDocumentSummary(
  doc: DbDocumentRow,
  versions: DbVersionRow[]
): DocumentSummaryDto {
  const sorted = [...versions].sort((a, b) => b.version_no - a.version_no);
  const latest = sorted[0] ? toVersionDto(sorted[0]) : null;
  const activeRow = doc.current_version_id
    ? sorted.find((v) => v.id === doc.current_version_id) ?? null
    : null;
  const activeVersion = activeRow ? toVersionDto(activeRow) : null;

  const overallStatus: UiDocumentStatus =
    latest?.status ?? activeVersion?.status ?? 'processing';

  return {
    id: doc.id,
    title: doc.title,
    currentVersionId: doc.current_version_id,
    status: overallStatus,
    activeVersion,
    latestVersion: latest,
    createdAt: doc.created_at,
    updatedAt: doc.updated_at,
  };
}

async function fetchDocumentSummary(
  supabase: TypedSupabaseClient,
  documentId: string
): Promise<DocumentSummaryDto | null> {
  const { data: doc, error: docErr } = await supabase
    .from('documents')
    .select('id, title, current_version_id, created_at, updated_at')
    .eq('id', documentId)
    .maybeSingle();

  if (docErr) {
    throw new Error('Failed to fetch document.');
  }
  if (!doc) {
    return null;
  }

  const { data: versions, error: verErr } = await supabase
    .from('document_versions')
    .select(VERSION_SELECT_COLUMNS)
    .eq('document_id', doc.id);

  if (verErr) {
    throw new Error('Failed to fetch document versions.');
  }

  return toDocumentSummary(
    doc as DbDocumentRow,
    (versions ?? []) as DbVersionRow[]
  );
}

/**
 * Documents router providing RLS-scoped listing, polling, upload/version
 * replacement, source inspection, and hard deletion.
 */
export function createDocumentsRouter(
  config: AppConfig,
  ingestionQueue: IngestionQueue
): Router {
  const router = Router();

  const uploadRateLimit = createUserRateLimiter({
    windowMs: config.rateLimits.windowMs,
    maxRequests: config.rateLimits.uploadMax,
    message: 'Upload rate limit reached.',
  });

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: config.limits.maxFileSizeBytes,
      files: 1,
    },
  });

  const handleUploadMiddleware = (req: Request, res: Response, next: NextFunction) => {
    upload.single('file')(req, res, (err: unknown) => {
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          const maxMb = Math.round(config.limits.maxFileSizeBytes / (1024 * 1024));
          res.status(413).json({
            error: `File exceeds the ${maxMb} MB maximum upload size.`,
          });
          return;
        }
        res.status(400).json({ error: err.message });
        return;
      }
      if (err) {
        res.status(400).json({ error: 'Invalid multipart upload.' });
        return;
      }
      next();
    });
  };

  router.get('/documents', async (req: AuthenticatedRequest, res: Response) => {
    const auth = req.auth;
    if (!auth) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const { data: docs, error: docsErr } = await auth.supabase
      .from('documents')
      .select('id, title, current_version_id, created_at, updated_at')
      .order('updated_at', { ascending: false });

    if (docsErr) {
      res.status(500).json({ error: 'Failed to load documents.' });
      return;
    }

    const docRows = (docs ?? []) as DbDocumentRow[];
    if (docRows.length === 0) {
      res.status(200).json({ documents: [] });
      return;
    }

    const { data: versions, error: verErr } = await auth.supabase
      .from('document_versions')
      .select(VERSION_SELECT_COLUMNS)
      .in(
        'document_id',
        docRows.map((d) => d.id)
      );

    if (verErr) {
      res.status(500).json({ error: 'Failed to load document versions.' });
      return;
    }

    const byDoc = new Map<string, DbVersionRow[]>();
    for (const v of (versions ?? []) as DbVersionRow[]) {
      const list = byDoc.get(v.document_id) ?? [];
      list.push(v);
      byDoc.set(v.document_id, list);
    }

    const summaries = docRows.map((d) => toDocumentSummary(d, byDoc.get(d.id) ?? []));
    res.status(200).json({ documents: summaries });
  });

  router.get('/documents/:id', async (req: AuthenticatedRequest, res: Response) => {
    const auth = req.auth;
    if (!auth) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const idCheck = uuidSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid document ID.' });
      return;
    }

    try {
      const summary = await fetchDocumentSummary(auth.supabase, idCheck.data);
      if (!summary) {
        res.status(404).json({ error: 'Document not found.' });
        return;
      }
      res.status(200).json({ document: summary });
    } catch {
      res.status(500).json({ error: 'Failed to fetch document.' });
    }
  });

  router.get('/documents/:id/source', async (req: AuthenticatedRequest, res: Response) => {
    const auth = req.auth;
    if (!auth) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const idCheck = uuidSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid document ID.' });
      return;
    }

    const pageStart = Number(req.query.pageStart ?? 1);
    const pageEnd = Number(req.query.pageEnd ?? pageStart);
    if (
      !Number.isInteger(pageStart) ||
      !Number.isInteger(pageEnd) ||
      pageStart < 1 ||
      pageEnd < pageStart
    ) {
      res.status(400).json({ error: 'Invalid page range.' });
      return;
    }

    const { data: doc, error: docErr } = await auth.supabase
      .from('documents')
      .select('id, title, current_version_id')
      .eq('id', idCheck.data)
      .maybeSingle();

    if (docErr) {
      res.status(500).json({ error: 'Failed to load source document.' });
      return;
    }
    if (!doc || !doc.current_version_id) {
      res.status(404).json({ error: 'Active source document not found.' });
      return;
    }

    const { data: chunks, error: chunksErr } = await auth.supabase
      .from('chunks')
      .select('id, chunk_index, kind, page_start, page_end, content')
      .eq('document_id', doc.id)
      .eq('version_id', doc.current_version_id)
      .lte('page_start', pageEnd)
      .gte('page_end', pageStart)
      .order('chunk_index', { ascending: true });

    if (chunksErr) {
      res.status(500).json({ error: 'Failed to load source chunks.' });
      return;
    }

    res.status(200).json({
      documentId: doc.id,
      documentTitle: doc.title,
      versionId: doc.current_version_id,
      pageStart,
      pageEnd,
      chunks: (chunks ?? []).map((c) => ({
        id: c.id as string,
        chunkIndex: c.chunk_index as number,
        kind: c.kind as 'text' | 'table',
        pageStart: c.page_start as number,
        pageEnd: c.page_end as number,
        content: c.content as string,
      })),
    });
  });

  router.post(
    '/documents',
    uploadRateLimit,
    handleUploadMiddleware,
    async (req: AuthenticatedRequest, res: Response) => {
      const auth = req.auth;
      if (!auth) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const file = req.file;
      if (!file || !file.buffer || file.buffer.length === 0) {
        res.status(400).json({ error: 'Please attach a non-empty PDF file.' });
        return;
      }

      const bodyCheck = uploadBodySchema.safeParse(req.body ?? {});
      if (!bodyCheck.success) {
        res.status(400).json({ error: 'Invalid upload parameters.' });
        return;
      }
      const { mode, replaceDocumentId } = bodyCheck.data;

      if (mode === 'replace' && !replaceDocumentId) {
        res.status(400).json({ error: 'replaceDocumentId is required when mode is replace.' });
        return;
      }

      // 1. Validate PDF signature, encryption, corruption, and page limit
      let pageCount: number;
      try {
        const meta = await inspectPdfMetadata(file.buffer, {
          maxPages: config.limits.maxPdfPages,
          timeoutMs: 15_000,
        });
        pageCount = meta.pageCount;
      } catch (err) {
        if (err instanceof PdfExtractionError) {
          const statusCode =
            err.code === 'ENCRYPTED_PDF' || err.code === 'PAGE_LIMIT_EXCEEDED'
              ? 422
              : 400;
          res.status(statusCode).json({ error: err.message, code: err.code });
          return;
        }
        res.status(400).json({ error: 'Invalid PDF file.' });
        return;
      }

      const title = sanitizeDocumentTitle(file.originalname);
      const fileHash = computeSha256(file.buffer);

      // 2. Replacement flow: create next version on existing owned document
      if (mode === 'replace' && replaceDocumentId) {
        const existingDoc = await fetchDocumentSummary(
          auth.supabase,
          replaceDocumentId
        ).catch(() => null);
        if (!existingDoc) {
          res.status(404).json({ error: 'Target document to replace was not found.' });
          return;
        }

        const { data: existingVersions, error: verListErr } = await auth.supabase
          .from('document_versions')
          .select('id, version_no, status, file_hash')
          .eq('document_id', replaceDocumentId);

        if (verListErr) {
          res.status(500).json({ error: 'Failed to inspect document versions.' });
          return;
        }

        const versionsList = existingVersions ?? [];
        if (versionsList.some((v) => v.status === 'processing')) {
          res.status(409).json({
            error: 'A version of this document is currently processing. Wait for it to finish before replacing.',
          });
          return;
        }

        if (existingDoc.activeVersion?.fileHash === fileHash) {
          res.status(200).json({
            skipped: true,
            reason: 'identical_reupload',
            message: `This file is identical to the active version (v${existingDoc.activeVersion.versionNo}).`,
            document: existingDoc,
          });
          return;
        }

        // Check chunk quota excluding the target document's current chunks (which get replaced)
        const { count: otherChunks, error: chunkErr } = await auth.supabase
          .from('chunks')
          .select('id', { count: 'exact', head: true })
          .neq('document_id', replaceDocumentId);

        if (chunkErr) {
          res.status(500).json({ error: 'Failed to verify chunk quota.' });
          return;
        }
        if ((otherChunks ?? 0) >= config.limits.maxChunksPerUser) {
          res.status(429).json({
            error: `Chunk quota reached (${config.limits.maxChunksPerUser} chunks max). Delete unused documents first.`,
          });
          return;
        }

        const maxVersionNo = versionsList.reduce(
          (max, v) => Math.max(max, Number(v.version_no) || 0),
          0
        );
        const nextVersionNo = maxVersionNo + 1;
        const versionId = crypto.randomUUID();
        const storagePath = `${auth.userId}/${replaceDocumentId}/${versionId}.pdf`;

        const { error: verInsErr } = await auth.supabase
          .from('document_versions')
          .insert({
            id: versionId,
            document_id: replaceDocumentId,
            user_id: auth.userId,
            version_no: nextVersionNo,
            storage_path: storagePath,
            file_hash: fileHash,
            file_size_bytes: file.buffer.length,
            status: 'processing',
            page_count: pageCount,
          });

        if (verInsErr) {
          res.status(500).json({ error: 'Failed to create replacement version.' });
          return;
        }

        const { error: uploadErr } = await auth.supabase.storage
          .from('documents')
          .upload(storagePath, file.buffer, {
            contentType: 'application/pdf',
            upsert: false,
          });

        if (uploadErr) {
          await auth.supabase.from('document_versions').delete().eq('id', versionId);
          res.status(500).json({ error: 'Failed to store uploaded PDF file.' });
          return;
        }

        ingestionQueue.enqueue({
          userId: auth.userId,
          documentId: replaceDocumentId,
          versionId,
          storagePath,
        });

        const updatedSummary = await fetchDocumentSummary(
          auth.supabase,
          replaceDocumentId
        );
        res.status(202).json({
          skipped: false,
          document: updatedSummary,
        });
        return;
      }

      // 3. New document creation: check identical active re-upload on same title (unless keep_separate)
      if (mode === 'create') {
        const { data: sameTitleDocs } = await auth.supabase
          .from('documents')
          .select('id, current_version_id')
          .eq('title', title);

        for (const candidate of sameTitleDocs ?? []) {
          if (!candidate.current_version_id) continue;
          const { data: activeVer } = await auth.supabase
            .from('document_versions')
            .select('file_hash')
            .eq('id', candidate.current_version_id)
            .maybeSingle();

          if (activeVer?.file_hash === fileHash) {
            const summary = await fetchDocumentSummary(
              auth.supabase,
              candidate.id as string
            );
            if (summary) {
              res.status(200).json({
                skipped: true,
                reason: 'identical_reupload',
                message: `This file matches the active version of "${title}".`,
                document: summary,
              });
              return;
            }
          }
        }
      }

      // 4. Enforce per-user document and chunk caps for new documents
      const { count: docCount, error: docCountErr } = await auth.supabase
        .from('documents')
        .select('id', { count: 'exact', head: true });

      if (docCountErr) {
        res.status(500).json({ error: 'Failed to verify document quota.' });
        return;
      }

      if ((docCount ?? 0) >= config.limits.maxDocsPerUser) {
        res.status(429).json({
          error: `Document limit reached (${config.limits.maxDocsPerUser} documents max). Delete an existing document to upload a new one.`,
        });
        return;
      }

      const { count: chunkCount, error: chunkCountErr } = await auth.supabase
        .from('chunks')
        .select('id', { count: 'exact', head: true });

      if (chunkCountErr) {
        res.status(500).json({ error: 'Failed to verify chunk quota.' });
        return;
      }

      if ((chunkCount ?? 0) >= config.limits.maxChunksPerUser) {
        res.status(429).json({
          error: `Chunk quota reached (${config.limits.maxChunksPerUser} chunks max). Delete unused documents first.`,
        });
        return;
      }

      // 5. Create document & initial processing version via user-scoped RLS client
      const documentId = crypto.randomUUID();
      const versionId = crypto.randomUUID();
      const storagePath = `${auth.userId}/${documentId}/${versionId}.pdf`;

      const { data: docRow, error: docInsErr } = await auth.supabase
        .from('documents')
        .insert({
          id: documentId,
          user_id: auth.userId,
          title,
          current_version_id: null,
        })
        .select('id, title, current_version_id, created_at, updated_at')
        .single();

      if (docInsErr || !docRow) {
        res.status(500).json({ error: 'Failed to create document record.' });
        return;
      }

      const { data: verRow, error: verInsErr } = await auth.supabase
        .from('document_versions')
        .insert({
          id: versionId,
          document_id: documentId,
          user_id: auth.userId,
          version_no: 1,
          storage_path: storagePath,
          file_hash: fileHash,
          file_size_bytes: file.buffer.length,
          status: 'processing',
          page_count: pageCount,
        })
        .select(VERSION_SELECT_COLUMNS)
        .single();

      if (verInsErr || !verRow) {
        await auth.supabase.from('documents').delete().eq('id', documentId);
        res.status(500).json({ error: 'Failed to create document version record.' });
        return;
      }

      const { error: uploadErr } = await auth.supabase.storage
        .from('documents')
        .upload(storagePath, file.buffer, {
          contentType: 'application/pdf',
          upsert: false,
        });

      if (uploadErr) {
        await auth.supabase.from('documents').delete().eq('id', documentId);
        res.status(500).json({ error: 'Failed to store uploaded PDF file.' });
        return;
      }

      ingestionQueue.enqueue({
        userId: auth.userId,
        documentId,
        versionId,
        storagePath,
      });

      res.status(202).json({
        skipped: false,
        document: toDocumentSummary(docRow as DbDocumentRow, [
          verRow as DbVersionRow,
        ]),
      });
    }
  );

  router.delete('/documents/:id', async (req: AuthenticatedRequest, res: Response) => {
    const auth = req.auth;
    if (!auth) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const idCheck = uuidSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid document ID.' });
      return;
    }
    const documentId = idCheck.data;

    // 1. Verify ownership via user-scoped RLS client
    const { data: doc, error: docErr } = await auth.supabase
      .from('documents')
      .select('id')
      .eq('id', documentId)
      .maybeSingle();

    if (docErr) {
      res.status(500).json({ error: 'Failed to locate document.' });
      return;
    }
    if (!doc) {
      res.status(404).json({ error: 'Document not found.' });
      return;
    }

    // 2. Collect all storage paths across every version of this document
    const { data: versionRows, error: verErr } = await auth.supabase
      .from('document_versions')
      .select('storage_path')
      .eq('document_id', documentId);

    if (verErr) {
      res.status(500).json({ error: 'Failed to list document files.' });
      return;
    }

    const storagePaths = (versionRows ?? [])
      .map((r) => r.storage_path as string)
      .filter((p) => typeof p === 'string' && p.startsWith(`${auth.userId}/`));

    // 3. Locate all citing assistant messages and their paired user prompt turns
    const { data: citRows, error: citErr } = await auth.supabase
      .from('message_citations')
      .select('message_id')
      .eq('document_id', documentId);

    if (citErr) {
      res.status(500).json({ error: 'Failed to inspect document citations.' });
      return;
    }

    const citingMsgIds = new Set(
      (citRows ?? []).map((r) => r.message_id as string)
    );

    const messageIdsToDelete = new Set<string>(citingMsgIds);
    const touchedConversations = new Set<string>();

    if (citingMsgIds.size > 0) {
      const { data: citingMsgs, error: msgLookupErr } = await auth.supabase
        .from('messages')
        .select('id, conversation_id')
        .in('id', [...citingMsgIds]);

      if (msgLookupErr) {
        res.status(500).json({ error: 'Failed to inspect citing messages.' });
        return;
      }

      for (const m of citingMsgs ?? []) {
        touchedConversations.add(m.conversation_id as string);
      }

      for (const convId of touchedConversations) {
        const { data: convMsgs, error: convMsgsErr } = await auth.supabase
          .from('messages')
          .select('id, role')
          .eq('conversation_id', convId)
          .order('created_at', { ascending: true })
          .order('id', { ascending: true });

        if (convMsgsErr) {
          res.status(500).json({ error: 'Failed to inspect conversation turns.' });
          return;
        }

        const ordered = (convMsgs ?? []) as Array<{ id: string; role: string }>;
        for (let idx = 0; idx < ordered.length; idx++) {
          if (citingMsgIds.has(ordered[idx].id)) {
            messageIdsToDelete.add(ordered[idx].id);
            if (idx > 0 && ordered[idx - 1].role === 'user') {
              messageIdsToDelete.add(ordered[idx - 1].id);
            }
          }
        }
      }
    }

    // 4. Delete Storage objects first (always scoped to userId prefix)
    if (storagePaths.length > 0) {
      const storageClient = config.supabaseServiceRoleKey
        ? createServiceRoleClient(config)
        : auth.supabase;

      const { error: rmErr } = await storageClient.storage
        .from('documents')
        .remove(storagePaths);

      if (rmErr) {
        res.status(500).json({ error: 'Failed to delete stored PDF files.' });
        return;
      }
    }

    // 5. Delete citing assistant messages & paired user prompt messages
    if (messageIdsToDelete.size > 0) {
      const { error: delMsgErr } = await auth.supabase
        .from('messages')
        .delete()
        .in('id', [...messageIdsToDelete]);

      if (delMsgErr) {
        res.status(500).json({ error: 'Failed to delete citing chat messages.' });
        return;
      }

      // Clean up conversations that now have zero messages left
      for (const convId of touchedConversations) {
        const { count } = await auth.supabase
          .from('messages')
          .select('id', { count: 'exact', head: true })
          .eq('conversation_id', convId);

        if ((count ?? 0) === 0) {
          await auth.supabase.from('conversations').delete().eq('id', convId);
        }
      }
    }

    // 6. Delete document row (cascades document_versions and chunks)
    const { error: delDocErr } = await auth.supabase
      .from('documents')
      .delete()
      .eq('id', documentId);

    if (delDocErr) {
      res.status(500).json({ error: 'Failed to delete document record.' });
      return;
    }

    res.status(200).json({
      deleted: true,
      documentId,
      deletedFilesCount: storagePaths.length,
      deletedMessagesCount: messageIdsToDelete.size,
    });
  });

  return router;
}
