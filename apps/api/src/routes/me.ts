import { Router, type Response } from 'express';
import type { AuthenticatedRequest } from '../middleware/auth.js';

/**
 * Authenticated identity & RLS smoke-check route.
 */
export function createMeRouter(): Router {
  const router = Router();

  router.get('/me', async (req: AuthenticatedRequest, res: Response) => {
    const auth = req.auth;
    if (!auth) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    // Query documents via the per-request user-scoped client to prove RLS access works.
    const { count, error } = await auth.supabase
      .from('documents')
      .select('id', { count: 'exact', head: true });

    if (error) {
      res.status(500).json({
        error: 'Database check failed. Verify Supabase migrations are applied.',
      });
      return;
    }

    res.status(200).json({
      user: {
        id: auth.userId,
        email: auth.email,
      },
      documentCount: count ?? 0,
    });
  });

  return router;
}
