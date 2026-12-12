# DocuLens — Grounded Document Chat with Verified Citations

DocuLens is a privacy-first retrieval-augmented generation (RAG) web application where users sign up, upload PDFs (including multi-page and table-heavy documents), manage document versions, and ask questions answered strictly from their own active documents—with server-verified verbatim citations or explicit abstention (`"I couldn't find this in your documents."`).

- **Live Deployed App:** https://docu-lens-orpin.vercel.app/
- **Backend API Health:** https://doculens-8l7q.onrender.com/health *(hosted on Render free tier; the UI automatically polls with a `"Waking up backend server..."` indicator during ~50s cold starts)*

---

## How to Run Locally (One Command)

### Prerequisites
- **Node.js >= 22** (`v24.22.1` verified) and **npm**
- A **Supabase** project with SQL migrations applied:
  1. [supabase/migrations/0001_initial_schema.sql](supabase/migrations/0001_initial_schema.sql)
  2. [supabase/migrations/0002_grants_and_healthcheck.sql](supabase/migrations/0002_grants_and_healthcheck.sql)
  *(Recommended for reviewer signups: disable "Confirm email" under Supabase Dashboard → Authentication → Providers → Email.)*
- API keys for **Groq** (`GROQ_API_KEY`) and optionally **Cloudflare Workers AI** (`CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`) for fallback.

### Setup & Launch
1. Install workspace dependencies:
   ```bash
   npm install
   ```
2. Configure gitignored environment files using [.env.example](.env.example) as reference:
   - `apps/web/.env.local`:
     ```env
     NEXT_PUBLIC_SUPABASE_URL=https://<your-project-id>.supabase.co
     NEXT_PUBLIC_SUPABASE_ANON_KEY=<your-supabase-anon-or-publishable-key>
     NEXT_PUBLIC_API_URL=http://localhost:4000
     ```
   - `apps/api/.env`:
     ```env
     PORT=4000
     NODE_ENV=development
     FRONTEND_ORIGIN=http://localhost:3000
     SUPABASE_URL=https://<your-project-id>.supabase.co
     SUPABASE_ANON_KEY=<your-supabase-anon-or-publishable-key>
     SUPABASE_SERVICE_ROLE_KEY=<your-supabase-service-role-or-secret-key>
     GROQ_API_KEY=<your-groq-key>
     GROQ_MODEL=openai/gpt-oss-120b
     CLOUDFLARE_ACCOUNT_ID=<optional-cf-account-id>
     CLOUDFLARE_API_TOKEN=<optional-cf-token>
     CLOUDFLARE_LLM_MODEL=@cf/meta/llama-3.1-8b-instruct
     EMBEDDING_PROVIDER=local
     EMBEDDING_MODEL=Xenova/bge-small-en-v1.5
     CLOUDFLARE_EMBEDDING_MODEL=@cf/baai/bge-small-en-v1.5
     RETRIEVAL_TOP_K=6
     RETRIEVAL_MIN_VECTOR_SIM=0.45
     RETRIEVAL_MIN_FTS_RANK=0.03
     ```
3. Start both the Express backend (`:4000`) and Next.js frontend (`:3000`) with one command:
   ```bash
   npm run dev
   ```
4. Run checks and tests:
   ```bash
   npm run typecheck
   npm run lint
   npm run test
   npm run build
   ```

---

## How It Works

### Architecture Overview
```
Browser (Next.js + Tailwind on Vercel)
  │  Supabase Auth (JWT) ──▶ Authorization: Bearer <token>
  ▼
Express API (TypeScript on Render)
  ├── requireAuth: verifies JWT via supabase.auth.getUser(token),
  │   builds per-request user-scoped Supabase client (Postgres RLS applies)
  ├── Ingestion Queue (sequential, DB-backed status + startup recovery):
  │   PDF magic bytes & metadata check ─▶ private Storage (<user_id>/<doc_id>/<ver_id>.pdf)
  │   ─▶ pdfjs-dist x/y layout & Markdown table reconstruction
  │   ─▶ structure-aware chunker (row-safe table splitting + header repetition)
  │   ─▶ Xenova/bge-small-en-v1.5 (q8, 384-d, mean pooling) + CF fallback
  │   ─▶ activate_document_version() SQL RPC (atomic swap + old chunk/file purge)
  └── Grounded Chat Pipeline:
      optional follow-up rewrite (only when history exists)
      ─▶ match_chunks_hybrid() RPC (top-20 pgvector cosine + top-20 FTS via RRF)
      ─▶ pre-LLM raw similarity/FTS abstention gate
      ─▶ Groq (openai/gpt-oss-120b, ZDR) + Cloudflare fallback
      ─▶ verifyGroundedReply() normalized verbatim substring check
      ─▶ persists conversations, messages & snapshot message_citations
```

### Multi-Tenant Privacy & Lifecycle Guarantees
- **Strict Tenant Isolation:** Every table (`documents`, `document_versions`, `chunks`, `conversations`, `messages`, `message_citations`) has Postgres Row Level Security (`auth.uid() = user_id`), explicit role grants (`authenticated` / `service_role` only; `PUBLIC`/`anon` revoked), and folder-scoped Storage policies (`<user_id>/*`). Retrieval runs via `SECURITY INVOKER` `match_chunks_hybrid` with `hnsw.iterative_scan` fallback so multi-tenant filtering never starves per-user HNSW candidates.
- **No Sensitive Logging:** Neither Express nor Next.js logs PDF text, user questions, model responses, or bearer tokens.
- **Atomic Version Replacement:** Uploading a same-name PDF prompts to replace as a new version or keep separately (with SHA-256 `file_hash` skip for identical active re-uploads). New versions ingest as `processing` while the active version stays searchable; failed replacements leave the active version intact, while successful replacements atomically swap `current_version_id` and purge old chunks and Storage objects.
- **Hard Deletion:** Deleting a document requires confirmation and permanently removes all version Storage files, `documents`/`document_versions`/`chunks` rows, and every citing assistant message paired with its user question turn.

---

## Key Decisions & Trade-Offs

| Decision | Alternative Considered | Why This Trade-Off Was Made |
|---|---|---|
| **Verify complete JSON replies before rendering (no token streaming)** | Token-by-token SSE streaming | Streaming unverified tokens risks displaying hallucinated numbers or quotes before the server can verify them. Returning one verified response lets us drop unsupported citations or abstain cleanly before the user ever reads an ungrounded claim. |
| **Raw cosine similarity + FTS abstention gate** | Thresholding on RRF score alone | RRF only encodes rank (`1 / (k + rank)`), so even an off-topic rank-1 hit gets the same RRF score as a relevant match without keyword overlap. Gating on raw `vector_similarity >= 0.45` OR `fts_rank >= 0.03` catches unrelated queries before calling the LLM while keeping exact clause/ID lookups working. |
| **Server-side `bge-small-en-v1.5` (`q8`, `mean` pooling) + CF fallback** | Browser-side WebLLM / Transformers.js, or paid OpenAI embeddings | Browser models require ~0.7 GB+ client downloads and inconsistent WebGPU support. Quantized `q8` on Express peaked at `243.2 MB` RSS (fitting Render's `512 MB` cap), keeps full documents off third-party embedding APIs by default, and matches Cloudflare's `@cf/baai/bge-small-en-v1.5` (`0.9904` cosine alignment) as fallback. |
| **Groq `openai/gpt-oss-120b` (`reasoning_effort: low`) + Cloudflare fallback** | Larger paid models or small 1–4B local models | Delivers strong structured JSON adherence in ~0.9s using ~950–1,050 tokens/query (respecting Groq's ~8,000 TPM free tier), with automatic fallback to Cloudflare Workers AI on 429/5xx errors. |
| **Sequential DB-backed in-process queue** | Redis + BullMQ workers | Avoids another hosted dependency and bounds peak memory on Render's `512 MB` RAM to one PDF at a time; server restarts recover stuck `processing` rows to `failed` cleanly. |
| **Single-owner Supabase stack** | Separate vector DB (Pinecone/Qdrant) + S3 + Auth | Keeping tables, `pgvector`, `tsvector`, Auth, and private Storage inside Supabase lets Postgres RLS enforce one consistent security boundary across metadata, chunks, and files. |

---

## What We Chose Not to Build in v1 (and Why)

- **Browser-based AI (WebLLM / client Transformers.js):** High initial client download (~0.7 GB+), patchy WebGPU compatibility, and higher hallucination rates on small models.
- **OCR for scanned/image-only PDFs:** Out of scope for a 48-hour build; instead, PDFs without a text layer are detected explicitly and reported with a readable error message.
- **Non-PDF file formats (DOCX, HTML, CSV):** Prioritized layout-aware PDF and table extraction first.
- **Sharing, teams, or multi-user workspaces:** v1 enforces strict single-user ownership and privacy.
- **Token streaming & manual chat deletion:** Omitted token streaming to preserve pre-render citation verification; manual per-conversation deletion (`DELETE /api/conversations/:id`) is tracked under future enhancements in [FEATURES.md](FEATURES.md).

---

## Biggest Risks

1. **Third-party LLM exposure:** Retrieved excerpts (and follow-up snippets) are sent to Groq / Cloudflare Workers AI for generation. Groq Global Zero Data Retention (ZDR) is enabled on the account, but true zero-egress requires self-hosted inference.
2. **Free-tier limits & cold starts:** Groq's free tier (~8,000 TPM), Render's 15-minute idle sleep (~50s cold start) / `512 MB` RAM limit, and Supabase's 7-day inactivity pause can impact availability. Mitigated via compact chunk budgets, automatic CF fallback, UI cold-start retry handling, `q8` quantization, and a daily GitHub Actions keep-alive cron ([.github/workflows/keepalive.yml](.github/workflows/keepalive.yml)).
3. **Complex PDF table layouts:** Custom `x/y` reconstruction handles multi-page and right-aligned tables well, but heavily merged cells, nested sub-tables, or multi-column magazine layouts can still misalign columns.
4. **Prompt injection in untrusted documents:** Delimited excerpt blocks and tool-less JSON prompts resist instruction hijacking (verified in eval Q20), though adversarial text in uploaded PDFs can still degrade retrieval or answer phrasing.

---

## AI Setup, Evaluation & Mistakes Caught

- **Decision Record & Rules:** [AGENTS.md](AGENTS.md)
- **Feature Progress Tracker:** [FEATURES.md](FEATURES.md)
- **Phase 2 Benchmark Notes:** [docs/phase2-feasibility.md](docs/phase2-feasibility.md)
- **20-Question Evaluation Suite:** [apps/api/eval/questions.json](apps/api/eval/questions.json) & [apps/api/src/scripts/runEval.ts](apps/api/src/scripts/runEval.ts) — `20/20` passed across plain text, table lookups, multi-page answers, unanswerable off-topic/in-domain abstentions, replaced versions, and prompt-injection resistance (`RETRIEVAL_MIN_VECTOR_SIM=0.45`).
- **Demo Video Guide:** [docs/demo-script.md](docs/demo-script.md)
- **AI Mistakes Caught & Fixed:** Recorded in [AI_LOG.md](AI_LOG.md), including:
  1. Missing `document_id` and nullable `current_version_id` in the initial schema sketch, plus pure-RRF thresholding flaw.
  2. Missing explicit Postgres `GRANT`s and `sb_publishable_` key `401` on unauthenticated `/rest/v1/` health checks.
  3. `cls` vs. `mean` pooling mismatch between local `Xenova/bge-small-en-v1.5` and Cloudflare fallback (`0.9495` vs. `0.9904` similarity).
  4. Cloudflare Workers AI auto-parsing JSON `result.response` into an `object` instead of a `string`.
  5. Unseen real-world PDF (`vraj-resume.pdf`) exposing false 1-column tables on bullet lists, dropped standalone `" "` spans, escaped `\|` breaking quote verification, and `0.55` pre-LLM threshold blocking broad meta queries.
