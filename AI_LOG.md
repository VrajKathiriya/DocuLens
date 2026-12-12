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

---

### Entry 3 — Embedding Pooling Mismatch Between Local `bge-small-en-v1.5` and Cloudflare Fallback (`provider.ts`)
- **What went wrong:** The initial embedding prototype used `pooling: 'cls'` for local `Xenova/bge-small-en-v1.5` (`q8`), assuming Cloudflare Workers AI (`@cf/baai/bge-small-en-v1.5`) also used CLS pooling.
- **How it was caught:** Caught during the Phase 2 cross-provider cosine similarity benchmark (`checkEmbeddings.ts`): local `cls` averaged `0.9495` (min `0.9320`) similarity against Cloudflare vectors, whereas local `mean` pooling averaged `0.9904` (min `0.9797`).
- **Fix applied:** Switched default local pooling in [provider.ts](file:///run/media/vraj-kathiriya/Data/Languages/DocuLens/apps/api/src/embeddings/provider.ts) to `'mean'` so local and Cloudflare fallback embeddings share the same vector space.

---

### Entry 4 — Cloudflare Workers AI Auto-Parsed JSON `result.response` Bug (`llm/provider.ts`)
- **What went wrong:** `callCloudflareGrounded` assumed `payload.result.response` was always a `string`. When Cloudflare Workers AI returns valid JSON, it populates `result.response` as an already-parsed JavaScript `object` (while keeping the raw JSON text in `result.choices[0].message.content`), causing valid fallback responses to throw `Invalid Cloudflare AI payload`.
- **How it was caught:** Caught during the Phase 2 live Cloudflare Workers AI fallback check (`checkLlm.ts`).
- **Fix applied:** Updated [provider.ts](file:///run/media/vraj-kathiriya/Data/Languages/DocuLens/apps/api/src/llm/provider.ts) to read `result.choices[0].message.content` first and accept both `string` and pre-parsed `object` formats for `result.response`.

---

### Entry 5 — Real-World Unseen Resume PDF Exposing False Tables, Escaped Pipe Quotes & Over-Aggressive Threshold (`pdfExtractor.ts`, `quoteVerifier.ts`, `env.ts`)
- **What went wrong:** Testing a real resume PDF (`fixtures/pdfs/vraj-resume.pdf`) caused every chat query to return `"I couldn't find this in your documents."`:
  1. Bullet lists (`- ...`) and single-column lines with right-aligned dates/tags were extracted as 1-column markdown tables with `\|` escaped pipes; `normalizeForQuoteMatch` stripped `|` leaving `\` behind, causing `verifyGroundedReply` to drop valid quotes.
  2. Standalone `" "` `TextItem` objects in `pdfjs-dist` were discarded, concatenating bold/regular runs (`functionalityusing`).
  3. `RETRIEVAL_MIN_VECTOR_SIM = 0.55` blocked broad/meta queries (`"what is the name mentioned in this file"` at `0.52`, `"designation..."` at `0.51`) before the LLM could read the chunks, and prior abstention turns polluted follow-up rewrites.
- **How it was caught:** Caught immediately when testing `vraj-resume.pdf` in the live UI and tracing per-chunk similarity scores and quote verification.
- **Fix applied:** Updated [pdfExtractor.ts](file:///run/media/vraj-kathiriya/Data/Languages/DocuLens/apps/api/src/ingestion/pdfExtractor.ts) to preserve explicit space items, merge leading bullet markers, and require `>= 2` real columns for tables; updated [quoteVerifier.ts](file:///run/media/vraj-kathiriya/Data/Languages/DocuLens/apps/api/src/llm/quoteVerifier.ts) to unescape `\|`; updated [rewriteQuestion.ts](file:///run/media/vraj-kathiriya/Data/Languages/DocuLens/apps/api/src/chat/rewriteQuestion.ts) to exclude abstention turns and keep standalone questions intact; and calibrated `RETRIEVAL_MIN_VECTOR_SIM` to `0.45` (`topK=6`).

---

### Entry 6 — Ellipsis-Joined Citation Quotes & Orphan Heading Chunks (`quoteVerifier.ts`, `chunker.ts`, `provider.ts`)
- **What went wrong:** When answering compound questions over multi-bullet sections (`vraj-kathiriya.pdf`), `openai/gpt-oss-120b` combined two verbatim spans from the same chunk using `...` (`"45,000+ customers... improving CRM page load speed"`), causing `quoteExistsInChunk` to reject the valid citation and turn the reply into `"I couldn't find this in your documents."` Meanwhile, short headings (`"PROJECTS"`, 8 chars) preceding long blocks were emitted as isolated tiny chunks.
- **How it was caught:** Caught by running the 6 demo Q&A turns live against production on `vraj-kathiriya.pdf` and inspecting raw LLM responses vs. verified outputs.
- **Fix applied:** Updated [quoteVerifier.ts](file:///run/media/vraj-kathiriya/Data/Languages/DocuLens/apps/api/src/llm/quoteVerifier.ts) to verify each ellipsis-separated span (`>= 6` normalized chars) in forward order inside the cited chunk, updated [provider.ts](file:///run/media/vraj-kathiriya/Data/Languages/DocuLens/apps/api/src/llm/provider.ts) to instruct separate citations instead of `...`, and updated [chunker.ts](file:///run/media/vraj-kathiriya/Data/Languages/DocuLens/apps/api/src/ingestion/chunker.ts) to keep short lead-in headings (`<= 200` chars) attached to the following long text block.
