-- Idempotent schema for a new Linki database. Existing databases are updated
-- by migrations/ (wrangler d1 migrations apply). Statements here only create
-- tables and indexes if they are missing. The campaigns statements at the
-- bottom match migrations/0005_campaigns.sql. created_via and traffic match
-- the columns migrations/0006_traffic.sql adds to an existing database.
-- clicks.src matches migrations/0008_qr_src.sql: NULL for an ordinary click,
-- 'qr' for a QR scan (/q/<code>).
-- dest_host, safety_* and the safety tables at the bottom match
-- migrations/0009_safety.sql. links.status is 'active', 'blocked' or 'review'.
-- mcp_tokens.read_only matches migrations/0010_mcp_read_only.sql: 0 for a
-- normal connector, 1 for a read-only directory health-check token.

CREATE TABLE IF NOT EXISTS links (
  code         TEXT PRIMARY KEY,
  owner_id     TEXT NOT NULL,
  destination  TEXT NOT NULL,
  label        TEXT,
  status       TEXT NOT NULL DEFAULT 'active',
  click_count  INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  creator_hash TEXT,
  unique_count INTEGER NOT NULL DEFAULT 0,
  created_via  TEXT,
  traffic      TEXT,
  dest_host         TEXT,
  safety_category   TEXT,
  safety_source     TEXT,
  safety_checked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_links_dest_host ON links (dest_host);
CREATE INDEX IF NOT EXISTS idx_links_safety_due ON links (safety_checked_at);
CREATE INDEX IF NOT EXISTS idx_links_owner ON links (owner_id, created_at);
CREATE INDEX IF NOT EXISTS idx_links_creator ON links (creator_hash, created_at);

CREATE TABLE IF NOT EXISTS clicks (
  id           INTEGER PRIMARY KEY,
  code         TEXT NOT NULL,
  ts           INTEGER NOT NULL,
  visitor_hash TEXT,
  traffic      TEXT,
  src          TEXT
);
CREATE INDEX IF NOT EXISTS idx_clicks_code_ts ON clicks (code, ts);
CREATE INDEX IF NOT EXISTS idx_clicks_code_visitor ON clicks (code, visitor_hash);

CREATE TABLE IF NOT EXISTS mcp_tokens (
  token_hash TEXT PRIMARY KEY,
  owner_id   TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  read_only  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS review_comments (
  id           INTEGER PRIMARY KEY,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  path         TEXT NOT NULL,
  selector     TEXT NOT NULL,
  element_desc TEXT NOT NULL,
  x_pct        REAL NOT NULL,
  y_pct        REAL NOT NULL,
  viewport_w   INTEGER NOT NULL,
  user_agent   TEXT NOT NULL,
  author       TEXT NOT NULL,
  body         TEXT NOT NULL,
  mentions     TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'fixed')),
  status_note  TEXT,
  pr_url       TEXT,
  assignee     TEXT
);
CREATE INDEX IF NOT EXISTS idx_review_comments_status ON review_comments (status);
CREATE INDEX IF NOT EXISTS idx_review_comments_path ON review_comments (path);

CREATE TABLE IF NOT EXISTS review_replies (
  id         INTEGER PRIMARY KEY,
  comment_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  author     TEXT NOT NULL,
  body       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_review_replies_comment ON review_replies (comment_id, id);

CREATE TABLE IF NOT EXISTS retired_names (
  code       TEXT PRIMARY KEY,
  link_code  TEXT,
  owner_id   TEXT NOT NULL,
  retired_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_retired_names_link ON retired_names (link_code);

CREATE TABLE IF NOT EXISTS campaigns (
  owner_id            TEXT NOT NULL,
  name                TEXT NOT NULL,
  utm_source          TEXT NOT NULL,
  utm_medium          TEXT NOT NULL,
  utm_campaign        TEXT NOT NULL,
  utm_content_pattern TEXT,
  notes               TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  PRIMARY KEY (owner_id, name)
);
CREATE INDEX IF NOT EXISTS idx_campaigns_owner ON campaigns (owner_id, updated_at);

-- OAuth 2.1 for the shared /mcp endpoint. Matches migrations/0007_oauth.sql.

CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id     TEXT PRIMARY KEY,
  client_name   TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_consents (
  token_hash     TEXT PRIMARY KEY,
  client_id      TEXT NOT NULL,
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  state          TEXT,
  resource       TEXT NOT NULL,
  scope          TEXT NOT NULL,
  expires_at     INTEGER NOT NULL,
  created_at     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash      TEXT PRIMARY KEY,
  client_id      TEXT NOT NULL,
  owner_id       TEXT NOT NULL,
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  resource       TEXT NOT NULL,
  scope          TEXT NOT NULL,
  expires_at     INTEGER NOT NULL,
  created_at     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,
  client_id  TEXT NOT NULL,
  owner_id   TEXT NOT NULL,
  grant_id   TEXT NOT NULL,
  resource   TEXT NOT NULL,
  scope      TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  rotated_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_owner ON oauth_tokens (owner_id, created_at);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_grant ON oauth_tokens (grant_id);

-- Linki Safety. Matches migrations/0009_safety.sql. Rows are never deleted.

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
