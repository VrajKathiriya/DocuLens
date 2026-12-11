# Phase 2 Feasibility Check Findings

Recorded on 11 Dec 2026 against the 3 generated demo PDFs in `fixtures/pdfs/` and live Groq / Cloudflare Workers AI accounts.

## 1. Embedding Model Memory & Compatibility (`Xenova/bge-small-en-v1.5`, `q8`)
- **Measured process memory (Node v24.22.1 + `@huggingface/transformers` + `onnxruntime-node`):**
  - Baseline RSS: `114.8 MB` (`heapUsed: 15.8 MB`)
  - After loading `Xenova/bge-small-en-v1.5` (`dtype: 'q8'`) and embedding 20 chunks: `242.6 MB` RSS (`heapUsed: 22.7 MB`)
  - Warm inference (5 chunks): `25 ms`, peak RSS `243.2 MB`
  - **Conclusion:** Fits within Render free tier's `512 MB` RAM limit with ~268 MB headroom when using `q8` quantization and small batches (`batchSize = 8`), plus pre-caching the model at build time.
- **Cross-provider compatibility with Cloudflare `@cf/baai/bge-small-en-v1.5`:**
  - Both emit `384`-dimensional vectors.
  - Critical finding: Local `pooling: 'cls'` achieved `0.9495` avg (`0.9320` min) cosine similarity against Cloudflare Workers AI, whereas **`pooling: 'mean'`** achieved **`0.9904` avg (`0.9797` min)** cosine similarity. Switched local default to `'mean'` so fallback queries remain aligned with locally embedded chunks.

## 2. Layout-Aware PDF & Table Extraction (`pdfjs-dist`)
- Tested across 3 generated multi-page PDFs (`01_acme_cloud_sla_pricing.pdf`, `02_q4_financial_ledger_report.pdf`, `03_employee_security_handbook.pdf`) plus a blank PDF:
  - Extracted all 8 tables into valid Markdown with accurate column counts, including a multi-page SKU pricing table spanning page 1 to page 2.
  - Catch fixed during test: Left-aligned headers (`YoY %`) paired with right-aligned numeric values (`+28.4%`) initially produced a phantom empty column. Added mutually-exclusive adjacent bucket merging when `mergedBuckets.length > maxSegsInAnyRow`, bringing Table 1 cleanly back to 7 columns.
  - Blank/image-only PDF detection (`totalCharacters < 20`) reliably throws `SCANNED_PDF`.

## 3. Answer Generation & Rate-Limit Fallback (Groq + Cloudflare Workers AI)
- **Groq primary (`openai/gpt-oss-120b`, `reasoning_effort: 'low'`, `response_format: { type: 'json_object' }`):**
  - 4/4 test cases (security SLA table lookup, financial table lookup, prompt-injection resistance, unanswerable abstention) passed in `848–1019 ms` using `900–1049 total tokens` per request, with `0` dropped citations.
  - Keeping `reasoning_effort: 'low'` and top 4–6 concise chunks keeps per-query usage well below Groq's ~8,000 TPM limit (~7 queries/min budget).
- **Cloudflare Workers AI fallback (`@cf/meta/llama-3.1-8b-instruct`):**
  - Catch fixed during test: Cloudflare auto-parses valid JSON output into an object in `result.response` (while preserving string JSON in `result.choices[0].message.content`). Updated parser to handle both formats.
  - After fix, 4/4 test cases passed in `615–1132 ms` (`700–971 tokens`) with `0` dropped citations.
