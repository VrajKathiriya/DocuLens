'use client';

import { useEffect, useState } from 'react';
import {
  fetchDocumentSource,
  type CitationDto,
  type DocumentSourceResponse,
} from '@/lib/api';

interface SourceInspectorModalProps {
  citation: CitationDto | null;
  getAccessToken: () => Promise<string | null>;
  onClose: () => void;
}

function formatPages(start: number, end: number): string {
  return start === end ? `p. ${start}` : `pp. ${start}-${end}`;
}

export function SourceInspectorModal({
  citation,
  getAccessToken,
  onClose,
}: SourceInspectorModalProps) {
  const [loading, setLoading] = useState(false);
  const [source, setSource] = useState<DocumentSourceResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!citation) return;
    let active = true;
    setSource(null);
    setError(null);

    if (!citation.documentId) {
      setError('Source document is no longer active; showing snapshot citation only.');
      return;
    }

    setLoading(true);
    getAccessToken()
      .then((token) => {
        if (!token) throw new Error('Session expired.');
        return fetchDocumentSource(
          token,
          citation.documentId!,
          citation.pageStart,
          citation.pageEnd
        );
      })
      .then((data) => {
        if (active) setSource(data);
      })
      .catch((err) => {
        if (active) {
          setError(
            err instanceof Error ? err.message : 'Unable to load source page.'
          );
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [citation, getAccessToken]);

  if (!citation) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="source-modal-title"
    >
      <div className="flex max-h-[85vh] w-full max-w-2xl flex-col rounded-2xl border border-slate-200 bg-white shadow-xl">
        <div className="flex items-start justify-between gap-4 border-b border-slate-200 px-5 py-4">
          <div>
            <h3
              id="source-modal-title"
              className="text-sm font-semibold text-slate-900"
            >
              {citation.documentTitle}
            </h3>
            <p className="mt-0.5 text-xs text-slate-500">
              Version v{citation.versionNo} &middot;{' '}
              {formatPages(citation.pageStart, citation.pageEnd)}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50"
          >
            Close
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          <div className="rounded-lg border border-emerald-200 bg-emerald-50/70 p-3.5">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-emerald-800">
              Verified Verbatim Quote
            </p>
            <p className="mt-1 whitespace-pre-wrap font-mono text-xs text-slate-900">
              &ldquo;{citation.quote}&rdquo;
            </p>
          </div>

          {loading && (
            <p className="text-xs text-slate-500">Loading page excerpts...</p>
          )}

          {error && (
            <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">
              {error}
            </p>
          )}

          {source && (
            <div className="space-y-3">
              <p className="text-xs font-semibold text-slate-700">
                Extracted Active-Version Context ({formatPages(source.pageStart, source.pageEnd)})
              </p>
              {source.chunks.length === 0 ? (
                <p className="text-xs text-slate-500">
                  No chunks found for this page range in the active version.
                </p>
              ) : (
                source.chunks.map((chunk) => (
                  <div
                    key={chunk.id}
                    className="rounded-lg border border-slate-200 bg-slate-50 p-3"
                  >
                    <div className="mb-1.5 flex items-center justify-between text-[11px] text-slate-500">
                      <span className="uppercase">{chunk.kind}</span>
                      <span>{formatPages(chunk.pageStart, chunk.pageEnd)}</span>
                    </div>
                    <pre className="whitespace-pre-wrap font-sans text-xs leading-relaxed text-slate-800">
                      {chunk.content}
                    </pre>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
