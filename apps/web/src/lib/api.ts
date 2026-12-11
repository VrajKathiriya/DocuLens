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

/**
 * Lists the signed-in user's documents and version statuses.
 */
export async function fetchDocuments(
  accessToken: string
): Promise<DocumentSummaryDto[]> {
  const res = await fetch(`${getApiBaseUrl()}/api/documents`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
    cache: 'no-store',
  });

  const payload = (await res.json()) as {
    documents?: DocumentSummaryDto[];
    error?: string;
  };
  if (!res.ok) {
    throw new Error(payload.error || `Failed to load documents (${res.status})`);
  }
  return payload.documents ?? [];
}

/**
 * Uploads a PDF to Express for private storage and background RAG ingestion.
 */
export async function uploadDocument(
  accessToken: string,
  file: File
): Promise<DocumentSummaryDto> {
  const form = new FormData();
  form.append('file', file);

  const res = await fetch(`${getApiBaseUrl()}/api/documents`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
    body: form,
  });

  const payload = (await res.json()) as {
    document?: DocumentSummaryDto;
    error?: string;
  };
  if (!res.ok || !payload.document) {
    throw new Error(payload.error || `Upload failed (${res.status})`);
  }
  return payload.document;
}
