export interface SupabasePublicConfig {
  url: string;
  anonKey: string;
}

/**
 * Returns public Supabase configuration when both env vars are set, or null
 * so builds and unconfigured local boots fail gracefully with instructions.
 */
export function getSupabasePublicConfig(): SupabasePublicConfig | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();

  if (!url || !anonKey) {
    return null;
  }

  return { url, anonKey };
}
