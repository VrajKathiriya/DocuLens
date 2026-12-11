import { redirect } from 'next/navigation';
import { WorkspaceShell } from '@/components/WorkspaceShell';
import { getSupabasePublicConfig } from '@/lib/supabase/config';
import { createServerSupabaseClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

export default async function HomePage() {
  const config = getSupabasePublicConfig();

  if (!config) {
    return (
      <main className="flex min-h-screen items-center justify-center px-4 py-12">
        <div className="w-full max-w-lg rounded-2xl border border-amber-200 bg-white p-8 shadow-sm">
          <h1 className="text-xl font-semibold text-slate-900">
            DocuLens Setup Required
          </h1>
          <p className="mt-2 text-sm text-slate-600">
            Create <code>apps/web/.env.local</code> with your public Supabase
            project keys and backend API URL, then restart the dev server:
          </p>
          <pre className="mt-4 overflow-x-auto rounded-lg bg-slate-900 p-4 text-xs text-slate-100">
{`NEXT_PUBLIC_SUPABASE_URL=https://qeocrcbvkvfnswpbntal.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=<your-anon-key>
NEXT_PUBLIC_API_URL=http://localhost:4000`}
          </pre>
        </div>
      </main>
    );
  }

  const supabase = await createServerSupabaseClient();
  if (!supabase) {
    redirect('/login');
  }

  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect('/login');
  }

  return <WorkspaceShell userEmail={user.email ?? 'Signed-in user'} />;
}
