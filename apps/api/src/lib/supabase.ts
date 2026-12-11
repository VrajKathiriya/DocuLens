import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { AppConfig } from '../config/env.js';

export type TypedSupabaseClient = SupabaseClient;

/**
 * Creates a stateless anon Supabase client used for verifying user JWTs
 * via supabase.auth.getUser(token).
 */
export function createAnonSupabaseClient(config: AppConfig): TypedSupabaseClient {
  if (!config.supabaseUrl || !config.supabaseAnonKey) {
    throw new Error('Supabase URL and anon key are required.');
  }

  return createClient(config.supabaseUrl, config.supabaseAnonKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
}

/**
 * Creates a per-request user-scoped Supabase client using the caller's JWT.
 * Postgres Row Level Security (auth.uid()) applies automatically to every query.
 */
export function createUserSupabaseClient(
  config: AppConfig,
  accessToken: string
): TypedSupabaseClient {
  if (!config.supabaseUrl || !config.supabaseAnonKey) {
    throw new Error('Supabase URL and anon key are required.');
  }

  return createClient(config.supabaseUrl, config.supabaseAnonKey, {
    global: {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
}

/**
 * Creates a service-role Supabase client strictly for narrow backend-only
 * admin tasks (e.g., storage cleanup on delete/replace), always scoped by user_id.
 */
export function createServiceRoleClient(config: AppConfig): TypedSupabaseClient {
  if (!config.supabaseUrl || !config.supabaseServiceRoleKey) {
    throw new Error('Supabase URL and service role key are required for admin tasks.');
  }

  return createClient(config.supabaseUrl, config.supabaseServiceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
}
