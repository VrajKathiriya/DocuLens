# DocuLens (ViralLens) — Feature Tracker

Legend:
- ✅ Done (implemented and verified)
- 🟡 Pending

---

## Phase 1 — Foundation, Schema & Authentication
- ✅ Git repository initialized with small commit history, `.gitignore`, `.env.example`, and TypeScript workspaces (`apps/web`, `apps/api`)
- 🟡 Supabase PostgreSQL schema migration (`documents`, `document_versions`, `chunks`, `conversations`, `messages`, `message_citations`) with `pgvector` HNSW + `tsvector` GIN indexes (SQL written; pending run on `qeocrcbvkvfnswpbntal`)
- 🟡 Row Level Security (RLS) policies enforcing `auth.uid() = user_id` across all tables (SQL written; pending run on `qeocrcbvkvfnswpbntal`)
- 🟡 Private Supabase Storage bucket (`documents`) with folder-scoped policies (`<user_id>/*`) (SQL written; pending run on `qeocrcbvkvfnswpbntal`)
- 🟡 Retrieval (`match_chunks_hybrid`) and atomic version-swap SQL RPC functions (SQL written; pending run on `qeocrcbvkvfnswpbntal`)
- ✅ Express backend foundation (`GET /health`, strict CORS, Bearer JWT verification, per-request user-scoped Supabase client, `GET /api/me` — built & unit-tested)
- ✅ Next.js + Tailwind frontend foundation with Supabase Auth UI & SSR middleware (built & linted)
- 🟡 Live Supabase `.env` setup, migration run, and end-to-end signup/login/RLS smoke test on `qeocrcbvkvfnswpbntal`

## Phase 2 — Feasibility Checks
- 🟡 Embedding model (`bge-small-en-v1.5`, quantized `q8` vs fallback) memory & speed check for Render 512 MB RAM
- 🟡 Layout-aware PDF & table extraction benchmark on 3 real table-heavy PDFs (`pdfjs-dist`)
- 🟡 Groq (`openai/gpt-oss-120b`) and Cloudflare Workers AI fallback quality, rate-limit, and TPM verification

## Phase 3 — Document Upload, Validation & Ingestion
- 🟡 File upload endpoint (`POST /api/documents`) validating PDF magic bytes, encryption/corruption, 20 MB size limit, 300-page cap, and 20-document / chunk caps per user
- 🟡 Private Supabase Storage upload under `<user_id>/<document_id>/<version_id>.pdf`
- 🟡 Background in-process ingestion queue backed by DB status (`processing`, `active`/`ready`, `failed`) + startup recovery marking interrupted jobs `failed`
- 🟡 Client status polling & readable failure reasons (including scanned/image-only PDF detection with no text layer)
- 🟡 Layout-aware PDF text & table reconstruction (page numbers preserved, tables rebuilt as markdown with repeated headers on split rows)
- 🟡 Structure-aware chunking (headings, paragraphs, tables; size cap + overlap; never splitting table rows)
- 🟡 Local server-side `bge-small-en-v1.5` (384-d) embeddings with Cloudflare Workers AI fallback

## Phase 4 — Hybrid Retrieval & Grounded Chat
- 🟡 Hybrid retrieval combining vector cosine search (top 20) + Postgres FTS (top 20) via RRF, selecting top 4–6 chunks across active versions (all docs or single-doc filter)
- 🟡 Raw relevance abstention gate (`"I couldn't find this in your documents."`) before LLM call, calibrated on evaluation set
- 🟡 Follow-up question rewriting using last 2–3 turns when conversation history exists
- 🟡 Prompt-injection defenses (clearly delimited untrusted data blocks, no LLM tools, safe markdown/plain-text rendering)
- 🟡 Structured JSON answer generation (Groq primary + Cloudflare Workers AI automatic fallback on rate limits/errors)
- 🟡 Server-side verbatim quote verification (normalized substring match against cited chunk; drops unsupported citations; abstains if zero valid citations)
- 🟡 Citation UI showing document title, version number, page range, and verbatim quote (with click-to-inspect source)
- 🟡 Conversation & message persistence with snapshot citations

## Phase 5 — Versioning, Hard Delete & Isolation Tests
- 🟡 Duplicate filename prompt (replace as new version vs. keep as separate document) + SHA-256 `file_hash` identical re-upload detection
- 🟡 Atomic version replacement (new version activates in one SQL transaction; failed replacement leaves old version active; old chunks/vectors/file purged)
- 🟡 Hard delete with user confirmation removing Storage files, versions, chunks, embeddings, citing assistant turns + paired user messages
- 🟡 Automated two-account isolation tests (User A cannot read, search, cite, or delete User B's data via any endpoint)
- 🟡 Automated tests proving old version content and deleted document content cannot surface in search or chat

## Phase 6 — Polish, Reliability & Deployment
- 🟡 Per-user rate limiting on upload and chat endpoints + friendly provider/rate-limit error messages
- 🟡 No document text, questions, or answers logged; no cross-user shared caches
- 🟡 Render cold-start "waking up backend" indicator + daily keep-alive ping preventing Supabase 7-day pause
- 🟡 Public deployment on Vercel (frontend) + Render (backend) + Supabase verified as a fresh reviewer account
- 🟡 One-command local run (`npm run dev`) verified

## Phase 7 — Evaluation, Documentation & Submission
- 🟡 ~20-question evaluation set covering plain text, table lookups, multi-page answers, unanswerable questions, and replaced versions + threshold calibration
- 🟡 Comprehensive `README.md` (how to run, architecture, decisions/trade-offs, non-goals, biggest risks)
- 🟡 Updated `AI_LOG.md` documenting AI mistakes caught and fixes
- 🟡 Short demo video ending with the hardest-defended decision
