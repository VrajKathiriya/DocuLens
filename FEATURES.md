# DocuLens (ViralLens) — Feature Tracker

Legend:
- ✅ Done (implemented and verified)
- 🟡 Pending

---

## Phase 1 — Foundation, Schema & Authentication
- ✅ Git repository initialized with small commit history, `.gitignore`, `.env.example`, and TypeScript workspaces (`apps/web`, `apps/api`)
- ✅ Supabase PostgreSQL schema migration (`documents`, `document_versions`, `chunks`, `conversations`, `messages`, `message_citations`) with `pgvector` HNSW + `tsvector` GIN indexes
- ✅ Row Level Security (RLS) policies and explicit role grants enforcing `auth.uid() = user_id` across all tables
- ✅ Private Supabase Storage bucket (`documents`) with folder-scoped policies (`<user_id>/*`)
- ✅ Retrieval (`match_chunks_hybrid`), `healthcheck`, and atomic version-swap (`activate_document_version`) SQL RPC functions
- ✅ Express backend foundation (`GET /health`, strict CORS, Bearer JWT verification, per-request user-scoped Supabase client, `GET /api/me`)
- ✅ Next.js + Tailwind frontend foundation with Supabase Auth UI & SSR middleware
- ✅ Live Supabase `.env` setup, migrations (`0001`, `0002`), and two-user auth + RLS + storage + RPC smoke test verified on `qeocrcbvkvfnswpbntal`

## Phase 2 — Feasibility Checks
- ✅ Embedding model (`bge-small-en-v1.5`, quantized `q8` vs fallback) memory & speed check for Render 512 MB RAM (`243.2 MB` peak RSS, `0.9904` CF cosine alignment with `mean` pooling)
- ✅ Layout-aware PDF & table extraction benchmark on 3 real/generated table-heavy PDFs (`pdfjs-dist`) + scanned PDF detection
- ✅ Groq (`openai/gpt-oss-120b`) and Cloudflare Workers AI fallback quality, rate-limit, and TPM verification (`900–1049` tokens/query)

## Phase 3 — Document Upload, Validation & Ingestion
- ✅ File upload endpoint (`POST /api/documents`) validating PDF magic bytes, encryption/corruption, 20 MB size limit, 300-page cap, and 20-document / chunk caps per user
- ✅ Private Supabase Storage upload under `<user_id>/<document_id>/<version_id>.pdf`
- ✅ Background in-process ingestion queue backed by DB status (`processing`, `active`/`ready`, `failed`) + startup recovery marking interrupted jobs `failed`
- ✅ Client status polling & readable failure reasons (including scanned/image-only PDF detection with no text layer)
- ✅ Layout-aware PDF text & table reconstruction (page numbers preserved, tables rebuilt as markdown with repeated headers on split rows)
- ✅ Structure-aware chunking (headings, paragraphs, tables; size cap + overlap; never splitting table rows)
- ✅ Local server-side `bge-small-en-v1.5` (384-d) embeddings with Cloudflare Workers AI fallback

## Phase 4 — Hybrid Retrieval & Grounded Chat
- ✅ Hybrid retrieval combining vector cosine search (top 20) + Postgres FTS (top 20) via RRF, selecting top 4–6 chunks across active versions (all docs or single-doc filter)
- ✅ Raw relevance abstention gate (`"I couldn't find this in your documents."`) before LLM call (initial `0.55` threshold calibrated on demo PDFs; full 20-question eval check in Phase 7)
- ✅ Follow-up question rewriting using last 2–3 turns when conversation history exists
- ✅ Prompt-injection defenses (clearly delimited untrusted data blocks, no LLM tools, safe React plain-text rendering)
- ✅ Structured JSON answer generation (Groq primary + Cloudflare Workers AI automatic fallback on rate limits/errors)
- ✅ Server-side verbatim quote verification (normalized substring match against cited chunk; drops unsupported citations; abstains if zero valid citations)
- ✅ Citation UI showing document title, version number, page range, and verbatim quote (with click-to-inspect source modal)
- ✅ Conversation & message persistence with snapshot citations

## Phase 5 — Versioning, Hard Delete & Isolation Tests
- ✅ Duplicate filename prompt (replace as new version vs. keep as separate document) + SHA-256 `file_hash` identical re-upload detection
- ✅ Atomic version replacement (new version activates in one SQL transaction; failed replacement leaves old version active; old chunks/vectors/file purged)
- ✅ Hard delete with user confirmation removing Storage files, versions, chunks, embeddings, citing assistant turns + paired user messages
- ✅ Automated two-account isolation tests (User A cannot read, search, cite, or delete User B's data via any endpoint)
- ✅ Automated tests proving old version content and deleted document content cannot surface in search or chat

## Phase 6 — Polish, Reliability & Deployment
- ✅ Per-user rate limiting on upload and chat endpoints (`RATE_LIMIT_UPLOAD_MAX=10`, `RATE_LIMIT_CHAT_MAX=12`) + friendly provider/rate-limit error messages
- ✅ No document text, questions, or answers logged; no cross-user shared caches
- ✅ Render cold-start "waking up backend" retry indicator + build-time model precache + daily GitHub Actions keep-alive ping preventing Supabase 7-day pause
- ✅ Public deployment on Vercel (`https://docu-lens-orpin.vercel.app/`) + Render (`https://doculens-8l7q.onrender.com`) + Supabase verified end-to-end as fresh accounts
- ✅ One-command local run (`npm run dev`) verified

## Phase 7 — Evaluation, Documentation & Submission
- ✅ 20-question evaluation set (`apps/api/eval/questions.json`, `apps/api/src/scripts/runEval.ts`) covering plain text, table lookups, multi-page answers, unanswerable questions, replaced versions, and prompt injection (`20/20` passed at `RETRIEVAL_MIN_VECTOR_SIM=0.45`)
- ✅ Comprehensive `README.md` (how to run, architecture, decisions/trade-offs, non-goals, biggest risks)
- ✅ Updated `AI_LOG.md` documenting 5 AI mistakes caught and fixes
- 🟡 Short demo video ending with the hardest-defended decision (shot-list & closing script ready in `docs/demo-script.md`; record locally for submission)

## Future / Optional Enhancements
- 🟡 Manual conversation deletion (`DELETE /api/conversations/:id`) to clear remaining un-cited/abstained turns after deleting documents
