#!/usr/bin/env node
// Offline safety check: what the Linki gate says about a host or URL, from
// the bundled lists, the allow list and the heuristics. No network call is
// made: the DNS step is reported as "not checked offline".
//
//   node scripts/safety-check.mjs fb88.com w88.com bong88.com example.com

import { readFileSync } from 'node:fs';
import { domainToASCII } from 'node:url';
import { fileURLToPath } from 'node:url';
import { openFilters } from '../src/bloom.js';
import { classifyOffline, inspectDestination } from '../src/safety.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const filters = openFilters(readFileSync(`${ROOT}src/safety-lists.bin`));

const args = process.argv.slice(2);
if (!args.length) {
  console.error('Usage: node scripts/safety-check.mjs <host or URL>…');
  process.exit(2);
}

for (const arg of args) {
  let parsed;
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(arg) ? arg : `https://${domainToASCII(arg) || arg}`;
    parsed = new URL(withScheme);
  } catch {
    console.log(`${arg}: not a valid host or URL`);
    continue;
  }
  const inspected = inspectDestination(parsed);
  if (inspected.refuse) {
    console.log(`${arg}: refused (${inspected.refuse}${inspected.embedded ? ', in a query value' : ''})`);
    continue;
  }
  if (!inspected.hosts.length) {
    console.log(`${arg}: no domain to check`);
    continue;
  }
  const lines = inspected.hosts.map((info) => {
    const r = classifyOffline(info, { filters });
    const where = info.embedded ? ' (in a query value)' : '';
    if (r.verdict === 'block') return `${info.host}${where}: ${r.category} (${r.detail})`;
    if (r.verdict === 'review') return `${info.host}${where}: review (${r.source})`;
    if (r.verdict === 'allow') return `${info.host}${where}: clear (${r.detail})`;
    const weak = r.weak && r.weak.length ? `; weak signals: ${r.weak.join(', ')}` : '';
    return `${info.host}${where}: clear (no list or heuristic match; DNS not checked offline${weak})`;
  });
  console.log(lines.join('\n'));
}
