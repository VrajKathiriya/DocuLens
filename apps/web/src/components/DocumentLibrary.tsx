'use client';

import { useCallback, useEffect, useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import {
  fetchDocuments,
  uploadDocument,
  type DocumentSummaryDto,
} from '@/lib/api';

interface DocumentLibraryProps {
  getAccessToken: () => Promise<string | null>;
  onDocumentsChange?: (docs: DocumentSummaryDto[]) => void;
}

const MAX_CLIENT_BYTES = 20 * 1024 * 1024;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function DocumentLibrary({
  getAccessToken,
  onDocumentsChange,
}: DocumentLibraryProps) {
  const [documents, setDocuments] = useState<DocumentSummaryDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const loadDocuments = useCallback(async () => {
    const token = await getAccessToken();
    if (!token) return;
    const list = await fetchDocuments(token);
    setDocuments(list);
    onDocumentsChange?.(list);
  }, [getAccessToken, onDocumentsChange]);

  useEffect(() => {
    let active = true;
    loadDocuments()
      .catch((err) => {
        if (active) {
          setError(err instanceof Error ? err.message : 'Failed to load documents.');
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [loadDocuments]);

  // Poll every 1.5s while any document is still processing
  const hasProcessing = documents.some(
    (doc) => doc.latestVersion?.status === 'processing'
  );

  useEffect(() => {
    if (!hasProcessing) return;
    const interval = setInterval(() => {
      void loadDocuments().catch(() => undefined);
    }, 1500);
    return () => clearInterval(interval);
  }, [hasProcessing, loadDocuments]);

  async function handleFileUpload(file: File) {
    setError(null);

    if (file.size === 0) {
      setError('Selected file is empty.');
      return;
    }
    if (file.size > MAX_CLIENT_BYTES) {
      setError('File exceeds the 20 MB maximum upload size.');
      return;
    }

    const token = await getAccessToken();
    if (!token) {
      setError('Your session expired. Please sign in again.');
      return;
    }

    setUploading(true);
    try {
      const created = await uploadDocument(token, file);
      setDocuments((prev) => {
        const next = [created, ...prev.filter((d) => d.id !== created.id)];
        onDocumentsChange?.(next);
        return next;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'PDF upload failed.');
    } finally {
      setUploading(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  }

  function handleInputChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (file) {
      void handleFileUpload(file);
    }
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragActive(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      void handleFileUpload(file);
    }
  }

  return (
    <section className="flex flex-col rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold text-slate-900">
            Your Documents
          </h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Private PDFs indexed with layout-aware tables &amp; hybrid vectors.
          </p>
        </div>
        <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-700">
          {documents.length} / 20
        </span>
      </div>

      {/* Upload Dropzone */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragActive(true);
        }}
        onDragLeave={() => setDragActive(false)}
        onDrop={handleDrop}
        className={`mt-4 rounded-xl border-2 border-dashed p-5 text-center transition ${
          dragActive
            ? 'border-slate-900 bg-slate-50'
            : 'border-slate-300 bg-slate-50/50 hover:border-slate-400'
        }`}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept=".pdf,application/pdf"
          onChange={handleInputChange}
          disabled={uploading}
          className="hidden"
          id="pdf-upload-input"
        />
        <p className="text-sm font-medium text-slate-800">
          {uploading ? 'Uploading & validating PDF...' : 'Drop a PDF here'}
        </p>
        <p className="mt-1 text-xs text-slate-500">
          Up to 20 MB and 300 pages &middot; Text-layer PDFs only
        </p>
        <label
          htmlFor="pdf-upload-input"
          className={`mt-3 inline-flex cursor-pointer items-center rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-slate-800 ${
            uploading ? 'pointer-events-none opacity-60' : ''
          }`}
        >
          {uploading ? 'Uploading...' : 'Choose PDF file'}
        </label>
      </div>

      {error && (
        <div
          role="alert"
          className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
        >
          {error}
        </div>
      )}

      {/* Document List */}
      <div className="mt-4 space-y-2.5">
        {loading ? (
          <p className="py-6 text-center text-xs text-slate-500">
            Loading documents...
          </p>
        ) : documents.length === 0 ? (
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 text-center text-xs text-slate-500">
            No documents uploaded yet. Upload a PDF above to start indexing.
          </div>
        ) : (
          documents.map((doc) => {
            const latest = doc.latestVersion;
            const active = doc.activeVersion;
            const status = latest?.status ?? doc.status;

            return (
              <div
                key={doc.id}
                className="rounded-lg border border-slate-200 bg-white p-3.5 transition hover:border-slate-300"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p
                      className="truncate text-sm font-medium text-slate-900"
                      title={doc.title}
                    >
                      {doc.title}
                    </p>
                    <p className="mt-0.5 text-xs text-slate-500">
                      v{latest?.versionNo ?? 1}
                      {latest?.pageCount ? ` · ${latest.pageCount} pages` : ''}
                      {latest ? ` · ${formatBytes(latest.fileSizeBytes)}` : ''}
                    </p>
                  </div>

                  {status === 'processing' && (
                    <span className="shrink-0 animate-pulse rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-medium text-amber-800">
                      Processing
                    </span>
                  )}
                  {status === 'ready' && (
                    <span className="shrink-0 rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-medium text-emerald-800">
                      Ready
                    </span>
                  )}
                  {status === 'failed' && (
                    <span className="shrink-0 rounded-full bg-red-100 px-2.5 py-0.5 text-xs font-medium text-red-800">
                      Failed
                    </span>
                  )}
                </div>

                {status === 'failed' && latest?.error && (
                  <p className="mt-2 rounded bg-red-50 px-2.5 py-1.5 text-xs text-red-700">
                    {latest.error}
                  </p>
                )}

                {status !== 'ready' && active && (
                  <p className="mt-1.5 text-[11px] text-slate-500">
                    Active searchable version: v{active.versionNo}
                  </p>
                )}
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
