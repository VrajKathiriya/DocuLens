export interface HealthResponse {
  ok: boolean;
  service: string;
  supabaseConfigured: boolean;
  db: string;
  timestamp: string;
}

export interface MeResponse {
  user: {
    id: string;
    email: string | null;
  };
  documentCount: number;
}

export function getApiBaseUrl(): string {
  const configured = process.env.NEXT_PUBLIC_API_URL?.trim();
  return (configured && configured.replace(/\/+$/, '')) || 'http://localhost:4000';
}

/**
 * Checks Express backend availability with an explicit timeout so the UI
 * can show a friendly Render wake-up message on cold starts.
 */
export async function checkBackendHealth(timeoutMs = 5000): Promise<HealthResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${getApiBaseUrl()}/health`, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Health check failed with status ${res.status}`);
    }
    return (await res.json()) as HealthResponse;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Calls GET /api/me using the caller's Supabase access token to verify
 * Express JWT validation and per-request RLS database queries.
 */
export async function fetchBackendMe(accessToken: string): Promise<MeResponse> {
  const res = await fetch(`${getApiBaseUrl()}/api/me`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
    cache: 'no-store',
  });

  const payload = (await res.json()) as MeResponse & { error?: string };
  if (!res.ok) {
    throw new Error(payload.error || `Backend request failed (${res.status})`);
  }
  return payload;
}
