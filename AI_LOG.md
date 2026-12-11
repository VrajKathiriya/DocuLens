# AI Log — Mistakes Caught and Corrected

This log tracks places where the AI assistant made an incorrect assumption, flawed design choice, or bug, and how it was caught and fixed.

---

### Entry 1 — Initial Decision Record Review (caught during Phase 1 planning)
- **What went wrong in the initial design (`AGENTS.md` v2 draft):**
  1. `message_citations` stored `document_title` without `document_id`, which breaks reliable hard deletion of citing messages when titles collide or are duplicated.
  2. `documents.current_version_id` ↔ `document_versions.document_id` formed a circular FK without specifying nullability/`ON DELETE SET NULL` for initial `processing` or failed v1 uploads.
  3. Section 5.4 proposed thresholding "not found" directly on the RRF score, which only encodes rank (`1 / (k + rank)`) and cannot distinguish an irrelevant rank-1 chunk from a relevant rank-1 chunk.
- **How it was caught:** Caught during pre-coding architecture review of `AGENTS.md` before writing the Phase 1 SQL schema migration.
- **Fix applied:** Updated [AGENTS.md](file:///run/media/vraj-kathiriya/Data/Languages/DocuLens/AGENTS.md) to add `document_id` (`ON DELETE SET NULL`) and `page_start`/`page_end` on `message_citations`, make `documents.current_version_id` nullable, and move the abstention gate to raw vector similarity + FTS signal rather than pure RRF rank score.

---

### Entry 2 — Missing Explicit Postgres Role Grants & Publishable Key Health Check (`0001_initial_schema.sql` / `health.ts`)
- **What went wrong:**
  1. `0001_initial_schema.sql` created tables and RLS policies without explicit `GRANT SELECT, INSERT, UPDATE, DELETE` statements for `authenticated` and `service_role`, relying on legacy implicit default schema privileges.
  2. `GET /health?ping=db` queried `public.documents` using the public/anon client, which returns HTTP `401` (`Secret API key required`) under Supabase's `sb_publishable_` key model when no user JWT is present.
- **How it was caught:** Caught by running a live Phase 1 smoke test against Supabase project `qeocrcbvkvfnswpbntal`, which failed with Postgres `42501: permission denied for table documents` for authenticated users and HTTP `401` on `/health?ping=db`.
- **Fix applied:** Added [0002_grants_and_healthcheck.sql](file:///run/media/vraj-kathiriya/Data/Languages/DocuLens/supabase/migrations/0002_grants_and_healthcheck.sql) granting explicit table privileges to `authenticated` and `service_role` (while revoking from `PUBLIC, anon`) plus a `public.healthcheck()` RPC, and updated [health.ts](file:///run/media/vraj-kathiriya/Data/Languages/DocuLens/apps/api/src/routes/health.ts) to call `healthcheck` via the service-role client.
