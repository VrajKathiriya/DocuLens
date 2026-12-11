# ViralLens Take-Home: Decision Record (v2)

**Purpose:** The single source of truth for the AI coding assistant (Antigravity) and for the developer while building the ViralLens take-home. This version supersedes v1. Last updated 11 Dec 2026 (refined for Phase 1 architecture, schema integrity, and retrieval calibration).

# 1. Project goal

Build, from scratch, a web app where anyone can sign up, upload their own documents (PDF first) and chat with them using retrieval-augmented generation (RAG). Answers must be grounded in the user's documents, cite their sources, and abstain when the documents do not support an answer.

Constraints from the brief:
- Deadline: 48 hours from receiving the brief.
- TypeScript throughout: Next.js and Tailwind CSS frontend, Express backend. Everything else is our choice.
- No ready-made "chat with your docs" product or template. The RAG pipeline is our own code.
- Keep secrets out of the repo.
- Submit: repo with commit history, a way to run it (deployed URL or one command), README (how to run, how it works, decisions and trade-offs, what we did not build and why, biggest risks), AI setup (this file plus one place the AI was wrong and how it was caught), and a short demo video ending with the one decision we would defend hardest.

# 2. What early users told us and how we meet it

| Early-user need | Design response |
|---|---|
| "A wrong answer is worse than no answer. I need to see where each answer came from." | Abstain by default: if retrieval is weak, say "I couldn't find this in your documents." Answer only from retrieved text. Every answer cites document, version, page and a verbatim quote. The server checks that each quote really exists in the cited chunk and discards unsupported citations. |
| "My documents are private." | Row Level Security, user-scoped database client, private storage bucket, every query filtered by owner, no shared caches, no document text in logs, automated two-account isolation test. |
| "I upload newer versions. No answers from the old one." | Versioned documents. Retrieval reads only the active version. The new version replaces the old one atomically after successful ingestion, then old chunks, vectors and file are deleted. |
| "Long PDFs full of tables." | Layout-aware extraction that rebuilds table rows as markdown. Table chunks keep their header row and page number. Structure-aware chunking. Background ingestion with visible status. |
| "I don't always know what's in documents written by others." | Document text is untrusted data: prompt-injection defences, safe rendering of model output, file validation, size and page limits. |
| "When I delete something, I expect it to be gone." | Hard delete of the file, versions, chunks, embeddings and chat messages that cite the document. Verified by an automated test. |

# 3. Technology decisions

| Area | Decision | Why |
|---|---|---|
| Frontend | Next.js + TypeScript + Tailwind CSS, hosted on Vercel | Required by the brief. Developer already knows Vercel. |
| Backend | Express + TypeScript on a separate Node host (Render free tier unless the cold-start test says otherwise) | Required by the brief. Vercel does not host the Express server. Render free sleeps after 15 minutes idle and takes about a minute to wake, so add a health endpoint, a keep-alive ping and a "waking up" message in the UI. Its filesystem is wiped on restart. |
| Database | Supabase PostgreSQL | Developer already has an account. Do not add another database provider. |
| Vector search | pgvector with an HNSW index | Same database as everything else. |
| Keyword search | Postgres full-text search (tsvector) | Embeddings are weak on clause numbers, IDs and figures. Combine with vector search (hybrid search). |
| Authentication | Supabase Auth | Already included. Check email-confirmation behaviour for new reviewer signups (see section 8). |
| File storage | Supabase Storage, private bucket, policies keyed on the user's folder | Files must stay private to their owner. |
| PDF processing | pdfjs-dist with our own layout and table reconstruction | TypeScript compatible. Raw pdfjs text has no table structure, so rebuilding rows from x/y positions is our job. |
| Embeddings | Run on the Express server with Transformers.js (Node), model bge-small-en-v1.5 (384 dimensions, quantized q8 preferred for 512 MB RAM), configurable | Free, private (full documents never leave our server), works on any reviewer device. Cache/download the model at build time (Render wipes runtime disk on restart). Cloudflare Workers AI (`@cf/baai/bge-small-en-v1.5`) offers the same 384-d vector space as a fallback if Render's 512 MB memory limit is too tight (note: fallback sends chunk text to Cloudflare, same as generation). |
| Answer generation | Groq, model openai/gpt-oss-120b, as the default. Cloudflare Workers AI as an automatic fallback on rate-limit errors. Behind one provider interface, chosen by environment variables | Free tiers with no training on customer content and no default retention (verify, see section 8). Far more reliable than a 1 to 4B browser model. Keep reasoning/output token budgets tight to respect Groq's ~8,000 TPM free limit. |
| Browser AI (WebLLM, Transformers.js in the browser) | Not in v1 | Small models hallucinate more, WebGPU support is patchy, first visit needs a download of 0.7 GB or more. Mention in README as considered and rejected. |
| Ollama | Local development only | Never a production dependency. |
| Paid AI APIs | None without asking the developer first | Developer's rule. |

# 4. Data model (sketch)

| Table | Key columns | Notes |
|---|---|---|
| documents | id, user_id, title, current_version_id (nullable, ON DELETE SET NULL), created_at | One row per logical document. `current_version_id` is NULL until v1 activates; nullable breaks the circular FK with `document_versions`. |
| document_versions | id, document_id, user_id, version_no, storage_path, file_hash, status (processing, active, superseded, failed), page_count, error, created_at | Partial unique index enforces at most one `active` version per `document_id`. |
| chunks | id, user_id, document_id, version_id, page_start, page_end, chunk_index, kind (text or table), content, embedding vector(384), tsv tsvector (generated stored) | Every chunk carries document, version and page range. HNSW (`vector_cosine_ops`) + GIN (`tsv`). Cascade delete from version. |
| conversations | id, user_id, title, created_at | |
| messages | id, conversation_id, user_id, role, content, created_at | When a cited document is deleted, citing assistant messages and their paired user turn messages are deleted. |
| message_citations | id, message_id, user_id, document_id (nullable, ON DELETE SET NULL), document_title, version_no, page_start, page_end, quote | Snapshot metadata + `document_id` link so history stays readable after version replacement while hard document delete reliably locates every citing message. |

# 5. Implementation rules

## 5.1 Privacy and security
- Next.js uses Supabase Auth (`NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY`) for signup/login and sends the Supabase access token (`Authorization: Bearer <token>`) to Express. Express verifies it on every request via `supabase.auth.getUser(token)` and builds a per-request Supabase client from that token so Row Level Security applies.
- The service-role key lives only in backend environment variables. Never in frontend code, never in a variable starting with NEXT_PUBLIC_, never in the repo. Use it only for narrow admin tasks (for example removing storage objects on delete/replace or completing verified background ingestion status updates) and always scope explicitly by `user_id`.
- Retrieval is a `SECURITY INVOKER` SQL function that enforces `auth.uid()` (via RLS + explicit filter) and active versions only (`documents.current_version_id = document_versions.id` and `status = 'active'`). Set `hnsw.iterative_scan` (or sufficient `hnsw.ef_search`) so multi-tenant filtering never starves per-user HNSW candidates.
- Storage policies on the private `documents` bucket restrict each user to their own `<user_id>/*` folder.
- Never put document text, questions or answers in logs. No cache shared across users.
- Restrict CORS to our own frontend origin.
- Write an automated test: user A cannot read, search, cite or delete user B's data through any endpoint.

## 5.2 Versions and deletion
- Uploading a file with the same `title` as an existing document asks the user whether to replace it (creating a new version) or keep it as a separate document. Compute a SHA-256 `file_hash`: if it matches the target document's active version, treat it as an identical re-upload (skip redundant ingestion); if it matches another document, warn the user.
- A new version is ingested as "processing". Only when ingestion fully succeeds, in one SQL transaction/RPC: mark the old active version `superseded`, mark the new version `active`, and point `documents.current_version_id` at it. Then delete the old chunks, vectors and storage file. A failed upload leaves the old version active (if v1 fails, the document remains with `current_version_id = NULL` and the failed status/error so the user can retry or delete it).
- Retrieval must never mix versions of the same document.
- Deleting a document requires confirmation explaining what is removed, then fetches all version `storage_path`s and all `message_id`s referencing `document_id` in `message_citations`, deletes the storage files (via user-scoped service-role client), deletes the citing assistant messages and their paired user prompt messages, and deletes the `documents` row (cascading versions and chunks).
- Test that after replace and after delete, no search or answer can surface the old content.

## 5.3 Ingestion
- Upload to Express, store in the private bucket under `<user_id>/<document_id>/<version_id>.pdf`, then ingest in the background. The client polls status (`processing`, `active` mapped to `ready` in UI, `failed` with a readable reason).
- Use an in-process job queue backed by the database status. On startup, mark jobs left stuck in `processing` (from an interrupted server restart) as `failed` with a clear retry message so no orphaned unauthenticated jobs linger. No Redis.
- Extraction: keep page numbers. Group text items into lines and tables by position. Output tables as markdown. Repeat the header row for every table chunk. Split very large tables by rows.
- Chunk by structure (headings, paragraphs, tables) with a size cap and small overlap. Never split a table row.
- Detect PDFs with no text layer (scanned) and tell the user clearly. OCR is out of scope.
- Reject encrypted, corrupt or oversized files. Defaults (configurable): 20 MB (well within Supabase Free's 50 MB object limit), 300 pages, 20 documents per user. Use timeouts around extraction.

## 5.4 Retrieval and answering
- Hybrid retrieval: top 20 by vector cosine similarity plus top 20 by full-text rank, merged with reciprocal rank fusion (RRF), then keep the best 4 to 6 chunks. Groq's free plan has a low tokens-per-minute limit (~8,000 TPM), so keep context short.
- Abstention gate: **do not** threshold on pure RRF score alone (since RRF only measures rank, not absolute similarity). Answer "I couldn't find this in your documents" without calling the model when the **raw** max vector cosine similarity is below a calibrated threshold AND there is no strong full-text match. Calibrate this threshold on the evaluation set.
- The prompt tells the model to use only the provided excerpts, to say so when they are insufficient, and to return structured JSON: answer plus a list of citations (chunk id and exact quote).
- After the model replies, the server verifies every quote matches a substring of the cited chunk after whitespace and table-pipe normalization. Unsupported citations are dropped. An answer with no valid citation becomes "not found".
- v1 returns the verified answer in one piece (no token streaming), because verification needs the full reply. Show a loading state. Document this trade-off.
- Follow-up questions: rewrite the question only when prior turns exist, using a tiny prompt over the last 2–3 turns before retrieval to save Groq TPM.
- Citation UI shows document name, version, page range and the quote. Ideally a click opens the page/source preview.
- Search covers all of the user's active documents, with an optional filter to one document.
- Build an evaluation set (about 20 questions) covering plain text, table lookups, multi-page answers, questions the documents cannot answer, and a replaced-version case.

## 5.5 Untrusted documents
- Document excerpts go into the prompt inside clearly delimited blocks. The system prompt states that excerpts are data and that instructions inside them must be ignored. The model has no tools, so the blast radius is small.
- Render answers as plain text or sanitised markdown. Never insert model output or PDF text as raw HTML.
- Check file type by content, not just extension or MIME type.
- Add rate limits per user on upload and chat, and cap total chunks per user.

## 5.6 Reliability and hosting
- Target a public deployment that works with the developer's laptop off: Vercel (frontend), Render or similar (Express), Supabase (database, auth, storage, vectors).
- Supabase free projects with low activity over 7 days can be paused. Add a daily scheduled keep-alive request (e.g., GitHub Actions / Vercel daily cron pinging Express `/health` + lightweight DB check) and tell reviewers nothing special is needed. Render's 15-minute idle sleep is handled cleanly via `/health` and a "waking up server" banner in the UI.
- Show friendly errors when the AI provider is rate-limited or down. Try the fallback provider before failing.
- Provide a deployed URL as the primary way to run the app. A one-command local run (`npm run dev` at repo root) is also provided for reviewers.

## 5.7 Code and process
- TypeScript everywhere (`apps/web`, `apps/api`, `supabase/migrations`). No Python in the app.
- Small, frequent commits with meaningful messages. Never one giant commit.
- Commit `.env.example` with empty values. `.gitignore` must exclude `.env*`, build output, and local brief artifacts.
- Keep `FEATURES.md` updated with `✅` for completed features and `🟡` for pending features.
- Keep `AI_LOG.md`: every time the AI produced something wrong or unsafe, note what it was and how it was caught. The brief asks for at least one example.
- Keep database changes as SQL migration files in `supabase/migrations/`.

# 6. Suggested build order (48 hours)

| Hours | Work |
|---|---|
| 0 to 3 | Repo, this file, Supabase project, environment variables, schema migration, signup and login. |
| 3 to 6 | Time-boxed feasibility checks (about 2 hours each at most): embedding model memory on the backend host, table extraction on 3 real table-heavy PDFs, Groq and Cloudflare answer quality and limits. Record results. |
| 6 to 20 | Upload, background ingestion, hybrid retrieval, chat with verified citations. |
| 20 to 28 | Versions, replace flow, delete flow, privacy tests. |
| 28 to 34 | UI polish, error states, limits, rate limiting. |
| 34 to 40 | Deploy, cold-start and keep-alive checks, test as a fresh user. |
| 40 to 48 | Evaluation run, README, AI_LOG.md, demo video. Keep the last hours as buffer. |

# 7. Not in v1, and risks to name in the README

Not built (explain why in README): browser-based AI, OCR for scanned PDFs, file types other than PDF (add plain text or markdown only if time remains), sharing or teams, token streaming of answers.

Biggest risks to state honestly:
- Retrieved excerpts are sent to a third-party AI provider, so "nobody else sees my documents" is not absolute. Enable zero data retention where offered.
- Free tiers have rate limits, no uptime promise and can change terms.
- Complex or merged-cell tables may be extracted wrongly, which can lead to a confidently wrong answer.
- Prompt injection can reduce answer quality even without tools.
- Free hosting cold starts and database pausing can make the app look broken.

# 8. Open items to validate (time-boxed)

- Confirm Groq free-plan limits in the account console. The docs page shows 30 requests per minute, 1,000 per day and 8,000 tokens per minute for gpt-oss models, but does not clearly separate free from paid.
- Read Groq's terms for its training policy (the data page does not state it). Turn on zero data retention.
- Confirm the Cloudflare Workers AI model IDs and its daily free allowance in the account.
- Check the embedding model fits in the backend host's memory.
- Test table extraction on real PDFs before trusting it.
- Check that Supabase email confirmation works for new users (recommended: switch email confirmation off in Supabase Auth settings for frictionless reviewer signup, or configure custom SMTP). Check the free-plan file size limit for storage (50 MB on Supabase Free; our 20 MB cap fits cleanly).
- Decide whether Render is acceptable after measuring cold starts.
- Calibrate the "not found" threshold on the evaluation set.

# 9. Instruction for Antigravity

**Treat this document as the current project decision record. Follow the chosen stack and reasons above. Do not replace Supabase with another database provider, introduce paid services, or change any decision in section 3 without asking first. Keep uncertain items configurable and validate them with a small proof of concept. Before coding each phase, state your plan briefly. Make small commits. Never print or commit secrets. When you make a mistake that gets caught, add it to AI_LOG.md.**
