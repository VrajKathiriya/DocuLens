import cors, { type CorsOptions } from 'cors';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import type { ChatServiceDeps } from './chat/service.js';
import type { AppConfig } from './config/env.js';
import { IngestionQueue } from './ingestion/queue.js';
import { createRequireAuth, type AuthVerifier } from './middleware/auth.js';
import { createChatRouter } from './routes/chat.js';
import { createDocumentsRouter } from './routes/documents.js';
import { createHealthRouter } from './routes/health.js';
import { createMeRouter } from './routes/me.js';

export interface AppDependencies {
  config: AppConfig;
  authVerifier?: AuthVerifier;
  ingestionQueue?: IngestionQueue;
  chatDeps?: ChatServiceDeps;
}

/**
 * Construct the configured Express application without binding a port.
 */
export function createApp({
  config,
  authVerifier,
  ingestionQueue,
  chatDeps,
}: AppDependencies): Express {
  const app = express();
  const queue = ingestionQueue ?? new IngestionQueue(config);

  app.disable('x-powered-by');
  app.use(helmet());

  const corsOptions: CorsOptions = {
    origin(origin, callback) {
      // Allow server-to-server requests (e.g. Render health checks, curl) with no Origin header
      if (!origin) {
        callback(null, true);
        return;
      }
      if (config.allowedOrigins.includes(origin)) {
        callback(null, true);
        return;
      }
      callback(new Error('Origin not allowed by CORS'));
    },
    credentials: true,
    allowedHeaders: ['Authorization', 'Content-Type'],
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  };

  app.use(cors(corsOptions));
  app.use(express.json({ limit: '1mb' }));

  app.use('/', createHealthRouter(config));

  const requireAuth = createRequireAuth(config, authVerifier);
  app.use('/api', requireAuth, createMeRouter());
  app.use('/api', requireAuth, createDocumentsRouter(config, queue));
  app.use('/api', requireAuth, createChatRouter(config, chatDeps));

  // 404 fallback
  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'Not found' });
  });

  // Safe global error handler (never logs document content, prompts, or tokens)
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    if (err.message === 'Origin not allowed by CORS') {
      res.status(403).json({ error: 'CORS origin denied' });
      return;
    }
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}
