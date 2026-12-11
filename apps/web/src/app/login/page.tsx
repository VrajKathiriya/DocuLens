import { AuthForm } from '@/components/AuthForm';
import { getSupabasePublicConfig } from '@/lib/supabase/config';

export const dynamic = 'force-dynamic';

export default function LoginPage() {
  const supabaseReady = Boolean(getSupabasePublicConfig());
  return <AuthForm mode="login" supabaseReady={supabaseReady} />;
}
