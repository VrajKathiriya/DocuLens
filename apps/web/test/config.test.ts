import assert from 'node:assert/strict';
import test from 'node:test';
import { getApiBaseUrl } from '../src/lib/api';
import { getSupabasePublicConfig } from '../src/lib/supabase/config';

test('getSupabasePublicConfig returns null when public keys are absent', () => {
  const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  try {
    assert.equal(getSupabasePublicConfig(), null);
  } finally {
    if (prevUrl !== undefined) process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
    if (prevKey !== undefined) process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevKey;
  }
});

test('getApiBaseUrl trims trailing slashes and falls back to localhost:4000', () => {
  const prevApi = process.env.NEXT_PUBLIC_API_URL;
  process.env.NEXT_PUBLIC_API_URL = 'https://api.example.com///';

  try {
    assert.equal(getApiBaseUrl(), 'https://api.example.com');
    delete process.env.NEXT_PUBLIC_API_URL;
    assert.equal(getApiBaseUrl(), 'http://localhost:4000');
  } finally {
    if (prevApi !== undefined) process.env.NEXT_PUBLIC_API_URL = prevApi;
    else delete process.env.NEXT_PUBLIC_API_URL;
  }
});
