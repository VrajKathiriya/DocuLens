import type { NextFunction, Request, Response } from 'express';
import type { AppConfig } from '../config/env.js';
import {
  createAnonSupabaseClient,
  createUserSupabaseClient,
  type TypedSupabaseClient,
} from '../lib/supabase.js';

export interface AuthContext {
  userId: string;
  email: string | null;
  accessToken: string;
  supabase: TypedSupabaseClient;
}

export interface AuthenticatedRequest extends Request {
  auth?: AuthContext;
}

export interface AuthVerifier {
  verifyToken(accessToken: string): Promise<{ userId: string; email: string | null } | null>;
  createUserClient(accessToken: string): TypedSupabaseClient;
}

/**
 * Default AuthVerifier backed by Supabase Auth + per-request RLS client.
 */
export function createSupabaseAuthVerifier(config: AppConfig): AuthVerifier {
  const anonClient = createAnonSupabaseClient(config);

  return {
    async verifyToken(accessToken: string) {
      const { data, error } = await anonClient.auth.getUser(accessToken);
      if (error || !data.user) {
        return null;
      }
      return {
        userId: data.user.id,
        email: data.user.email ?? null,
      };
    },
    createUserClient(accessToken: string) {
      return createUserSupabaseClient(config, accessToken);
    },
  };
}

/**
 * Express middleware that verifies the Bearer access token and attaches a
 * per-request RLS-scoped Supabase client to req.auth.
 */
export function createRequireAuth(
  config: AppConfig,
  verifierOverride?: AuthVerifier
) {
  return async function requireAuth(
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    if (!verifierOverride && !config.supabaseConfigured) {
      res.status(503).json({
        error: 'Authentication service is not configured yet.',
      });
      return;
    }

    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Missing or invalid Authorization header.' });
      return;
    }

    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      res.status(401).json({ error: 'Empty bearer token.' });
      return;
    }

    try {
      const verifier = verifierOverride ?? createSupabaseAuthVerifier(config);
      const user = await verifier.verifyToken(token);
      if (!user) {
        res.status(401).json({ error: 'Invalid or expired session token.' });
        return;
      }

      req.auth = {
        userId: user.userId,
        email: user.email,
        accessToken: token,
        supabase: verifier.createUserClient(token),
      };
      next();
    } catch {
      res.status(401).json({ error: 'Failed to verify session token.' });
    }
  };
}
