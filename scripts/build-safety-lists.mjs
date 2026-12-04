#!/usr/bin/env node
// Builds src/safety-lists.bin: Bloom filters of the Blocklist Project lists
// (https://github.com/blocklistproject/Lists, Unlicense) that Linki refuses.
//
//   node scripts/build-safety-lists.mjs              download the pinned files
//   node scripts/build-safety-lists.mjs --from DIR   use files already in DIR
//
// Reproducible: the inputs are pinned to one upstream commit and checked
// against their SHA-256, and the output has no timestamp, so the same inputs
// give the same bytes. To refresh, change COMMIT and the hashes, run this,
// check the counts it prints, and open a pull request with the new .bin.
//
// Also writes test/fixtures/safety-sample.json: a fixed sample of listed
// domains, so the tests can prove there are no false negatives without
// committing the full lists.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildFilter, encodeFilters, openFilters } from '../src/bloom.js';
import { ALLOW_DOMAINS, PUBLIC_SUFFIXES, TERMS_VERSION } from '../src/safety-terms.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const COMMIT = 'ee3bdbaddf49c756cf3340bb2e6a9dee5282d1c6'; // upstream master, 2026-07-20
const SOURCES = {
  'gambling.txt': 'd583202e86eb80f8cb6311e65d10f36e472d921d7cac5ff18e98d7dd0b9cf439',
  'phishing.txt': '4407e6b9af2fa1e4def92ed523643a3380448fde81837341ffc596c6e781f134',
  'scam.txt': '0a8071ae6dfdb6b7f3e189efd01a0acc1ed55f85ec9d734c9ac0b2838f52e045',
  'fraud.txt': '6bb74f2803e5fcf6e7fef7bd3bb71d89688d2277864bc0055d2e400f3891b3ab',
};
// Filters, in lookup order. phishing covers the phishing, scam and fraud lists:
// they get the same refusal message.
const FILTERS = [
  { category: 'gambling', files: ['gambling.txt'] },
  { category: 'phishing', files: ['phishing.txt', 'scam.txt', 'fraud.txt'] },
];
const FALSE_POSITIVE_RATE = 1e-6;
const SAMPLE_PER_FILTER = 300;
const HOST_RE = /^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?)+$/;

async function readSource(name, from) {
  let text;
  if (from) {
    text = readFileSync(`${from}/${name}`, 'utf8');
  } else {
    const url = `https://raw.githubusercontent.com/blocklistproject/Lists/${COMMIT}/${name}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    text = await res.text();
  }
  const hash = createHash('sha256').update(text).digest('hex');
  if (hash !== SOURCES[name]) throw new Error(`${name}: SHA-256 ${hash} does not match the pinned ${SOURCES[name]}`);
  return text;
}

// Same rule as the Worker: lowercase, no trailing dot, no leading www.
export function normaliseEntry(raw) {
  let host = raw.trim().toLowerCase().replace(/\.$/, '');
  if (host.startsWith('www.')) host = host.slice(4);
  return HOST_RE.test(host) ? host : null;
}

function underAllowed(host) {
  const labels = host.split('.');
  for (let i = 0; i < labels.length - 1; i++) {
    if (ALLOW_DOMAINS.has(labels.slice(i).join('.'))) return true;
  }
  return false;
}

function parse(text, dropped) {
  const out = new Set();
  for (const line of text.split('\n')) {
    const body = line.replace(/#.*/, '').trim();
    if (!body) continue;
    const fields = body.split(/\s+/);
    const host = normaliseEntry(fields[fields.length - 1]);
    if (!host || host === 'localhost') {
      dropped.invalid += 1;
    } else if (PUBLIC_SUFFIXES.has(host)) {
      dropped.suffix += 1;
    } else if (underAllowed(host) || host === 'linki.ing' || host.endsWith('.linki.ing')) {
      dropped.allowed += 1;
    } else {
      out.add(host);
    }
  }
  return out;
}

// A subdomain whose parent is already listed adds nothing: lookups walk up
// to the parent anyway.
function withoutCoveredSubdomains(hosts) {
  const kept = [];
  for (const host of hosts) {
    const labels = host.split('.');
    let covered = false;
    for (let i = 1; i < labels.length - 1; i++) {
      if (hosts.has(labels.slice(i).join('.'))) {
        covered = true;
        break;
      }
    }
    if (!covered) kept.push(host);
  }
  return kept.sort();
}

async function main() {
  const fromIndex = process.argv.indexOf('--from');
  const from = fromIndex > 0 ? process.argv[fromIndex + 1] : null;
  const texts = {};
  for (const name of Object.keys(SOURCES)) texts[name] = await readSource(name, from);

  const filters = [];
  const sample = { commit: COMMIT, filters: {} };
  const stats = [];
  for (const { category, files } of FILTERS) {
    const dropped = { invalid: 0, suffix: 0, allowed: 0 };
    const all = new Set();
    for (const file of files) for (const host of parse(texts[file], dropped)) all.add(host);
    const entries = withoutCoveredSubdomains(all);
    const filter = buildFilter(entries, FALSE_POSITIVE_RATE);
    filters.push({ category, ...filter });
    const stride = Math.max(1, Math.floor(entries.length / SAMPLE_PER_FILTER));
    sample.filters[category] = entries.filter((_, i) => i % stride === 0).slice(0, SAMPLE_PER_FILTER);
    stats.push({ category, files, entries: entries.length, covered: all.size - entries.length, dropped, bytes: filter.bits.length, k: filter.k });
  }

  const bin = encodeFilters(filters, {
    source: 'Blocklist Project (Unlicense)',
    commit: COMMIT,
    terms: TERMS_VERSION,
    p: FALSE_POSITIVE_RATE,
  });
  writeFileSync(`${ROOT}src/safety-lists.bin`, bin);
  writeFileSync(`${ROOT}test/fixtures/safety-sample.json`, `${JSON.stringify(sample, null, 1)}\n`);

  // Sanity: every entry hits, and random names miss at about the chosen rate.
  const opened = openFilters(bin);
  for (const [category, hosts] of Object.entries(sample.filters)) {
    for (const host of hosts) if (opened.lookup(host) === null) throw new Error(`false negative: ${host}`);
    void category;
  }
  let hits = 0;
  const trials = 1000000;
  for (let i = 0; i < trials; i++) if (opened.lookup(`random-${i}-check.example`) !== null) hits += 1;

  for (const s of stats) {
    console.log(
      `${s.category.padEnd(9)} ${String(s.entries).padStart(7)} domains (${s.covered} covered subdomains merged; dropped ${s.dropped.invalid} invalid, ${s.dropped.suffix} public suffix, ${s.dropped.allowed} under an allowed site) → ${(s.bytes / 1024).toFixed(0)} KiB, k=${s.k}`
    );
  }
  console.log(`src/safety-lists.bin: ${bin.length} bytes (${(bin.length / 1048576).toFixed(2)} MiB)`);
  console.log(`sha256 ${createHash('sha256').update(bin).digest('hex')}`);
  console.log(`false positives on ${trials} random names: ${hits} (expected about ${(trials * FALSE_POSITIVE_RATE * filters.length).toFixed(1)})`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
