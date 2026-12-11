import { Router, type Response } from 'express';
import { z } from 'zod';
import {
  ChatServiceError,
  getConversationDetail,
  handleChatTurn,
  listConversations,
  type ChatServiceDeps,
} from '../chat/service.js';
import type { AppConfig } from '../config/env.js';
import type { AuthenticatedRequest } from '../middleware/auth.js';
import { createUserRateLimiter } from '../middleware/rateLimit.js';

const uuidSchema = z.string().uuid();

const postChatSchema = z.object({
  question: z.string().trim().min(1, 'Please enter a question.').max(2000),
  conversationId: z.string().uuid().optional(),
  documentId: z.string().uuid().optional(),
});

function handleChatError(res: Response, err: unknown, fallbackMsg: string): void {
  if (err instanceof ChatServiceError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  res.status(500).json({ error: fallbackMsg });
}

/**
 * Chat and conversation history router, strictly scoped by caller JWT + RLS.
 */
export function createChatRouter(
  config: AppConfig,
  deps: ChatServiceDeps = {}
): Router {
  const router = Router();
  const chatRateLimit = createUserRateLimiter({
    windowMs: config.rateLimits.windowMs,
    maxRequests: config.rateLimits.chatMax,
    message: 'Chat rate limit reached.',
  });

  router.get('/conversations', async (req: AuthenticatedRequest, res: Response) => {
    const auth = req.auth;
    if (!auth) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    try {
      const conversations = await listConversations(auth.supabase);
      res.status(200).json({ conversations });
    } catch (err) {
      handleChatError(res, err, 'Failed to list conversations.');
    }
  });

  router.get('/conversations/:id', async (req: AuthenticatedRequest, res: Response) => {
    const auth = req.auth;
    if (!auth) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const idCheck = uuidSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid conversation ID.' });
      return;
    }

    try {
      const conversation = await getConversationDetail(auth.supabase, idCheck.data);
      res.status(200).json({ conversation });
    } catch (err) {
      handleChatError(res, err, 'Failed to fetch conversation.');
    }
  });

  router.post('/chat', chatRateLimit, async (req: AuthenticatedRequest, res: Response) => {
    const auth = req.auth;
    if (!auth) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const parsed = postChatSchema.safeParse(req.body);
    if (!parsed.success) {
      const msg = parsed.error.issues[0]?.message || 'Invalid chat request.';
      res.status(400).json({ error: msg });
      return;
    }

    try {
      const result = await handleChatTurn(
        {
          userId: auth.userId,
          userSupabase: auth.supabase,
          question: parsed.data.question,
          conversationId: parsed.data.conversationId,
          documentId: parsed.data.documentId,
          config,
        },
        deps
      );
      res.status(200).json(result);
    } catch (err) {
      handleChatError(res, err, 'Failed to answer question.');
    }
  });

  return router;
}
