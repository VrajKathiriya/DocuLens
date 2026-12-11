-- ============================================================================
-- DocuLens Explicit Role Grants & Postgres Healthcheck RPC
-- Ensures authenticated and service_role have table privileges required
-- alongside Row Level Security (RLS), while anon has zero table access.
-- ============================================================================

GRANT USAGE ON SCHEMA public TO authenticated, service_role;

REVOKE ALL ON TABLE
  public.documents,
  public.document_versions,
  public.chunks,
  public.conversations,
  public.messages,
  public.message_citations
FROM PUBLIC, anon;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.documents,
  public.document_versions,
  public.chunks,
  public.conversations,
  public.messages,
  public.message_citations
TO authenticated, service_role;

-- Safe non-data healthcheck function for daily keep-alive pings
CREATE OR REPLACE FUNCTION public.healthcheck()
RETURNS boolean
LANGUAGE sql
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT true;
$$;

REVOKE ALL ON FUNCTION public.healthcheck() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.healthcheck() TO authenticated, service_role;
