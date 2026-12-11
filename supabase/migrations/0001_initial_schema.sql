-- ============================================================================
-- DocuLens Initial Schema, RLS, Storage Policies, and RPC Functions
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS vector;

-- ----------------------------------------------------------------------------
-- Utility trigger for updated_at timestamps
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

-- ----------------------------------------------------------------------------
-- 1. documents (one logical document per row; current_version_id nullable)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  title text NOT NULL,
  current_version_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_documents_user_created
  ON public.documents(user_id, created_at DESC);

DROP TRIGGER IF EXISTS trg_documents_updated_at ON public.documents;
CREATE TRIGGER trg_documents_updated_at
  BEFORE UPDATE ON public.documents
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 2. document_versions (only one active version per document)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.document_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id uuid NOT NULL REFERENCES public.documents(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  version_no integer NOT NULL CHECK (version_no > 0),
  storage_path text NOT NULL,
  file_hash text NOT NULL,
  file_size_bytes bigint NOT NULL CHECK (file_size_bytes > 0),
  status text NOT NULL CHECK (status IN ('processing', 'active', 'superseded', 'failed')),
  page_count integer CHECK (page_count IS NULL OR page_count > 0),
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, version_no)
);

-- Break circular FK safely with nullable current_version_id + ON DELETE SET NULL
ALTER TABLE public.documents
  DROP CONSTRAINT IF EXISTS fk_documents_current_version;
ALTER TABLE public.documents
  ADD CONSTRAINT fk_documents_current_version
  FOREIGN KEY (current_version_id)
  REFERENCES public.document_versions(id)
  ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_document_versions_one_active
  ON public.document_versions(document_id)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_document_versions_user_doc
  ON public.document_versions(user_id, document_id, version_no DESC);

CREATE INDEX IF NOT EXISTS idx_document_versions_processing
  ON public.document_versions(status)
  WHERE status = 'processing';

CREATE INDEX IF NOT EXISTS idx_document_versions_user_hash
  ON public.document_versions(user_id, file_hash);

DROP TRIGGER IF EXISTS trg_document_versions_updated_at ON public.document_versions;
CREATE TRIGGER trg_document_versions_updated_at
  BEFORE UPDATE ON public.document_versions
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 3. chunks (text and markdown table chunks with 384-d embeddings + FTS)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.chunks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES public.documents(id) ON DELETE CASCADE,
  version_id uuid NOT NULL REFERENCES public.document_versions(id) ON DELETE CASCADE,
  page_start integer NOT NULL CHECK (page_start > 0),
  page_end integer NOT NULL CHECK (page_end >= page_start),
  chunk_index integer NOT NULL CHECK (chunk_index >= 0),
  kind text NOT NULL CHECK (kind IN ('text', 'table')),
  content text NOT NULL,
  embedding vector(384) NOT NULL,
  tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (version_id, chunk_index)
);

CREATE INDEX IF NOT EXISTS idx_chunks_user_version
  ON public.chunks(user_id, version_id);

CREATE INDEX IF NOT EXISTS idx_chunks_tsv
  ON public.chunks USING GIN (tsv);

CREATE INDEX IF NOT EXISTS idx_chunks_embedding_hnsw
  ON public.chunks USING hnsw (embedding vector_cosine_ops);

-- ----------------------------------------------------------------------------
-- 4. conversations, messages, message_citations
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  title text NOT NULL DEFAULT 'New conversation',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_conversations_user_updated
  ON public.conversations(user_id, updated_at DESC);

DROP TRIGGER IF EXISTS trg_conversations_updated_at ON public.conversations;
CREATE TRIGGER trg_conversations_updated_at
  BEFORE UPDATE ON public.conversations
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE IF NOT EXISTS public.messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('user', 'assistant')),
  content text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_messages_conversation_created
  ON public.messages(conversation_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_messages_user_id
  ON public.messages(user_id);

CREATE TABLE IF NOT EXISTS public.message_citations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id uuid NOT NULL REFERENCES public.messages(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  document_id uuid REFERENCES public.documents(id) ON DELETE SET NULL,
  document_title text NOT NULL,
  version_no integer NOT NULL CHECK (version_no > 0),
  page_start integer NOT NULL CHECK (page_start > 0),
  page_end integer NOT NULL CHECK (page_end >= page_start),
  quote text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_message_citations_message_id
  ON public.message_citations(message_id);

CREATE INDEX IF NOT EXISTS idx_message_citations_document_id
  ON public.message_citations(document_id)
  WHERE document_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 5. Row Level Security (RLS) on every user table
-- ----------------------------------------------------------------------------
ALTER TABLE public.documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.document_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.message_citations ENABLE ROW LEVEL SECURITY;

-- documents policies
DROP POLICY IF EXISTS documents_select_own ON public.documents;
CREATE POLICY documents_select_own ON public.documents
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS documents_insert_own ON public.documents;
CREATE POLICY documents_insert_own ON public.documents
  FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS documents_update_own ON public.documents;
CREATE POLICY documents_update_own ON public.documents
  FOR UPDATE TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS documents_delete_own ON public.documents;
CREATE POLICY documents_delete_own ON public.documents
  FOR DELETE TO authenticated
  USING (auth.uid() = user_id);

-- document_versions policies (also verify parent document ownership)
DROP POLICY IF EXISTS document_versions_select_own ON public.document_versions;
CREATE POLICY document_versions_select_own ON public.document_versions
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS document_versions_insert_own ON public.document_versions;
CREATE POLICY document_versions_insert_own ON public.document_versions
  FOR INSERT TO authenticated
  WITH CHECK (
    auth.uid() = user_id
    AND EXISTS (
      SELECT 1 FROM public.documents d
      WHERE d.id = document_id AND d.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS document_versions_update_own ON public.document_versions;
CREATE POLICY document_versions_update_own ON public.document_versions
  FOR UPDATE TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (
    auth.uid() = user_id
    AND EXISTS (
      SELECT 1 FROM public.documents d
      WHERE d.id = document_id AND d.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS document_versions_delete_own ON public.document_versions;
CREATE POLICY document_versions_delete_own ON public.document_versions
  FOR DELETE TO authenticated
  USING (auth.uid() = user_id);

-- chunks policies (also verify parent version ownership)
DROP POLICY IF EXISTS chunks_select_own ON public.chunks;
CREATE POLICY chunks_select_own ON public.chunks
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS chunks_insert_own ON public.chunks;
CREATE POLICY chunks_insert_own ON public.chunks
  FOR INSERT TO authenticated
  WITH CHECK (
    auth.uid() = user_id
    AND EXISTS (
      SELECT 1 FROM public.document_versions dv
      WHERE dv.id = version_id
        AND dv.document_id = document_id
        AND dv.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS chunks_update_own ON public.chunks;
CREATE POLICY chunks_update_own ON public.chunks
  FOR UPDATE TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS chunks_delete_own ON public.chunks;
CREATE POLICY chunks_delete_own ON public.chunks
  FOR DELETE TO authenticated
  USING (auth.uid() = user_id);

-- conversations policies
DROP POLICY IF EXISTS conversations_select_own ON public.conversations;
CREATE POLICY conversations_select_own ON public.conversations
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS conversations_insert_own ON public.conversations;
CREATE POLICY conversations_insert_own ON public.conversations
  FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS conversations_update_own ON public.conversations;
CREATE POLICY conversations_update_own ON public.conversations
  FOR UPDATE TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS conversations_delete_own ON public.conversations;
CREATE POLICY conversations_delete_own ON public.conversations
  FOR DELETE TO authenticated
  USING (auth.uid() = user_id);

-- messages policies (also verify parent conversation ownership)
DROP POLICY IF EXISTS messages_select_own ON public.messages;
CREATE POLICY messages_select_own ON public.messages
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS messages_insert_own ON public.messages;
CREATE POLICY messages_insert_own ON public.messages
  FOR INSERT TO authenticated
  WITH CHECK (
    auth.uid() = user_id
    AND EXISTS (
      SELECT 1 FROM public.conversations c
      WHERE c.id = conversation_id AND c.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS messages_update_own ON public.messages;
CREATE POLICY messages_update_own ON public.messages
  FOR UPDATE TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS messages_delete_own ON public.messages;
CREATE POLICY messages_delete_own ON public.messages
  FOR DELETE TO authenticated
  USING (auth.uid() = user_id);

-- message_citations policies (also verify parent message ownership)
DROP POLICY IF EXISTS message_citations_select_own ON public.message_citations;
CREATE POLICY message_citations_select_own ON public.message_citations
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS message_citations_insert_own ON public.message_citations;
CREATE POLICY message_citations_insert_own ON public.message_citations
  FOR INSERT TO authenticated
  WITH CHECK (
    auth.uid() = user_id
    AND EXISTS (
      SELECT 1 FROM public.messages m
      WHERE m.id = message_id AND m.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS message_citations_update_own ON public.message_citations;
CREATE POLICY message_citations_update_own ON public.message_citations
  FOR UPDATE TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS message_citations_delete_own ON public.message_citations;
CREATE POLICY message_citations_delete_own ON public.message_citations
  FOR DELETE TO authenticated
  USING (auth.uid() = user_id);

-- ----------------------------------------------------------------------------
-- 6. Private Storage Bucket & User-Folder RLS Policies
-- ----------------------------------------------------------------------------
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('documents', 'documents', false, 20971520, ARRAY['application/pdf'])
ON CONFLICT (id) DO UPDATE
  SET public = false,
      file_size_limit = 20971520,
      allowed_mime_types = ARRAY['application/pdf'];

DROP POLICY IF EXISTS storage_documents_select_own ON storage.objects;
CREATE POLICY storage_documents_select_own ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'documents'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

DROP POLICY IF EXISTS storage_documents_insert_own ON storage.objects;
CREATE POLICY storage_documents_insert_own ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'documents'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

DROP POLICY IF EXISTS storage_documents_update_own ON storage.objects;
CREATE POLICY storage_documents_update_own ON storage.objects
  FOR UPDATE TO authenticated
  USING (
    bucket_id = 'documents'
    AND (storage.foldername(name))[1] = auth.uid()::text
  )
  WITH CHECK (
    bucket_id = 'documents'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

DROP POLICY IF EXISTS storage_documents_delete_own ON storage.objects;
CREATE POLICY storage_documents_delete_own ON storage.objects
  FOR DELETE TO authenticated
  USING (
    bucket_id = 'documents'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

-- ----------------------------------------------------------------------------
-- 7. Atomic Version Swap RPC
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.activate_document_version(
  p_user_id uuid,
  p_document_id uuid,
  p_new_version_id uuid,
  p_page_count integer
)
RETURNS TABLE (
  superseded_version_id uuid,
  superseded_storage_path text
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, extensions
AS $$
DECLARE
  v_doc_id uuid;
  v_new_status text;
BEGIN
  -- When invoked via a user JWT, enforce caller identity matches p_user_id
  IF auth.uid() IS NOT NULL AND auth.uid() <> p_user_id THEN
    RAISE EXCEPTION 'Forbidden: caller does not match target user';
  END IF;

  -- Lock parent document row
  SELECT d.id INTO v_doc_id
  FROM public.documents d
  WHERE d.id = p_document_id
    AND d.user_id = p_user_id
  FOR UPDATE;

  IF v_doc_id IS NULL THEN
    RAISE EXCEPTION 'Document not found or access denied';
  END IF;

  -- Verify candidate version is in processing state for this document & user
  SELECT dv.status INTO v_new_status
  FROM public.document_versions dv
  WHERE dv.id = p_new_version_id
    AND dv.document_id = p_document_id
    AND dv.user_id = p_user_id
  FOR UPDATE;

  IF v_new_status IS NULL THEN
    RAISE EXCEPTION 'Target version not found';
  END IF;

  IF v_new_status <> 'processing' THEN
    RAISE EXCEPTION 'Target version is not in processing state (current: %)', v_new_status;
  END IF;

  -- Collect previously active version(s) before superseding
  RETURN QUERY
  WITH prev_active AS (
    UPDATE public.document_versions
    SET status = 'superseded'
    WHERE document_id = p_document_id
      AND user_id = p_user_id
      AND status = 'active'
      AND id <> p_new_version_id
    RETURNING id, storage_path
  )
  SELECT pa.id, pa.storage_path FROM prev_active pa;

  -- Activate new version and point document.current_version_id to it
  UPDATE public.document_versions
  SET status = 'active',
      page_count = p_page_count,
      error = NULL
  WHERE id = p_new_version_id
    AND user_id = p_user_id;

  UPDATE public.documents
  SET current_version_id = p_new_version_id
  WHERE id = p_document_id
    AND user_id = p_user_id;
END;
$$;

REVOKE ALL ON FUNCTION public.activate_document_version(uuid, uuid, uuid, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.activate_document_version(uuid, uuid, uuid, integer) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 8. Hybrid Retrieval RPC (SECURITY INVOKER + active-version & owner filters)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.match_chunks_hybrid(
  p_query_embedding vector(384),
  p_query_text text,
  p_document_id uuid DEFAULT NULL,
  p_vec_limit integer DEFAULT 20,
  p_fts_limit integer DEFAULT 20,
  p_rrf_k integer DEFAULT 60,
  p_final_limit integer DEFAULT 6
)
RETURNS TABLE (
  chunk_id uuid,
  document_id uuid,
  version_id uuid,
  document_title text,
  version_no integer,
  page_start integer,
  page_end integer,
  chunk_index integer,
  kind text,
  content text,
  vector_similarity double precision,
  fts_rank double precision,
  rrf_score double precision
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, extensions
AS $$
DECLARE
  v_tsquery tsquery;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  -- Improve multi-tenant HNSW recall when per-user rows are a subset of global index
  BEGIN
    EXECUTE 'SET LOCAL hnsw.iterative_scan = relaxed_order';
  EXCEPTION
    WHEN undefined_object THEN
      EXECUTE 'SET LOCAL hnsw.ef_search = 100';
  END;

  IF p_query_text IS NOT NULL AND length(trim(p_query_text)) > 0 THEN
    v_tsquery := websearch_to_tsquery('english', p_query_text);
  ELSE
    v_tsquery := NULL;
  END IF;

  RETURN QUERY
  WITH active_chunks AS (
    SELECT
      c.id AS chunk_id,
      c.document_id,
      c.version_id,
      d.title AS document_title,
      dv.version_no,
      c.page_start,
      c.page_end,
      c.chunk_index,
      c.kind,
      c.content,
      c.embedding,
      c.tsv
    FROM public.chunks c
    INNER JOIN public.documents d ON d.id = c.document_id
    INNER JOIN public.document_versions dv ON dv.id = c.version_id
    WHERE c.user_id = auth.uid()
      AND d.user_id = auth.uid()
      AND d.current_version_id = dv.id
      AND dv.status = 'active'
      AND (p_document_id IS NULL OR d.id = p_document_id)
  ),
  vec_top AS (
    SELECT
      ac.chunk_id,
      (1.0 - (ac.embedding <=> p_query_embedding))::double precision AS vector_similarity,
      ROW_NUMBER() OVER (ORDER BY ac.embedding <=> p_query_embedding ASC) AS vec_rank
    FROM active_chunks ac
    ORDER BY ac.embedding <=> p_query_embedding ASC
    LIMIT GREATEST(p_vec_limit, 1)
  ),
  fts_top AS (
    SELECT
      ac.chunk_id,
      ts_rank_cd(ac.tsv, v_tsquery)::double precision AS fts_rank,
      ROW_NUMBER() OVER (ORDER BY ts_rank_cd(ac.tsv, v_tsquery) DESC) AS kw_rank
    FROM active_chunks ac
    WHERE v_tsquery IS NOT NULL
      AND ac.tsv @@ v_tsquery
    ORDER BY ts_rank_cd(ac.tsv, v_tsquery) DESC
    LIMIT GREATEST(p_fts_limit, 1)
  ),
  combined AS (
    SELECT
      COALESCE(v.chunk_id, f.chunk_id) AS chunk_id,
      COALESCE(f.fts_rank, 0.0) AS fts_rank,
      (
        CASE WHEN v.vec_rank IS NOT NULL THEN 1.0 / (p_rrf_k + v.vec_rank) ELSE 0.0 END
        +
        CASE WHEN f.kw_rank IS NOT NULL THEN 1.0 / (p_rrf_k + f.kw_rank) ELSE 0.0 END
      )::double precision AS rrf_score
    FROM vec_top v
    FULL OUTER JOIN fts_top f ON f.chunk_id = v.chunk_id
  )
  SELECT
    ac.chunk_id,
    ac.document_id,
    ac.version_id,
    ac.document_title,
    ac.version_no,
    ac.page_start,
    ac.page_end,
    ac.chunk_index,
    ac.kind,
    ac.content,
    (1.0 - (ac.embedding <=> p_query_embedding))::double precision AS vector_similarity,
    cb.fts_rank,
    cb.rrf_score
  FROM combined cb
  INNER JOIN active_chunks ac ON ac.chunk_id = cb.chunk_id
  ORDER BY cb.rrf_score DESC, (1.0 - (ac.embedding <=> p_query_embedding)) DESC
  LIMIT GREATEST(p_final_limit, 1);
END;
$$;

REVOKE ALL ON FUNCTION public.match_chunks_hybrid(vector(384), text, uuid, integer, integer, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.match_chunks_hybrid(vector(384), text, uuid, integer, integer, integer, integer) TO authenticated;
