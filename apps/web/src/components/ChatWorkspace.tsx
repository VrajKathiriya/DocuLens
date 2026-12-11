'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  fetchConversationDetail,
  fetchConversations,
  sendChatMessage,
  type ChatMessageDto,
  type CitationDto,
  type ConversationSummaryDto,
  type DocumentSummaryDto,
} from '@/lib/api';
import { SafeAnswerText } from '@/components/SafeAnswerText';
import { SourceInspectorModal } from '@/components/SourceInspectorModal';

interface ChatWorkspaceProps {
  documents: DocumentSummaryDto[];
  getAccessToken: () => Promise<string | null>;
  refreshTrigger?: number;
}

function formatPages(start: number, end: number): string {
  return start === end ? `p. ${start}` : `pp. ${start}-${end}`;
}

export function ChatWorkspace({
  documents,
  getAccessToken,
  refreshTrigger = 0,
}: ChatWorkspaceProps) {
  const readyDocuments = documents.filter((d) => Boolean(d.activeVersion));

  const [conversations, setConversations] = useState<ConversationSummaryDto[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string>('');
  const [messages, setMessages] = useState<ChatMessageDto[]>([]);
  const [selectedDocId, setSelectedDocId] = useState<string>('');
  const [question, setQuestion] = useState('');
  const [loadingConv, setLoadingConv] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inspectedCitation, setInspectedCitation] = useState<CitationDto | null>(null);
  const threadEndRef = useRef<HTMLDivElement | null>(null);
  const activeConversationIdRef = useRef(activeConversationId);
  activeConversationIdRef.current = activeConversationId;

  const loadConversationList = useCallback(async () => {
    const token = await getAccessToken();
    if (!token) return;
    const list = await fetchConversations(token);
    setConversations(list);
  }, [getAccessToken]);

  useEffect(() => {
    let active = true;
    loadConversationList()
      .then(async () => {
        const currentId = activeConversationIdRef.current;
        if (!active || !currentId) return;
        const token = await getAccessToken();
        if (!token) return;
        try {
          const detail = await fetchConversationDetail(token, currentId);
          if (active) setMessages(detail.messages);
        } catch {
          if (active) {
            setActiveConversationId('');
            setMessages([]);
          }
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [loadConversationList, refreshTrigger, getAccessToken]);

  useEffect(() => {
    if (selectedDocId && !readyDocuments.some((d) => d.id === selectedDocId)) {
      setSelectedDocId('');
    }
  }, [readyDocuments, selectedDocId]);

  useEffect(() => {
    threadEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, sending]);

  async function handleSelectConversation(convId: string) {
    setError(null);
    setActiveConversationId(convId);
    if (!convId) {
      setMessages([]);
      return;
    }

    const token = await getAccessToken();
    if (!token) return;

    setLoadingConv(true);
    try {
      const detail = await fetchConversationDetail(token, convId);
      setMessages(detail.messages);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Failed to load conversation.'
      );
    } finally {
      setLoadingConv(false);
    }
  }

  function handleNewChat() {
    setActiveConversationId('');
    setMessages([]);
    setError(null);
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const trimmed = question.trim();
    if (!trimmed || sending) return;

    setError(null);
    const token = await getAccessToken();
    if (!token) {
      setError('Your session expired. Please sign in again.');
      return;
    }

    setSending(true);
    try {
      const result = await sendChatMessage(token, {
        question: trimmed,
        conversationId: activeConversationId || undefined,
        documentId: selectedDocId || undefined,
      });

      setQuestion('');
      setActiveConversationId(result.conversation.id);
      setMessages((prev) => [...prev, result.userMessage, result.assistantMessage]);
      setConversations((prev) => [
        result.conversation,
        ...prev.filter((c) => c.id !== result.conversation.id),
      ]);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Failed to answer question.'
      );
    } finally {
      setSending(false);
    }
  }

  return (
    <section className="flex h-[680px] flex-col rounded-xl border border-slate-200 bg-white shadow-sm">
      {/* Header & Controls */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900">
            Grounded Document Chat
          </h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Answers cite active document versions with server-verified quotes.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Filter search scope by document"
            value={selectedDocId}
            onChange={(e) => setSelectedDocId(e.target.value)}
            className="max-w-[190px] rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-700"
          >
            <option value="">All active docs ({readyDocuments.length})</option>
            {readyDocuments.map((doc) => (
              <option key={doc.id} value={doc.id}>
                {doc.title}
              </option>
            ))}
          </select>

          <select
            aria-label="Select conversation"
            value={activeConversationId}
            onChange={(e) => void handleSelectConversation(e.target.value)}
            className="max-w-[190px] rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-700"
          >
            <option value="">Current / New chat</option>
            {conversations.map((conv) => (
              <option key={conv.id} value={conv.id}>
                {conv.title}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={handleNewChat}
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            New chat
          </button>
        </div>
      </div>

      {/* Message Thread */}
      <div className="flex-1 space-y-4 overflow-y-auto p-5">
        {loadingConv ? (
          <p className="py-12 text-center text-xs text-slate-500">
            Loading conversation...
          </p>
        ) : messages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center text-center">
            <div className="max-w-md rounded-xl border border-dashed border-slate-300 bg-slate-50 p-6">
              <p className="text-sm font-medium text-slate-800">
                Ask a question about your PDFs
              </p>
              <p className="mt-1.5 text-xs leading-relaxed text-slate-500">
                {readyDocuments.length > 0
                  ? `${readyDocuments.length} ready ${readyDocuments.length === 1 ? 'document is' : 'documents are'} indexed. Every claim is verified against retrieved chunks, or DocuLens abstains if evidence is missing.`
                  : 'Upload and wait for a PDF on the left to become Ready before asking questions.'}
              </p>
            </div>
          </div>
        ) : (
          messages.map((msg) => {
            const isUser = msg.role === 'user';
            return (
              <div
                key={msg.id}
                className={`flex ${isUser ? 'justify-end' : 'justify-start'}`}
              >
                <div
                  className={`max-w-[88%] rounded-2xl px-4 py-3 ${
                    isUser
                      ? 'bg-slate-900 text-sm text-white'
                      : 'border border-slate-200 bg-slate-50 text-slate-900'
                  }`}
                >
                  {isUser ? (
                    <p className="whitespace-pre-wrap leading-relaxed">
                      {msg.content}
                    </p>
                  ) : (
                    <>
                      <SafeAnswerText text={msg.content} />

                      {msg.citations.length > 0 && (
                        <div className="mt-3 space-y-2 border-t border-slate-200 pt-2.5">
                          <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                            Verified Sources ({msg.citations.length}) — click to inspect
                          </p>
                          {msg.citations.map((cit) => (
                            <button
                              key={cit.id}
                              type="button"
                              onClick={() => setInspectedCitation(cit)}
                              className="block w-full rounded-lg border border-slate-200 bg-white p-2.5 text-left transition hover:border-slate-400 hover:bg-slate-50"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-medium text-slate-700">
                                <span className="truncate">{cit.documentTitle}</span>
                                <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-slate-600">
                                  v{cit.versionNo} &middot;{' '}
                                  {formatPages(cit.pageStart, cit.pageEnd)}
                                </span>
                              </div>
                              <p className="mt-1 line-clamp-2 font-mono text-[11px] text-slate-600">
                                &ldquo;{cit.quote}&rdquo;
                              </p>
                            </button>
                          ))}
                        </div>
                      )}
                    </>
                  )}
                </div>
              </div>
            );
          })
        )}

        {sending && (
          <div className="flex justify-start">
            <div className="rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-600">
              Searching documents &amp; verifying verbatim citations...
            </div>
          </div>
        )}

        <div ref={threadEndRef} />
      </div>

      {/* Error & Input Bar */}
      <div className="border-t border-slate-200 p-4">
        {error && (
          <div
            role="alert"
            className="mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
          >
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="flex gap-2">
          <input
            type="text"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            disabled={sending || readyDocuments.length === 0}
            placeholder={
              readyDocuments.length > 0
                ? 'Ask a question grounded in your documents...'
                : 'Wait for a PDF to become Ready first...'
            }
            maxLength={2000}
            className="flex-1 rounded-lg border border-slate-300 px-3.5 py-2 text-sm text-slate-900 outline-none transition focus:border-slate-900 focus:ring-2 focus:ring-slate-900/10 disabled:bg-slate-50 disabled:text-slate-400"
          />
          <button
            type="submit"
            disabled={sending || !question.trim() || readyDocuments.length === 0}
            className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {sending ? 'Verifying...' : 'Ask'}
          </button>
        </form>
      </div>

      <SourceInspectorModal
        citation={inspectedCitation}
        getAccessToken={getAccessToken}
        onClose={() => setInspectedCitation(null)}
      />
    </section>
  );
}
