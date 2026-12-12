# DocuLens Demo Video Recording Guide (~2–3 Minutes)

Use this shot-list to record your submission demo against the live deployed app (**https://docu-lens-orpin.vercel.app/**):

1. **0:00 – 0:25 | Fresh Signup & Cold-Start Resilience**
   - Open `https://docu-lens-orpin.vercel.app/` in an incognito window.
   - Sign up a new reviewer account, land in the dashboard, and point out the `API Connected` (or Render wake-up) indicator.
2. **0:25 – 0:55 | Upload Table-Heavy PDF & Background Ingestion**
   - Upload `fixtures/pdfs/01_acme_cloud_sla_pricing.pdf` and `fixtures/pdfs/02_q4_financial_ledger_report.pdf`.
   - Show the live `Processing` → `Ready` status transition (`v1 · 2 pages`) without blocking the UI.
   - *(Optional quick contrast: upload a blank/scanned PDF or show the `SCANNED_PDF` detection test).*
3. **0:55 – 1:35 | Grounded Table Lookup, Multi-Page Query & Citation Inspection**
   - Ask: *"What is the service credit and claim window for SLA-CR-99.95?"*
   - Show the grounded answer + **Verified Sources** card (`01_acme_cloud_sla_pricing.pdf · v1 · p. 1`).
   - Click the citation card to open the **Source Inspector Modal** showing the verbatim quote and extracted markdown table context.
   - Ask a follow-up (*"What about SLA-CR-99.50?"*) or cross-page question (*"What is the monthly rate for AUD-LOG?"*) to show page-2 table retrieval.
4. **1:35 – 2:00 | Abstention by Default & Version Replacement**
   - Ask an unanswerable question (*"How do I bake sourdough bread at home?"* or *"What is Acme Cloud's NYSE ticker?"*) → show `"I couldn't find this in your documents."` with 0 citations.
   - Click **Upload new version** (or upload same filename to trigger the **Replace vs. Keep separate** modal) → explain atomic `activate_document_version` replacement where old chunks and files are purged.
5. **2:00 – 2:20 | Hard Delete**
   - Click **Delete**, highlight the confirmation modal explaining everything removed (Storage PDFs, chunks, vectors, citing message pairs), confirm deletion, and show the document and citing turns removed.
6. **2:20 – 2:55 | The One Decision I Would Defend Hardest**
   > *"The decision I would defend hardest is refusing to stream tokens in v1 so every single answer passes server-side verbatim quote verification—paired with our raw-relevance abstention gate—before a user ever sees a response. For high-stakes documents like contracts and financial reports, a fast, confidently wrong streamed sentence is far worse than waiting ~1 second to verify that every cited quote actually exists verbatim in the active document version."*
