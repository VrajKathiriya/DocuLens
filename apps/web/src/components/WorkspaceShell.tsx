'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import {
  fetchBackendMe,
  waitForBackendWakeup,
  type DocumentSummaryDto,
  type MeResponse,
} from '@/lib/api';
import { createBrowserSupabaseClient } from '@/lib/supabase/client';
import { ChatWorkspace } from '@/components/ChatWorkspace';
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
  const [documents, setDocuments] = useState<DocumentSummaryDto[]>([]);
  const [readyDocCount, setReadyDocCount] = useState<number>(0);
  const [chatRefreshTrigger, setChatRefreshTrigger] = useState<number>(0);
  const [retrySeq, setRetrySeq] = useState<number>(0);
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
    setDocuments(docs);
    setReadyDocCount(docs.filter((d) => Boolean(d.activeVersion)).length);
  }, []);

  const handleDocumentDeleted = useCallback(() => {
    setChatRefreshTrigger((n) => n + 1);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setBackendStatus({ state: 'checking' });

    async function verifyConnection() {
      try {
        await waitForBackendWakeup({
          signal: controller.signal,
          maxWaitMs: 65_000,
          onWaking: () => {
            if (!controller.signal.aborted) {
              setBackendStatus({ state: 'waking' });
            }
          },
        });
        const token = await getAccessToken();
        if (!token) {
          throw new Error('Active session token not found.');
        }

        const me = await fetchBackendMe(token);
        if (!controller.signal.aborted) {
          setReadyDocCount(me.documentCount);
          setBackendStatus({ state: 'ready', me });
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          setBackendStatus({
            state: 'error',
            message:
              err instanceof Error
                ? err.message
                : 'Unable to reach Express backend.',
          });
        }
      }
    }

    void verifyConnection();

    return () => {
      controller.abort();
    };
  }, [getAccessToken, retrySeq]);

  async function handleSignOut() {
    if (signingOut) return;
    setSigningOut(true);
    let navigating = false;
    try {
      const supabase = createBrowserSupabaseClient();
      if (supabase) {
        await supabase.auth.signOut();
      }
      navigating = true;
      router.replace('/login');
      router.refresh();
    } catch {
      setSigningOut(false);
    } finally {
      if (!navigating) {
        setSigningOut(false);
      }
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
              aria-busy={signingOut}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {signingOut && (
                <span
                  aria-hidden="true"
                  className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-slate-400/40 border-t-slate-700"
                />
              )}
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
              <span className="animate-pulse rounded-full bg-amber-100 px-3 py-1 text-xs font-medium text-amber-800">
                Waking up backend server (free-tier cold start can take ~50s)...
              </span>
            )}
            {backendStatus.state === 'ready' && (
              <span className="rounded-full bg-emerald-100 px-3 py-1 text-xs font-medium text-emerald-800">
                API Connected
              </span>
            )}
            {backendStatus.state === 'error' && (
              <div className="flex items-center gap-2">
                <span className="rounded-full bg-red-100 px-3 py-1 text-xs font-medium text-red-800">
                  API unavailable: {backendStatus.message}
                </span>
                <button
                  type="button"
                  onClick={() => setRetrySeq((n) => n + 1)}
                  className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  Retry
                </button>
              </div>
            )}
          </div>
        </section>

        {/* Main 2-column workspace */}
        <div className="grid flex-1 gap-6 lg:grid-cols-12">
          <div className="lg:col-span-5">
            <DocumentLibrary
              getAccessToken={getAccessToken}
              onDocumentsChange={handleDocumentsChange}
              onDocumentDeleted={handleDocumentDeleted}
            />
          </div>

          <div className="lg:col-span-7">
            <ChatWorkspace
              documents={documents}
              getAccessToken={getAccessToken}
              refreshTrigger={chatRefreshTrigger}
            />
          </div>
        </div>
      </main>
    </div>
  );
}
