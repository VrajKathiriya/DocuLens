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
