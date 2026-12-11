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

export interface CitationDto {
  id: string;
  documentId: string | null;
  documentTitle: string;
  versionNo: number;
  pageStart: number;
  pageEnd: number;
  quote: string;
}

export interface ChatMessageDto {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  citations: CitationDto[];
}

export interface ConversationSummaryDto {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationDetailDto extends ConversationSummaryDto {
  messages: ChatMessageDto[];
}

export interface ChatTurnResult {
  conversation: ConversationSummaryDto;
  userMessage: ChatMessageDto;
  assistantMessage: ChatMessageDto;
  meta: {
    abstained: boolean;
    gatedBeforeLlm: boolean;
    rewrittenQuery: string | null;
    provider: 'groq' | 'cloudflare' | null;
    fallbackUsed: boolean;
    droppedCitationCount: number;
  };
}

export interface SourceChunkDto {
  id: string;
  chunkIndex: number;
  kind: 'text' | 'table';
  pageStart: number;
  pageEnd: number;
  content: string;
}

export interface DocumentSourceResponse {
  documentId: string;
  documentTitle: string;
  versionId: string;
  pageStart: number;
  pageEnd: number;
  chunks: SourceChunkDto[];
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

/**
 * Lists the signed-in user's saved conversations.
 */
export async function fetchConversations(
  accessToken: string
): Promise<ConversationSummaryDto[]> {
  const res = await fetch(`${getApiBaseUrl()}/api/conversations`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: 'no-store',
  });
  const payload = (await res.json()) as {
    conversations?: ConversationSummaryDto[];
    error?: string;
  };
  if (!res.ok) {
    throw new Error(payload.error || `Failed to load conversations (${res.status})`);
  }
  return payload.conversations ?? [];
}

/**
 * Fetches one conversation's messages and persisted snapshot citations.
 */
export async function fetchConversationDetail(
  accessToken: string,
  conversationId: string
): Promise<ConversationDetailDto> {
  const res = await fetch(
    `${getApiBaseUrl()}/api/conversations/${encodeURIComponent(conversationId)}`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: 'no-store',
    }
  );
  const payload = (await res.json()) as {
    conversation?: ConversationDetailDto;
    error?: string;
  };
  if (!res.ok || !payload.conversation) {
    throw new Error(payload.error || `Failed to load conversation (${res.status})`);
  }
  return payload.conversation;
}

/**
 * Sends a question to POST /api/chat and waits for the server-verified reply.
 */
export async function sendChatMessage(
  accessToken: string,
  params: {
    question: string;
    conversationId?: string;
    documentId?: string;
  }
): Promise<ChatTurnResult> {
  const res = await fetch(`${getApiBaseUrl()}/api/chat`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(params),
  });

  const payload = (await res.json()) as ChatTurnResult & { error?: string };
  if (!res.ok) {
    throw new Error(payload.error || `Chat request failed (${res.status})`);
  }
  return payload;
}

/**
 * Fetches active-version chunks intersecting a citation's page range for source inspection.
 */
export async function fetchDocumentSource(
  accessToken: string,
  documentId: string,
  pageStart: number,
  pageEnd: number
): Promise<DocumentSourceResponse> {
  const url = `${getApiBaseUrl()}/api/documents/${encodeURIComponent(documentId)}/source?pageStart=${pageStart}&pageEnd=${pageEnd}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: 'no-store',
  });
  const payload = (await res.json()) as DocumentSourceResponse & { error?: string };
  if (!res.ok) {
    throw new Error(payload.error || `Failed to load source chunks (${res.status})`);
  }
  return payload;
}
