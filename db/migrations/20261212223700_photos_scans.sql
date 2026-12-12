-- v1.2.0 original-frontend parity: rates-page photos + document scans.
-- Bytes live in uploads_blob; this table/columns hold metadata only.
-- ensureSchema (lib/db.mjs) also creates these idempotently on cold start,
-- so a live DB gains them without a manual migration run.
CREATE TABLE IF NOT EXISTS rate_photos (
  id SERIAL PRIMARY KEY, district TEXT NOT NULL, place TEXT NOT NULL,
  date DATE NOT NULL, source_label TEXT NOT NULL DEFAULT '',
  file_key TEXT NOT NULL, mime TEXT NOT NULL DEFAULT 'image/jpeg',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','superseded')),
  uploaded_by TEXT NOT NULL DEFAULT '', decided_by TEXT, decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE officer_documents ADD COLUMN IF NOT EXISTS scan_key TEXT;
ALTER TABLE officer_documents ADD COLUMN IF NOT EXISTS scan_mime TEXT;
