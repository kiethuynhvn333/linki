-- Read-only MCP tokens for directory health checks. Additive only: one new
-- column on mcp_tokens. Existing rows stay read_only = 0, which is the
-- current connector behaviour. Apply before deploying the Worker that reads
-- this column. The old Worker ignores it.

ALTER TABLE mcp_tokens ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0;
