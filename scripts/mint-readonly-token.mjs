#!/usr/bin/env node
// Mint or rotate a read-only MCP token for a directory health check.
// The raw token is written only to --out (mode 0600). Stdout is SQL.
//
//   node scripts/mint-readonly-token.mjs --out /tmp/linki-readonly.token
//   wrangler d1 execute linki --remote --file rotate-readonly.sql
//
// Optional: --owner readonly-glama-test  --sql-out rotate-readonly.sql

import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, writeFileSync } from 'node:fs';

const DEFAULT_OWNER = 'readonly-glama-test';

function usage(message) {
  if (message) console.error(message);
  console.error('Usage: node scripts/mint-readonly-token.mjs --out <path> [--owner <id>] [--sql-out <path>]');
  process.exit(2);
}

function argValue(args, name) {
  const index = args.indexOf(name);
  if (index === -1) return null;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) usage(`${name} needs a value.`);
  return value;
}

function sqlString(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) usage();
const outPath = argValue(args, '--out');
if (!outPath) usage('--out is required so the token is not printed.');
const ownerId = argValue(args, '--owner') || DEFAULT_OWNER;
if (!/^[A-Za-z0-9._-]{1,80}$/.test(ownerId)) usage('--owner must be letters, numbers, dots, underscores, or hyphens.');
const sqlOut = argValue(args, '--sql-out');

const token = randomBytes(32).toString('base64url');
const tokenHash = createHash('sha256').update(token).digest('hex');
const createdAt = Math.floor(Date.now() / 1000);
const sql = [
  `DELETE FROM mcp_tokens WHERE owner_id = ${sqlString(ownerId)};`,
  `INSERT INTO mcp_tokens (token_hash, owner_id, created_at, read_only) VALUES (${sqlString(tokenHash)}, ${sqlString(ownerId)}, ${createdAt}, 1);`,
  '',
].join('\n');

writeFileSync(outPath, `${token}\n`, { mode: 0o600 });
chmodSync(outPath, 0o600);
if (sqlOut) {
  writeFileSync(sqlOut, sql, { mode: 0o600 });
  chmodSync(sqlOut, 0o600);
}
process.stdout.write(sql);
