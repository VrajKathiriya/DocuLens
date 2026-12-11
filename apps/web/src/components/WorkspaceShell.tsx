'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import {
  checkBackendHealth,
  fetchBackendMe,
  type DocumentSummaryDto,
  type MeResponse,
} from '@/lib/api';
import { createBrowserSupabaseClient } from '@/lib/supabase/client';
import { DocumentLibrary } from '@/components/DocumentLibrary';

interface WorkspaceShellProps {
  userEmail: string;
}

type BackendStatus =
  | { state: 'checking' }
  | { state: 'waking' }
  | { state: 'ready'; me: MeResponse }
  | { state: 'error'; message: string };

export function WorkspaceShell({ userEmail }: WorkspaceShellProps) {
  const router = useRouter();
  const [backendStatus, setBackendStatus] = useState<BackendStatus>({
    state: 'checking',
  });
  const [readyDocCount, setReadyDocCount] = useState<number>(0);
  const [signingOut, setSigningOut] = useState(false);

  const getAccessToken = useCallback(async (): Promise<string | null> => {
    const supabase = createBrowserSupabaseClient();
    if (!supabase) return null;
    const {
      data: { session },
    } = await supabase.auth.getSession();
    return session?.access_token ?? null;
  }, []);

  const handleDocumentsChange = useCallback((docs: DocumentSummaryDto[]) => {
    setReadyDocCount(docs.filter((d) => Boolean(d.activeVersion)).length);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const wakeTimer = setTimeout(() => {
      if (!cancelled) {
        setBackendStatus((prev) =>
          prev.state === 'checking' ? { state: 'waking' } : prev
        );
      }
    }, 2000);

    async function verifyConnection() {
      try {
        await checkBackendHealth(15000);
        const token = await getAccessToken();
        if (!token) {
          throw new Error('Active session token not found.');
        }

        const me = await fetchBackendMe(token);
        if (!cancelled) {
          setReadyDocCount(me.documentCount);
          setBackendStatus({ state: 'ready', me });
        }
      } catch (err) {
        if (!cancelled) {
          setBackendStatus({
            state: 'error',
            message:
              err instanceof Error
                ? err.message
                : 'Unable to reach Express backend.',
          });
        }
      } finally {
        clearTimeout(wakeTimer);
      }
    }

    void verifyConnection();

    return () => {
      cancelled = true;
      clearTimeout(wakeTimer);
    };
  }, [getAccessToken]);

  async function handleSignOut() {
    setSigningOut(true);
    try {
      const supabase = createBrowserSupabaseClient();
      if (supabase) {
        await supabase.auth.signOut();
      }
      router.push('/login');
      router.refresh();
    } finally {
      setSigningOut(false);
    }
  }

  return (
    <div className="flex min-h-screen flex-col">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-4 py-3.5 sm:px-6">
          <div className="flex items-center gap-3">
            <span className="text-lg font-semibold tracking-tight text-slate-900">
              DocuLens
            </span>
            <span className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-xs font-medium text-slate-600">
              {readyDocCount} indexed {readyDocCount === 1 ? 'doc' : 'docs'}
            </span>
          </div>

          <div className="flex items-center gap-4">
            <span className="hidden text-sm text-slate-600 sm:inline">
              {userEmail}
            </span>
            <button
              type="button"
              onClick={handleSignOut}
              disabled={signingOut}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
            >
              {signingOut ? 'Signing out...' : 'Sign out'}
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-6 px-4 py-6 sm:px-6">
        {/* Backend connection + Render cold-start status */}
        <section className="rounded-xl border border-slate-200 bg-white px-5 py-3.5 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-slate-600">
              Tenant-isolated RAG workspace (Row Level Security + private
              storage)
            </p>

            {backendStatus.state === 'checking' && (
              <span className="rounded-full bg-slate-100 px-3 py-1 text-xs font-medium text-slate-700">
                Connecting to API...
              </span>
            )}
            {backendStatus.state === 'waking' && (
              <span className="rounded-full bg-amber-100 px-3 py-1 text-xs font-medium text-amber-800">
                Waking up backend server (free-tier cold start)...
              </span>
            )}
            {backendStatus.state === 'ready' && (
              <span className="rounded-full bg-emerald-100 px-3 py-1 text-xs font-medium text-emerald-800">
                API Connected
              </span>
            )}
            {backendStatus.state === 'error' && (
              <span className="rounded-full bg-red-100 px-3 py-1 text-xs font-medium text-red-800">
                API check failed: {backendStatus.message}
              </span>
            )}
          </div>
        </section>

        {/* Main 2-column workspace */}
        <div className="grid flex-1 gap-6 lg:grid-cols-12">
          <div className="lg:col-span-5">
            <DocumentLibrary
              getAccessToken={getAccessToken}
              onDocumentsChange={handleDocumentsChange}
            />
          </div>

          <section className="flex flex-col rounded-xl border border-slate-200 bg-white p-6 shadow-sm lg:col-span-7">
            <h2 className="text-base font-semibold text-slate-900">
              Grounded Document Chat
            </h2>
            <p className="mt-2 text-sm text-slate-600">
              Ask questions across all active documents. Every answer cites
              document title, version, page range, and a server-verified
              verbatim quote—or abstains when evidence is missing.
            </p>
            <div className="mt-6 rounded-lg border border-dashed border-slate-300 bg-slate-50 p-5 text-xs text-slate-600">
              {readyDocCount > 0 ? (
                <>
                  <strong>{readyDocCount}</strong> ready{' '}
                  {readyDocCount === 1 ? 'document is' : 'documents are'} indexed
                  and chunked in pgvector + full-text search. Hybrid RAG chat
                  arrives in Phase 4.
                </>
              ) : (
                <>
                  Upload a PDF on the left to test extraction, table chunking,
                  and embeddings. Hybrid RAG chat arrives in Phase 4.
                </>
              )}
            </div>
          </section>
        </div>
      </main>
    </div>
  );
}
