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
import type { AuthenticatedRequest } from '../middleware/auth.js';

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
  file_hash: string;
  file_size_bytes: number;
  status: 'processing' | 'active' | 'superseded' | 'failed';
  page_count: number | null;
  error: string | null;
  created_at: string;
}

const uuidSchema = z.string().uuid();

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

  // Prefer latest status when processing or when no active version exists;
  // if a replacement failed while an active version exists, surface latestVersion error too.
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

/**
 * Documents router providing RLS-scoped listing, status polling, and PDF upload.
 */
export function createDocumentsRouter(
  config: AppConfig,
  ingestionQueue: IngestionQueue
): Router {
  const router = Router();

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
      .select(
        'id, document_id, version_no, file_hash, file_size_bytes, status, page_count, error, created_at'
      )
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

    const { data: doc, error: docErr } = await auth.supabase
      .from('documents')
      .select('id, title, current_version_id, created_at, updated_at')
      .eq('id', idCheck.data)
      .maybeSingle();

    if (docErr) {
      res.status(500).json({ error: 'Failed to fetch document.' });
      return;
    }
    if (!doc) {
      res.status(404).json({ error: 'Document not found.' });
      return;
    }

    const { data: versions, error: verErr } = await auth.supabase
      .from('document_versions')
      .select(
        'id, document_id, version_no, file_hash, file_size_bytes, status, page_count, error, created_at'
      )
      .eq('document_id', doc.id);

    if (verErr) {
      res.status(500).json({ error: 'Failed to fetch document versions.' });
      return;
    }

    res.status(200).json({
      document: toDocumentSummary(
        doc as DbDocumentRow,
        (versions ?? []) as DbVersionRow[]
      ),
    });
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

      // 2. Enforce per-user document and chunk caps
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

      // 3. Create document & initial processing version via user-scoped RLS client
      const title = sanitizeDocumentTitle(file.originalname);
      const fileHash = computeSha256(file.buffer);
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
        .select(
          'id, document_id, version_no, file_hash, file_size_bytes, status, page_count, error, created_at'
        )
        .single();

      if (verInsErr || !verRow) {
        await auth.supabase.from('documents').delete().eq('id', documentId);
        res.status(500).json({ error: 'Failed to create document version record.' });
        return;
      }

      // 4. Upload PDF to private Supabase Storage under user's folder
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

      // 5. Queue asynchronous background extraction + chunking + embedding
      ingestionQueue.enqueue({
        userId: auth.userId,
        documentId,
        versionId,
        storagePath,
      });

      res.status(202).json({
        document: toDocumentSummary(docRow as DbDocumentRow, [
          verRow as DbVersionRow,
        ]),
      });
    }
  );

  return router;
}
