import { Router, type Request, type Response } from 'express';
import type { AppConfig } from '../config/env.js';
import { createAnonSupabaseClient } from '../lib/supabase.js';

/**
 * Health check router for Render cold-start detection and scheduled Supabase keep-alive.
 */
export function createHealthRouter(config: AppConfig): Router {
  const router = Router();

  router.get('/health', async (req: Request, res: Response) => {
    const pingDb = req.query.ping === 'db';
    let dbStatus: 'skipped' | 'ok' | 'unconfigured' | 'error' = 'skipped';

    if (pingDb) {
      if (!config.supabaseConfigured) {
        dbStatus = 'unconfigured';
      } else {
        try {
          const client = createAnonSupabaseClient(config);
          const { error } = await client
            .from('documents')
            .select('id', { count: 'exact', head: true });
          dbStatus = error ? 'error' : 'ok';
        } catch {
          dbStatus = 'error';
        }
      }
    }

    res.status(200).json({
      ok: true,
      service: 'doculens-api',
      supabaseConfigured: config.supabaseConfigured,
      db: dbStatus,
      timestamp: new Date().toISOString(),
    });
  });

  return router;
}
