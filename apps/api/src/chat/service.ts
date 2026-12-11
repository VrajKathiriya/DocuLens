import type { AppConfig } from '../config/env.js';
import type { TypedSupabaseClient } from '../lib/supabase.js';
import {
  generateGroundedAnswer,
  LlmProviderError,
  type GroundedGenerationResult,
} from '../llm/provider.js';
import {
  ABSTAIN_MESSAGE,
  verifyGroundedReply,
  type ContextChunk,
} from '../llm/quoteVerifier.js';
import { retrieveRelevantChunks, type RetrievalDeps } from './retrieval.js';
import { rewriteFollowupQuestion, type ConversationTurn } from './rewriteQuestion.js';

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

export interface ChatServiceDeps {
  retrievalDeps?: RetrievalDeps;
  rewriteQuestion?: typeof rewriteFollowupQuestion;
  generateAnswer?: (
    question: string,
    chunks: ContextChunk[],
    config: AppConfig
  ) => Promise<GroundedGenerationResult>;
}

export class ChatServiceError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ChatServiceError';
    this.status = status;
  }
}

export async function listConversations(
  userSupabase: TypedSupabaseClient
): Promise<ConversationSummaryDto[]> {
  const { data, error } = await userSupabase
    .from('conversations')
    .select('id, title, created_at, updated_at')
    .order('updated_at', { ascending: false })
    .limit(50);

  if (error) {
    throw new ChatServiceError(500, 'Failed to load conversations.');
  }

  return (data ?? []).map((row) => ({
    id: row.id as string,
    title: row.title as string,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  }));
}

export async function getConversationDetail(
  userSupabase: TypedSupabaseClient,
  conversationId: string
): Promise<ConversationDetailDto> {
  const { data: conv, error: convErr } = await userSupabase
    .from('conversations')
    .select('id, title, created_at, updated_at')
    .eq('id', conversationId)
    .maybeSingle();

  if (convErr) {
    throw new ChatServiceError(500, 'Failed to load conversation.');
  }
  if (!conv) {
    throw new ChatServiceError(404, 'Conversation not found.');
  }

  const { data: msgRows, error: msgErr } = await userSupabase
    .from('messages')
    .select('id, role, content, created_at')
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: true });

  if (msgErr) {
    throw new ChatServiceError(500, 'Failed to load conversation messages.');
  }

  const messageIds = (msgRows ?? []).map((m) => m.id as string);
  const citationsByMsg = new Map<string, CitationDto[]>();

  if (messageIds.length > 0) {
    const { data: citRows, error: citErr } = await userSupabase
      .from('message_citations')
      .select(
        'id, message_id, document_id, document_title, version_no, page_start, page_end, quote'
      )
      .in('message_id', messageIds)
      .order('created_at', { ascending: true });

    if (citErr) {
      throw new ChatServiceError(500, 'Failed to load message citations.');
    }

    for (const c of citRows ?? []) {
      const msgId = c.message_id as string;
      const list = citationsByMsg.get(msgId) ?? [];
      list.push({
        id: c.id as string,
        documentId: (c.document_id as string | null) ?? null,
        documentTitle: c.document_title as string,
        versionNo: c.version_no as number,
        pageStart: c.page_start as number,
        pageEnd: c.page_end as number,
        quote: c.quote as string,
      });
      citationsByMsg.set(msgId, list);
    }
  }

  return {
    id: conv.id as string,
    title: conv.title as string,
    createdAt: conv.created_at as string,
    updatedAt: conv.updated_at as string,
    messages: (msgRows ?? []).map((m) => ({
      id: m.id as string,
      role: m.role as 'user' | 'assistant',
      content: m.content as string,
      createdAt: m.created_at as string,
      citations: citationsByMsg.get(m.id as string) ?? [],
    })),
  };
}

/**
 * Executes one grounded RAG chat turn: optional follow-up rewrite -> hybrid
 * retrieval -> raw relevance abstention gate -> LLM generation -> quote
 * verification -> persistent conversation/messages/citations storage.
 */
export async function handleChatTurn(
  params: {
    userId: string;
    userSupabase: TypedSupabaseClient;
    question: string;
    conversationId?: string;
    documentId?: string;
    config: AppConfig;
  },
  deps: ChatServiceDeps = {}
): Promise<ChatTurnResult> {
  const { userId, userSupabase, conversationId, documentId, config } = params;
  const cleanQuestion = params.question.trim();

  // 1. Validate optional document filter is ready for search
  if (documentId) {
    const { data: doc, error: docErr } = await userSupabase
      .from('documents')
      .select('id, current_version_id')
      .eq('id', documentId)
      .maybeSingle();

    if (docErr) {
      throw new ChatServiceError(500, 'Failed to verify document filter.');
    }
    if (!doc) {
      throw new ChatServiceError(404, 'Selected document not found.');
    }
    if (!doc.current_version_id) {
      throw new ChatServiceError(
        409,
        'Selected document is still processing or failed ingestion.'
      );
    }
  }

  // 2. Load existing conversation + recent turns (or create conversation lazily after validation)
  let existingConversation: ConversationSummaryDto | null = null;
  let recentHistory: ConversationTurn[] = [];

  if (conversationId) {
    const { data: conv, error: convErr } = await userSupabase
      .from('conversations')
      .select('id, title, created_at, updated_at')
      .eq('id', conversationId)
      .maybeSingle();

    if (convErr) {
      throw new ChatServiceError(500, 'Failed to load conversation.');
    }
    if (!conv) {
      throw new ChatServiceError(404, 'Conversation not found.');
    }

    existingConversation = {
      id: conv.id as string,
      title: conv.title as string,
      createdAt: conv.created_at as string,
      updatedAt: conv.updated_at as string,
    };

    const { data: recentRows, error: histErr } = await userSupabase
      .from('messages')
      .select('role, content')
      .eq('conversation_id', conversationId)
      .order('created_at', { ascending: false })
      .limit(6);

    if (histErr) {
      throw new ChatServiceError(500, 'Failed to load conversation history.');
    }

    recentHistory = (recentRows ?? [])
      .reverse()
      .map((r) => ({
        role: r.role as 'user' | 'assistant',
        content: r.content as string,
      }));
  }

  // 3. Rewrite follow-up only when prior turns exist
  const rewriteFn = deps.rewriteQuestion ?? rewriteFollowupQuestion;
  const rewriteResult = await rewriteFn(cleanQuestion, recentHistory, config);

  // 4. Hybrid retrieval + raw relevance abstention gate
  const retrieval = await retrieveRelevantChunks(
    {
      userSupabase,
      searchQuery: rewriteResult.searchQuery,
      documentId,
      config,
    },
    deps.retrievalDeps
  );

  // 5. Generate & verify grounded answer (skipping LLM if abstained pre-LLM)
  let finalAnswer = ABSTAIN_MESSAGE;
  let abstained = true;
  let verifiedCitations: Array<{
    documentId: string;
    documentTitle: string;
    versionNo: number;
    pageStart: number;
    pageEnd: number;
    quote: string;
  }> = [];
  let provider: 'groq' | 'cloudflare' | null = null;
  let fallbackUsed = false;
  let droppedCitationCount = 0;

  if (!retrieval.abstainedBeforeLlm) {
    const generateFn = deps.generateAnswer ?? generateGroundedAnswer;
    let generated: GroundedGenerationResult;
    try {
      generated = await generateFn(
        rewriteResult.searchQuery,
        retrieval.chunks,
        config
      );
    } catch (err) {
      if (err instanceof LlmProviderError && (err.status === 429 || err.retryable)) {
        throw new ChatServiceError(
          503,
          'The AI answer provider is temporarily rate-limited or busy. Please try again in a moment.'
        );
      }
      throw new ChatServiceError(
        503,
        'Unable to reach the AI answer provider right now. Please try again shortly.'
      );
    }

    provider = generated.provider;
    fallbackUsed = generated.fallbackUsed;

    const verified = verifyGroundedReply(generated.reply, retrieval.chunks);
    finalAnswer = verified.answer;
    abstained = verified.abstained;
    droppedCitationCount = verified.droppedCitationCount;
    verifiedCitations = verified.citations.map((c) => ({
      documentId: c.documentId,
      documentTitle: c.documentTitle,
      versionNo: c.versionNo,
      pageStart: c.pageStart,
      pageEnd: c.pageEnd,
      quote: c.quote,
    }));
  }

  // 6. Persist conversation, user turn, assistant turn, and snapshot citations
  let conversation = existingConversation;
  if (!conversation) {
    const title = cleanQuestion.replace(/\s+/g, ' ').slice(0, 80) || 'New conversation';
    const { data: createdConv, error: createConvErr } = await userSupabase
      .from('conversations')
      .insert({ user_id: userId, title })
      .select('id, title, created_at, updated_at')
      .single();

    if (createConvErr || !createdConv) {
      throw new ChatServiceError(500, 'Failed to create conversation.');
    }

    conversation = {
      id: createdConv.id as string,
      title: createdConv.title as string,
      createdAt: createdConv.created_at as string,
      updatedAt: createdConv.updated_at as string,
    };
  }

  const { data: userMsgRow, error: userMsgErr } = await userSupabase
    .from('messages')
    .insert({
      conversation_id: conversation.id,
      user_id: userId,
      role: 'user',
      content: cleanQuestion,
    })
    .select('id, role, content, created_at')
    .single();

  if (userMsgErr || !userMsgRow) {
    throw new ChatServiceError(500, 'Failed to save user message.');
  }

  const { data: assistantMsgRow, error: assistantMsgErr } = await userSupabase
    .from('messages')
    .insert({
      conversation_id: conversation.id,
      user_id: userId,
      role: 'assistant',
      content: finalAnswer,
    })
    .select('id, role, content, created_at')
    .single();

  if (assistantMsgErr || !assistantMsgRow) {
    await userSupabase.from('messages').delete().eq('id', userMsgRow.id);
    throw new ChatServiceError(500, 'Failed to save assistant response.');
  }

  let savedCitations: CitationDto[] = [];
  if (verifiedCitations.length > 0) {
    const { data: citRows, error: citErr } = await userSupabase
      .from('message_citations')
      .insert(
        verifiedCitations.map((c) => ({
          message_id: assistantMsgRow.id as string,
          user_id: userId,
          document_id: c.documentId,
          document_title: c.documentTitle,
          version_no: c.versionNo,
          page_start: c.pageStart,
          page_end: c.pageEnd,
          quote: c.quote,
        }))
      )
      .select(
        'id, document_id, document_title, version_no, page_start, page_end, quote'
      );

    if (citErr) {
      throw new ChatServiceError(500, 'Failed to save answer citations.');
    }

    savedCitations = (citRows ?? []).map((c) => ({
      id: c.id as string,
      documentId: (c.document_id as string | null) ?? null,
      documentTitle: c.document_title as string,
      versionNo: c.version_no as number,
      pageStart: c.page_start as number,
      pageEnd: c.page_end as number,
      quote: c.quote as string,
    }));
  }

  await userSupabase
    .from('conversations')
    .update({ updated_at: new Date().toISOString() })
    .eq('id', conversation.id);

  return {
    conversation,
    userMessage: {
      id: userMsgRow.id as string,
      role: 'user',
      content: userMsgRow.content as string,
      createdAt: userMsgRow.created_at as string,
      citations: [],
    },
    assistantMessage: {
      id: assistantMsgRow.id as string,
      role: 'assistant',
      content: assistantMsgRow.content as string,
      createdAt: assistantMsgRow.created_at as string,
      citations: savedCitations,
    },
    meta: {
      abstained,
      gatedBeforeLlm: retrieval.abstainedBeforeLlm,
      rewrittenQuery: rewriteResult.rewritten ? rewriteResult.searchQuery : null,
      provider,
      fallbackUsed,
      droppedCitationCount,
    },
  };
}
