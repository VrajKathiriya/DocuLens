import { Router, type Request, type Response } from 'express';
import type { AppConfig } from '../config/env.js';
import { createServiceRoleClient } from '../lib/supabase.js';

/**
 * Health check router for Render cold-start detection and scheduled Supabase keep-alive.
 */
export function createHealthRouter(config: AppConfig): Router {
  const router = Router();

  router.get('/', (_req: Request, res: Response) => {
    res.status(200).json({
      ok: true,
      service: 'doculens-api',
      healthEndpoint: '/health',
    });
  });

  router.get('/health', async (req: Request, res: Response) => {
    const pingDb = req.query.ping === 'db';
    let dbStatus: 'skipped' | 'ok' | 'unconfigured' | 'error' = 'skipped';

    if (pingDb) {
      if (!config.supabaseConfigured) {
        dbStatus = 'unconfigured';
      } else if (config.supabaseServiceRoleKey) {
        try {
          const client = createServiceRoleClient(config);
          const { data, error } = await client.rpc('healthcheck');
          dbStatus = !error && data === true ? 'ok' : 'error';
        } catch {
          dbStatus = 'error';
        }
      } else {
        try {
          const authHealth = await fetch(`${config.supabaseUrl}/auth/v1/health`, {
            headers: { apikey: config.supabaseAnonKey },
          });
          dbStatus = authHealth.ok ? 'ok' : 'error';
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
