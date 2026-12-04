-- Scan vs ordinary click. NULL = opened the short link directly.
-- 'qr' = scanned a QR code (GET /q/<code>).
-- Later (not this change): 'qr:<tag>' for per-placement codes.
-- Existing rows stay NULL. Reports still count those as ordinary clicks.
-- Do not use `wrangler d1 migrations apply` or `npm run release` on the
-- remote databases. After a backup, apply with:
--   wrangler d1 execute linki --remote --file migrations/0008_qr_src.sql
-- and the same for linki-staging (add --env staging).

ALTER TABLE clicks ADD COLUMN src TEXT;
