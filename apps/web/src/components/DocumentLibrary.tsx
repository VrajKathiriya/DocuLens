'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from 'react';
import {
  deleteDocument,
  fetchDocuments,
  uploadDocument,
  type DocumentSummaryDto,
} from '@/lib/api';

interface DocumentLibraryProps {
  getAccessToken: () => Promise<string | null>;
  onDocumentsChange?: (docs: DocumentSummaryDto[]) => void;
  onDocumentDeleted?: (documentId: string) => void;
}

type PendingUploadPrompt =
  | {
      kind: 'same_title';
      file: File;
      existingDoc: DocumentSummaryDto;
    }
  | {
      kind: 'same_hash';
      file: File;
      existingDoc: DocumentSummaryDto;
    };

const MAX_CLIENT_BYTES = 20 * 1024 * 1024;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function computeFileSha256(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  const hashBuffer = await window.crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function DocumentLibrary({
  getAccessToken,
  onDocumentsChange,
  onDocumentDeleted,
}: DocumentLibraryProps) {
  const [documents, setDocuments] = useState<DocumentSummaryDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingPrompt, setPendingPrompt] = useState<PendingUploadPrompt | null>(
    null
  );
  const [replaceTarget, setReplaceTarget] = useState<DocumentSummaryDto | null>(
    null
  );
  const [deleteTarget, setDeleteTarget] = useState<DocumentSummaryDto | null>(
    null
  );
  const [deleting, setDeleting] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const replaceInputRef = useRef<HTMLInputElement | null>(null);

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

  async function executeUpload(
    file: File,
    options: {
      mode: 'create' | 'replace' | 'keep_separate';
      replaceDocumentId?: string;
    }
  ) {
    setError(null);
    setNotice(null);

    const token = await getAccessToken();
    if (!token) {
      setError('Your session expired. Please sign in again.');
      return;
    }

    setUploading(true);
    try {
      const res = await uploadDocument(token, file, options);
      if (res.skipped && res.message) {
        setNotice(res.message);
      }
      setDocuments((prev) => {
        const next = [res.document, ...prev.filter((d) => d.id !== res.document.id)];
        onDocumentsChange?.(next);
        return next;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'PDF upload failed.');
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
      if (replaceInputRef.current) replaceInputRef.current.value = '';
    }
  }

  async function handleSelectedFile(file: File, explicitReplaceDoc?: DocumentSummaryDto) {
    setError(null);
    setNotice(null);

    if (file.size === 0) {
      setError('Selected file is empty.');
      return;
    }
    if (file.size > MAX_CLIENT_BYTES) {
      setError('File exceeds the 20 MB maximum upload size.');
      return;
    }

    if (explicitReplaceDoc) {
      await executeUpload(file, {
        mode: 'replace',
        replaceDocumentId: explicitReplaceDoc.id,
      });
      return;
    }

    const fileHash = await computeFileSha256(file);
    const normalizedName = file.name.trim().toLowerCase();

    const sameTitleDoc = documents.find(
      (d) => d.title.trim().toLowerCase() === normalizedName
    );
    if (sameTitleDoc) {
      if (sameTitleDoc.activeVersion?.fileHash === fileHash) {
        setNotice(
          `Skipped upload: "${sameTitleDoc.title}" (v${sameTitleDoc.activeVersion.versionNo}) already has identical content.`
        );
        if (fileInputRef.current) fileInputRef.current.value = '';
        return;
      }
      setPendingPrompt({
        kind: 'same_title',
        file,
        existingDoc: sameTitleDoc,
      });
      return;
    }

    const sameHashDoc = documents.find(
      (d) => d.activeVersion?.fileHash === fileHash
    );
    if (sameHashDoc) {
      setPendingPrompt({
        kind: 'same_hash',
        file,
        existingDoc: sameHashDoc,
      });
      return;
    }

    await executeUpload(file, { mode: 'create' });
  }

  function handleInputChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (file) {
      void handleSelectedFile(file);
    }
  }

  function handleReplaceInputChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    const target = replaceTarget;
    setReplaceTarget(null);
    if (file && target) {
      void handleSelectedFile(file, target);
    }
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragActive(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      void handleSelectedFile(file);
    }
  }

  async function confirmHardDelete() {
    if (!deleteTarget || deleting) return;
    setError(null);
    setNotice(null);

    const token = await getAccessToken();
    if (!token) {
      setError('Your session expired. Please sign in again.');
      return;
    }

    setDeleting(true);
    try {
      const result = await deleteDocument(token, deleteTarget.id);
      setDocuments((prev) => {
        const next = prev.filter((d) => d.id !== deleteTarget.id);
        onDocumentsChange?.(next);
        return next;
      });
      onDocumentDeleted?.(deleteTarget.id);
      setNotice(
        `Permanently deleted "${deleteTarget.title}" (${result.deletedMessagesCount} citing message(s) removed).`
      );
      setDeleteTarget(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Delete failed.');
    } finally {
      setDeleting(false);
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
            Private PDFs with atomic versioning and hard delete.
          </p>
        </div>
        <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-700">
          {documents.length} / 20
        </span>
      </div>

      {/* Hidden input for explicit "Replace" button per document */}
      <input
        ref={replaceInputRef}
        type="file"
        accept=".pdf,application/pdf"
        onChange={handleReplaceInputChange}
        disabled={uploading}
        className="hidden"
      />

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

      {notice && (
        <div className="mt-3 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-xs text-sky-800">
          {notice}
        </div>
      )}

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

                <div className="mt-2.5 flex items-center justify-end gap-2 border-t border-slate-100 pt-2">
                  <button
                    type="button"
                    disabled={uploading || status === 'processing'}
                    onClick={() => {
                      setReplaceTarget(doc);
                      replaceInputRef.current?.click();
                    }}
                    className="rounded border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-600 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    Upload new version
                  </button>
                  <button
                    type="button"
                    disabled={deleting}
                    onClick={() => setDeleteTarget(doc)}
                    className="rounded border border-red-200 px-2 py-1 text-[11px] font-medium text-red-700 transition hover:bg-red-50 disabled:opacity-50"
                  >
                    Delete
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Duplicate Filename / Identical Hash Prompt Modal */}
      {pendingPrompt && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-xl">
            <h3 className="text-base font-semibold text-slate-900">
              {pendingPrompt.kind === 'same_title'
                ? 'Document with this name already exists'
                : 'Duplicate document content detected'}
            </h3>
            <p className="mt-2 text-xs leading-relaxed text-slate-600">
              {pendingPrompt.kind === 'same_title' ? (
                <>
                  You already have <strong>{pendingPrompt.existingDoc.title}</strong>{' '}
                  (currently v{pendingPrompt.existingDoc.latestVersion?.versionNo ?? 1}).
                  Do you want to replace it as a new version (old version stays active
                  until the new one succeeds, then old chunks &amp; files are deleted)
                  or keep both as separate documents?
                </>
              ) : (
                <>
                  This file&apos;s SHA-256 content is identical to your existing active
                  document <strong>{pendingPrompt.existingDoc.title}</strong> (v
                  {pendingPrompt.existingDoc.activeVersion?.versionNo ?? 1}). Do you
                  still want to upload it as a separate document?
                </>
              )}
            </p>

            <div className="mt-5 flex flex-wrap justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setPendingPrompt(null);
                  if (fileInputRef.current) fileInputRef.current.value = '';
                }}
                className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>

              {pendingPrompt.kind === 'same_title' && (
                <button
                  type="button"
                  disabled={
                    pendingPrompt.existingDoc.latestVersion?.status === 'processing'
                  }
                  onClick={() => {
                    const p = pendingPrompt;
                    setPendingPrompt(null);
                    void executeUpload(p.file, {
                      mode: 'replace',
                      replaceDocumentId: p.existingDoc.id,
                    });
                  }}
                  className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50"
                >
                  Replace as v
                  {(pendingPrompt.existingDoc.latestVersion?.versionNo ?? 1) + 1}
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  const p = pendingPrompt;
                  setPendingPrompt(null);
                  void executeUpload(p.file, { mode: 'keep_separate' });
                }}
                className="rounded-lg border border-slate-900 px-3 py-1.5 text-xs font-medium text-slate-900 hover:bg-slate-50"
              >
                Keep as separate document
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Hard Delete Confirmation Modal */}
      {deleteTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-xl">
            <h3 className="text-base font-semibold text-slate-900">
              Permanently delete document?
            </h3>
            <p className="mt-2 text-xs leading-relaxed text-slate-600">
              Deleting <strong>{deleteTarget.title}</strong> will permanently remove:
            </p>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-slate-600">
              <li>All stored PDF version file(s) from private storage</li>
              <li>All extracted chunks and 384-d vector embeddings</li>
              <li>
                All assistant messages citing this document and their paired user
                questions
              </li>
            </ul>
            <p className="mt-2 text-xs font-medium text-red-700">
              This action cannot be undone.
            </p>

            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                disabled={deleting}
                onClick={() => setDeleteTarget(null)}
                className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={() => void confirmHardDelete()}
                className="rounded-lg bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"
              >
                {deleting ? 'Deleting...' : 'Delete permanently'}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
