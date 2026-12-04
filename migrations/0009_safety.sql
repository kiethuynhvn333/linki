-- Linki Safety: the gate, the review queue and the audit trail.
-- Additive only: new nullable columns, new tables, new indexes. No DROP, no
-- DELETE, no data rewrite. The last statement fills links.dest_host where it
-- is NULL and touches nothing else.
-- links.status already exists: 'active', 'blocked' or 'review'.
-- Do not use `wrangler d1 migrations apply` or `npm run release` on the
-- remote databases. After a backup, apply with:
--   wrangler d1 execute linki --remote --file migrations/0009_safety.sql
-- and the same for linki-staging (add --env staging). Apply before deploying
-- the Worker. The old Worker ignores the new columns.

ALTER TABLE links ADD COLUMN dest_host TEXT;
ALTER TABLE links ADD COLUMN safety_category TEXT;
ALTER TABLE links ADD COLUMN safety_source TEXT;
ALTER TABLE links ADD COLUMN safety_checked_at INTEGER;
CREATE INDEX IF NOT EXISTS idx_links_dest_host ON links (dest_host);
CREATE INDEX IF NOT EXISTS idx_links_safety_due ON links (safety_checked_at);

-- Admin decisions per host. Rows are updated, never deleted.
CREATE TABLE IF NOT EXISTS safety_domains (
  host       TEXT PRIMARY KEY,
  verdict    TEXT NOT NULL CHECK (verdict IN ('block', 'allow', 'review')),
  category   TEXT,
  source     TEXT NOT NULL,
  note       TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Public reports and appeals: the review queue.
CREATE TABLE IF NOT EXISTS abuse_reports (
  id              INTEGER PRIMARY KEY,
  created_at      INTEGER NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('report', 'appeal')),
  code            TEXT,
  host            TEXT,
  reason          TEXT NOT NULL,
  note            TEXT,
  reporter_hash   TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'blocked', 'dismissed', 'allowed')),
  resolved_at     INTEGER,
  resolution_note TEXT
);
CREATE INDEX IF NOT EXISTS idx_abuse_reports_status ON abuse_reports (status, created_at);
CREATE INDEX IF NOT EXISTS idx_abuse_reports_code ON abuse_reports (code);

-- Audit trail and transparency counters. Stores the host, never the full URL.
-- detail is the matched signal (a list name, a token, a DNS answer), so a
-- refusal can be explained and shadow-mode signals reviewed.
CREATE TABLE IF NOT EXISTS safety_events (
  id           INTEGER PRIMARY KEY,
  ts           INTEGER NOT NULL,
  event        TEXT NOT NULL,
  via          TEXT,
  code         TEXT,
  host         TEXT,
  category     TEXT,
  source       TEXT,
  creator_hash TEXT,
  detail       TEXT
);
CREATE INDEX IF NOT EXISTS idx_safety_events_ts ON safety_events (ts);
CREATE INDEX IF NOT EXISTS idx_safety_events_creator ON safety_events (creator_hash, ts);

-- Backfill: the destination host, lowercased, without a port or a leading
-- www. Only rows where dest_host is NULL. The daily job fills any row the old
-- Worker creates between this file and the deploy.
UPDATE links SET dest_host = (
  SELECT CASE WHEN h LIKE 'www.%' THEN substr(h, 5) ELSE h END FROM (
    SELECT rtrim(lower(CASE WHEN instr(hp, ':') > 0 AND substr(hp, 1, 1) != '[' THEN substr(hp, 1, instr(hp, ':') - 1) ELSE hp END), '.') AS h FROM (
      SELECT substr(rest, 1, instr(rest || '/', '/') - 1) AS hp FROM (
        SELECT substr(links.destination, instr(links.destination, '://') + 3) AS rest
      )
    )
  )
) WHERE dest_host IS NULL AND instr(destination, '://') > 0;
