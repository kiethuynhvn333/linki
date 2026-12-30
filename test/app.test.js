// End-to-end tests: the real Worker runs in Miniflare (the local runtime that
// ships with wrangler) against an in-memory D1 database built from migrations/.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Miniflare, createFetchMock } from 'miniflare';
import { renderQrSvg, renderQrPng } from '../src/qr.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ORIGIN = 'https://linki.test';
// Same rule as wrangler.toml: PNG imports are binary Data modules. Wrangler
// treats every .js file as an ES module (src/qr.js); Miniflare needs to be told.
const MODULE_RULES = [
  { type: 'ESModule', include: ['**/*.js'] },
  { type: 'Data', include: ['**/*.png'], fallthrough: true },
  { type: 'Data', include: ['**/*.bin'], fallthrough: true },
  { type: 'Text', include: ['**/*.svg'], fallthrough: true },
];
// No test reaches the network. The safety gate's DNS question fails at once
// here, which is the fail-open path. Tests that need a DNS answer use their
// own Miniflare with intercepts (see safetyWorker).
function offlineFetch() {
  const mock = createFetchMock();
  mock.disableNetConnect();
  return mock;
}
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0 Safari/537.36';
// Miniflare stamps every request with a cached cloud network (Amazon, in this
// environment) unless the test passes its own cf. A home ISP keeps the suite
// on the human path. A test that wants a data center passes a different cf.
const HOME_CF = { asn: 7922, asOrganization: 'Comcast Cable Communications, LLC' };
// Obviously fake. Production never has this binding.
const REVIEW_KEY = 'test-review-key';
const REVIEW_HASH = createHash('sha256').update(REVIEW_KEY).digest('hex');

let mf;
let db;
let reviewMf;
let reviewDb;
let ipCounter = 0;

async function applyMigrations(database) {
  for (const file of readdirSync(`${ROOT}migrations`).sort()) {
    const sql = readFileSync(`${ROOT}migrations/${file}`, 'utf8').replace(/^--.*$/gm, '');
    for (const statement of sql.split(';').map((s) => s.trim()).filter(Boolean)) {
      await database.prepare(statement).run();
    }
  }
}

before(async () => {
  mf = new Miniflare({
    modules: true,
    scriptPath: `${ROOT}src/index.js`,
    modulesRules: MODULE_RULES,
    compatibilityDate: '2025-01-01',
    d1Databases: { DB: 'linki-test' },
    bindings: { HASH_SECRET: 'test-secret' },
    fetchMock: offlineFetch(),
  });
  db = await mf.getD1Database('DB');
  await applyMigrations(db);
  reviewMf = new Miniflare({
    modules: true,
    scriptPath: `${ROOT}src/index.js`,
    modulesRules: MODULE_RULES,
    compatibilityDate: '2025-01-01',
    d1Databases: { DB: 'linki-review-test' },
    bindings: { HASH_SECRET: 'test-secret', REVIEW_KEY, NOINDEX: '1' },
    fetchMock: offlineFetch(),
  });
  reviewDb = await reviewMf.getD1Database('DB');
  await applyMigrations(reviewDb);
});

after(async () => {
  await mf.dispose();
  await reviewMf.dispose();
});

// ---------- helpers ----------

function freshIp() {
  ipCounter += 1;
  return `203.0.113.${ipCounter}`;
}

function request(path, { method = 'GET', cookie, headers = {}, body, origin = ORIGIN, cf = HOME_CF } = {}) {
  return mf.dispatchFetch(`${origin}${path}`, {
    method,
    body,
    redirect: 'manual',
    cf,
    headers: { 'User-Agent': BROWSER_UA, ...(cookie ? { Cookie: cookie } : {}), ...headers },
  });
}

function post(path, fields, options = {}) {
  return request(path, {
    ...options,
    method: 'POST',
    body: new URLSearchParams(fields).toString(),
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: ORIGIN,
      ...(options.headers || {}),
    },
  });
}

function setCookies(res) {
  const out = {};
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(';');
    out[pair.slice(0, pair.indexOf('='))] = { value: pair.slice(pair.indexOf('=') + 1), line };
  }
  return out;
}

// Creates a link. Returns its code and the owner cookie to send on later requests.
async function createLink({ url = 'https://example.com/page', name = '', cookie, ip = freshIp(), cf, headers = {} } = {}) {
  const res = await post('/create', { url, name }, { cookie, cf, headers: { 'CF-Connecting-IP': ip, ...headers } });
  assert.equal(res.status, 303);
  const location = res.headers.get('Location');
  const code = location.match(/^\/\?new=([a-z0-9_-]+)(&asked=[a-z0-9_-]+)?$/)[1];
  const owner = setCookies(res).owner;
  return { code, location, cookie: cookie || `owner=${owner.value}`, res };
}

async function toolCall(token, name, args) {
  const { json } = await rpc(token, 'tools/call', { name, arguments: args });
  return json.result;
}

function click(code, { ip = '198.51.100.1', ua = BROWSER_UA, method = 'GET', headers = {}, cf, cookie } = {}) {
  return request(`/${code}`, {
    method,
    cookie,
    cf,
    headers: { 'User-Agent': ua, 'CF-Connecting-IP': ip, ...headers },
  });
}

// Where a short link leads, asked as a tool that is never counted as a click.
async function goesTo(code) {
  const res = await click(code, { ua: 'curl/8.4.0' });
  return res.status === 302 ? res.headers.get('Location') : res.status;
}

function linkRow(code) {
  return db.prepare('SELECT click_count, unique_count FROM links WHERE code = ?').bind(code).first();
}

async function storedDestination(code) {
  return (await db.prepare('SELECT destination FROM links WHERE code = ?').bind(code).first()).destination;
}

async function count(sql, ...params) {
  return (await db.prepare(sql).bind(...params).first()).n;
}

// Clicks are recorded after the redirect is sent, so wait for the write to land.
async function waitFor(check, label) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`timed out waiting for: ${label}`);
}

async function waitForClicks(code, expected) {
  await waitFor(async () => (await linkRow(code)).click_count === expected, `${expected} clicks on ${code}`);
}

async function rpc(token, method, params) {
  const res = await request(`/mcp/${token}`, {
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    headers: { 'Content-Type': 'application/json' },
  });
  return { status: res.status, json: await res.json() };
}

function reviewRequest(path, { method = 'GET', cookie, headers = {}, body, origin = ORIGIN, cf = HOME_CF } = {}) {
  return reviewMf.dispatchFetch(`${origin}${path}`, {
    method,
    body,
    redirect: 'manual',
    cf,
    headers: { 'User-Agent': BROWSER_UA, ...(cookie ? { Cookie: cookie } : {}), ...headers },
  });
}

function reviewPost(path, data, cookie, headers = {}) {
  return reviewRequest(path, {
    method: 'POST',
    cookie,
    body: JSON.stringify(data),
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Origin: ORIGIN,
      ...headers,
    },
  });
}

async function reviewCookie() {
  const res = await reviewRequest(`/?review=${REVIEW_KEY}`);
  assert.equal(res.status, 302);
  const cookie = setCookies(res).review;
  assert.equal(cookie.value, REVIEW_HASH);
  return `review=${cookie.value}`;
}

async function reviewCount(sql, ...params) {
  return (await reviewDb.prepare(sql).bind(...params).first()).n;
}

function randomOwnerId() {
  return randomBytes(16).toString('hex');
}

function sha(text) {
  return createHash('sha256').update(text).digest('hex');
}

// A Worker with its own database, so UNLIMITED_OWNERS can be set without
// changing the suite's main Worker, which leaves that secret unset.
async function withWorker(bindings, run, fetchMock = offlineFetch()) {
  const worker = new Miniflare({
    modules: true,
    scriptPath: `${ROOT}src/index.js`,
    modulesRules: MODULE_RULES,
    compatibilityDate: '2025-01-01',
    d1Databases: { DB: `linki-extra-${++ipCounter}` },
    bindings: { HASH_SECRET: 'test-secret', ...bindings },
    fetchMock,
  });
  try {
    const database = await worker.getD1Database('DB');
    await applyMigrations(database);
    await run(worker, database);
  } finally {
    await worker.dispose();
  }
}

function workerPost(worker, fields, { cookie, ip, cf = HOME_CF } = {}) {
  return worker.dispatchFetch(`${ORIGIN}/create`, {
    method: 'POST',
    redirect: 'manual',
    cf,
    body: new URLSearchParams(fields).toString(),
    headers: {
      'User-Agent': BROWSER_UA,
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: ORIGIN,
      ...(cookie ? { Cookie: cookie } : {}),
      ...(ip ? { 'CF-Connecting-IP': ip } : {}),
    },
  });
}

async function workerRpc(worker, token, method, params) {
  const res = await worker.dispatchFetch(`${ORIGIN}/mcp/${token}`, {
    method: 'POST',
    redirect: 'manual',
    cf: HOME_CF,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    headers: { 'User-Agent': BROWSER_UA, 'Content-Type': 'application/json' },
  });
  return { status: res.status, json: await res.json() };
}

let limitCase = 0;

// Puts an owner at the hour limit and at the day limit, then checks the
// existing refusal. Web limits are per network address; connector limits are
// per owner. hidden strings must not appear in the refusal (the owner list).
async function assertStillLimited(worker, database, ownerId, hidden = []) {
  const n = ++limitCase;
  const hourIp = freshIp();
  await seedCreations(database, {
    prefix: `lim${n}h`,
    ownerId,
    creator: sha(`test-secret|creator|${hourIp}`).slice(0, 32),
    count: 20,
    ageSeconds: 30,
  });
  const hour = await workerPost(worker, { url: 'https://example.com/over-hour' }, { cookie: `owner=${ownerId}`, ip: hourIp });
  assert.equal(hour.status, 429);
  const hourText = await hour.text();
  assert.match(hourText, /in the last hour/);
  assertNoSecret(hourText, hidden);

  const dayIp = freshIp();
  await seedCreations(database, {
    prefix: `lim${n}d`,
    ownerId,
    creator: sha(`test-secret|creator|${dayIp}`).slice(0, 32),
    count: 50,
    ageSeconds: 2 * 3600,
  });
  const day = await workerPost(worker, { url: 'https://example.com/over-day' }, { cookie: `owner=${ownerId}`, ip: dayIp });
  assert.equal(day.status, 429);
  const dayText = await day.text();
  assert.match(dayText, /daily limit/);
  assertNoSecret(dayText, hidden);

  const token = `limit-token-${n}-abcdefghij`;
  // The limit page belongs to an owner who already has links, so it may have
  // issued a connector. Replace that row with a token this test knows.
  await database.prepare('DELETE FROM mcp_tokens WHERE owner_id = ?').bind(ownerId).run();
  await database
    .prepare('INSERT INTO mcp_tokens (token_hash, owner_id, created_at) VALUES (?, ?, ?)')
    .bind(sha(token), ownerId, Math.floor(Date.now() / 1000))
    .run();
  // Day first: these rows are outside the hour window, so only the daily check fires.
  await seedCreations(database, {
    prefix: `lim${n}md`,
    ownerId,
    creator: sha(`test-secret|mcp|${ownerId}`).slice(0, 32),
    count: 25,
    ageSeconds: 2 * 3600,
  });
  const mcpDay = await workerRpc(worker, token, 'tools/call', {
    name: 'create_link',
    arguments: { url: 'https://example.com/mcp-day' },
  });
  assert.equal(mcpDay.json.result.isError, true);
  assert.match(mcpDay.json.result.content[0].text, /daily limit/);
  assert.match(mcpDay.json.result.content[0].text, /10 links an hour and 25 a day/);
  assertNoSecret(mcpDay.json.result.content[0].text, hidden);

  await seedCreations(database, {
    prefix: `lim${n}mh`,
    ownerId,
    creator: sha(`test-secret|mcp|${ownerId}`).slice(0, 32),
    count: 10,
    ageSeconds: 30,
  });
  const mcpHour = await workerRpc(worker, token, 'tools/call', {
    name: 'create_link',
    arguments: { url: 'https://example.com/mcp-hour' },
  });
  assert.equal(mcpHour.json.result.isError, true);
  assert.match(mcpHour.json.result.content[0].text, /in the last hour/);
  assert.match(mcpHour.json.result.content[0].text, /10 links an hour and 25 a day/);
  assertNoSecret(mcpHour.json.result.content[0].text, hidden);
}

function assertNoSecret(text, hidden) {
  assert.equal(text.includes('UNLIMITED_OWNERS'), false);
  for (const id of hidden) assert.equal(text.includes(id), false, id);
}

async function seedCreations(database, { prefix, ownerId, creator, count, ageSeconds }) {
  const created = Math.floor(Date.now() / 1000) - ageSeconds;
  const rows = [];
  for (let i = 0; i < count; i++) {
    rows.push(
      database
        .prepare('INSERT INTO links (code, owner_id, destination, created_at, creator_hash) VALUES (?, ?, ?, ?, ?)')
        .bind(`${prefix}-${i}`, ownerId, 'https://example.com/seed', created, creator)
    );
  }
  await database.batch(rows);
}

const SAMPLE_COMMENT = {
  path: '/',
  selector: 'h1',
  element_desc: 'h1 "a very good alternative to bitly"',
  x_pct: 40,
  y_pct: 20,
  viewport_w: 1280,
  author: 'Kiet',
  body: 'The hero is cramped on a phone. @Claude',
};

// ---------- pages, headers, search engines ----------

test('homepage is public, indexable and sets no cookie for a first-time visitor', async () => {
  const res = await request('/');
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.deepEqual(res.headers.getSetCookie(), []);
  assert.doesNotMatch(html, /name="robots"/);
  assert.match(html, /<link rel="canonical" href="https:\/\/linki\.test\/">/);
  assert.match(html, /<meta name="description" content="[^"]{40,}">/);
});

test('every other page stays out of search engines', async () => {
  const { code, cookie } = await createLink();
  for (const path of ['/links', `/links/${code}`, `/?new=${code}`, '/nothing-here-at-all']) {
    const html = await (await request(path, { cookie })).text();
    assert.match(html, /<meta name="robots" content="noindex">/, path);
  }
});

// A crawler matches its product token exactly. Rules match path + query.
// The longest matching rule wins, and an equal Allow beats Disallow.
function robotsGroups(body) {
  const groups = [];
  let group = null;
  for (const raw of body.split('\n')) {
    const line = raw.split('#')[0].trim();
    if (!line) continue;
    const sep = line.indexOf(':');
    const field = line.slice(0, sep).trim().toLowerCase();
    const value = line.slice(sep + 1).trim();
    if (field === 'user-agent') {
      if (!group || group.rules.length) {
        group = { agents: [], rules: [] };
        groups.push(group);
      }
      group.agents.push(value.toLowerCase());
    } else if (field === 'allow' || field === 'disallow') {
      group.rules.push({ allow: field === 'allow', pattern: value });
    }
  }
  return groups;
}

function robotsRuleMatches(pattern, path) {
  let source = '^';
  for (const char of pattern) {
    if (char === '*') source += '.*';
    else if (char === '$') source += '$';
    else source += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(source).test(path);
}

function robotsAllows(body, ua, path) {
  const groups = robotsGroups(body);
  const token = ua.toLowerCase();
  const named = groups.filter((group) => group.agents.includes(token));
  const rules = (named.length ? named : groups.filter((group) => group.agents.includes('*'))).flatMap(
    (group) => group.rules
  );
  let winner = null;
  for (const rule of rules) {
    if (!robotsRuleMatches(rule.pattern, path)) continue;
    const longer = !winner || rule.pattern.length > winner.pattern.length;
    const tieAllow = winner && rule.pattern.length === winner.pattern.length && rule.allow;
    if (longer || tieAllow) winner = rule;
  }
  return winner ? winner.allow : true;
}

test('robots.txt lets preview crawlers read short links and a homepage query', async () => {
  const robots = await (await request('/robots.txt')).text();
  assert.equal(
    robots,
    [
      '# Search engines and everything else',
      'User-agent: *',
      'Allow: /$',
      'Allow: /?',
      'Allow: /vi$',
      'Allow: /vi?',
      'Allow: /faq$',
      'Allow: /faq?',
      'Allow: /vs/bitly$',
      'Allow: /vs/bitly?',
      'Allow: /vi/vs/bitly$',
      'Allow: /vi/vs/bitly?',
      'Allow: /vs/tinyurl$',
      'Allow: /vs/tinyurl?',
      'Allow: /vi/vs/tinyurl$',
      'Allow: /vi/vs/tinyurl?',
      'Allow: /how-to/shorten-link$',
      'Allow: /how-to/shorten-link?',
      'Allow: /vi/how-to/rut-gon-link$',
      'Allow: /vi/how-to/rut-gon-link?',
      'Allow: /llms.txt$',
      'Allow: /d0dadac8aba746f7a422451c61f0e769.txt$',
      'Allow: /sitemap.xml$',
      'Allow: /og.png',
      'Allow: /apple-touch-icon.png',
      'Allow: /icon-512.png',
      'Allow: /favicon.svg',
      'Allow: /favicon.ico',
      'Allow: /icon.svg',
      'Allow: /icon.png',
      'Allow: /privacy$',
      'Allow: /privacy?',
      'Allow: /terms$',
      'Allow: /terms?',
      'Allow: /support$',
      'Allow: /support?',
      'Allow: /docs/mcp$',
      'Allow: /docs/mcp?',
      'Allow: /safety$',
      'Allow: /safety?',
      'Allow: /vi/safety$',
      'Allow: /vi/safety?',
      'Disallow: /',
      '',
      '# AI answer engines and AI search crawlers: same public pages',
      'User-agent: GPTBot',
      'User-agent: OAI-SearchBot',
      'User-agent: ChatGPT-User',
      'User-agent: PerplexityBot',
      'User-agent: Perplexity-User',
      'User-agent: ClaudeBot',
      'User-agent: Claude-SearchBot',
      'User-agent: Claude-User',
      'User-agent: Google-Extended',
      'User-agent: Applebot-Extended',
      'User-agent: Bingbot',
      'Allow: /$',
      'Allow: /?',
      'Allow: /vi$',
      'Allow: /vi?',
      'Allow: /faq$',
      'Allow: /faq?',
      'Allow: /vs/bitly$',
      'Allow: /vs/bitly?',
      'Allow: /vi/vs/bitly$',
      'Allow: /vi/vs/bitly?',
      'Allow: /vs/tinyurl$',
      'Allow: /vs/tinyurl?',
      'Allow: /vi/vs/tinyurl$',
      'Allow: /vi/vs/tinyurl?',
      'Allow: /how-to/shorten-link$',
      'Allow: /how-to/shorten-link?',
      'Allow: /vi/how-to/rut-gon-link$',
      'Allow: /vi/how-to/rut-gon-link?',
      'Allow: /llms.txt$',
      'Allow: /d0dadac8aba746f7a422451c61f0e769.txt$',
      'Allow: /sitemap.xml$',
      'Allow: /og.png',
      'Allow: /icon-512.png',
      'Allow: /privacy$',
      'Allow: /privacy?',
      'Allow: /terms$',
      'Allow: /terms?',
      'Allow: /support$',
      'Allow: /support?',
      'Allow: /docs/mcp$',
      'Allow: /docs/mcp?',
      'Allow: /safety$',
      'Allow: /safety?',
      'Allow: /vi/safety$',
      'Allow: /vi/safety?',
      'Disallow: /',
      '',
      'Sitemap: https://linki.ing/sitemap.xml',
      '',
      'User-agent: facebookexternalhit',
      'User-agent: Facebot',
      'User-agent: meta-externalfetcher',
      'User-agent: Twitterbot',
      'User-agent: LinkedInBot',
      'User-agent: Slackbot',
      'User-agent: Slackbot-LinkExpanding',
      'User-agent: TelegramBot',
      'User-agent: WhatsApp',
      'User-agent: Discordbot',
      'User-agent: Applebot',
      'User-agent: Pinterestbot',
      'User-agent: redditbot',
      'User-agent: SkypeUriPreview',
      'User-agent: Iframely',
      'User-agent: Embedly',
      'User-agent: ZaloBot',
      'Disallow: /links$',
      'Disallow: /links?',
      'Disallow: /links/',
      'Disallow: /mcp$',
      'Disallow: /mcp?',
      'Disallow: /mcp/',
      'Disallow: /mcp-review$',
      'Disallow: /mcp-review?',
      'Disallow: /mcp-review/',
      'Disallow: /mcp-admin$',
      'Disallow: /mcp-admin?',
      'Disallow: /mcp-admin/',
      'Disallow: /create$',
      'Disallow: /create?',
      'Disallow: /review$',
      'Disallow: /review?',
      'Disallow: /review/',
      'Allow: /',
    ].join('\n')
  );
  for (const name of ['meta-externalagent', 'CCBot', 'Iframely-Training']) {
    assert.equal(robots.includes(`User-agent: ${name}`), false, name);
  }
  for (const name of ['GPTBot', 'PerplexityBot', 'ClaudeBot', 'Google-Extended', 'Bingbot']) {
    assert.equal(robots.includes(`User-agent: ${name}`), true, name);
  }
  assert.equal(robots.includes('/vs/bitly'), true);
  assert.equal(robots.includes('/vi/vs/bitly'), true);
  assert.equal(robots.includes('/vs/tinyurl'), true);
  assert.equal(robots.includes('/vi/vs/tinyurl'), true);
  assert.equal(robots.includes('/how-to/shorten-link'), true);
  assert.equal(robots.includes('/vi/how-to/rut-gon-link'), true);
  assert.equal(robots.includes('Sitemap: https://linki.ing/sitemap.xml'), true);

  const cases = [
    ['*', '/?utm_source=x', true],
    ['*', '/?utm', true],
    ['Googlebot', '/?utm_source=x', true],
    ['*', '/', true],
    ['*', '/og.png', true],
    ['*', '/r2-vn', false],
    ['*', '/some-slug', false],
    ['*', '/links-news', false],
    ['Googlebot', '/r2-vn', false],
    ['GPTBot', '/r2-vn', false],
    ['GPTBot', '/vi', true],
    ['GPTBot', '/vi?x=1', true],
    ['GPTBot', '/faq', true],
    ['GPTBot', '/terms', true],
    ['GPTBot', '/terms?x=1', true],
    ['*', '/terms', true],
    ['*', '/terms?x=1', true],
    ['GPTBot', '/llms.txt', true],
    ['GPTBot', '/d0dadac8aba746f7a422451c61f0e769.txt', true],
    ['GPTBot', '/sitemap.xml', true],
    ['GPTBot', '/vs/bitly', true],
    ['GPTBot', '/vs/bitly?x=1', true],
    ['GPTBot', '/vi/vs/bitly', true],
    ['GPTBot', '/vs/tinyurl', true],
    ['GPTBot', '/vs/tinyurl?x=1', true],
    ['GPTBot', '/vi/vs/tinyurl', true],
    ['GPTBot', '/vi/vs/tinyurl?x=1', true],
    ['GPTBot', '/how-to/shorten-link', true],
    ['GPTBot', '/how-to/shorten-link?x=1', true],
    ['GPTBot', '/vi/how-to/rut-gon-link', true],
    ['GPTBot', '/vi/how-to/rut-gon-link?x=1', true],
    ['*', '/vi', true],
    ['*', '/faq', true],
    ['*', '/faq?x=1', true],
    ['*', '/llms.txt', true],
    ['*', '/d0dadac8aba746f7a422451c61f0e769.txt', true],
    ['*', '/vs/bitly', true],
    ['*', '/vs/bitly?x=1', true],
    ['*', '/vi/vs/bitly', true],
    ['*', '/vi/vs/bitly?x=1', true],
    ['*', '/vs/tinyurl', true],
    ['*', '/vs/tinyurl?x=1', true],
    ['*', '/vi/vs/tinyurl', true],
    ['*', '/vi/vs/tinyurl?x=1', true],
    ['*', '/how-to/shorten-link', true],
    ['*', '/how-to/shorten-link?x=1', true],
    ['*', '/vi/how-to/rut-gon-link', true],
    ['*', '/vi/how-to/rut-gon-link?x=1', true],
    ['Bingbot', '/vi', true],
    ['ClaudeBot', '/some-slug', false],
    ['meta-externalagent', '/r2-vn', false],
    ['CCBot', '/r2-vn', false],
    ['Twitterbot', '/r2-vn', true],
    ['facebookexternalhit', '/r2-vn', true],
    ['Twitterbot', '/links', false],
    ['facebookexternalhit', '/links', false],
    ['Twitterbot', '/links?x=1', false],
    ['facebookexternalhit', '/links?x=1', false],
    ['Twitterbot', '/links/abcd', false],
    ['Twitterbot', '/mcp', false],
    ['facebookexternalhit', '/mcp', false],
    ['Twitterbot', '/mcp/secret', false],
    ['Twitterbot', '/mcp/sometoken', false],
    ['facebookexternalhit', '/mcp/sometoken', false],
    ['facebookexternalhit', '/mcp-review/secret', false],
    ['Twitterbot', '/mcp-review/sometoken', false],
    ['facebookexternalhit', '/mcp-review/sometoken', false],
    ['Twitterbot', '/create', false],
    ['facebookexternalhit', '/create', false],
    ['Twitterbot', '/review', false],
    ['facebookexternalhit', '/review', false],
    ['Twitterbot', '/', true],
    ['facebookexternalhit', '/', true],
    ['facebookexternalhit', '/?utm_source=x', true],
    ['Twitterbot', '/?utm_source=x', true],
    ['Twitterbot', '/og.png', true],
    ['facebookexternalhit', '/og.png', true],
    ['Twitterbot', '/a2h2-image-facebook-vn', true],
    ['facebookexternalhit', '/a2h2-image-facebook-vn', true],
    ['Twitterbot', '/links-news', true],
    ['facebookexternalhit', '/links-news', true],
    ['Twitterbot', '/review-2026', true],
    ['facebookexternalhit', '/review-2026', true],
    ['Twitterbot', '/mcp-guide', true],
    ['facebookexternalhit', '/mcp-guide', true],
    ['Twitterbot', '/create-x', true],
    ['facebookexternalhit', '/create-x', true],
  ];
  for (const [ua, path, allowed] of cases) {
    assert.equal(robotsAllows(robots, ua, path), allowed, `${ua} ${path}`);
  }
});

test('preview rules close a reserved route and leave a longer short link open', async () => {
  const robots = await (await request('/robots.txt')).text();
  // Same words as RESERVED in src/index.js. The check is the whole name, so
  // links-ab is a legal code and /links is not. The preview group only closes
  // real private routes. Public pages such as /vi and /faq stay open to it.
  const reserved = [
    'links', 'create', 'api', 'admin', 'static', 'mcp', 'mcp-review', 'review', 'new', 'app',
    'www', 'about', 'help', 'login', 'signup', 'account', 'settings', 'terms', 'privacy', 'support',
    'docs', 'oauth', 'icon', 'linki',
    'vi', 'en', 'vs', 'faq', 'pricing', 'compare', 'llms.txt', 'sitemap.xml', 'robots.txt',
  ];
  const routed = new Set(['links', 'create', 'mcp', 'mcp-review', 'review']);
  // What fetch() actually serves. /create has no subpath. The others do.
  const closed = [
    '/links', '/links?x=1', '/links/abcd', '/links/abcd/delete', '/links/abcd/rename',
    '/create', '/create?x=1',
    '/mcp', '/mcp?x=1', '/mcp/sometoken', '/mcp/reset',
    '/mcp-review', '/mcp-review?x=1', '/mcp-review/sometoken',
    '/review', '/review?x=1', '/review/comments', '/review/agent/secret',
  ];
  for (const ua of ['facebookexternalhit', 'Twitterbot']) {
    for (const name of reserved) {
      assert.equal(robotsAllows(robots, ua, `/${name}-news`), true, `${ua} /${name}-news`);
      assert.equal(robotsAllows(robots, ua, `/${name}x`), true, `${ua} /${name}x`);
      if (!routed.has(name)) {
        assert.equal(robotsAllows(robots, ua, `/${name}`), true, `${ua} /${name}`);
      }
    }
    for (const path of closed) {
      assert.equal(robotsAllows(robots, ua, path), false, `${ua} ${path}`);
    }
    assert.equal(robotsAllows(robots, ua, '/create/'), true, `${ua} /create/`);
  }
  assert.equal(robotsAllows(robots, '*', '/og.png'), true);
  assert.equal(robotsAllows(robots, '*', '/?utm'), true);
  assert.equal(robotsAllows(robots, '*', '/some-slug'), false);
  assert.equal(robotsAllows(robots, '*', '/links-news'), false);
});

test('share cards keep the branded image, including on a homepage with a query', async () => {
  const image = 'https://linki.test/og.png';
  for (const path of ['/', '/?utm_source=threads&utm_content=r1-vn', '/?new=anything']) {
    const html = await (await request(path)).text();
    assert.match(html, /property="og:image" content="https:\/\/linki\.test\/og\.png"/, path);
    assert.match(html, /property="og:image:width" content="1200"/, path);
    assert.match(html, /property="og:image:height" content="630"/, path);
    assert.match(html, /property="og:image:alt" content="Linki \(linki\.ing\) – free link shortener, no sign-up"/, path);
    assert.match(html, /property="og:image:type" content="image\/png"/, path);
    assert.match(html, /property="og:site_name" content="Linki \(linki\.ing\)"/, path);
    assert.match(html, /property="og:url" content="https:\/\/linki\.test\/"/, path);
    assert.match(html, /name="twitter:card" content="summary_large_image"/, path);
    assert.match(html, /name="twitter:image" content="https:\/\/linki\.test\/og\.png"/, path);
    assert.match(html, /<title>Linki – free link shortener with custom names<\/title>/, path);
    assert.match(html, /property="og:title" content="Linki – free link shortener with custom names"/, path);
    assert.match(html, /name="twitter:title" content="Linki – free link shortener with custom names"/, path);
    assert.match(html, /name="twitter:description" content="[^"]+"/, path);
    assert.match(html, /<link rel="canonical" href="https:\/\/linki\.test\/">/, path);
    assert.ok(html.includes(`content="${image}"`), path);
    assert.match(html, /rel="apple-touch-icon" href="\/apple-touch-icon\.png"/, path);
    assert.match(html, /rel="icon" href="\/icon-512\.png"/, path);
  }
  assert.doesNotMatch(await (await request('/')).text(), /name="robots"/);
  assert.match(await (await request('/?utm_source=threads')).text(), /name="robots" content="noindex"/);

  const links = await (await request('/links')).text();
  assert.match(links, /property="og:site_name" content="Linki \(linki\.ing\)"/);
  assert.match(links, /property="og:title" content="Your links — Linki"/);
  assert.match(links, /property="og:image" content="https:\/\/linki\.test\/og\.png"/);
  assert.match(links, /name="robots" content="noindex"/);

  const missing = await (await request('/no/such/page')).text();
  assert.match(missing, /property="og:site_name" content="Linki \(linki\.ing\)"/);
  assert.match(missing, /property="og:title" content="Page not found — Linki"/);
  assert.match(missing, /property="og:image" content="https:\/\/linki\.test\/og\.png"/);
  assert.match(missing, /name="twitter:card" content="summary_large_image"/);
});

function pngSize(bytes) {
  const buf = Buffer.from(bytes);
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

test('the share image and icons are cached PNGs and are not clicks', async () => {
  const clicksBefore = await count('SELECT COUNT(*) AS n FROM clicks');
  const og = await request('/og.png');
  assert.equal(og.status, 200);
  assert.equal(og.headers.get('Content-Type'), 'image/png');
  assert.match(og.headers.get('Cache-Control'), /public, max-age=2592000/);
  assert.deepEqual(pngSize(await og.arrayBuffer()), { width: 1200, height: 630 });

  const head = await request('/og.png', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('Content-Type'), 'image/png');
  assert.equal(await head.text(), '');

  const touch = await request('/apple-touch-icon.png');
  assert.equal(touch.headers.get('Content-Type'), 'image/png');
  assert.deepEqual(pngSize(await touch.arrayBuffer()), { width: 180, height: 180 });
  const icon = await request('/icon-512.png');
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get('Content-Type'), 'image/png');
  assert.deepEqual(pngSize(await icon.arrayBuffer()), { width: 512, height: 512 });
  const iconHead = await request('/icon-512.png', { method: 'HEAD' });
  assert.equal(iconHead.status, 200);
  assert.equal(iconHead.headers.get('Content-Type'), 'image/png');
  assert.equal(await iconHead.text(), '');

  assert.equal(await count('SELECT COUNT(*) AS n FROM clicks'), clicksBefore);

  const { code } = await createLink({ url: 'https://example.com/still-redirects' });
  const redirect = await request(`/${code}`);
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('Location'), 'https://example.com/still-redirects');
  assert.equal(redirect.headers.get('Cache-Control'), 'no-store');
});

test('pages send security headers, and the script nonce matches the policy', async () => {
  const res = await request('/');
  const html = await res.text();
  const csp = res.headers.get('Content-Security-Policy');
  const nonce = csp.match(/'nonce-([A-Za-z0-9_-]+)'/)[1];
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(res.headers.get('X-Frame-Options'), 'DENY');
  assert.equal(res.headers.get('Strict-Transport-Security'), 'max-age=31536000');
  const scripts = html.match(/<script[^>]*>/g);
  assert.ok(scripts.length >= 1);
  for (const tag of scripts) assert.ok(tag.includes(`nonce="${nonce}"`), tag);
});

test('HEAD requests get the same status as GET and no body', async () => {
  const head = await request('/', { method: 'HEAD' });
  const get = await request('/');
  assert.equal(head.status, 200);
  assert.equal(get.status, 200);
  assert.equal(head.headers.get('Content-Type'), get.headers.get('Content-Type'));
  assert.equal(await head.text(), '');
  assert.equal((await request('/links', { method: 'HEAD' })).status, 200);
  assert.equal((await request('/zzzzzz', { method: 'HEAD' })).status, 404);

  const { code } = await createLink({ url: 'https://example.com/head-target' });
  const redirect = await click(code, { method: 'HEAD' });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('Location'), 'https://example.com/head-target');
  assert.equal(await redirect.text(), '');
  await click(code);
  await waitForClicks(code, 1);
});

test('http and www visitors are sent to the https bare domain', async () => {
  const plain = await request('/abc123?x=1', { origin: 'http://linki.test' });
  assert.equal(plain.status, 301);
  assert.equal(plain.headers.get('Location'), 'https://linki.test/abc123?x=1');
  const www = await request('/', { origin: 'https://www.linki.test' });
  assert.equal(www.status, 301);
  assert.equal(www.headers.get('Location'), 'https://linki.test/');
  assert.equal((await request('/', { origin: 'http://localhost:8787' })).status, 200);
});

test('http becomes https, and a trailing slash is removed, before routing', async () => {
  const upgraded = await request('/faq?x=1', { origin: 'http://linki.test' });
  assert.equal(upgraded.status, 301);
  assert.equal(upgraded.headers.get('Location'), 'https://linki.test/faq?x=1');
  const head = await request('/privacy', { method: 'HEAD', origin: 'http://linki.test' });
  assert.equal(head.status, 301);
  assert.equal(head.headers.get('Location'), 'https://linki.test/privacy');
  assert.equal(await head.text(), '');
  const termsHead = await request('/terms', { method: 'HEAD', origin: 'http://linki.test' });
  assert.equal(termsHead.status, 301);
  assert.equal(termsHead.headers.get('Location'), 'https://linki.test/terms');
  assert.equal(await termsHead.text(), '');
  assert.equal((await request('/faq', { origin: 'http://127.0.0.1:8787' })).status, 200);
  assert.equal((await request('/', { origin: 'http://localhost:8787' })).status, 200);

  const slashed = [
    ['/vi/', '/vi'],
    ['/faq/', '/faq'],
    ['/safety/', '/safety'],
    ['/vi/safety/', '/vi/safety'],
    ['/privacy/', '/privacy'],
    ['/terms/', '/terms'],
    ['/support/', '/support'],
    ['/docs/mcp/', '/docs/mcp'],
    ['/vs/bitly/', '/vs/bitly'],
    ['/vi/vs/bitly/', '/vi/vs/bitly'],
    ['/vs/tinyurl/', '/vs/tinyurl'],
    ['/vi/vs/tinyurl/', '/vi/vs/tinyurl'],
    ['/how-to/shorten-link/', '/how-to/shorten-link'],
    ['/vi/how-to/rut-gon-link/', '/vi/how-to/rut-gon-link'],
  ];
  for (const [path, location] of slashed) {
    const res = await request(path);
    assert.equal(res.status, 301, path);
    assert.equal(res.headers.get('Location'), `https://linki.test${location}`, path);
    const queried = await request(`${path}?x=1`);
    assert.equal(queried.headers.get('Location'), `https://linki.test${location}?x=1`, path);
  }
  const doubled = await request('/faq//');
  assert.equal(doubled.status, 301);
  assert.equal(doubled.headers.get('Location'), 'https://linki.test/faq');
  const headSlash = await request('/vs/bitly/', { method: 'HEAD' });
  assert.equal(headSlash.status, 301);
  assert.equal(headSlash.headers.get('Location'), 'https://linki.test/vs/bitly');

  const root = await request('/');
  assert.equal(root.status, 200);
  assert.equal(root.headers.get('Location'), null);
  const rootQuery = await request('/?x=1');
  assert.equal(rootQuery.status, 200);
  assert.equal(rootQuery.headers.get('Location'), null);

  const posted = await request('/faq/', {
    method: 'POST',
    body: 'a=1',
    headers: { Origin: ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  assert.notEqual(posted.status, 301);
  assert.equal(posted.headers.get('Location'), null);
  const created = await post('/create/', { url: 'https://example.com/slash' });
  assert.notEqual(created.status, 301);
  assert.equal(created.headers.get('Location'), null);
  const reported = await post('/vi/report/', { link: 'nope', reason: 'gambling' });
  assert.notEqual(reported.status, 301);
  assert.equal(reported.headers.get('Location'), null);
});

test('the homepage shows the headline, the four selling points and no footer statement', async () => {
  const html = await (await request('/')).text();
  assert.match(html, /<h1>a very good alternative to <span class="hl">bitly<\/span><\/h1>/);
  assert.equal(html.match(/<section class="usp"/g).length, 1);
  assert.equal(html.match(/<li><span class="ic t\d"/g).length, 4);
  for (const title of ['Paste and go', 'Free custom links', 'No sign-up', 'MCP-ready']) {
    assert.ok(html.includes(`<h3>${title}</h3>`), title);
  }
  assert.doesNotMatch(html, /See every click|Agent-ready/);
  assert.doesNotMatch(html, /tied to this browser/);
  assert.match(html, /<footer class="sitefoot"/);
  assert.match(html, /href="\/privacy"/);
  assert.match(html, /href="\/support"/);
  assert.match(html, /href="\/docs\/mcp"/);
  assert.doesNotMatch(await (await request('/links')).text(), /class="usp"/);
});

function ldBlocks(html) {
  return [...html.matchAll(/<script[^>]*application\/ld\+json[^>]*>(.*?)<\/script>/gs)].map((match) =>
    JSON.parse(match[1])
  );
}

// Visible copy only. Head metadata and JSON-LD scripts are not part of the page body.
function visibleBody(html) {
  const start = html.indexOf('<body');
  const end = html.lastIndexOf('</body>');
  return html.slice(start, end < 0 ? html.length : end).replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
}

function ldTypes(html) {
  const types = [];
  for (const block of ldBlocks(html)) {
    for (const node of block['@graph'] || [block]) types.push(node['@type']);
  }
  return types.sort();
}

// Q19 links the safety page in the visible answer. JSON-LD keeps that URL as plain text.
function faqAnswerText(html) {
  return html.replace(/<a href="\/(?:vi\/)?safety">([^<]*)<\/a>/g, '$1');
}

test('the home page no longer shows the definition, and keeps the share data', async () => {
  const res = await request('/');
  const html = await res.text();
  const sentence = 'Linki (linki.ing) is a free URL shortener that needs no account';
  assert.equal(visibleBody(html).includes(sentence), false);
  const lede = html.indexOf('class="lede"');
  const form = html.indexOf('<form method="post" action="/create"');
  assert.ok(lede !== -1 && form !== -1 && lede < form);
  assert.doesNotMatch(html.slice(lede, form), /<p class="note"/);
  assert.match(html, /<main class="panel home">/);
  assert.match(html, /<nav><a class="pill" href="\/links">Your links<\/a><\/nav>/);
  assert.match(html, /<footer class="sitefoot">.*<a href="\/vs\/bitly">Linki vs Bitly<\/a><a href="\/faq">FAQ<\/a><a href="\/vi">Tiếng Việt<\/a><\/footer>/);
  assert.doesNotMatch(html, /Is there a free Bitly alternative/);
  assert.doesNotMatch(html, /<details/);
  const graph = ldBlocks(html).flatMap((block) => block['@graph'] || []);
  assert.deepEqual(
    graph.map((node) => node['@type']),
    [['Organization', 'SoftwareApplication'], 'WebSite', 'WebPage']
  );
  assert.equal(graph[2].url, 'https://linki.test/');
  assert.equal(graph[2].dateModified, '2026-12-07');
  assert.equal(graph[2].inLanguage, 'en');
  const app = graph[0];
  assert.equal(app.name, 'Linki');
  assert.equal(app['@id'], 'https://linki.test/#linki');
  assert.equal(app.description, 'Linki (linki.ing) – free link shortener, no sign-up');
  assert.deepEqual(app.featureList.slice(0, 2), ['No sign-up or email', 'Free custom short link names']);
  assert.equal(graph[1].publisher['@id'], 'https://linki.test/#linki');
  assert.doesNotMatch(html, /#org|#app/);
  assert.equal((html.match(/hreflang="(?:en|vi|x-default)"/g) || []).length, 3);
  assert.match(html, /<meta property="og:locale" content="en_US">/);
  assert.match(html, /<meta property="og:description" content="Linki \(linki\.ing\) – free link shortener, no sign-up\. Free click stats/);
  assert.doesNotMatch(html, /name="robots"/);
  assert.match(
    html,
    /<meta name="description" content="Linki \(linki\.ing\) – free link shortener, no sign-up\. Free click stats, free custom names, plain 302 redirect, no ads\. Links never expire\.">/
  );
  const csp = res.headers.get('Content-Security-Policy');
  const scriptSrc = csp.split(';').map((part) => part.trim()).find((part) => part.startsWith('script-src'));
  assert.match(scriptSrc, /^script-src 'nonce-[A-Za-z0-9_-]+' https:\/\/\*\.googletagmanager\.com$/);
  assert.equal(scriptSrc.includes('unsafe-inline'), false);
  const nonce = csp.match(/'nonce-([A-Za-z0-9_-]+)'/)[1];
  for (const tag of html.match(/<script[^>]*>/g)) assert.ok(tag.includes(`nonce="${nonce}"`), tag);
});

test('the FAQ is its own page, and the Vietnamese home carries the same answers collapsed', async () => {
  const faq = await request('/faq');
  assert.equal(faq.status, 200);
  const faqHtml = await faq.text();
  assert.match(faqHtml, /<html lang="en">/);
  assert.match(faqHtml, /<main class="panel">/);
  assert.match(faqHtml, /<title>Linki – free link shortener, no sign-up: FAQ<\/title>/);
  assert.match(faqHtml, /property="og:title" content="Linki – free link shortener, no sign-up: FAQ"/);
  assert.match(faqHtml, /name="twitter:title" content="Linki – free link shortener, no sign-up: FAQ"/);
  assert.match(faqHtml, /property="og:site_name" content="Linki \(linki\.ing\)"/);
  assert.match(faqHtml, /"@id":"https:\/\/linki\.test\/#linki"/);
  assert.match(faqHtml, /<link rel="canonical" href="https:\/\/linki\.test\/faq">/);
  assert.match(faqHtml, /links that do not expire/);
  assert.doesNotMatch(faqHtml, /name="robots"/);
  assert.equal(faqHtml.split('Is there a free Bitly alternative without sign-up?').length - 1, 2);
  const faqPairs = [...faqHtml.matchAll(/<h2>(.*?)<\/h2><p>(.*?)<\/p>/gs)].map((m) => [m[1], faqAnswerText(m[2])]);
  assert.equal(faqPairs.length, 19);
  const faqLd = ldBlocks(faqHtml).find((block) => block['@type'] === 'FAQPage');
  assert.equal(faqLd.mainEntity.length, 19);
  assert.deepEqual(
    faqLd.mainEntity.map((q) => [q.name, q.acceptedAnswer.text]),
    faqPairs
  );
  assert.deepEqual(ldTypes(faqHtml), ['FAQPage', 'WebPage']);
  assert.equal(faqLd.inLanguage, 'en');
  assert.match(faqHtml, /Do Linki links expire\?<\/h2><p>No\. Linki short links do not expire\./);
  assert.match(faqHtml, /renews every time you visit/);
  assert.match(faqHtml, /Zalo or Facebook previews, are not counted/);

  const vi = await request('/vi');
  assert.equal(vi.status, 200);
  assert.equal(vi.headers.get('Location'), null);
  const viHtml = await vi.text();
  assert.match(viHtml, /<html lang="vi">/);
  assert.match(viHtml, /<title>Linki – rút gọn và đặt tên link miễn phí<\/title>/);
  assert.match(viHtml, /property="og:title" content="Linki – rút gọn và đặt tên link miễn phí"/);
  assert.match(viHtml, /name="twitter:title" content="Linki – rút gọn và đặt tên link miễn phí"/);
  assert.match(viHtml, /property="og:site_name" content="Linki \(linki\.ing\)"/);
  assert.match(viHtml, /<link rel="canonical" href="https:\/\/linki\.test\/vi">/);
  const viSentence = 'Linki (linki.ing) là công cụ rút gọn link miễn phí';
  assert.equal(visibleBody(viHtml).includes(viSentence), false);
  const viLede = viHtml.indexOf('class="lede"');
  const viForm = viHtml.indexOf('<form method="post" action="/create"');
  assert.ok(viLede !== -1 && viForm !== -1 && viLede < viForm);
  assert.doesNotMatch(viHtml.slice(viLede, viForm), /<p class="note"/);
  assert.match(viHtml, /<main class="panel home">/);
  assert.match(viHtml, /<nav><a class="pill" href="\/links">Link của bạn<\/a><\/nav>/);
  assert.match(
    viHtml,
    /<meta name="description" content="Linki \(linki\.ing\) – rút gọn link miễn phí, không cần đăng ký\. Xem lượt click miễn phí, tự đặt tên link, chuyển hướng 302, không quảng cáo\. Link không hết hạn\.">/
  );
  assert.match(viHtml, /<h1>Rút gọn link miễn phí, không cần đăng ký<\/h1>/);
  assert.match(viHtml, /Dán link, tự đặt tên, xem ai bấm vào\. Miễn phí, không cần đăng ký\./);
  assert.match(viHtml, /<h3>Dán là xong<\/h3>/);
  assert.match(viHtml, /<h3>Tự đặt tên link miễn phí<\/h3>/);
  assert.match(viHtml, /<h3>Không cần đăng ký<\/h3>/);
  assert.match(viHtml, /<h3>Dùng được với AI agent<\/h3>/);
  assert.match(viHtml, /<label class="sr" for="url">Link đích<\/label>/);
  assert.match(viHtml, /placeholder="Dán link dài"/);
  assert.match(viHtml, /Tên tùy chỉnh cho link ngắn \(không bắt buộc\)/);
  assert.match(viHtml, /<button class="primary" type="submit">Tạo link<\/button>/);
  assert.match(viHtml, /Link ngắn của bạn/);
  assert.match(viHtml, /<small>lượt click<\/small>/);
  assert.match(viHtml, /<form method="post" action="\/create" class="create">/);
  assert.match(viHtml, /<a href="\/">English<\/a>/);
  assert.equal((viHtml.match(/hreflang="(?:en|vi|x-default)"/g) || []).length, 3);
  assert.match(viHtml, /<meta property="og:locale" content="vi_VN">/);
  assert.doesNotMatch(viHtml, /name="robots"/);
  const details = viHtml.slice(viHtml.indexOf('<details'), viHtml.indexOf('</details>'));
  assert.match(details, /^<details class="faq"><summary>Câu hỏi thường gặp<\/summary>/);
  assert.equal(details.includes('open'), false);
  const viPairs = [...details.matchAll(/<h3>(.*?)<\/h3><p>(.*?)<\/p>/gs)].map((m) => [m[1], faqAnswerText(m[2])]);
  assert.equal(viPairs.length, 19);
  assert.equal(ldBlocks(viHtml).find((block) => block['@type'] === 'FAQPage').mainEntity.length, 19);
  assert.equal(viHtml.split('Có công cụ thay thế Bitly miễn phí, không cần đăng ký không?').length - 1, 2);
  const viLd = ldBlocks(viHtml).find((block) => block['@type'] === 'FAQPage');
  assert.equal(viLd.inLanguage, 'vi');
  assert.deepEqual(
    viLd.mainEntity.map((q) => [q.name, q.acceptedAnswer.text]),
    viPairs
  );
  const viGraph = ldBlocks(viHtml).flatMap((block) => block['@graph'] || []);
  assert.deepEqual(
    viGraph.map((node) => node['@type']),
    [['Organization', 'SoftwareApplication'], 'WebSite', 'WebPage']
  );
  assert.equal(viGraph[2].url, 'https://linki.test/vi');
  assert.equal(viGraph[2].dateModified, '2026-12-14');
  assert.equal(viGraph[2].inLanguage, 'vi');
  const app = viGraph[0];
  assert.deepEqual(app.inLanguage, ['en', 'vi']);
  assert.equal(app['@id'], 'https://linki.test/#linki');
  assert.equal(app.description, 'Linki (linki.ing) – free link shortener, no sign-up');
  assert.ok(app.featureList.includes('Links do not expire'));
  assert.equal(app.name, 'Linki');
  assert.doesNotMatch(viHtml, /#org|#app/);

  const made = await post('/create', { url: 'https://example.com/tu-trang-viet', name: 'tu-trang' });
  assert.equal(made.status, 303);
  assert.match(made.headers.get('Location'), /^\/\?new=tu-trang$/);
});

test('public pages have their own title, description and canonical URL', async () => {
  const pages = [
    ['/', 'Linki – free link shortener with custom names', 'Free click stats, free custom names'],
    ['/vi', 'Linki – rút gọn và đặt tên link miễn phí', 'tự đặt tên link'],
    ['/faq', 'Linki – free link shortener, no sign-up: FAQ', 'links that do not expire'],
    ['/how-to/shorten-link', 'How to shorten a link for free — Linki', 'Pick a custom name'],
    ['/vi/how-to/rut-gon-link', 'Cách rút gọn link miễn phí — Linki', 'tự đặt tên link'],
    ['/privacy', 'Privacy — Linki', 'no raw IP addresses'],
    ['/terms', 'Terms — Linki', 'provided as is'],
    ['/support', 'Support — Linki', 'no email support'],
    ['/docs/mcp', 'Connect an agent — Linki', 'Connect Linki to Claude, ChatGPT or Cursor'],
  ];
  for (const [path, title, description] of pages) {
    const html = await (await request(path)).text();
    assert.ok(html.includes(`<title>${title}</title>`), path);
    assert.ok(html.includes(`property="og:title" content="${title}"`), path);
    assert.ok(html.includes(`name="twitter:title" content="${title}"`), path);
    assert.ok(html.includes('property="og:site_name" content="Linki (linki.ing)"'), path);
    assert.equal((html.match(/name="description"/g) || []).length, 1, path);
    assert.equal((html.match(/rel="canonical"/g) || []).length, 1, path);
    assert.ok(html.includes(description), path);
    assert.doesNotMatch(html, /name="robots"/, path);
  }
  const links = await (await request('/links')).text();
  assert.match(links, /name="robots" content="noindex"/);
  assert.doesNotMatch(links, /rel="canonical"/);
  const queried = await (await request('/faq?x=1')).text();
  assert.match(queried, /name="robots" content="noindex"/);
  assert.match(queried, /<link rel="canonical" href="https:\/\/linki\.test\/faq">/);
});

test('llms.txt and sitemap.xml list the public pages, including the comparison', async () => {
  const llms = await request('/llms.txt');
  assert.equal(llms.status, 200);
  assert.equal(llms.headers.get('Content-Type'), 'text/plain; charset=utf-8');
  const text = await llms.text();
  assert.match(text, /^# Linki \(linki\.ing\) – free link shortener, no sign-up\n/);
  assert.match(text, /Tiếng Việt: Linki \(linki\.ing\) – rút gọn link miễn phí, không cần đăng ký\./);
  assert.match(text, /Open source \(MIT\): https:\/\/github.com\/kiethuynhvn333\/linki/);
  assert.match(text, /https:\/\/linki\.ing\/faq/);
  assert.match(text, /- \[Linki vs Bitly\]\(https:\/\/linki\.ing\/vs\/bitly\): how Linki compares with Bitly Free and Bitly Core\n- \[Linki và Bitly\]\(https:\/\/linki\.ing\/vi\/vs\/bitly\): so sánh Linki với Bitly Free và Bitly Core\n- \[Linki vs TinyURL\]\(https:\/\/linki\.ing\/vs\/tinyurl\): how Linki compares with TinyURL Free and TinyURL Pro\n- \[Linki và TinyURL\]\(https:\/\/linki\.ing\/vi\/vs\/tinyurl\): so sánh Linki với TinyURL Free và TinyURL Pro\n- \[How to shorten a link\]\(https:\/\/linki\.ing\/how-to\/shorten-link\): step-by-step guide to making a short link, choosing a name, viewing clicks and getting a QR code\n- \[Cách rút gọn link\]\(https:\/\/linki\.ing\/vi\/how-to\/rut-gon-link\): hướng dẫn từng bước tạo link ngắn, tự đặt tên, xem lượt click và lấy mã QR/);
  assert.match(text, /renews on every visit/);
  assert.match(text, /Short links never expire/);

  const map = await request('/sitemap.xml');
  assert.equal(map.status, 200);
  assert.match(map.headers.get('Content-Type'), /^application\/xml/);
  const xml = await map.text();
  const locs = [...xml.matchAll(/<loc>(.*?)<\/loc>/g)].map((m) => m[1]);
  assert.deepEqual(locs, [
    'https://linki.ing/',
    'https://linki.ing/vi',
    'https://linki.ing/faq',
    'https://linki.ing/docs/mcp',
    'https://linki.ing/privacy',
    'https://linki.ing/terms',
    'https://linki.ing/support',
    'https://linki.ing/safety',
    'https://linki.ing/vi/safety',
    'https://linki.ing/vs/bitly',
    'https://linki.ing/vi/vs/bitly',
    'https://linki.ing/vs/tinyurl',
    'https://linki.ing/vi/vs/tinyurl',
    'https://linki.ing/how-to/shorten-link',
    'https://linki.ing/vi/how-to/rut-gon-link',
  ]);
  assert.equal((xml.match(/<url>/g) || []).length, locs.length);
  assert.equal((xml.match(/hreflang="(?:en|vi|x-default)"/g) || []).length, 30);
  assert.match(xml, /hreflang="x-default" href="https:\/\/linki\.ing\/vs\/bitly"/);
  assert.match(xml, /hreflang="x-default" href="https:\/\/linki\.ing\/vs\/tinyurl"/);
  assert.match(xml, /hreflang="x-default" href="https:\/\/linki\.ing\/how-to\/shorten-link"/);
  assert.match(text, /https:\/\/linki\.ing\/safety/);
  const lastmod = Object.fromEntries(
    [...xml.matchAll(/<loc>(.*?)<\/loc><lastmod>(.*?)<\/lastmod>/g)].map((m) => [m[1], m[2]])
  );
  assert.equal(lastmod['https://linki.ing/'], '2026-12-07');
  assert.equal(lastmod['https://linki.ing/vi'], '2026-12-14');
  assert.equal(lastmod['https://linki.ing/faq'], '2026-12-30');
  assert.equal(lastmod['https://linki.ing/vs/bitly'], '2026-12-30');
  assert.equal(lastmod['https://linki.ing/vi/vs/bitly'], '2026-12-30');
  assert.equal(lastmod['https://linki.ing/vs/tinyurl'], '2026-12-30');
  assert.equal(lastmod['https://linki.ing/vi/vs/tinyurl'], '2026-12-30');
  assert.equal(lastmod['https://linki.ing/how-to/shorten-link'], '2026-12-30');
  assert.equal(lastmod['https://linki.ing/vi/how-to/rut-gon-link'], '2026-12-30');
  assert.equal(lastmod['https://linki.ing/terms'], '2026-12-08');
  assert.equal(xml.includes('llms.txt'), false);
  assert.match(text, /- \[Terms\]\(https:\/\/linki\.ing\/terms\): how you can use Linki/);
});

test('the new FAQ answers, comparison JSON-LD, llms.txt lines and sitemap dates', async () => {
  const faqAdded = [
    ['Is Linki the same as Linky, Linkly or the Linki bookmark app?', 'No. Linki at linki.ing is a free URL shortener: no account, free click stats and free custom names. It is not related to the Linki bookmark app, the Linki SEO tool, Linki Vietnam (logistics) or Linkly. If a tool asks you to sign up to make a link, it is not this one.'],
    ['Can I use Linki from ChatGPT or Claude?', 'Yes. Linki works with Claude, ChatGPT, Cursor and other MCP clients at https://linki.ing/mcp, with no Linki account. Setup steps are on linki.ing/docs/mcp.'],
    ['Can I see my click stats without an account?', 'Yes. Every short link shows daily clicks and daily unique visitors on the same browser you made it in. Bots and link previews are not counted. If you clear the browser cookie or switch browsers, the list is hidden and cannot be recovered, because there is no account.'],
    ['How can I tell which place my clicks came from?', 'Linki does not record countries or referrers. To compare places, make one short link per place and name each one, for example linki.ing/launchzalo and linki.ing/launchfb, then compare their daily clicks.'],
    ["What is Linki's official website?", "Linki's official website is https://linki.ing. Linki is a free link shortener: no account, free click stats and free custom names. It is not related to the Linki bookmark app, the Linki SEO tool, Linki Vietnam (logistics) or Linkly."],
    ['Is Linki safe? Are linki.ing links safe to click?', 'Linki checks every link before it is made, and checks it again at least once a week. A link that turns bad is turned off for everyone who opens it. Linki will not shorten gambling, adult, phishing, scam or malware sites, other short-link services, or bare IP addresses. How the checks work, and how to report a bad link, is on https://linki.ing/safety.'],
  ];
  const viAdded = [
    ['Linki có phải là Linky, Linkly hay ứng dụng bookmark Linki không?', 'Không. Linki tại linki.ing là công cụ rút gọn link miễn phí: không cần tài khoản, xem thống kê click miễn phí và đặt tên link miễn phí. Linki không liên quan đến ứng dụng bookmark Linki, công cụ SEO Linki, Linki Việt Nam (logistics) hay Linkly. Nếu một công cụ bắt bạn đăng ký mới tạo được link thì đó không phải Linki này.'],
    ['Có dùng Linki từ ChatGPT hoặc Claude được không?', 'Được. Linki hoạt động với Claude, ChatGPT, Cursor và các ứng dụng MCP khác tại https://linki.ing/mcp, không cần tài khoản Linki. Hướng dẫn cài ở linki.ing/docs/mcp.'],
    ['Không có tài khoản thì xem được thống kê click không?', 'Được. Mỗi link ngắn hiển thị số lượt click và số người xem duy nhất theo từng ngày, trên chính trình duyệt bạn đã tạo link. Bot và bản xem trước link không được tính. Nếu bạn xóa cookie hoặc đổi trình duyệt thì danh sách bị ẩn và không khôi phục được, vì không có tài khoản.'],
    ['Làm sao biết lượt click đến từ đâu (ví dụ Zalo hay Facebook)?', 'Linki không ghi nhận quốc gia hay nguồn giới thiệu. Muốn so sánh, hãy tạo mỗi nơi chia sẻ một link riêng và đặt tên từng link, ví dụ linki.ing/khuyenmaizalo và linki.ing/khuyenmaifb, rồi so lượt click theo ngày.'],
    ['Trang chính thức của Linki là gì?', 'Trang chính thức của Linki là https://linki.ing. Linki là công cụ rút gọn link miễn phí: không cần tài khoản, xem thống kê click miễn phí và đặt tên link miễn phí. Linki không liên quan đến ứng dụng bookmark Linki, công cụ SEO Linki, Linki Việt Nam (logistics) hay Linkly.'],
    ['Linki có an toàn không? Link linki.ing có an toàn để bấm không?', 'Linki kiểm tra mỗi link trước khi tạo, và kiểm tra lại ít nhất mỗi tuần một lần. Link nào trở nên xấu sẽ bị tắt với mọi người mở nó. Linki không rút gọn trang cờ bạc, trang người lớn, trang lừa đảo hoặc mã độc, dịch vụ rút gọn link khác, hoặc địa chỉ IP trần. Cách kiểm tra và cách báo cáo link xấu nằm ở https://linki.ing/vi/safety.'],
  ];

  const faqHtml = await (await request('/faq')).text();
  const faqPairs = [...faqHtml.matchAll(/<h2>(.*?)<\/h2><p>(.*?)<\/p>/gs)].map((m) => [m[1], faqAnswerText(m[2])]);
  const faqLd = ldBlocks(faqHtml).find((block) => block['@type'] === 'FAQPage');
  assert.equal(faqPairs.length, 19);
  assert.equal(faqLd.mainEntity.length, 19);
  assert.equal(faqLd.inLanguage, 'en');
  assert.equal(faqLd['@context'], 'https://schema.org');
  assert.equal(faqPairs[12][0], 'Does a Linki QR code work if Linki is offline?');
  assert.deepEqual(faqPairs.slice(13), faqAdded);
  assert.match(faqHtml, /<a href="\/safety">https:\/\/linki\.ing\/safety<\/a>/);
  assert.equal(faqLd.mainEntity[18].acceptedAnswer.text.includes('<'), false);
  assert.deepEqual(
    faqLd.mainEntity.map((q) => [q['@type'], q.name, q.acceptedAnswer['@type'], q.acceptedAnswer.text]),
    faqPairs.map(([name, text]) => ['Question', name, 'Answer', text])
  );

  const viHtml = await (await request('/vi')).text();
  const details = viHtml.slice(viHtml.indexOf('<details'), viHtml.indexOf('</details>'));
  const viPairs = [...details.matchAll(/<h3>(.*?)<\/h3><p>(.*?)<\/p>/gs)].map((m) => [m[1], faqAnswerText(m[2])]);
  const viLd = ldBlocks(viHtml).find((block) => block['@type'] === 'FAQPage');
  assert.equal(viPairs.length, 19);
  assert.equal(viLd.mainEntity.length, 19);
  assert.equal(viLd.inLanguage, 'vi');
  assert.equal(viPairs[12][0], 'Linki tắt thì mã QR còn dùng được không?');
  assert.deepEqual(viPairs.slice(13), viAdded);
  assert.match(details, /<a href="\/vi\/safety">https:\/\/linki\.ing\/vi\/safety<\/a>/);
  assert.equal(viLd.mainEntity[18].acceptedAnswer.text.includes('<'), false);
  assert.deepEqual(
    viLd.mainEntity.map((q) => [q.name, q.acceptedAnswer.text]),
    viPairs
  );
  const viHero = visibleBody(viHtml).slice(0, visibleBody(viHtml).indexOf('<details'));
  assert.equal(viHero.includes(viAdded[0][0]), false);
  assert.equal(viHero.includes(viAdded[4][0]), false);
  assert.equal(viHero.includes(viAdded[5][0]), false);
  assert.match(viHero, /<h1>Rút gọn link miễn phí, không cần đăng ký<\/h1>/);
  const home = visibleBody(await (await request('/')).text());
  assert.equal(home.includes(faqAdded[0][0]), false);
  assert.equal(home.includes(faqAdded[4][0]), false);
  assert.equal(home.includes(faqAdded[5][0]), false);
  assert.match(home, /<h1>a very good alternative to <span class="hl">bitly<\/span><\/h1>/);

  for (const [path, name, lang] of [
    ['/vs/bitly', 'Linki vs Bitly — Linki (linki.ing)', 'en'],
    ['/vi/vs/bitly', 'Linki và Bitly — Linki (linki.ing)', 'vi'],
  ]) {
    const html = await (await request(path)).text();
    assert.equal(html.includes('FAQPage'), false, path);
    const blocks = ldBlocks(html);
    assert.deepEqual(blocks.map((block) => block['@type']), ['WebPage'], path);
    const webPage = blocks[0];
    assert.equal(webPage['@context'], 'https://schema.org', path);
    assert.equal(webPage['@id'], `https://linki.test${path}#page`, path);
    assert.equal(webPage.url, `https://linki.test${path}`, path);
    assert.equal(webPage.name, name, path);
    assert.equal(webPage.inLanguage, lang, path);
    assert.equal(webPage.dateModified, '2026-12-30', path);
    assert.equal(webPage.about['@id'], 'https://linki.test/#linki', path);
    assert.equal(webPage.isPartOf['@id'], 'https://linki.test/#website', path);
  }
  assert.match(await (await request('/vs/bitly')).text(), /checked 30 November 2026/);
  assert.match(await (await request('/vi/vs/bitly')).text(), /kiểm tra ngày 30\/11\/2026/);

  const llms = await (await request('/llms.txt')).text();
  const facts = llms.slice(llms.indexOf('Key facts:\n'), llms.indexOf('\n## Pages'));
  assert.match(facts, /^- Not related to the Linki bookmark app, the Linki SEO tool, Linki Vietnam \(logistics\) or Linkly\. The address is linki\.ing\.$/m);
  assert.match(facts, /^- Works without an account from Claude, ChatGPT and Cursor \(MCP\): https:\/\/linki\.ing\/docs\/mcp$/m);
  assert.match(facts, /^- Official website: https:\/\/linki\.ing$/m);
  assert.match(facts, /^- Safety: every link is checked before it is made and at least once a week; bad links are turned off\. https:\/\/linki\.ing\/safety$/m);
  assert.match(llms, /- \[Trang chủ \(Tiếng Việt\)\]\(https:\/\/linki\.ing\/vi\): rút gọn link, câu hỏi thường gặp/);

  const xml = await (await request('/sitemap.xml')).text();
  const lastmod = Object.fromEntries(
    [...xml.matchAll(/<loc>(.*?)<\/loc><lastmod>(.*?)<\/lastmod>/g)].map((m) => [m[1], m[2]])
  );
  assert.equal(lastmod['https://linki.ing/faq'], '2026-12-30');
  assert.equal(lastmod['https://linki.ing/vi'], '2026-12-14');
  assert.equal(lastmod['https://linki.ing/vs/bitly'], '2026-12-30');
  assert.equal(lastmod['https://linki.ing/vi/vs/bitly'], '2026-12-30');
  assert.equal(lastmod['https://linki.ing/vs/tinyurl'], '2026-12-30');
  assert.equal(lastmod['https://linki.ing/vi/vs/tinyurl'], '2026-12-30');
  assert.equal(lastmod['https://linki.ing/'], '2026-12-07');
  assert.equal(xml.includes('/llms.txt'), false);
});

test('the IndexNow key file is the key, and both crawler groups may read it', async () => {
  const key = 'd0dadac8aba746f7a422451c61f0e769';
  const res = await request(`/${key}.txt`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Type'), 'text/plain; charset=utf-8');
  assert.equal(await res.text(), key);
  const head = await request(`/${key}.txt`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('Content-Type'), 'text/plain; charset=utf-8');
  assert.equal(await head.text(), '');

  const robots = await (await request('/robots.txt')).text();
  assert.equal(robotsAllows(robots, '*', `/${key}.txt`), true);
  assert.equal(robotsAllows(robots, 'GPTBot', `/${key}.txt`), true);
});

test('the Linki vs Bitly pages are indexable in both languages', async () => {
  const en = await request('/vs/bitly');
  assert.equal(en.status, 200);
  const enHtml = await en.text();
  assert.match(enHtml, /<html lang="en">/);
  assert.match(enHtml, /<h1>Linki vs Bitly<\/h1>/);
  assert.match(enHtml, /<title>Linki vs Bitly — Linki<\/title>/);
  assert.match(enHtml, /<link rel="canonical" href="https:\/\/linki\.test\/vs\/bitly">/);
  assert.match(enHtml, /<link rel="alternate" hreflang="en" href="https:\/\/linki\.test\/vs\/bitly">/);
  assert.match(enHtml, /<link rel="alternate" hreflang="vi" href="https:\/\/linki\.test\/vi\/vs\/bitly">/);
  assert.match(enHtml, /<link rel="alternate" hreflang="x-default" href="https:\/\/linki\.test\/vs\/bitly">/);
  assert.match(enHtml, /property="og:site_name" content="Linki \(linki\.ing\)"/);
  assert.match(enHtml, /property="og:title" content="Linki vs Bitly — Linki"/);
  assert.match(enHtml, /name="twitter:title" content="Linki vs Bitly — Linki"/);
  assert.doesNotMatch(enHtml, /name="robots"/);
  assert.match(enHtml, /Bitly is the better pick if you need custom domains\./);
  assert.doesNotMatch(enHtml, /custom domains or QR codes/);
  assert.doesNotMatch(enHtml, /Linki doesn't make them|Linki doesn&#39;t make them/);
  assert.match(enHtml, /<td>Yes, free<\/td>/);
  assert.equal((enHtml.match(/checked 30 November 2026/g) || []).length, 1);
  assert.match(enHtml, /Its clicks show under Your links in the same browser\./);
  assert.doesNotMatch(enHtml, /Its stats show under Your links/);
  assert.match(enHtml, /more than 1,000 clicks/);
  assert.match(enHtml, /<a href="\/">Make a short link →<\/a>/);
  assert.match(enHtml, /<a href="\/vi\/vs\/bitly">Tiếng Việt<\/a>/);

  const vi = await request('/vi/vs/bitly');
  assert.equal(vi.status, 200);
  const viHtml = await vi.text();
  assert.match(viHtml, /<html lang="vi">/);
  assert.match(viHtml, /<h1>Linki và Bitly<\/h1>/);
  assert.match(viHtml, /<title>Linki và Bitly — Linki<\/title>/);
  assert.match(viHtml, /property="og:title" content="Linki và Bitly — Linki"/);
  assert.match(viHtml, /name="twitter:title" content="Linki và Bitly — Linki"/);
  assert.match(viHtml, /<link rel="canonical" href="https:\/\/linki\.test\/vi\/vs\/bitly">/);
  assert.match(viHtml, /hreflang="en" href="https:\/\/linki\.test\/vs\/bitly"/);
  assert.match(viHtml, /hreflang="vi" href="https:\/\/linki\.test\/vi\/vs\/bitly"/);
  assert.match(viHtml, /hreflang="x-default" href="https:\/\/linki\.test\/vs\/bitly"/);
  assert.match(viHtml, /property="og:site_name" content="Linki \(linki\.ing\)"/);
  assert.doesNotMatch(viHtml, /name="robots"/);
  assert.match(viHtml, /Bitly phù hợp hơn nếu bạn cần tên miền riêng\./);
  assert.doesNotMatch(viHtml, /tên miền riêng hoặc mã QR/);
  assert.doesNotMatch(viHtml, /Linki không hỗ trợ/);
  assert.match(viHtml, /<td>Có, miễn phí<\/td>/);
  assert.match(viHtml, /Số click hiện trong mục Your links trên cùng trình duyệt\./);
  assert.match(viHtml, /hơn 1\.000 lượt click/);
  assert.match(viHtml, /<a href="\/vi">Tạo link ngắn →<\/a>/);
  assert.match(viHtml, /<a href="\/vs\/bitly">English<\/a>/);
  assert.match(viHtml, /<footer class="sitefoot">.*<a href="\/vi\/vs\/bitly">So sánh với Bitly<\/a>/);

  const queried = await (await request('/vs/bitly?x=1')).text();
  assert.match(queried, /name="robots" content="noindex"/);
  assert.match(queried, /<link rel="canonical" href="https:\/\/linki\.test\/vs\/bitly">/);

  const faq = await (await request('/faq')).text();
  assert.equal((faq.match(/<p><a href="\/vs\/bitly">Linki vs Bitly<\/a><\/p>/g) || []).length, 2);
  const home = await (await request('/')).text();
  assert.match(home, /<a href="\/vs\/bitly">Linki vs Bitly<\/a>/);
  assert.match(visibleBody(home), /Paste a URL, name the link your way, see who clicks/);
  assert.equal(visibleBody(home).includes('Linki (linki.ing) is a free URL shortener'), false);
  const viHome = await (await request('/vi')).text();
  assert.match(viHome, /<a href="\/vi\/vs\/bitly">So sánh với Bitly<\/a>/);
});

test('the Linki vs TinyURL pages are indexable in both languages', async () => {
  const en = await request('/vs/tinyurl');
  assert.equal(en.status, 200);
  const enHtml = await en.text();
  assert.match(enHtml, /<html lang="en">/);
  assert.match(enHtml, /<main class="panel"><section class="doc">/);
  assert.match(enHtml, /<h1>Linki vs TinyURL<\/h1>/);
  assert.match(enHtml, /<title>Linki vs TinyURL — Linki<\/title>/);
  assert.match(
    enHtml,
    /<meta name="description" content="Linki \(linki\.ing\) – free link shortener, no sign-up\. How Linki compares with TinyURL Free and TinyURL Pro\.">/
  );
  assert.match(enHtml, /<link rel="canonical" href="https:\/\/linki\.test\/vs\/tinyurl">/);
  assert.match(enHtml, /<link rel="alternate" hreflang="en" href="https:\/\/linki\.test\/vs\/tinyurl">/);
  assert.match(enHtml, /<link rel="alternate" hreflang="vi" href="https:\/\/linki\.test\/vi\/vs\/tinyurl">/);
  assert.match(enHtml, /<link rel="alternate" hreflang="x-default" href="https:\/\/linki\.test\/vs\/tinyurl">/);
  assert.match(enHtml, /property="og:type" content="website"/);
  assert.match(enHtml, /property="og:site_name" content="Linki \(linki\.ing\)"/);
  assert.match(enHtml, /property="og:locale" content="en_US"/);
  assert.match(enHtml, /property="og:title" content="Linki vs TinyURL — Linki"/);
  assert.match(
    enHtml,
    /property="og:description" content="Linki \(linki\.ing\) – free link shortener, no sign-up\. How Linki compares with TinyURL Free and TinyURL Pro\."/
  );
  assert.match(enHtml, /property="og:url" content="https:\/\/linki\.test\/vs\/tinyurl"/);
  assert.match(enHtml, /property="og:image" content="https:\/\/linki\.test\/og\.png"/);
  assert.match(enHtml, /property="og:image:width" content="1200"/);
  assert.match(enHtml, /property="og:image:height" content="630"/);
  assert.match(enHtml, /property="og:image:type" content="image\/png"/);
  assert.match(enHtml, /name="twitter:card" content="summary_large_image"/);
  assert.match(enHtml, /name="twitter:title" content="Linki vs TinyURL — Linki"/);
  assert.match(
    enHtml,
    /name="twitter:description" content="Linki \(linki\.ing\) – free link shortener, no sign-up\. How Linki compares with TinyURL Free and TinyURL Pro\."/
  );
  assert.match(enHtml, /name="twitter:image" content="https:\/\/linki\.test\/og\.png"/);
  assert.doesNotMatch(enHtml, /name="robots"/);
  assert.equal(enHtml.includes('FAQPage'), false);
  assert.equal(enHtml.includes('BreadcrumbList'), false);
  const enLd = ldBlocks(enHtml);
  assert.deepEqual(enLd.map((block) => block['@type']), ['WebPage']);
  assert.equal(enLd[0]['@context'], 'https://schema.org');
  assert.equal(enLd[0]['@id'], 'https://linki.test/vs/tinyurl#page');
  assert.equal(enLd[0].url, 'https://linki.test/vs/tinyurl');
  assert.equal(enLd[0].name, 'Linki vs TinyURL — Linki (linki.ing)');
  assert.equal(enLd[0].inLanguage, 'en');
  assert.equal(enLd[0].dateModified, '2026-12-30');
  assert.equal(enLd[0].about['@id'], 'https://linki.test/#linki');
  assert.equal(enLd[0].isPartOf['@id'], 'https://linki.test/#website');
  assert.match(enHtml, /<strong>Short answer:<\/strong> Linki and TinyURL both let you make a short link without an account\./);
  assert.match(enHtml, /TinyURL's Free plan doesn't include click tracking or an analytics dashboard/);
  assert.match(enHtml, /<th>TinyURL Free<\/th><th>TinyURL Pro<\/th>/);
  assert.match(enHtml, /<th scope="row">Account needed to make a link<\/th><td>No<\/td><td>No<\/td><td>Yes \(paid account\)<\/td>/);
  assert.match(enHtml, /\$9\/month, billed yearly \(\$108\); \$11\/month billed monthly/);
  assert.match(enHtml, /Unlimited tracked clicks, 2 years of history/);
  assert.match(enHtml, /Yes \(at least 5 characters\)/);
  assert.match(enHtml, /Only links made with TinyURL's old API show one/);
  assert.match(enHtml, /<th scope="row">Branded domains<\/th><td>No<\/td><td>No \(paid plans\)<\/td><td>3<\/td>/);
  assert.match(enHtml, /checked 25 December 2026/);
  assert.match(enHtml, /<h2>When Linki is the better pick<\/h2>/);
  assert.match(enHtml, /<h2>When TinyURL is the better pick<\/h2>/);
  assert.match(enHtml, /<strong>You need your own branded domain<\/strong>, like go\.yourbrand\.com\./);
  assert.match(enHtml, /TinyURL has shortened links since 2002\./);
  assert.match(enHtml, /Open linki\.ing and paste the long link you used with TinyURL\./);
  assert.match(enHtml, /See also: <a href="\/vs\/bitly">Linki vs Bitly<\/a> · <a href="\/faq">FAQ<\/a>/);
  assert.match(enHtml, /<a href="\/">Make a short link →<\/a>/);
  assert.match(
    enHtml,
    /<footer class="sitefoot"><a href="\/docs\/mcp">Connect an agent<\/a><a href="\/privacy">Privacy<\/a><a href="\/terms">Terms<\/a><a href="\/support">Support<\/a><a href="\/safety">Safety<\/a><a href="\/report">Report a link<\/a><a href="\/vs\/bitly">Linki vs Bitly<\/a><a href="\/vs\/tinyurl">Linki vs TinyURL<\/a><a href="\/vi\/vs\/tinyurl">Tiếng Việt<\/a><\/footer>/
  );

  const vi = await request('/vi/vs/tinyurl');
  assert.equal(vi.status, 200);
  const viHtml = await vi.text();
  assert.match(viHtml, /<html lang="vi">/);
  assert.match(viHtml, /<main class="panel"><section class="doc">/);
  assert.match(viHtml, /<h1>Linki và TinyURL<\/h1>/);
  assert.match(viHtml, /<title>Linki và TinyURL — Linki<\/title>/);
  assert.match(
    viHtml,
    /<meta name="description" content="Linki \(linki\.ing\) – rút gọn link miễn phí, không cần đăng ký\. So sánh Linki với TinyURL Free và TinyURL Pro\.">/
  );
  assert.match(viHtml, /<link rel="canonical" href="https:\/\/linki\.test\/vi\/vs\/tinyurl">/);
  assert.match(viHtml, /hreflang="en" href="https:\/\/linki\.test\/vs\/tinyurl"/);
  assert.match(viHtml, /hreflang="vi" href="https:\/\/linki\.test\/vi\/vs\/tinyurl"/);
  assert.match(viHtml, /hreflang="x-default" href="https:\/\/linki\.test\/vs\/tinyurl"/);
  assert.match(viHtml, /property="og:locale" content="vi_VN"/);
  assert.match(viHtml, /property="og:title" content="Linki và TinyURL — Linki"/);
  assert.match(
    viHtml,
    /property="og:description" content="Linki \(linki\.ing\) – rút gọn link miễn phí, không cần đăng ký\. So sánh Linki với TinyURL Free và TinyURL Pro\."/
  );
  assert.match(viHtml, /property="og:url" content="https:\/\/linki\.test\/vi\/vs\/tinyurl"/);
  assert.match(viHtml, /property="og:site_name" content="Linki \(linki\.ing\)"/);
  assert.match(viHtml, /name="twitter:card" content="summary_large_image"/);
  assert.match(viHtml, /name="twitter:title" content="Linki và TinyURL — Linki"/);
  assert.match(viHtml, /name="twitter:image" content="https:\/\/linki\.test\/og\.png"/);
  assert.doesNotMatch(viHtml, /name="robots"/);
  assert.equal(viHtml.includes('FAQPage'), false);
  const viLd = ldBlocks(viHtml);
  assert.deepEqual(viLd.map((block) => block['@type']), ['WebPage']);
  assert.equal(viLd[0]['@id'], 'https://linki.test/vi/vs/tinyurl#page');
  assert.equal(viLd[0].url, 'https://linki.test/vi/vs/tinyurl');
  assert.equal(viLd[0].name, 'Linki và TinyURL — Linki (linki.ing)');
  assert.equal(viLd[0].inLanguage, 'vi');
  assert.equal(viLd[0].dateModified, '2026-12-30');
  assert.equal(viLd[0].about['@id'], 'https://linki.test/#linki');
  assert.equal(viLd[0].isPartOf['@id'], 'https://linki.test/#website');
  assert.match(viHtml, /<strong>Trả lời ngắn:<\/strong> Cả Linki và TinyURL đều cho tạo link ngắn mà không cần tài khoản\./);
  assert.match(viHtml, /Gói Free của TinyURL không có theo dõi click hay bảng thống kê/);
  assert.match(viHtml, /<th scope="row">Cần tài khoản để tạo link<\/th><td>Không<\/td><td>Không<\/td><td>Có \(tài khoản trả phí\)<\/td>/);
  assert.match(viHtml, /9 USD\/tháng, thanh toán theo năm \(108 USD\); 11 USD\/tháng nếu thanh toán theo tháng/);
  assert.match(viHtml, /kiểm tra ngày 25\/12\/2026/);
  assert.match(viHtml, /<h2>Khi nào nên chọn Linki<\/h2>/);
  assert.match(viHtml, /<h2>Khi nào nên chọn TinyURL<\/h2>/);
  assert.match(viHtml, /<strong>Cần tên miền thương hiệu riêng<\/strong>, ví dụ go\.thuonghieu\.vn\./);
  assert.match(viHtml, /TinyURL rút gọn link từ năm 2002\./);
  assert.match(viHtml, /Xem thêm: <a href="\/vi\/vs\/bitly">Linki và Bitly<\/a>/);
  assert.match(viHtml, /<a href="\/vi">Tạo link ngắn →<\/a>/);
  assert.match(
    viHtml,
    /<footer class="sitefoot"><a href="\/docs\/mcp">Kết nối agent<\/a><a href="\/privacy">Quyền riêng tư<\/a><a href="\/terms">Terms<\/a><a href="\/support">Hỗ trợ<\/a><a href="\/vi\/safety">An toàn<\/a><a href="\/vi\/report">Báo cáo link<\/a><a href="\/vi\/vs\/bitly">So sánh với Bitly<\/a><a href="\/vi\/vs\/tinyurl">So sánh với TinyURL<\/a><a href="\/vs\/tinyurl">English<\/a><\/footer>/
  );

  const queried = await (await request('/vs/tinyurl?x=1')).text();
  assert.match(queried, /name="robots" content="noindex"/);
  assert.match(queried, /<link rel="canonical" href="https:\/\/linki\.test\/vs\/tinyurl">/);

  const robots = await (await request('/robots.txt')).text();
  for (const line of [
    'Allow: /vs/tinyurl$',
    'Allow: /vs/tinyurl?',
    'Allow: /vi/vs/tinyurl$',
    'Allow: /vi/vs/tinyurl?',
  ]) {
    assert.equal(robots.split(line).length - 1, 2, line);
  }
  assert.equal(robotsAllows(robots, '*', '/vs/tinyurl'), true);
  assert.equal(robotsAllows(robots, '*', '/vs/tinyurl?x=1'), true);
  assert.equal(robotsAllows(robots, '*', '/vi/vs/tinyurl'), true);
  assert.equal(robotsAllows(robots, '*', '/vi/vs/tinyurl?x=1'), true);
  assert.equal(robotsAllows(robots, 'GPTBot', '/vs/tinyurl'), true);
  assert.equal(robotsAllows(robots, 'GPTBot', '/vs/tinyurl?x=1'), true);
  assert.equal(robotsAllows(robots, 'GPTBot', '/vi/vs/tinyurl'), true);
  assert.equal(robotsAllows(robots, 'GPTBot', '/vi/vs/tinyurl?x=1'), true);

  const xml = await (await request('/sitemap.xml')).text();
  assert.match(
    xml,
    /<url><loc>https:\/\/linki\.ing\/vs\/tinyurl<\/loc><lastmod>2026-12-30<\/lastmod>\s*<xhtml:link rel="alternate" hreflang="en" href="https:\/\/linki\.ing\/vs\/tinyurl"\/>\s*<xhtml:link rel="alternate" hreflang="vi" href="https:\/\/linki\.ing\/vi\/vs\/tinyurl"\/>\s*<xhtml:link rel="alternate" hreflang="x-default" href="https:\/\/linki\.ing\/vs\/tinyurl"\/><\/url>/
  );
  assert.match(
    xml,
    /<url><loc>https:\/\/linki\.ing\/vi\/vs\/tinyurl<\/loc><lastmod>2026-12-30<\/lastmod>\s*<xhtml:link rel="alternate" hreflang="en" href="https:\/\/linki\.ing\/vs\/tinyurl"\/>\s*<xhtml:link rel="alternate" hreflang="vi" href="https:\/\/linki\.ing\/vi\/vs\/tinyurl"\/>\s*<xhtml:link rel="alternate" hreflang="x-default" href="https:\/\/linki\.ing\/vs\/tinyurl"\/><\/url>/
  );

  const llms = await (await request('/llms.txt')).text();
  const pages = llms.slice(llms.indexOf('## Pages'));
  assert.match(pages, /- \[Linki vs TinyURL\]\(https:\/\/linki\.ing\/vs\/tinyurl\): how Linki compares with TinyURL Free and TinyURL Pro/);
  assert.match(pages, /- \[Linki và TinyURL\]\(https:\/\/linki\.ing\/vi\/vs\/tinyurl\): so sánh Linki với TinyURL Free và TinyURL Pro/);
  assert.ok(pages.indexOf('Linki và Bitly') < pages.indexOf('Linki vs TinyURL'));
  assert.ok(pages.indexOf('Linki vs TinyURL') < pages.indexOf('Linki và TinyURL'));
  assert.ok(pages.indexOf('Linki và TinyURL') < pages.indexOf('Trang chủ (Tiếng Việt)'));

  const bitly = await (await request('/vs/bitly')).text();
  assert.match(
    bitly,
    /<footer class="sitefoot">.*<a href="\/vs\/bitly">Linki vs Bitly<\/a><a href="\/vs\/tinyurl">Linki vs TinyURL<\/a><a href="\/vi\/vs\/bitly">Tiếng Việt<\/a><\/footer>/
  );
  const viBitly = await (await request('/vi/vs/bitly')).text();
  assert.match(
    viBitly,
    /<footer class="sitefoot">.*<a href="\/vi\/vs\/bitly">So sánh với Bitly<\/a><a href="\/vi\/vs\/tinyurl">So sánh với TinyURL<\/a><a href="\/vs\/bitly">English<\/a><\/footer>/
  );

  const faq = await (await request('/faq')).text();
  assert.match(
    faq,
    /Is there a free Bitly alternative without sign-up\?<\/h2><p>Yes\. Linki makes short links without an account or email\.[\s\S]*?<\/p><p><a href="\/vs\/bitly">Linki vs Bitly<\/a><\/p><p>Comparing with TinyURL\? <a href="\/vs\/tinyurl">Linki vs TinyURL<\/a><\/p>/
  );
  assert.match(faq, /<footer class="sitefoot">.*<a href="\/vs\/tinyurl">Linki vs TinyURL<\/a><\/footer>/);
  assert.equal((faq.match(/<a href="\/vs\/tinyurl">Linki vs TinyURL<\/a>/g) || []).length, 2);

  const home = await (await request('/')).text();
  assert.equal(home.includes('/vs/tinyurl'), false);
  assert.equal(home.includes('/vi/vs/tinyurl'), false);
  const viHome = await (await request('/vi')).text();
  assert.equal(viHome.includes('/vs/tinyurl'), false);
  assert.equal(viHome.includes('/vi/vs/tinyurl'), false);
});

test('the how-to guide pages are indexable in both languages', async () => {
  const ship = '2026-12-30';
  const en = await request('/how-to/shorten-link');
  assert.equal(en.status, 200);
  const enHtml = await en.text();
  assert.match(enHtml, /<html lang="en">/);
  assert.match(enHtml, /<main class="panel"><section class="doc">/);
  assert.match(enHtml, /<h1>How to shorten a link for free<\/h1>/);
  assert.match(enHtml, /<title>How to shorten a link for free — Linki<\/title>/);
  assert.match(
    enHtml,
    /<meta name="description" content="Shorten a link for free with Linki, no sign-up. Pick a custom name, see daily clicks and unique visitors, get a QR code, and check where a short link goes.">/
  );
  assert.match(enHtml, /<link rel="canonical" href="https:\/\/linki\.test\/how-to\/shorten-link">/);
  assert.match(enHtml, /<link rel="alternate" hreflang="en" href="https:\/\/linki\.test\/how-to\/shorten-link">/);
  assert.match(enHtml, /<link rel="alternate" hreflang="vi" href="https:\/\/linki\.test\/vi\/how-to\/rut-gon-link">/);
  assert.match(enHtml, /<link rel="alternate" hreflang="x-default" href="https:\/\/linki\.test\/how-to\/shorten-link">/);
  assert.match(enHtml, /property="og:type" content="website"/);
  assert.match(enHtml, /property="og:site_name" content="Linki \(linki\.ing\)"/);
  assert.match(enHtml, /property="og:locale" content="en_US"/);
  assert.match(enHtml, /property="og:title" content="How to shorten a link for free — Linki"/);
  assert.match(enHtml, /property="og:url" content="https:\/\/linki\.test\/how-to\/shorten-link"/);
  assert.match(enHtml, /property="og:image" content="https:\/\/linki\.test\/og\.png"/);
  assert.match(enHtml, /name="twitter:card" content="summary_large_image"/);
  assert.match(enHtml, /name="twitter:title" content="How to shorten a link for free — Linki"/);
  assert.doesNotMatch(enHtml, /name="robots"/);
  assert.equal(enHtml.includes('FAQPage'), false);
  const enLd = ldBlocks(enHtml);
  assert.deepEqual(enLd.map((block) => block['@type']), ['WebPage', 'HowTo']);
  assert.equal(enLd[0]['@context'], 'https://schema.org');
  assert.equal(enLd[0]['@id'], 'https://linki.test/how-to/shorten-link#page');
  assert.equal(enLd[0].url, 'https://linki.test/how-to/shorten-link');
  assert.equal(enLd[0].name, 'How to shorten a link for free — Linki (linki.ing)');
  assert.equal(enLd[0].inLanguage, 'en');
  assert.equal(enLd[0].datePublished, ship);
  assert.equal(enLd[0].dateModified, ship);
  assert.equal(enLd[0].about['@id'], 'https://linki.test/#linki');
  assert.equal(enLd[0].isPartOf['@id'], 'https://linki.test/#website');
  assert.equal(enLd[0].mainEntity['@id'], 'https://linki.test/how-to/shorten-link#howto');
  assert.equal(enLd[1]['@id'], 'https://linki.test/how-to/shorten-link#howto');
  assert.equal(enLd[1].name, 'How to shorten a link for free');
  assert.equal(enLd[1].inLanguage, 'en');
  assert.equal(enLd[1].datePublished, ship);
  assert.equal(enLd[1].dateModified, ship);
  assert.equal(enLd[1].step.length, 6);
  assert.equal(enLd[1].step[0].name, 'Make a short link');
  assert.equal(
    enLd[1].step[0].text,
    'Open linki.ing and paste the address into Destination URL. Use the original address, not another short-link service. Choose a custom name if you want one (step 2), then press Create link.'
  );
  assert.equal(enLd[1].step[0].url, 'https://linki.test/how-to/shorten-link#step-create');
  assert.equal(enLd[1].step[5].url, 'https://linki.test/how-to/shorten-link#step-preview');
  const enNonce = en.headers.get('Content-Security-Policy').match(/'nonce-([A-Za-z0-9_-]+)'/)[1];
  for (const tag of enHtml.match(/<script[^>]*application\/ld\+json[^>]*>/g)) {
    assert.ok(tag.includes(`nonce="${enNonce}"`), tag);
  }
  assert.match(enHtml, /<strong>Short answer:<\/strong> To shorten a link for free, open Linki at linki\.ing/);
  assert.match(enHtml, /<h2>Steps<\/h2>/);
  assert.match(enHtml, /<li id="step-create"><strong>Make a short link\.<\/strong> Open <a href="\/">linki\.ing<\/a> and paste the address into <strong>Destination URL<\/strong>/);
  assert.match(enHtml, /<li id="step-name"><strong>Choose a custom name \(optional\)\.<\/strong>/);
  assert.match(enHtml, /<li id="step-share"><strong>Copy and share the link\.<\/strong>/);
  assert.match(enHtml, /<li id="step-clicks"><strong>See how many people clicked\.<\/strong>[\s\S]*<a href="\/links">Your links<\/a>/);
  assert.match(enHtml, /<li id="step-qr"><strong>Get the QR code\.<\/strong>/);
  assert.match(enHtml, /<li id="step-preview"><strong>Check where a short link goes\.<\/strong>/);
  assert.match(enHtml, /<h2>Good to know<\/h2>/);
  assert.match(enHtml, /See <a href="\/vs\/bitly">Linki vs Bitly<\/a> and <a href="\/vs\/tinyurl">Linki vs TinyURL<\/a>/);
  assert.match(enHtml, /<h2>Questions about shortening links<\/h2>/);
  assert.match(enHtml, /<h3>How can I tell whether clicks came from Zalo or Facebook\?<\/h3>/);
  assert.match(enHtml, /<a href="\/docs\/mcp">Connect an agent<\/a>/);
  assert.match(enHtml, /See also: <a href="\/faq">FAQ<\/a> · <a href="\/vs\/bitly">Linki vs Bitly<\/a> · <a href="\/vs\/tinyurl">Linki vs TinyURL<\/a>/);
  assert.match(enHtml, /<a href="\/">Make a short link →<\/a>/);
  assert.match(enHtml, /<a href="\/vi\/how-to\/rut-gon-link">Tiếng Việt<\/a>/);
  assert.doesNotMatch(enHtml, /<main[\s\S]*<time/);

  const vi = await request('/vi/how-to/rut-gon-link');
  assert.equal(vi.status, 200);
  const viHtml = await vi.text();
  assert.match(viHtml, /<html lang="vi">/);
  assert.match(viHtml, /<main class="panel"><section class="doc">/);
  assert.match(viHtml, /<h1>Cách rút gọn link miễn phí<\/h1>/);
  assert.match(viHtml, /<title>Cách rút gọn link miễn phí — Linki<\/title>/);
  assert.match(
    viHtml,
    /<meta name="description" content="Hướng dẫn rút gọn link miễn phí bằng Linki, không cần đăng ký: tự đặt tên link, xem lượt click theo ngày, lấy mã QR và kiểm tra link dẫn đến đâu.">/
  );
  assert.match(viHtml, /<link rel="canonical" href="https:\/\/linki\.test\/vi\/how-to\/rut-gon-link">/);
  assert.match(viHtml, /hreflang="en" href="https:\/\/linki\.test\/how-to\/shorten-link"/);
  assert.match(viHtml, /hreflang="vi" href="https:\/\/linki\.test\/vi\/how-to\/rut-gon-link"/);
  assert.match(viHtml, /hreflang="x-default" href="https:\/\/linki\.test\/how-to\/shorten-link"/);
  assert.match(viHtml, /property="og:locale" content="vi_VN"/);
  assert.match(viHtml, /property="og:title" content="Cách rút gọn link miễn phí — Linki"/);
  assert.match(viHtml, /property="og:url" content="https:\/\/linki\.test\/vi\/how-to\/rut-gon-link"/);
  assert.doesNotMatch(viHtml, /name="robots"/);
  assert.equal(viHtml.includes('FAQPage'), false);
  const viLd = ldBlocks(viHtml);
  assert.deepEqual(viLd.map((block) => block['@type']), ['WebPage', 'HowTo']);
  assert.equal(viLd[0]['@id'], 'https://linki.test/vi/how-to/rut-gon-link#page');
  assert.equal(viLd[0].url, 'https://linki.test/vi/how-to/rut-gon-link');
  assert.equal(viLd[0].name, 'Cách rút gọn link miễn phí — Linki (linki.ing)');
  assert.equal(viLd[0].inLanguage, 'vi');
  assert.equal(viLd[0].datePublished, ship);
  assert.equal(viLd[0].dateModified, ship);
  assert.equal(viLd[1].step.length, 6);
  assert.equal(viLd[1].step[0].name, 'Tạo link ngắn');
  assert.equal(
    viLd[1].step[0].text,
    'Mở linki.ing/vi và dán địa chỉ gốc vào ô Link đích. Không dùng link đã rút gọn qua một dịch vụ khác. Muốn tự đặt tên thì làm bước 2, sau đó bấm Tạo link.'
  );
  const viNonce = vi.headers.get('Content-Security-Policy').match(/'nonce-([A-Za-z0-9_-]+)'/)[1];
  for (const tag of viHtml.match(/<script[^>]*application\/ld\+json[^>]*>/g)) {
    assert.ok(tag.includes(`nonce="${viNonce}"`), tag);
  }
  assert.match(viHtml, /<strong>Trả lời ngắn:<\/strong> Bạn mở Linki tại linki\.ing\/vi/);
  assert.match(viHtml, /<h2>Các bước thực hiện<\/h2>/);
  assert.match(viHtml, /<li id="step-create"><strong>Tạo link ngắn\.<\/strong> Mở <a href="\/vi">linki\.ing\/vi<\/a>/);
  assert.match(viHtml, /<h2>Lưu ý trước khi dùng<\/h2>/);
  assert.match(viHtml, /<h2>Câu hỏi khi rút gọn link<\/h2>/);
  assert.match(viHtml, /Xem thêm: <a href="\/vi\/vs\/bitly">Linki và Bitly<\/a> · <a href="\/vi\/vs\/tinyurl">Linki và TinyURL<\/a>/);
  assert.match(viHtml, /<a href="\/vi">Tạo link ngắn →<\/a>/);
  assert.match(viHtml, /<a href="\/how-to\/shorten-link">English<\/a>/);

  const queried = await (await request('/how-to/shorten-link?x=1')).text();
  assert.match(queried, /name="robots" content="noindex"/);
  assert.match(queried, /<link rel="canonical" href="https:\/\/linki\.test\/how-to\/shorten-link">/);

  const robots = await (await request('/robots.txt')).text();
  for (const line of [
    'Allow: /how-to/shorten-link$',
    'Allow: /how-to/shorten-link?',
    'Allow: /vi/how-to/rut-gon-link$',
    'Allow: /vi/how-to/rut-gon-link?',
  ]) {
    assert.equal(robots.split(line).length - 1, 2, line);
  }
  assert.equal(robotsAllows(robots, '*', '/how-to/shorten-link'), true);
  assert.equal(robotsAllows(robots, '*', '/how-to/shorten-link?x=1'), true);
  assert.equal(robotsAllows(robots, '*', '/vi/how-to/rut-gon-link'), true);
  assert.equal(robotsAllows(robots, '*', '/vi/how-to/rut-gon-link?x=1'), true);
  assert.equal(robotsAllows(robots, 'GPTBot', '/how-to/shorten-link'), true);
  assert.equal(robotsAllows(robots, 'GPTBot', '/vi/how-to/rut-gon-link'), true);

  const xml = await (await request('/sitemap.xml')).text();
  assert.match(
    xml,
    /<url><loc>https:\/\/linki\.ing\/how-to\/shorten-link<\/loc><lastmod>2026-12-30<\/lastmod>\s*<xhtml:link rel="alternate" hreflang="en" href="https:\/\/linki\.ing\/how-to\/shorten-link"\/>\s*<xhtml:link rel="alternate" hreflang="vi" href="https:\/\/linki\.ing\/vi\/how-to\/rut-gon-link"\/>\s*<xhtml:link rel="alternate" hreflang="x-default" href="https:\/\/linki\.ing\/how-to\/shorten-link"\/><\/url>/
  );
  assert.match(
    xml,
    /<url><loc>https:\/\/linki\.ing\/vi\/how-to\/rut-gon-link<\/loc><lastmod>2026-12-30<\/lastmod>\s*<xhtml:link rel="alternate" hreflang="en" href="https:\/\/linki\.ing\/how-to\/shorten-link"\/>\s*<xhtml:link rel="alternate" hreflang="vi" href="https:\/\/linki\.ing\/vi\/how-to\/rut-gon-link"\/>\s*<xhtml:link rel="alternate" hreflang="x-default" href="https:\/\/linki\.ing\/how-to\/shorten-link"\/><\/url>/
  );

  const llms = await (await request('/llms.txt')).text();
  const pages = llms.slice(llms.indexOf('## Pages'));
  assert.match(pages, /- \[How to shorten a link\]\(https:\/\/linki\.ing\/how-to\/shorten-link\): step-by-step guide to making a short link, choosing a name, viewing clicks and getting a QR code/);
  assert.match(pages, /- \[Cách rút gọn link\]\(https:\/\/linki\.ing\/vi\/how-to\/rut-gon-link\): hướng dẫn từng bước tạo link ngắn, tự đặt tên, xem lượt click và lấy mã QR/);
  assert.ok(pages.indexOf('Linki và TinyURL') < pages.indexOf('How to shorten a link'));
  assert.ok(pages.indexOf('How to shorten a link') < pages.indexOf('Cách rút gọn link'));
  assert.ok(pages.indexOf('Cách rút gọn link') < pages.indexOf('Trang chủ (Tiếng Việt)'));

  const faq = await (await request('/faq')).text();
  assert.match(
    faq,
    /What is Linki\?<\/h2><p>Linki is a free URL shortener at linki\.ing\.[\s\S]*?<\/p><p>New to Linki\? <a href="\/how-to\/shorten-link">How to shorten a link, step by step<\/a><\/p>/
  );
  assert.equal((faq.match(/<a href="\/how-to\/shorten-link">How to shorten a link, step by step<\/a>/g) || []).length, 1);
  const faqPage = ldBlocks(faq).find((block) => block['@type'] === 'WebPage');
  assert.equal(faqPage.dateModified, ship);
  assert.equal(faqPage.url, 'https://linki.test/faq');

  for (const path of ['/vs/bitly', '/vs/tinyurl']) {
    const html = await (await request(path)).text();
    assert.equal((html.match(/<a href="\/how-to\/shorten-link">How to shorten a link, step by step<\/a>/g) || []).length, 1, path);
    assert.match(html, /<p><a href="\/how-to\/shorten-link">How to shorten a link, step by step<\/a><\/p>\s*<p><a href="\/">Make a short link →<\/a><\/p>/);
  }
  for (const path of ['/vi/vs/bitly', '/vi/vs/tinyurl']) {
    const html = await (await request(path)).text();
    assert.equal((html.match(/<a href="\/vi\/how-to\/rut-gon-link">Xem hướng dẫn rút gọn link từng bước<\/a>/g) || []).length, 1, path);
    assert.match(html, /<p><a href="\/vi\/how-to\/rut-gon-link">Xem hướng dẫn rút gọn link từng bước<\/a><\/p>\s*<p><a href="\/vi">Tạo link ngắn →<\/a><\/p>/);
  }

  const home = await (await request('/')).text();
  assert.equal(home.includes('/how-to/shorten-link'), false);
  assert.equal(home.includes('/vi/how-to/rut-gon-link'), false);
  const homePage = ldBlocks(home).flatMap((block) => block['@graph'] || []).find((node) => node['@type'] === 'WebPage');
  assert.equal(homePage['@id'], 'https://linki.test/#page');
  assert.equal(homePage.url, 'https://linki.test/');
  assert.equal(homePage.name, 'Linki – free link shortener with custom names');
  assert.equal(homePage.dateModified, '2026-12-07');
  assert.doesNotMatch(home, /<main[\s\S]*<time/);

  const viHome = await (await request('/vi')).text();
  assert.equal(viHome.includes('/how-to/shorten-link'), false);
  assert.equal(viHome.includes('/vi/how-to/rut-gon-link'), false);
  const viHomePage = ldBlocks(viHome).flatMap((block) => block['@graph'] || []).find((node) => node['@type'] === 'WebPage');
  assert.equal(viHomePage['@id'], 'https://linki.test/vi#page');
  assert.equal(viHomePage.url, 'https://linki.test/vi');
  assert.equal(viHomePage.name, 'Linki – rút gọn và đặt tên link miễn phí');
  assert.equal(viHomePage.dateModified, '2026-12-14');
  assert.equal(viHome.includes('New to Linki?'), false);
});

test('the domain stays in hidden name signals and leaves the tab title', async () => {
  const enLine = 'Linki (linki.ing) – free link shortener, no sign-up';
  const viLine = 'Linki (linki.ing) – rút gọn link miễn phí, không cần đăng ký';
  const pages = [
    ['/', 'Linki – free link shortener with custom names', `${enLine}. Free click stats, free custom names, plain 302 redirect, no ads. Links never expire.`],
    ['/vi', 'Linki – rút gọn và đặt tên link miễn phí', `${viLine}. Xem lượt click miễn phí, tự đặt tên link, chuyển hướng 302, không quảng cáo. Link không hết hạn.`],
    ['/faq', 'Linki – free link shortener, no sign-up: FAQ', `${enLine}. Answers about free click stats, custom names, no account, and links that do not expire.`],
    ['/privacy', 'Privacy — Linki', 'What Linki stores'],
    ['/terms', 'Terms — Linki', 'Terms for Linki'],
    ['/support', 'Support — Linki', 'How to get help with Linki'],
    ['/safety', 'How Linki keeps links safe — Linki', 'How Linki keeps short links safe'],
    ['/docs/mcp', 'Connect an agent — Linki', 'Connect Linki to Claude'],
    ['/vi/safety', 'Cách Linki giữ link an toàn — Linki', 'Cách Linki giữ link rút gọn an toàn'],
    ['/vs/bitly', 'Linki vs Bitly — Linki', `${enLine}. How Linki compares with Bitly Free and Bitly Core.`],
    ['/vi/vs/bitly', 'Linki và Bitly — Linki', `${viLine}. So sánh Linki với Bitly Free và Bitly Core.`],
    ['/vs/tinyurl', 'Linki vs TinyURL — Linki', `${enLine}. How Linki compares with TinyURL Free and TinyURL Pro.`],
    ['/vi/vs/tinyurl', 'Linki và TinyURL — Linki', `${viLine}. So sánh Linki với TinyURL Free và TinyURL Pro.`],
    ['/how-to/shorten-link', 'How to shorten a link for free — Linki', 'Shorten a link for free with Linki, no sign-up'],
    ['/vi/how-to/rut-gon-link', 'Cách rút gọn link miễn phí — Linki', 'Hướng dẫn rút gọn link miễn phí bằng Linki'],
  ];
  for (const [path, title, description] of pages) {
    const html = await (await request(path)).text();
    assert.ok(html.includes(`<title>${title}</title>`), path);
    assert.ok(html.includes(`property="og:title" content="${title}"`), path);
    assert.ok(html.includes(`name="twitter:title" content="${title}"`), path);
    assert.ok(html.includes('property="og:site_name" content="Linki (linki.ing)"'), path);
    assert.ok(html.includes(description), path);
    const head = html.slice(0, html.indexOf('</head>')).replace(/<script\b[\s\S]*?<\/script>/gi, '');
    assert.doesNotMatch(head, /Linky|Linkly|LinkedIn/, path);
  }
  for (const path of ['/', '/vi']) {
    const html = await (await request(path)).text();
    const node = ldBlocks(html)
      .flatMap((block) => block['@graph'] || [])
      .find((item) => Array.isArray(item['@type']));
    assert.deepEqual(node['@type'], ['Organization', 'SoftwareApplication'], path);
    assert.equal(node['@id'], 'https://linki.test/#linki', path);
    assert.equal(node.description, enLine, path);
    assert.equal(
      node.disambiguatingDescription,
      'Not related to the Linki bookmark app, the Linki SEO tool, Linki Vietnam logistics, or Linkly.',
      path
    );
    assert.deepEqual(node.alternateName, ['linki.ing', 'Linki link shortener'], path);
    assert.deepEqual(node.sameAs, ['https://github.com/kiethuynhvn333/linki'], path);
    assert.equal(node.offers.price, '0', path);
    assert.equal(node.license, 'https://opensource.org/licenses/MIT', path);
    assert.doesNotMatch(html, /linki\.test\/#org|linki\.test\/#app|linki\.test\/vi#app/, path);
  }
  const home = await (await request('/')).text();
  assert.match(home, /property="og:image:alt" content="Linki \(linki\.ing\) – free link shortener, no sign-up"/);
  const vi = await (await request('/vi')).text();
  assert.match(vi, /property="og:image:alt" content="Linki \(linki\.ing\) – rút gọn link miễn phí, không cần đăng ký"/);
  const faq = await (await request('/faq')).text();
  const webPage = ldBlocks(faq).find((block) => block['@type'] === 'WebPage');
  assert.equal(webPage.name, `${enLine}: FAQ`);
  assert.equal(webPage.about['@id'], 'https://linki.test/#linki');
  const faqLd = ldBlocks(faq).find((block) => block['@type'] === 'FAQPage');
  const pairs = [...faq.matchAll(/<h2>(.*?)<\/h2><p>(.*?)<\/p>/gs)].map((m) => [m[1], faqAnswerText(m[2])]);
  assert.deepEqual(
    faqLd.mainEntity.map((q) => [q.name, q.acceptedAnswer.text]),
    pairs
  );
  const llms = await (await request('/llms.txt')).text();
  assert.match(llms, /^# Linki \(linki\.ing\) – free link shortener, no sign-up\n\n> Linki \(linki\.ing\) is a free URL shortener/);
  assert.match(llms, /\n\nTiếng Việt: Linki \(linki\.ing\) – rút gọn link miễn phí, không cần đăng ký\.\n\nKey facts:/);
  assert.match(visibleBody(home), />a very good alternative to <span class="hl">bitly<\/span></);
});

test('a page route wins over a short name, and reserved names cannot be claimed', async () => {
  for (const name of ['faq', 'pricing', 'compare']) {
    const made = await createLink({ name });
    assert.match(made.code, new RegExp(`^${name}-[a-z2-9]{2}$`), name);
    const result = await (await request(made.location, { cookie: made.cookie })).text();
    assert.match(result, new RegExp(`“${name}” was already taken`), name);
  }
  for (const name of ['vi', 'en', 'vs']) {
    const res = await post('/create', { url: 'https://example.com/short-name', name });
    assert.equal(res.status, 400, name);
    assert.match(await res.text(), /at least 3 letters or numbers/, name);
  }
  const dotted = await createLink({ name: 'llms.txt' });
  assert.equal(dotted.code, 'llms-txt');
  assert.equal((await createLink({ name: 'sitemap.xml' })).code, 'sitemap-xml');

  await db.prepare(
    'INSERT INTO links (code, owner_id, destination, created_at, creator_hash, created_via, traffic) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).bind('vi', 'someone', 'https://example.com/should-not-win', 1, 'hash', 'web', 'human').run();
  try {
    const vi = await request('/vi');
    assert.equal(vi.status, 200);
    assert.equal(vi.headers.get('Location'), null);
    assert.match(await vi.text(), /<html lang="vi">/);
    assert.equal((await request('/faq')).status, 200);
    assert.equal((await request('/en')).status, 404);
    assert.equal((await request('/vs')).status, 404);
    const compared = await request('/vs/bitly');
    assert.equal(compared.status, 200);
    assert.equal(compared.headers.get('Location'), null);
    assert.match(await compared.text(), /<h1>Linki vs Bitly<\/h1>/);
    const tiny = await request('/vs/tinyurl');
    assert.equal(tiny.status, 200);
    assert.equal(tiny.headers.get('Location'), null);
    assert.match(await tiny.text(), /<h1>Linki vs TinyURL<\/h1>/);
  } finally {
    await db.prepare('DELETE FROM links WHERE code = ?').bind('vi').run();
  }

  const { code, cookie } = await createLink({ name: 'rename-away' });
  const renamed = await post('/links/rename-away/rename', { name: 'faq', back: 'detail' }, { cookie });
  assert.equal(renamed.status, 409);
  assert.match(await renamed.text(), /“faq” is not available/);
  assert.equal(code, 'rename-away');
});

test('the tab title is the headline, and every page links the cursor favicon', async () => {
  const { code, cookie } = await createLink({ name: 'Tab title' });
  assert.equal(code, 'tab-title');
  const cases = [
    ['/', 'Linki – free link shortener with custom names'],
    [`/?new=${code}`, 'Linki – free link shortener with custom names'],
    ['/links', 'Your links — Linki'],
    [`/links/${code}`, 'tab-title — Linki'],
    ['/no/such/page', 'Page not found — Linki'],
    ['/zzzzzz', 'Link not found — Linki'],
  ];
  for (const [path, title] of cases) {
    const html = await (await request(path, { cookie })).text();
    assert.ok(html.includes(`<title>${title}</title>`), path);
    assert.ok(html.includes('<link rel="icon" href="/favicon.svg" type="image/svg+xml">'), path);
  }
  const home = await (await request('/', { cookie })).text();
  assert.ok(home.includes('property="og:title" content="Linki – free link shortener with custom names"'));
  assert.ok(home.includes('property="og:site_name" content="Linki (linki.ing)"'));
  assert.match(home, new RegExp(`method="post" action="/links/${code}/delete" data-row-delete`));
  assert.match(home, new RegExp(`aria-label="Delete ${ORIGIN}/${code}"`));
  const yours = await (await request('/links', { cookie })).text();
  assert.match(yours, new RegExp(`action="/links/${code}/delete"`));
  assert.match(yours, />Delete</);
});

test('the header logo and the favicon are the same drawing', async () => {
  const html = await (await request('/')).text();
  const logo = html.match(/<a class="brand" href="\/">(<svg.*?<\/svg>)Linki<\/a>/)[1];
  const svg = await request('/favicon.svg');
  assert.equal(svg.headers.get('Content-Type'), 'image/svg+xml');
  assert.equal(await svg.text(), logo.replace(' aria-hidden="true"', ''));

  const ico = await request('/favicon.ico');
  assert.equal(ico.status, 200);
  assert.equal(ico.headers.get('Content-Type'), 'image/png');
  const icon = await request('/icon-512.png');
  assert.equal(Buffer.compare(Buffer.from(await ico.arrayBuffer()), Buffer.from(await icon.arrayBuffer())), 0);
  const robots = await (await request('/robots.txt')).text();
  assert.equal(robotsAllows(robots, '*', '/favicon.ico'), true);
  assert.equal(robotsAllows(robots, '*', '/favicon.svg'), true);
});

test('a staging copy (NOINDEX set) tells search engines to stay away', async () => {
  assert.equal((await request('/')).headers.get('X-Robots-Tag'), null);
  const staging = new Miniflare({
    modules: true,
    scriptPath: `${ROOT}src/index.js`,
    modulesRules: MODULE_RULES,
    compatibilityDate: '2025-01-01',
    d1Databases: { DB: 'linki-staging-test' },
    bindings: { HASH_SECRET: 'test-secret', NOINDEX: '1' },
    fetchMock: offlineFetch(),
  });
  try {
    for (const path of ['/robots.txt', '/favicon.svg', '/nothing/here/at/all']) {
      const res = await staging.dispatchFetch(`${ORIGIN}${path}`);
      assert.equal(res.headers.get('X-Robots-Tag'), 'noindex, nofollow', path);
      await res.arrayBuffer();
    }
  } finally {
    await staging.dispose();
  }
});

// ---------- creating links ----------

test('creating a link gives the browser its owner cookie and shows the result', async () => {
  const { code, cookie, res } = await createLink({ url: 'example.com/hello' });
  assert.match(code, /^[a-z2-9]{6}$/);
  const owner = setCookies(res).owner;
  assert.match(owner.line, /HttpOnly/);
  assert.match(owner.line, /Secure/);
  assert.match(owner.line, /Max-Age=31536000/);
  const html = await (await request(`/?new=${code}`, { cookie })).text();
  assert.match(html, /Your short link is ready/);
  assert.ok(html.includes(`linki.test/${code}`));
  assert.doesNotMatch(html, /name="label"/);
});

test('a custom name becomes the short link, for free, and capitals do not matter', async () => {
  const home = await (await request('/')).text();
  assert.match(home, /<span class="pre" aria-hidden="true"><bdi>linki\.test\/<\/bdi><\/span>/);
  assert.match(home, /<input id="name" name="name"/);

  const { code } = await createLink({ url: 'https://example.com/tet', name: 'Khuyến mãi Tết!' });
  assert.equal(code, 'khuyen-mai-tet');
  for (const path of ['/khuyen-mai-tet', '/Khuyen-Mai-TET']) {
    const res = await request(path);
    assert.equal(res.status, 302, path);
    assert.equal(res.headers.get('Location'), 'https://example.com/tet');
  }
});

test('a name someone already has gets a short ending, and nobody is turned away', async () => {
  const first = await createLink({ url: 'https://example.com/first', name: 'spring-sale' });
  assert.equal(first.code, 'spring-sale');
  const second = await createLink({ url: 'https://example.com/second', name: 'Spring Sale' });
  assert.match(second.code, /^spring-sale-[a-z2-9]{2}$/);
  assert.equal(second.location, `/?new=${second.code}&asked=spring-sale`);
  const html = await (await request(second.location, { cookie: second.cookie })).text();
  assert.match(html, /“spring-sale” was already taken, so your link has a short ending\. You can change the name\sabove\./);
  assert.equal((await request('/spring-sale')).headers.get('Location'), 'https://example.com/first');
  assert.equal((await request(`/${second.code}`)).headers.get('Location'), 'https://example.com/second');

  // Linki's own paths cannot be taken as names.
  const reserved = await createLink({ name: 'links' });
  assert.match(reserved.code, /^links-[a-z2-9]{2}$/);
  assert.equal((await request('/links')).status, 200);

  // A 40-character name is stored whole. A second one keeps that name and adds an ending.
  const long = 'a'.repeat(40);
  assert.equal((await createLink({ name: long })).code, long);
  assert.match((await createLink({ name: long })).code, /^a{40}-[a-z2-9]{2}$/);
});

test('custom names of 44 and 120 characters work, and longer text is shortened', async () => {
  const mid = 'github-kstack-growth-visualization-gemini-vn';
  assert.equal(mid.length, 44);
  const dest = 'https://example.com/long-slug';
  const made = await createLink({ url: dest, name: mid });
  assert.equal(made.code, mid);

  const homeRes = await request('/', { cookie: made.cookie });
  const token = setCookies(homeRes).mcp.value;
  const home = await homeRes.text();
  assert.match(home, /id="name" name="name"[\s\S]*?maxlength="300"/);
  assert.match(home, /slice\(0, 120\)/);

  const card = await (await request(`/?new=${mid}`, { cookie: made.cookie })).text();
  assert.match(card, new RegExp(`<textarea name="name"[^>]*maxlength="300"[^>]*>${mid}</textarea>`));
  assert.match(card, /class="rn xlong"/);
  assert.match(card, /\.chip\{[^}]*overflow-wrap:anywhere/);
  assert.match(card, /\.pv \.ex\{[^}]*overflow-wrap:anywhere/);
  assert.match(card, /\.dtop \.up p\.short\{[^}]*overflow-wrap:anywhere/);

  assert.equal((await request(`/${mid}`)).headers.get('Location'), dest);
  const preview = await request(`/${mid}+`);
  assert.equal(preview.status, 200);
  assert.match(await preview.text(), new RegExp(`${mid} goes to`));

  const svg = await request(`/qr/${mid}.svg`);
  assert.equal(svg.status, 200);
  assert.match(svg.headers.get('Content-Type'), /^image\/svg\+xml/);
  assert.equal(await svg.text(), renderQrSvg(`${ORIGIN}/q/${mid}`));
  const png = await request(`/qr/${mid}.png`);
  assert.equal(png.status, 200);
  const pngBytes = new Uint8Array(await png.arrayBuffer());
  assert.deepEqual([...pngBytes.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal((await request(`/q/${mid}`, { headers: { 'User-Agent': 'curl/8.4.0' } })).headers.get('Location'), dest);

  const list = await (await request('/links', { cookie: made.cookie })).text();
  assert.match(list, new RegExp(`<span class="chip"><span class="host">linki\\.test</span>/${mid}</span>`));
  const detail = await (await request(`/links/${mid}`, { cookie: made.cookie })).text();
  assert.match(detail, new RegExp(`<h1>${mid}</h1>`));
  assert.match(detail, new RegExp(`<p class="short">linki\\.test/${mid}</p>`));

  const full = 'c'.repeat(120);
  const fullMade = await createLink({ url: dest, name: full, cookie: made.cookie });
  assert.equal(fullMade.code, full);
  assert.equal((await request(`/${full}`)).headers.get('Location'), dest);
  assert.equal((await request(`/${full}+`)).status, 200);
  assert.equal((await request(`/qr/${full}.svg`)).status, 200);
  assert.equal(await (await request(`/qr/${full}.svg`)).text(), renderQrSvg(`${ORIGIN}/q/${full}`));
  const fullPng = new Uint8Array(await (await request(`/qr/${full}.png`)).arrayBuffer());
  assert.deepEqual([...fullPng.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  const fullDetail = await (await request(`/links/${full}`, { cookie: made.cookie })).text();
  assert.match(fullDetail, new RegExp(`<h1>${full}</h1>`));
  assert.match(fullDetail, new RegExp(`<p class="short">linki\\.test/${full}</p>`));
  assert.match(fullDetail, /class="rn xlong"/);

  const json = { Accept: 'application/json' };
  const renamed = await post(`/links/${mid}/rename`, { name: 'd'.repeat(120), back: 'detail' }, { cookie: made.cookie, headers: json });
  assert.equal(renamed.status, 200);
  assert.equal((await renamed.json()).code, 'd'.repeat(120));
  assert.equal((await request(`/${mid}`)).headers.get('Location'), dest);
  assert.equal((await request(`/${'d'.repeat(120)}`)).headers.get('Location'), dest);

  const shortened = await post(`/links/${full}/rename`, { name: 'e'.repeat(150) }, { cookie: made.cookie, headers: json });
  assert.equal(shortened.status, 200);
  assert.equal((await shortened.json()).code, 'e'.repeat(120));

  const tooLong = await post('/create', { url: dest, name: 'g'.repeat(301) }, { cookie: made.cookie });
  assert.equal(tooLong.status, 400);
  assert.match(await tooLong.text(), /That name is too long/);
  const phrase = `${'Hello, world! '.repeat(20)}end`;
  assert.ok(phrase.length > 120 && phrase.length <= 300);
  const fromPhrase = await createLink({ url: dest, name: phrase, cookie: made.cookie });
  assert.match(fromPhrase.code, /^[a-z0-9][a-z0-9-]{1,118}[a-z0-9]$/);
  assert.ok(fromPhrase.code.length <= 120);
  assert.ok(fromPhrase.code.length >= 3);

  const edged = 'a-b'.repeat(40);
  assert.equal(edged.length, 120);
  assert.equal((await createLink({ url: dest, name: edged })).code, edged);
  const cut = `${'k'.repeat(119)}-c`;
  assert.equal(cut.length, 121);
  assert.equal((await createLink({ url: dest, name: cut })).code, 'k'.repeat(119));
  assert.equal((await createLink({ url: dest, name: 'm'.repeat(121) })).code, 'm'.repeat(120));

  const deleted = await post(`/links/${'d'.repeat(120)}/delete`, {}, { cookie: made.cookie, headers: json });
  assert.equal(deleted.status, 200);
  assert.equal((await request(`/${'d'.repeat(120)}`)).status, 404);
  assert.equal((await request(`/qr/${'d'.repeat(120)}.svg`)).status, 404);

  const tools = (await rpc(token, 'tools/list')).json.result.tools;
  const createTool = tools.find((tool) => tool.name === 'create_link');
  assert.match(createTool.inputSchema.properties.name.description, /3 to 120 characters/);
  assert.match(createTool.inputSchema.properties.name.description, /shortened to 120/);
  assert.equal(createTool.inputSchema.properties.name.maxLength, 300);
  const campaign = tools.find((tool) => tool.name === 'save_campaign');
  assert.match(campaign.inputSchema.properties.name.description, /40 characters at most/);

  const agentMade = toolJson(await toolCall(token, 'create_link', { url: dest, name: 'h'.repeat(120) }));
  assert.equal(agentMade.slug, 'h'.repeat(120));
  assert.equal(agentMade.short_url, `${ORIGIN}/${'h'.repeat(120)}`);
  assert.equal(agentMade.qr_svg_url, `${ORIGIN}/qr/${'h'.repeat(120)}.svg`);
  assert.equal((await request(agentMade.qr_svg_url.slice(ORIGIN.length))).status, 200);
  assert.equal((await request(`/${agentMade.slug}`)).headers.get('Location'), dest);

  const agentShort = toolJson(await toolCall(token, 'create_link', { url: dest, name: 'i'.repeat(150) }));
  assert.equal(agentShort.slug, 'i'.repeat(120));
  const agentToo = await toolCall(token, 'create_link', { url: dest, name: 'j'.repeat(301) });
  assert.equal(agentToo.isError, true);
  assert.match(agentToo.content[0].text, /That name is too long/);
  const agentMid = toolJson(await toolCall(token, 'create_link', { url: dest, name: 'GitHub KStack Growth' }));
  assert.equal(agentMid.slug, 'github-kstack-growth');
});

test('a name with no usable letters is refused, and the form keeps what was typed', async () => {
  for (const name of ['a', '!!', '--', '日本']) {
    const res = await post('/create', { url: 'https://example.com/x', name });
    assert.equal(res.status, 400, name);
    const html = await res.text();
    assert.match(html, /A custom name needs at least 3 letters or numbers/, name);
    assert.ok(html.includes('value="https://example.com/x"'), name);
  }
});

test('custom names can use underscores, and stray ones are stripped', async () => {
  const home = await (await request('/')).text();
  assert.match(home, /\[\^a-z0-9_\]\+/);
  assert.match(home, /\[\-_\]\+/);
  const expr = home.match(/var slug = ([\s\S]*?);/)[1];
  const liveSlug = new Function('name', `return (${expr})`);
  const codeRe = /^[a-z0-9][a-z0-9_-]{1,118}[a-z0-9]$/;
  // Same steps as slugify, then checkName: a CODE_RE slug is stored, anything shorter is an error.
  const cases = [
    ['a_b', 'a_b'],
    ['github_kstack_v1', 'github_kstack_v1'],
    ['my_link-2026', 'my_link-2026'],
    ['My_Repo_Name', 'my_repo_name'],
    ['Khuyến_mãi', 'khuyen_mai'],
    ['___hello_link___', 'hello_link'],
    ['a--b__c', 'a-b__c'],
    ['hello___world', 'hello___world'],
    ['_w_x_', 'w_x'],
    ['_-_ab_cd_-_', 'ab_cd'],
    ['___', ''],
    ['_ab', 'ab'],
    ['ab_', 'ab'],
    ['__a__', 'a'],
    ['_-_a_-_', 'a'],
    [' _ab_ ', 'ab'],
    [`${'z'.repeat(119)}_c`, 'z'.repeat(119)],
    [`${'_'.repeat(5)}${'n'.repeat(130)}`, 'n'.repeat(120)],
  ];
  let surface;
  for (const [raw, slug] of cases) {
    assert.equal(liveSlug({ value: raw }), slug, raw);
    // Kept free so the rename below can take my_repo_name.
    if (raw === 'My_Repo_Name') continue;
    if (!codeRe.test(slug)) {
      const res = await post('/create', { url: 'https://example.com/underscore', name: raw });
      assert.equal(res.status, 400, raw);
      const html = await res.text();
      assert.match(html, /A custom name needs at least 3 letters or numbers/, raw);
      assert.ok(html.includes(`value="${raw.trim()}"`), raw);
      continue;
    }
    const made = await createLink({ url: 'https://example.com/underscore', name: raw });
    assert.equal(made.code, slug, raw);
    if (slug === 'my_link-2026') surface = made;
  }

  const { code, cookie } = surface;
  assert.equal((await request('/My_Link-2026')).headers.get('Location'), 'https://example.com/underscore');
  const plus = await request(`/${code}+`);
  assert.equal(plus.status, 200);
  assert.match(await plus.text(), new RegExp(`${code} goes to <strong>example.com</strong>`));
  assert.equal((await request(`/${code}%2B`)).status, 200);
  const detail = await (await request(`/links/${code}`, { cookie })).text();
  assert.match(detail, new RegExp(`<h1>${code}</h1>`));
  assert.match(detail, new RegExp(`action="/links/${code}/rename"`));
  assert.match(detail, new RegExp(`href="/qr/${code}\\.png`));
  const list = await (await request('/links', { cookie })).text();
  assert.match(list, new RegExp(`<span class="chip"><span class="host">linki\\.test</span>/${code}</span>`));
  assert.equal(await (await request(`/qr/${code}.svg`)).text(), renderQrSvg(`${ORIGIN}/q/${code}`));
  assert.deepEqual(new Uint8Array(await (await request(`/qr/${code}.png`)).arrayBuffer()), await renderQrPng(`${ORIGIN}/q/${code}`));
  assert.equal((await request(`/Q/${code.toUpperCase()}`, { headers: { 'User-Agent': 'curl/8.4.0' } })).headers.get('Location'), 'https://example.com/underscore');
  assert.equal((await request(`/QR/${code}.SVG`)).status, 200);

  const json = { Accept: 'application/json' };
  const renamed = await post(`/links/${code}/rename`, { name: 'My_Repo_Name', back: 'detail' }, { cookie, headers: json });
  assert.equal(renamed.status, 200);
  assert.deepEqual(await renamed.json(), { ok: true, code: 'my_repo_name', location: '/links/my_repo_name' });
  assert.equal((await request(`/${code}`)).headers.get('Location'), 'https://example.com/underscore');
  assert.equal((await request('/my_repo_name')).headers.get('Location'), 'https://example.com/underscore');
  const renamedDetail = await (await request('/links/my_repo_name', { cookie })).text();
  assert.match(renamedDetail, /<h1>my_repo_name<\/h1>/);
  assert.match(renamedDetail, /action="\/links\/my_repo_name\/rename"/);

  const deleted = await post('/links/my_repo_name/delete', {}, { cookie, headers: json });
  assert.equal(deleted.status, 200);
  assert.equal((await request('/my_repo_name')).status, 404);
  assert.equal((await request(`/${code}`)).status, 404);
  assert.equal((await request('/qr/my_repo_name.png')).status, 404);
  assert.equal((await request('/qr/my_repo_name.svg')).status, 404);
  assert.equal((await request('/q/my_repo_name')).status, 404);

  // withEnding keeps underscores, and strips a trailing underscore left by the cut.
  const taken = await createLink({ url: 'https://example.com/taken', name: 'github_kstack_v1' });
  assert.match(taken.code, /^github_kstack_v1-[a-z2-9]{2}$/);
  assert.match(taken.location, /asked=github_kstack_v1$/);
  const edged = `a${'_'.repeat(118)}b`;
  assert.equal(edged.length, 120);
  assert.equal((await createLink({ url: 'https://example.com/edged', name: edged })).code, edged);
  assert.equal((await request(`/${edged}`)).headers.get('Location'), 'https://example.com/edged');
  assert.equal((await request(`/${edged}+`)).status, 200);
  assert.equal(await (await request(`/qr/${edged}.svg`)).text(), renderQrSvg(`${ORIGIN}/q/${edged}`));
  assert.equal((await request(`/qr/${edged}.png`)).status, 200);
  const ended = await createLink({ url: 'https://example.com/edged-2', name: edged });
  assert.match(ended.code, /^a-[a-z2-9]{2}$/);

  const { token } = await connector();
  const tools = (await rpc(token, 'tools/list')).json.result.tools;
  assert.match(
    tools.find((tool) => tool.name === 'create_link').inputSchema.properties.name.description,
    /letters, numbers, hyphens, and underscores, 3 to 120 characters/
  );
  const campaign = tools.find((tool) => tool.name === 'save_campaign');
  assert.match(campaign.inputSchema.properties.name.description, /letters, numbers and hyphens/);
  assert.equal(campaign.inputSchema.properties.name.description.includes('underscore'), false);
  const agentMade = toolJson(await toolCall(token, 'create_link', { url: 'https://example.com/mcp-us', name: 'My_Link_2026' }));
  assert.equal(agentMade.slug, 'my_link_2026');
  assert.equal(agentMade.short_url, `${ORIGIN}/my_link_2026`);
  assert.equal(agentMade.qr_png_url, `${ORIGIN}/qr/my_link_2026.png`);
  assert.equal(agentMade.qr_svg_url, `${ORIGIN}/qr/my_link_2026.svg`);
  assert.equal(agentMade.scan_url, `${ORIGIN}/q/my_link_2026`);
  assert.equal((await request('/my_link_2026')).headers.get('Location'), 'https://example.com/mcp-us');
  const agentBad = await toolCall(token, 'create_link', { url: 'https://example.com/mcp-bad', name: '___' });
  assert.equal(agentBad.isError, true);
  assert.match(agentBad.content[0].text, /at least 3 letters or numbers/);
  const campaignBad = await toolCall(token, 'save_campaign', {
    name: 'spring_sale',
    utm_source: 'a',
    utm_medium: 'b',
    utm_campaign: 'c',
  });
  assert.equal(campaignBad.isError, true);
  assert.match(campaignBad.content[0].text, /letters, numbers and hyphens/);

  assert.match(await (await request('/faq')).text(), /letters, numbers, hyphens, and underscores/);
  assert.match(await (await request('/llms.txt')).text(), /letters, numbers, hyphens, and underscores/);
  assert.match(await (await request('/vi')).text(), /dấu gạch dưới/);
});

test('the MCP link is offered under Recent links, and the hero stays clean', async () => {
  const { code, cookie } = await createLink();
  const res = await request(`/?new=${code}`, { cookie });
  const token = setCookies(res).mcp.value;
  const html = await res.text();
  assert.equal(html.match(/<aside class="mcpf"/g).length, 1);
  assert.match(html, new RegExp(`data-copy="${ORIGIN}/mcp/${token}">.*Copy MCP link</button>`));
  assert.ok(html.indexOf('<ul class="links">') < html.indexOf('<aside class="mcpf"'));
  const hero = html.slice(html.indexOf('<div class="hero'), html.indexOf('Recent links'));
  assert.doesNotMatch(hero, /MCP/);
  assert.equal((await rpc(token, 'tools/list')).status, 200);

  // It stays under the list on later visits, and Your links shows the same link below its list.
  const later = await (await request('/', { cookie: `${cookie}; mcp=${token}` })).text();
  assert.ok(later.includes(`data-copy="${ORIGIN}/mcp/${token}"`));
  const yours = await (await request('/links', { cookie: `${cookie}; mcp=${token}` })).text();
  assert.ok(yours.includes(`${ORIGIN}/mcp/${token}`));
  assert.ok(yours.indexOf('<ul class="links">') < yours.indexOf('<section class="agent"'));
  // A browser that lost the MCP cookie is sent to Your links, where Reset gives a new one.
  assert.match(await (await request('/', { cookie })).text(), /<a class="button secondary" href="\/links">.*Get MCP link<\/a>/);
  assert.doesNotMatch(await (await request('/')).text(), /class="mcpf"/);
});

test('a link can be renamed from its result box, and the clicks move with it', async () => {
  const { code, cookie } = await createLink({ url: 'https://example.com/rename-me', name: 'rename-me' });
  await click(code);
  await waitForClicks(code, 1);
  const card = await (await request(`/?new=${code}`, { cookie })).text();
  assert.match(card, new RegExp(`<form class="rn" method="post" action="/links/${code}/rename" data-rename data-confirm="Change the name\\?`));
  assert.match(card, /<textarea name="name"[^>]*>rename-me<\/textarea>/);
  assert.match(card, /<button type="button" class="pen"[^>]*aria-label="Change the name">/);
  assert.match(card, /<button type="submit" class="sv">Save<\/button>/);
  assert.doesNotMatch(card, /class="tk"|Want a different name/); // no extra line under the box

  const json = { Accept: 'application/json' };
  const ok = await post(`/links/${code}/rename`, { name: 'Renamed Link', back: 'home' }, { cookie, headers: json });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true, code: 'renamed-link', location: '/?new=renamed-link' });
  assert.equal(await goesTo('rename-me'), 'https://example.com/rename-me');
  assert.equal(await goesTo('renamed-link'), 'https://example.com/rename-me');
  assert.deepEqual(await linkRow('renamed-link'), { click_count: 1, unique_count: 1 });
  assert.equal(await count('SELECT COUNT(*) AS n FROM clicks WHERE code = ?', 'renamed-link'), 1);
  assert.equal(await count('SELECT COUNT(*) AS n FROM clicks WHERE code = ?', 'rename-me'), 0);
  assert.match(await (await request('/?new=renamed-link', { cookie })).text(), /<textarea name="name"[^>]*>renamed-link<\/textarea>/);

  // Without the page script the form still works, and the detail page sends you back to it.
  const plain = await post('/links/renamed-link/rename', { name: 'renamed-again', back: 'detail' }, { cookie });
  assert.equal(plain.status, 303);
  assert.equal(plain.headers.get('Location'), '/links/renamed-again');
  const detail = await (await request('/links/renamed-again', { cookie })).text();
  assert.match(detail, /action="\/links\/renamed-again\/rename" data-rename data-confirm=/);
  assert.match(detail, /Change the name\. The old address keeps working and forwards to the new\sone\./);
  assert.doesNotMatch(detail, /old address stops working/);
  // Saving the same name changes nothing.
  assert.equal((await post('/links/renamed-again/rename', { name: 'renamed-again' }, { cookie, headers: json })).status, 200);
});

test('renaming to a taken name is refused with a message, and the owner picks another', async () => {
  const mine = await createLink({ url: 'https://example.com/mine', name: 'my-first-name' });
  const theirs = await createLink({ url: 'https://example.com/theirs', name: 'their-name' });
  await click(theirs.code);
  await waitForClicks(theirs.code, 1);
  const json = { Accept: 'application/json' };
  const rename = (code, name, options = {}) =>
    post(`/links/${code}/rename`, { name }, { cookie: mine.cookie, headers: json, ...options });

  const taken = await rename(mine.code, 'Their Name');
  assert.equal(taken.status, 409);
  assert.equal((await taken.json()).error, '“their-name” is already taken. Try another name.');
  assert.equal(await goesTo('my-first-name'), 'https://example.com/mine');
  assert.equal(await goesTo('their-name'), 'https://example.com/theirs');
  assert.equal(await count('SELECT COUNT(*) AS n FROM clicks WHERE code = ?', 'their-name'), 1);
  assert.equal(await count('SELECT COUNT(*) AS n FROM retired_names WHERE code = ?', 'my-first-name'), 0);

  assert.equal((await rename(mine.code, 'links')).status, 409); // one of Linki's own paths
  assert.equal((await rename(mine.code, 'a')).status, 400);
  assert.equal((await rename(mine.code, '')).status, 400);
  assert.equal((await rename(theirs.code, 'stolen')).status, 404); // not my link
  assert.equal((await rename(mine.code, 'x'.repeat(3), { cookie: undefined })).status, 404); // no cookie
  assert.equal((await rename(mine.code, 'elsewhere', { headers: { ...json, Origin: 'https://evil.example' } })).status, 403);
  assert.equal(await count('SELECT COUNT(*) AS n FROM links WHERE code IN (?, ?)', 'stolen', 'elsewhere'), 0);
  const plain = await post(`/links/${mine.code}/rename`, { name: 'their-name' }, { cookie: mine.cookie });
  assert.equal(plain.status, 409);
  assert.match(await plain.text(), /Name not changed/);

  // A link with a lot of clicks keeps its name.
  await db.prepare('UPDATE links SET click_count = 1001 WHERE code = ?').bind(mine.code).run();
  const locked = await rename(mine.code, 'too-late');
  assert.equal(locked.status, 409);
  assert.match((await locked.json()).error, /more than 1,000 clicks/);
  const detail = await (await request(`/links/${mine.code}`, { cookie: mine.cookie })).text();
  assert.match(detail, /more than 1,000 clicks/);
  assert.doesNotMatch(detail, /<form class="rn"/);
});

test('an old name forwards to the current link and the click is counted there', async () => {
  const destination = 'https://example.com/tet-forward';
  const { code, cookie } = await createLink({ url: destination, name: 'tet-sale' });
  assert.equal(code, 'tet-sale');
  const json = { Accept: 'application/json' };
  const renamed = await post('/links/tet-sale/rename', { name: 'tet-sale-2026' }, { cookie, headers: json });
  assert.equal(renamed.status, 200);

  const retiredBefore = await count('SELECT COUNT(*) AS n FROM retired_names');
  const linksBefore = await count('SELECT COUNT(*) AS n FROM links');
  const head = await click('tet-sale', { method: 'HEAD' });
  const preview = await click('tet-sale', { headers: { 'Sec-Purpose': 'prefetch' } });
  const bot = await click('tet-sale', { ua: 'curl/8.4.0' });
  for (const res of [head, preview, bot]) {
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('Location'), destination);
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(await linkRow('tet-sale-2026'), { click_count: 0, unique_count: 0 });

  const get = await click('tet-sale', { ip: '198.51.100.20' });
  assert.equal(get.status, 302);
  assert.equal(get.headers.get('Location'), destination);
  assert.equal(get.headers.get('Cache-Control'), 'no-store');
  await waitForClicks('tet-sale-2026', 1);
  assert.deepEqual(await linkRow('tet-sale-2026'), { click_count: 1, unique_count: 1 });
  assert.equal(await count('SELECT COUNT(*) AS n FROM clicks WHERE code = ?', 'tet-sale-2026'), 1);
  assert.equal(await count('SELECT COUNT(*) AS n FROM clicks WHERE code = ?', 'tet-sale'), 0);
  assert.equal(await linkRow('tet-sale'), null);
  // A plain visit writes the click only. The retired row and the link list stay put.
  assert.equal(await count('SELECT COUNT(*) AS n FROM retired_names'), retiredBefore);
  assert.equal(await count('SELECT COUNT(*) AS n FROM links'), linksBefore);

  const again = await post('/links/tet-sale-2026/rename', { name: 'tet-sale-final' }, { cookie, headers: json });
  assert.equal(again.status, 200);
  assert.equal(await goesTo('tet-sale'), destination);
  assert.equal(await goesTo('tet-sale-2026'), destination);
  const forwards = await db
    .prepare('SELECT code, link_code FROM retired_names WHERE code IN (?, ?) ORDER BY code')
    .bind('tet-sale', 'tet-sale-2026')
    .all();
  assert.deepEqual(forwards.results, [
    { code: 'tet-sale', link_code: 'tet-sale-final' },
    { code: 'tet-sale-2026', link_code: 'tet-sale-final' },
  ]);
  await click('tet-sale', { ip: '198.51.100.21' });
  await click('tet-sale-2026', { ip: '198.51.100.22' });
  await waitForClicks('tet-sale-final', 3);
});

test('someone else cannot take a retired name, and the owner can rename back to their own', async () => {
  const destination = 'https://example.com/mine-forward';
  const mine = await createLink({ url: destination, name: 'my-old-name' });
  const json = { Accept: 'application/json' };
  assert.equal(
    (await post('/links/my-old-name/rename', { name: 'my-new-name' }, { cookie: mine.cookie, headers: json })).status,
    200
  );

  const other = await createLink({ url: 'https://example.com/other-forward', name: 'my-old-name' });
  assert.match(other.code, /^my-old-name-[a-z2-9]{2}$/);
  assert.match(other.location, /asked=my-old-name/);
  const token = setCookies(await request('/links', { cookie: other.cookie })).mcp.value;
  const fromAgent = JSON.parse(
    (await toolCall(token, 'create_link', { url: 'https://example.com/agent-old', name: 'my-old-name' })).content[0].text
  );
  assert.match(fromAgent.slug, /^my-old-name-[a-z2-9]{2}$/);
  assert.match(fromAgent.note, /already taken/);
  assert.notEqual(fromAgent.slug, other.code);

  const taken = await post(`/links/${other.code}/rename`, { name: 'my-new-name' }, { cookie: other.cookie, headers: json });
  assert.equal(taken.status, 409);
  assert.equal((await taken.json()).error, '“my-new-name” is already taken. Try another name.');
  const takenOld = await post(`/links/${other.code}/rename`, { name: 'My Old Name' }, { cookie: other.cookie, headers: json });
  assert.equal(takenOld.status, 409);
  assert.equal((await takenOld.json()).error, '“my-old-name” is already taken. Try another name.');
  assert.equal(await goesTo('my-old-name'), destination);
  assert.equal(await goesTo(other.code), 'https://example.com/other-forward');

  // Creating again, even as the owner, does not hand the old name back. Renaming does.
  const ownersNew = await createLink({ url: 'https://example.com/second', name: 'my-old-name', cookie: mine.cookie });
  assert.match(ownersNew.code, /^my-old-name-[a-z2-9]{2}$/);
  const back = await post('/links/my-new-name/rename', { name: 'my-old-name' }, { cookie: mine.cookie, headers: json });
  assert.equal(back.status, 200);
  assert.deepEqual(await back.json(), { ok: true, code: 'my-old-name', location: '/?new=my-old-name' });
  assert.equal(await count('SELECT COUNT(*) AS n FROM retired_names WHERE code = ?', 'my-old-name'), 0);
  assert.equal(await count('SELECT COUNT(*) AS n FROM links WHERE code = ?', 'my-old-name'), 1);
  assert.equal(await goesTo('my-new-name'), destination);
  assert.equal(await goesTo('my-old-name'), destination);
  const kept = await db.prepare('SELECT link_code, owner_id FROM retired_names WHERE code = ?').bind('my-new-name').first();
  assert.equal(kept.link_code, 'my-old-name');
  // A different link of the same owner cannot take a name that still belongs to the first one.
  const stolen = await post(`/links/${ownersNew.code}/rename`, { name: 'my-new-name' }, { cookie: mine.cookie, headers: json });
  assert.equal(stolen.status, 409);
  assert.match((await stolen.json()).error, /already taken/);
});

test('deleting a link retires its name and its old names', async () => {
  const owner = await createLink({ url: 'https://example.com/gone', name: 'gone-first' });
  const json = { Accept: 'application/json' };
  assert.equal(
    (await post('/links/gone-first/rename', { name: 'gone-second' }, { cookie: owner.cookie, headers: json })).status,
    200
  );
  assert.equal(
    (await post('/links/gone-second/rename', { name: 'gone-third' }, { cookie: owner.cookie, headers: json })).status,
    200
  );
  await click('gone-third');
  await waitForClicks('gone-third', 1);
  const removed = await post('/links/gone-third/delete', {}, { cookie: owner.cookie });
  assert.equal(removed.status, 303);

  for (const name of ['gone-first', 'gone-second', 'gone-third']) {
    const res = await click(name);
    assert.equal(res.status, 404, name);
    assert.match(await res.text(), /Link not found/);
    const row = await db.prepare('SELECT link_code FROM retired_names WHERE code = ?').bind(name).first();
    assert.equal(row.link_code, null, name);
  }
  assert.equal(await count('SELECT COUNT(*) AS n FROM clicks WHERE code = ?', 'gone-third'), 0);

  const stranger = await createLink({ url: 'https://example.com/stranger', name: 'gone-first' });
  assert.match(stranger.code, /^gone-first-[a-z2-9]{2}$/);
  const strangerRename = await post(`/links/${stranger.code}/rename`, { name: 'gone-second' }, {
    cookie: stranger.cookie,
    headers: json,
  });
  assert.equal(strangerRename.status, 409);
  assert.match((await strangerRename.json()).error, /already taken/);

  const again = await createLink({ url: 'https://example.com/owner-again', name: 'gone-third', cookie: owner.cookie });
  assert.match(again.code, /^gone-third-[a-z2-9]{2}$/);
  const reclaim = await post(`/links/${again.code}/rename`, { name: 'gone-first' }, { cookie: owner.cookie, headers: json });
  assert.equal(reclaim.status, 409);
  assert.match((await reclaim.json()).error, /already taken/);
  assert.equal((await click('gone-first')).status, 404);
});

test('random codes skip retired names', async () => {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const base = 'skip-retired';
  await createLink({ url: 'https://example.com/skip-base', name: base });
  const now = Math.floor(Date.now() / 1000);
  const ownerId = 'f'.repeat(32);
  const values = [];
  for (const a of alphabet) {
    for (const b of alphabet) values.push(`('${base}-${a}${b}',NULL,'${ownerId}',${now})`);
  }
  for (let i = 0; i < values.length; i += 200) {
    await db.exec(
      `INSERT INTO retired_names (code, link_code, owner_id, retired_at) VALUES ${values.slice(i, i + 200).join(',')}`
    );
  }
  const made = await createLink({ url: 'https://example.com/skip-next', name: base });
  assert.match(made.code, new RegExp(`^${base}-[a-z2-9]{4}$`));
  assert.equal(await count('SELECT COUNT(*) AS n FROM retired_names WHERE code = ?', made.code), 0);
  assert.equal((await request(`/${made.code}`)).headers.get('Location'), 'https://example.com/skip-next');
  assert.equal((await request(`/${base}`)).headers.get('Location'), 'https://example.com/skip-base');
});

test('bad destinations are refused with a clear message', async () => {
  const cases = [
    ['', /Paste a URL first/],
    ['javascript:alert(1)', /Only http, https, and app links/],
    ['https://bank.example@evil.example/login', /username or password/],
    ['https://linki.test/abcdef', /cannot point back/],
    ['not a url', /does not look like a valid URL/],
  ];
  for (const [url, message] of cases) {
    const res = await post('/create', { url });
    assert.equal(res.status, 400, url);
    assert.match(await res.text(), message, url);
  }
  assert.equal(await count('SELECT COUNT(*) AS n FROM links WHERE destination LIKE ?', '%evil.example%'), 0);
});

const CHOTOT = 'chotot-app://www.chotot.com/uu-dai/nhiem-vu?utm_source=abc';

test('an app deep link is stored and opened with a plain 302', async () => {
  const { code, cookie } = await createLink({ url: CHOTOT, name: 'chotot-deal' });
  assert.equal(code, 'chotot-deal');
  assert.equal(await storedDestination(code), CHOTOT);
  const row = await db.prepare('SELECT dest_host, status FROM links WHERE code = ?').bind(code).first();
  assert.equal(row.dest_host, 'chotot.com');
  assert.equal(row.status, 'active');

  const gone = await click(code);
  assert.equal(gone.status, 302);
  assert.equal(gone.headers.get('Location'), CHOTOT);
  assert.equal(gone.headers.get('Cache-Control'), 'no-store');
  assert.equal(await gone.text(), '');
  const scan = await click(`q/${code}`, { ip: freshIp() });
  assert.equal(scan.status, 302);
  assert.equal(scan.headers.get('Location'), CHOTOT);

  const home = await (await request(`/?new=${code}`, { cookie })).text();
  assert.ok(home.includes(`Goes to ${CHOTOT}`));
  const list = await (await request('/links', { cookie })).text();
  assert.ok(list.includes('chotot-app://www.chotot.com'));
  const detail = await (await request(`/links/${code}`, { cookie })).text();
  assert.ok(detail.includes(`href="${CHOTOT}"`));
  const preview = await request(`/${code}+`);
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('Location'), null);
  const previewHtml = await preview.text();
  assert.match(previewHtml, /<strong>www\.chotot\.com<\/strong>/);
  assert.ok(previewHtml.includes(`href="/${code}"`));
  assert.doesNotMatch(previewHtml, /chotot-app:\/\//, 'the preview does not put the app link in an href');

  const reported = await reportPost({ link: code, reason: 'other', note: 'app link' });
  assert.equal(reported.status, 303);
  assert.equal((await db.prepare('SELECT host FROM abuse_reports WHERE code = ?').bind(code).first()).host, 'chotot.com');

  const { cookie: owner } = await createLink();
  const token = setCookies(await request('/links', { cookie: owner })).mcp.value;
  const made = await toolCall(token, 'create_link', { url: CHOTOT, name: 'chotot-mcp' });
  assert.equal(made.isError, undefined);
  assert.equal(JSON.parse(made.content[0].text).destination, CHOTOT);
  assert.equal(await goesTo('chotot-mcp'), CHOTOT);
  const listed = await toolCall(token, 'list_links', {});
  assert.ok(JSON.parse(listed.content[0].text).links.some((link) => link.destination === CHOTOT && link.slug === 'chotot-mcp'));
  const tracked = await toolCall(token, 'create_link', { url: CHOTOT, name: 'chotot-utm', utm_medium: 'social' });
  assert.equal(tracked.isError, undefined);
  assert.equal(
    JSON.parse(tracked.content[0].text).destination,
    'chotot-app://www.chotot.com/uu-dai/nhiem-vu?utm_source=abc&utm_medium=social&utm_content=chotot-utm'
  );

  const action = await createLink({ url: 'myapp://open/123', name: 'app-open' });
  assert.equal(await storedDestination(action.code), 'myapp://open/123');
  assert.equal((await click(action.code)).headers.get('Location'), 'myapp://open/123');
  const actionRow = await db.prepare('SELECT dest_host, safety_checked_at, status FROM links WHERE code = ?').bind(action.code).first();
  assert.equal(actionRow.dest_host, 'open');
  assert.equal(actionRow.status, 'active');
  assert.ok(actionRow.safety_checked_at > 0, 'no domain to ask DNS about');
  const actionPreview = await (await request(`/${action.code}+`)).text();
  assert.match(actionPreview, /<strong>open<\/strong>/);

  const checked = await createLink({ url: 'chotot-app://ok.safetytest.example/deal' });
  const checkedRow = await db.prepare('SELECT dest_host, safety_checked_at FROM links WHERE code = ?').bind(checked.code).first();
  assert.equal(checkedRow.dest_host, 'ok.safetytest.example');
  assert.ok(checkedRow.safety_checked_at > 0);

  const bare = await createLink({ url: 'example.com/sale?ref=1' });
  assert.equal(await storedDestination(bare.code), 'https://example.com/sale?ref=1');
  const bareWww = await createLink({ url: 'WWW.Example.COM/Path' });
  assert.equal(await storedDestination(bareWww.code), 'https://www.example.com/Path');

  const ampersand = 'myapp://open/123?q=a&b=1';
  const quote = "myapp://open/'x";
  const marked = await createLink({ url: ampersand, cookie });
  const quoted = await createLink({ url: quote, cookie });
  const markedHtml = await (await request(`/links/${marked.code}`, { cookie })).text();
  const quotedHtml = await (await request(`/links/${quoted.code}`, { cookie })).text();
  assert.ok(markedHtml.includes('href="myapp://open/123?q=a&amp;b=1"'));
  assert.ok(quotedHtml.includes('href="myapp://open/&#39;x"'));
  assert.equal((await click(marked.code, { ip: freshIp() })).headers.get('Location'), ampersand);
  assert.equal((await click(quoted.code, { ip: freshIp() })).headers.get('Location'), quote);
});

test('dangerous schemes stay blocked, and app links keep the other URL checks', async () => {
  const scheme = /Only http, https, and app links \(like myapp:\/\/\) are supported\./;
  const blocked = [
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'javascript://example.com/%0Aalert(1)',
    'data:text/html,hi',
    'data://text/html,hi',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'blob:https://example.com/uuid',
    'about:blank',
    'chrome://settings',
    'chrome-extension://abc/page.html',
    'edge://settings',
    'view-source:https://example.com',
    'ftp://files.example/a',
    'ws://example.com/sock',
    'wss://example.com/sock',
    'intent://scan/#Intent;scheme=http;end',
    'mailto:a@b.com',
    'tel:+84123',
    'sms:+84123',
    'ms-msdt:/id',
  ];
  for (const url of blocked) {
    const res = await post('/create', { url });
    assert.equal(res.status, 400, url);
    assert.match(await res.text(), scheme, url);
    assert.equal(await count('SELECT COUNT(*) AS n FROM links WHERE destination = ?', url), 0, url);
  }
  const vi = await post('/create', { url: 'ftp://files.example/a', lang: 'vi' }, { headers: { 'CF-Connecting-IP': freshIp() } });
  const viHtml = await vi.text();
  assert.match(viHtml, /Chỉ hỗ trợ link http, https và link ứng dụng \(như myapp:\/\/\)\./);
  assert.match(viHtml, /<html lang="vi">/);

  for (const url of ['java\nscript:alert(1)', 'https://example.com/a\r\nSet-Cookie:x', 'myapp://open/\r\nX:1', 'myapp://open/\x00x']) {
    const res = await post('/create', { url });
    assert.equal(res.status, 400, JSON.stringify(url));
    assert.match(await res.text(), /does not look like a valid URL/, JSON.stringify(url));
  }
  const viControl = await post('/create', { url: 'https://exa\nmple.com/', lang: 'vi' }, { headers: { 'CF-Connecting-IP': freshIp() } });
  assert.match(await viControl.text(), /Có vẻ đây không phải là một link hợp lệ\./);

  const tooLong = await post('/create', { url: `https://example.com/${'a'.repeat(2100)}` });
  assert.equal(tooLong.status, 400);
  assert.match(await tooLong.text(), /That URL is too long/);

  for (const url of ['chotot-app://user:pass@www.chotot.com/p', 'myapp://user@open/123']) {
    const res = await post('/create', { url });
    assert.equal(res.status, 400, url);
    assert.match(await res.text(), /username or password/, url);
  }
  for (const url of [
    'chotot-app://linki.test/hello',
    'myapp://www.linki.ing/promo',
    'myapp://foo.linki-app.workers.dev/x',
    'myapp://linki%2etest/hello',
  ]) {
    const res = await post('/create', { url });
    assert.equal(res.status, 400, url);
    assert.match(await res.text(), /cannot point back/, url);
  }

  const before = await count('SELECT COUNT(*) AS n FROM links');
  const safetyIp = freshIp();
  const refused = [
    ['myapp://127.0.0.1/x', /bare IP address/],
    ['myapp://0x7f.1/x', /bare IP address/],
    ['myapp://[::1]/x', /bare IP address/],
    ['chotot-app://bit.ly/abc', /already a short link/],
    ['myapp://bit%2ely/abc', /already a short link/],
    ['myapp://open/123?url=https://bit.ly/x', /already a short link/],
    ['myapp://open/123?url=https://gambling.safetytest.example/', /gambling/],
    ['chotot-app://www.fb88.com/promo', /gambling/],
    ['myapp://open?u=https%3A%2F%2Ffb88.com%2F', /gambling/],
  ];
  for (const [url, message] of refused) {
    const res = await post('/create', { url }, { headers: { 'CF-Connecting-IP': safetyIp } });
    assert.equal(res.status, 422, url);
    assert.match(htmlText(await res.text()), message, url);
  }
  assert.equal(await count('SELECT COUNT(*) AS n FROM links'), before);

  const now = Math.floor(Date.now() / 1000);
  await db.batch([
    db.prepare('INSERT INTO links (code, owner_id, destination, created_at) VALUES (?, ?, ?, ?)').bind('bad-js', 'f'.repeat(32), 'javascript:alert(1)', now),
    db.prepare('INSERT INTO links (code, owner_id, destination, created_at) VALUES (?, ?, ?, ?)').bind('bad-cr', 'f'.repeat(32), 'https://example.com/\r\nSet-Cookie: x=1', now),
  ]);
  for (const code of ['bad-js', 'bad-cr']) {
    const res = await click(code, { ip: freshIp() });
    assert.equal(res.status, 410, code);
    assert.equal(res.headers.get('Location'), null, code);
  }
});

test('a refused form marks the field the mistake is in, on / and /vi', async () => {
  const urlInput = (html) => html.match(/<input id="url"[^>]*>/)[0];
  const nameInput = (html) => html.match(/<input id="name"[^>]*>/)[0];
  for (const lang of [undefined, 'vi']) {
    const badUrl = await (await post('/create', { url: 'not a url', ...(lang ? { lang } : {}) })).text();
    assert.match(badUrl, /<p class="error" id="create-error" role="alert">/);
    assert.match(urlInput(badUrl), /aria-invalid="true" aria-describedby="create-error"/);
    assert.doesNotMatch(nameInput(badUrl), /aria-invalid/);

    const badName = await (await post('/create', { url: 'https://example.com/x', name: '!!', ...(lang ? { lang } : {}) })).text();
    assert.match(nameInput(badName), /aria-invalid="true" aria-describedby="create-error"/);
    assert.doesNotMatch(urlInput(badName), /aria-invalid/);
  }
  // A clean form marks nothing.
  const plain = await (await request('/')).text();
  assert.doesNotMatch(urlInput(plain), /aria-invalid/);
  assert.doesNotMatch(nameInput(plain), /aria-invalid/);
});

// The form and create_link both call makeLink, which calls checkDestination.
test('a short link may point at the home page and keeps the UTM query', async () => {
  const destination =
    'https://linki.ing/?utm_source=threads&utm_medium=social&utm_campaign=launch&utm_content=a1h1-vn';
  const { code } = await createLink({ url: destination, name: 'launch-utm' });
  assert.equal(code, 'launch-utm');
  assert.equal(await storedDestination(code), destination);

  const gone = await click(code);
  assert.equal(gone.status, 302);
  assert.equal(gone.headers.get('Location'), destination);
  await waitForClicks(code, 1);

  const linksBefore = await count('SELECT COUNT(*) AS n FROM links');
  const clicksBefore = await count('SELECT COUNT(*) AS n FROM clicks');
  const tokensBefore = await count('SELECT COUNT(*) AS n FROM mcp_tokens');
  const homePath = '/?utm_source=threads&utm_medium=social&utm_campaign=launch&utm_content=a1h1-vn';
  const home = await request(homePath, { origin: 'https://linki.ing' });
  assert.equal(home.status, 200);
  assert.equal(home.headers.get('Location'), null);
  const html = await home.text();
  assert.match(html, /<h1>a very good alternative to /);
  assert.match(html, />linki\.ing\/</);
  assert.doesNotMatch(html, /Your short link is ready/);
  assert.doesNotMatch(html, /utm_source/);
  assert.deepEqual(home.headers.getSetCookie(), []);

  // www still redirects to the bare host, and the query stays on the URL.
  const www = await request(homePath, { origin: 'https://www.linki.ing' });
  assert.equal(www.status, 301);
  assert.equal(www.headers.get('Location'), destination);

  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(await count('SELECT COUNT(*) AS n FROM links'), linksBefore);
  assert.equal(await count('SELECT COUNT(*) AS n FROM clicks'), clicksBefore);
  assert.equal(await count('SELECT COUNT(*) AS n FROM mcp_tokens'), tokensBefore);
  assert.equal((await linkRow(code)).click_count, 1);

  const allowed = [
    ['https://linki.ing', 'https://linki.ing/'],
    ['https://linki.ing/', 'https://linki.ing/'],
    ['https://linki.test', 'https://linki.test/'],
    ['https://linki.test/', 'https://linki.test/'],
    ['https://linki.test/?utm_content=a1h1-vn#top', 'https://linki.test/?utm_content=a1h1-vn#top'],
    ['https://www.linki.test/', 'https://www.linki.test/'],
    ['https://www.linki.ing/', 'https://www.linki.ing/'],
    ['https://linki.linki-app.workers.dev/', 'https://linki.linki-app.workers.dev/'],
    ['https://notlinki-app.workers.dev/hello', 'https://notlinki-app.workers.dev/hello'],
    ['https://linki.ing.evil.com/hello', 'https://linki.ing.evil.com/hello'],
  ];
  for (const [url, stored] of allowed) {
    const made = await createLink({ url });
    assert.equal(await storedDestination(made.code), stored, url);
  }

  const { cookie } = await createLink();
  const token = setCookies(await request('/links', { cookie })).mcp.value;
  const made = await toolCall(token, 'create_link', { url: destination, name: 'mcp-home-utm' });
  assert.equal(made.isError, undefined);
  assert.deepEqual(JSON.parse(made.content[0].text), {
    slug: 'mcp-home-utm',
    short_url: `${ORIGIN}/mcp-home-utm`,
    destination,
    qr_png_url: `${ORIGIN}/qr/mcp-home-utm.png`,
    qr_svg_url: `${ORIGIN}/qr/mcp-home-utm.svg`,
    scan_url: `${ORIGIN}/q/mcp-home-utm`,
  });
  assert.equal(await goesTo('mcp-home-utm'), destination);
  const refused = await toolCall(token, 'create_link', { url: 'https://linki.ing/hello' });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /cannot point back/);
});

test('paths on this site other than the home page are still refused', async () => {
  const blocked = [
    'https://linki.test/hello',
    'https://linki.test/abc?x=1',
    'https://linki.test/links',
    'https://linki.test/mcp/x',
    'https://linki.test/r/abc',
    'https://linki.test/index.html',
    'https://linki.test//',
    'https://linki.test/%68ello',
    'https://www.linki.test/hello',
    'https://www.linki.test/abc?x=1',
    'https://linki.ing/hello',
    'https://www.linki.ing/links',
    'https://www.linki.ing/mcp/x',
    'https://linki.linki-app.workers.dev/hello',
    'https://linki-staging.linki-app.workers.dev/mcp/x',
    'https://linki.linki-app.workers.dev/%68ello',
  ];
  const before = await count('SELECT COUNT(*) AS n FROM links');
  for (const url of blocked) {
    const res = await post('/create', { url });
    assert.equal(res.status, 400, url);
    assert.match(await res.text(), /cannot point back/, url);
  }
  assert.equal(await count('SELECT COUNT(*) AS n FROM links'), before);
});

test('a request body that is not a form gets a 400, not a server error', async () => {
  const res = await request('/create', {
    method: 'POST',
    body: '{"url":"https://example.com"}',
    headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
  });
  assert.equal(res.status, 400);
});

test('a form posted from another site is refused', async () => {
  const before = await count('SELECT COUNT(*) AS n FROM links');
  const res = await post('/create', { url: 'https://example.com/x' }, { headers: { Origin: 'https://evil.example' } });
  assert.equal(res.status, 403);
  assert.equal(await count('SELECT COUNT(*) AS n FROM links'), before);
});

test('one address can create 20 links an hour, then is asked to wait', async () => {
  const ip = freshIp();
  let cookie;
  for (let i = 0; i < 20; i++) ({ cookie } = await createLink({ cookie, ip }));
  const res = await post('/create', { url: 'https://example.com/more' }, { cookie, headers: { 'CF-Connecting-IP': ip } });
  assert.equal(res.status, 429);
  assert.match(await res.text(), /in the last hour/);
});

test('one address can create 50 links a day', async () => {
  const ip = freshIp();
  const creator = createHash('sha256').update(`test-secret|creator|${ip}`).digest('hex').slice(0, 32);
  const earlier = Math.floor(Date.now() / 1000) - 2 * 3600;
  const rows = [];
  for (let i = 0; i < 49; i++) {
    rows.push(
      db
        .prepare('INSERT INTO links (code, owner_id, destination, created_at, creator_hash) VALUES (?, ?, ?, ?, ?)')
        .bind(`daycap-${i}`, 'f'.repeat(32), 'https://example.com/', earlier, creator)
    );
  }
  await db.batch(rows);
  await createLink({ ip }); // the 50th
  const res = await post('/create', { url: 'https://example.com/more' }, { headers: { 'CF-Connecting-IP': ip } });
  assert.equal(res.status, 429);
  assert.match(await res.text(), /daily limit/);
});

// ---------- redirects and click counting ----------

test('a short link redirects and counts clicks and unique visitors', async () => {
  const { code } = await createLink({ url: 'https://example.com/target?a=1' });
  const res = await click(code, { ip: '198.51.100.1' });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('Location'), 'https://example.com/target?a=1');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  await waitForClicks(code, 1);

  await click(code, { ip: '198.51.100.1' }); // same visitor again
  await waitForClicks(code, 2);
  await click(code, { ip: '198.51.100.2' }); // a second visitor
  await waitForClicks(code, 3);

  assert.deepEqual(await linkRow(code), { click_count: 3, unique_count: 2 });
  assert.equal(await count('SELECT COUNT(*) AS n FROM clicks WHERE code = ?', code), 3);
});

test('bots, link previews, HEAD requests and prefetches are not counted', async () => {
  const { code } = await createLink();
  const automated = [
    'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
    'facebookexternalhit/1.1',
    'curl/8.4.0',
    'Go-http-client/1.1',
    'okhttp/4.12.0',
    'axios/1.6.0',
    'node-fetch/1.0',
    'Mozilla/5.0 (compatible; Google-InspectionTool/1.0)',
    '',
  ];
  for (const ua of automated) assert.equal((await click(code, { ua })).status, 302, ua);
  await click(code, { method: 'HEAD' });
  await click(code, { headers: { 'Sec-Purpose': 'prefetch;prerender' } });
  await click(code); // one real click, so we know the writes have landed
  await waitForClicks(code, 1);
  assert.deepEqual(await linkRow(code), { click_count: 1, unique_count: 1 });
});

test('preview crawlers get the normal redirect and are not counted', async () => {
  const destination = 'https://example.com/preview-card';
  const { code } = await createLink({ url: destination });
  const previews = [
    'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
    'Facebot',
    'meta-externalfetcher/1.1',
    'Twitterbot/1.0',
    'LinkedInBot/1.0 (compatible; Mozilla/5.0; Apache-HttpClient +http://www.linkedin.com)',
    'Slackbot 1.0 (+https://api.slack.com/robots)',
    'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
    'TelegramBot (like TwitterBot)',
    'WhatsApp/2.23.20.0',
    'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.1.1 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)',
    'Mozilla/5.0 (compatible; Pinterestbot/1.0; +https://www.pinterest.com/bot.html)',
    'Mozilla/5.0 (compatible; redditbot/1.0; +http://www.reddit.com/feedback)',
    'Mozilla/5.0 (Windows NT 6.1; WOW64) SkypeUriPreview Preview/0.5',
    'Iframely/1.3.1 (+https://iframely.com/docs/about)',
    'Mozilla/5.0 (compatible; Embedly/0.2; +http://support.embed.ly/)',
    'ZaloBot/1.0',
  ];
  for (const ua of previews) {
    const res = await click(code, { ua });
    assert.equal(res.status, 302, ua);
    assert.equal(res.headers.get('Location'), destination, ua);
    assert.equal(res.headers.get('Cache-Control'), 'no-store', ua);
  }
  await click(code, { ip: '198.51.100.77' });
  await waitForClicks(code, 1);
  assert.deepEqual(await linkRow(code), { click_count: 1, unique_count: 1 });
});

test('each request is labeled human, bot, datacenter or internal', async () => {
  const human = await createLink({ name: 'plain-human-label' });
  assert.equal(human.code, 'plain-human-label');
  assert.deepEqual(await db.prepare('SELECT created_via, traffic FROM links WHERE code = ?').bind(human.code).first(), {
    created_via: 'web',
    traffic: 'human',
  });
  await click(human.code, { ip: '198.51.100.20' });
  await waitFor(async () => {
    const row = await db.prepare('SELECT traffic FROM clicks WHERE code = ?').bind(human.code).first();
    return row && row.traffic === 'human';
  }, 'human click label');

  // No bot score at all: the free plan does not send Bot Management.
  const plain = await createLink({
    name: 'no-bot-score',
    cf: { asn: 7922, asOrganization: 'Comcast Cable Communications, LLC', botManagement: null },
  });
  assert.equal((await db.prepare('SELECT traffic FROM links WHERE code = ?').bind(plain.code).first()).traffic, 'human');

  const fiber = await createLink({
    name: 'google-fiber',
    cf: { asn: 16591, asOrganization: 'Google Fiber Inc.' },
  });
  assert.equal((await db.prepare('SELECT traffic FROM links WHERE code = ?').bind(fiber.code).first()).traffic, 'human');

  const bot = await createLink({ name: 'curl-made-label', headers: { 'User-Agent': 'curl/8.4.0' } });
  assert.equal((await db.prepare('SELECT created_via, traffic FROM links WHERE code = ?').bind(bot.code).first()).traffic, 'bot');
  await click(bot.code, { ua: 'curl/8.4.0' });
  await click(bot.code, { ip: '198.51.100.21' });
  await waitForClicks(bot.code, 1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM clicks WHERE code = ? AND traffic = 'bot'", bot.code), 0);

  const aws = await createLink({
    name: 'from-aws',
    cf: { asn: 16509, asOrganization: 'Amazon.com, Inc.' },
  });
  assert.equal((await db.prepare('SELECT traffic FROM links WHERE code = ?').bind(aws.code).first()).traffic, 'datacenter');
  const hetzner = await createLink({
    name: 'from-hetzner',
    cf: { asn: 999999, asOrganization: 'Hetzner Online GmbH' },
  });
  assert.equal((await db.prepare('SELECT traffic FROM links WHERE code = ?').bind(hetzner.code).first()).traffic, 'datacenter');
  const google = await createLink({
    name: 'from-google',
    cf: { asn: 1, asOrganization: 'GOOGLE' },
  });
  assert.equal((await db.prepare('SELECT traffic FROM links WHERE code = ?').bind(google.code).first()).traffic, 'datacenter');

  // A verified bot wins over a cloud ASN. A score of 1 does too. A high score does not.
  const verified = await createLink({
    name: 'verified-bot',
    cf: { asn: 16509, asOrganization: 'Amazon.com, Inc.', botManagement: { verifiedBot: true, score: 99 } },
  });
  assert.equal((await db.prepare('SELECT traffic FROM links WHERE code = ?').bind(verified.code).first()).traffic, 'bot');
  const scored = await createLink({
    name: 'score-one',
    cf: { asn: 7922, asOrganization: 'Comcast Cable Communications, LLC', botManagement: { score: 1 } },
  });
  assert.equal((await db.prepare('SELECT traffic FROM links WHERE code = ?').bind(scored.code).first()).traffic, 'bot');

  const token = setCookies(await request('/links', { cookie: human.cookie })).mcp.value;
  const made = toolJson(await toolCall(token, 'create_link', { url: 'https://example.com/mcp-label', name: 'mcp-human-label' }));
  assert.deepEqual(await db.prepare('SELECT created_via, traffic FROM links WHERE code = ?').bind(made.slug).first(), {
    created_via: 'mcp',
    traffic: 'human',
  });
  const mcpAws = await mf.dispatchFetch(`${ORIGIN}/mcp/${token}`, {
    method: 'POST',
    redirect: 'manual',
    cf: { asn: 16509, asOrganization: 'Amazon.com, Inc.' },
    headers: { 'User-Agent': BROWSER_UA, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'create_link', arguments: { url: 'https://example.com/mcp-aws', name: 'mcp-aws-label' } },
    }),
  });
  assert.equal(mcpAws.status, 200);
  assert.deepEqual(await db.prepare('SELECT created_via, traffic FROM links WHERE code = ?').bind('mcp-aws-label').first(), {
    created_via: 'mcp',
    traffic: 'datacenter',
  });

  const owner = randomOwnerId();
  await withWorker({ UNLIMITED_OWNERS: owner }, async (worker, database) => {
    const res = await worker.dispatchFetch(`${ORIGIN}/create`, {
      method: 'POST',
      redirect: 'manual',
      cf: { asn: 16509, asOrganization: 'Amazon.com, Inc.' },
      body: new URLSearchParams({ url: 'https://example.com/internal', name: 'owner-made' }).toString(),
      headers: {
        'User-Agent': BROWSER_UA,
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: ORIGIN,
        Cookie: `owner=${owner}`,
      },
    });
    assert.equal(res.status, 303);
    assert.deepEqual(await database.prepare('SELECT created_via, traffic FROM links WHERE code = ?').bind('owner-made').first(), {
      created_via: 'web',
      traffic: 'internal',
    });
    // Curl is still not a click. The browser click is, and it stays internal on a cloud IP.
    await worker.dispatchFetch(`${ORIGIN}/owner-made`, {
      method: 'GET',
      redirect: 'manual',
      headers: { 'User-Agent': 'curl/8.4.0', Cookie: `owner=${owner}` },
    });
    const visit = await worker.dispatchFetch(`${ORIGIN}/owner-made`, {
      method: 'GET',
      redirect: 'manual',
      cf: { asn: 16509, asOrganization: 'Amazon.com, Inc.' },
      headers: { 'User-Agent': BROWSER_UA, Cookie: `owner=${owner}` },
    });
    assert.equal(visit.status, 302);
    await waitFor(async () => {
      const row = await database.prepare('SELECT traffic FROM clicks WHERE code = ?').bind('owner-made').first();
      return row && row.traffic === 'internal';
    }, 'internal click');
    assert.equal(
      Number((await database.prepare('SELECT COUNT(*) AS n FROM clicks WHERE code = ?').bind('owner-made').first()).n),
      1
    );
  });
});

test('reports and Your links count people, and old unlabeled clicks still count', async () => {
  const { code, cookie } = await createLink({ name: 'people-only' });
  const token = setCookies(await request('/links', { cookie })).mcp.value;
  await click(code, { ip: '198.51.100.31' });
  await waitForClicks(code, 1);
  await click(code, { ip: '198.51.100.32', cf: { asn: 16509, asOrganization: 'Amazon.com, Inc.' } });
  await waitFor(
    async () => (await count('SELECT COUNT(*) AS n FROM clicks WHERE code = ?', code)) === 2,
    'datacenter click stored'
  );
  const now = Math.floor(Date.now() / 1000);
  await db.batch([
    db.prepare('INSERT INTO clicks (code, ts, visitor_hash) VALUES (?, ?, ?)').bind(code, now, 'old-a'),
    db.prepare('INSERT INTO clicks (code, ts, visitor_hash) VALUES (?, ?, ?)').bind(code, now, 'old-b'),
    db.prepare("INSERT INTO clicks (code, ts, visitor_hash, traffic) VALUES (?, ?, ?, 'bot')").bind(code, now, 'stored-bot'),
  ]);
  // The stored counter includes the data-center click. The page must not use it.
  assert.equal((await linkRow(code)).click_count, 2);

  const report = toolJson(await toolCall(token, 'link_report', { slug: code, days: 7 }));
  assert.equal(report.clicks, 3);
  assert.equal(report.daily.reduce((sum, day) => sum + day.clicks, 0), 3);
  assert.deepEqual(report.excluded, { bot: 1, datacenter: 1, internal: 0 });
  assert.equal(report.by_traffic, undefined);

  const all = toolJson(await toolCall(token, 'link_report', { slug: code, days: 7, include_all: true }));
  assert.equal(all.clicks, 3);
  assert.deepEqual(all.by_traffic, { human: 1, unknown: 2, bot: 1, datacenter: 1, internal: 0 });
  assert.deepEqual(all.excluded, report.excluded);

  const bad = await toolCall(token, 'clicks_summary', { include_all: 'yes' });
  assert.equal(bad.isError, true);

  const summary = toolJson(await toolCall(token, 'clicks_summary', { days: 7 }));
  assert.equal(summary.clicks, 3);
  assert.equal(summary.links.find((link) => link.slug === code).clicks, 3);
  assert.deepEqual(summary.excluded, { bot: 1, datacenter: 1, internal: 0 });
  const summaryAll = toolJson(await toolCall(token, 'clicks_summary', { days: 7, include_all: true }));
  assert.deepEqual(summaryAll.by_traffic, all.by_traffic);

  const listed = toolJson(await toolCall(token, 'list_links', {})).links.find((link) => link.slug === code);
  assert.equal(listed.clicks, 3);
  assert.equal(listed.unique_visitors, 3);

  const yours = await (await request('/links', { cookie })).text();
  assert.match(yours, new RegExp(`/${code}[\\s\\S]*?<span class="num">3</span>`));
  const detail = await (await request(`/links/${code}`, { cookie })).text();
  assert.match(detail, /Total(?:&nbsp;|\s)clicks<\/span><span class="num">3/);
  assert.match(detail, /Unique(?:&nbsp;|\s)clicks<\/span><span class="num">3/);
  assert.match(detail, /Today · 3</);
});

test('Analytics tags an internal browser and skips a data-center request', async () => {
  const humanHtml = await (await request('/')).text();
  assert.match(humanHtml, /gtag\('config', 'G-MEBVJJ00K8'\);/);
  assert.doesNotMatch(humanHtml, /traffic_type/);

  const made = await createLink({ name: 'ga-human' });
  const after = await (await request(`/?new=${made.code}`, { cookie: made.cookie })).text();
  assert.match(after, /gtag\('event', 'link_created'\)/);
  assert.doesNotMatch(after, /traffic_type/);

  const dcHtml = await (await request('/', { cf: { asn: 16509, asOrganization: 'Amazon.com, Inc.' } })).text();
  assert.match(dcHtml, /a very good alternative/);
  assert.doesNotMatch(dcHtml, /gtag\(|googletagmanager/);
  const dcMade = await createLink({ name: 'ga-datacenter', cf: { asn: 16509, asOrganization: 'Amazon.com, Inc.' } });
  const dcAfter = await (
    await request(`/?new=${dcMade.code}`, { cf: { asn: 16509, asOrganization: 'Amazon.com, Inc.' } })
  ).text();
  assert.doesNotMatch(dcAfter, /gtag\(|link_created/);

  const owner = randomOwnerId();
  await withWorker({ UNLIMITED_OWNERS: owner }, async (worker) => {
    const home = await worker.dispatchFetch(`${ORIGIN}/`, {
      redirect: 'manual',
      cf: { asn: 14061, asOrganization: 'DigitalOcean, LLC' },
      headers: { 'User-Agent': BROWSER_UA, Cookie: `owner=${owner}` },
    });
    const homeHtml = await home.text();
    assert.match(homeHtml, /gtag\('config', 'G-MEBVJJ00K8', \{ traffic_type: 'internal' \}\);/);
    assert.doesNotMatch(homeHtml, /link_created/);

    const res = await worker.dispatchFetch(`${ORIGIN}/create`, {
      method: 'POST',
      redirect: 'manual',
      cf: { asn: 14061, asOrganization: 'DigitalOcean, LLC' },
      body: new URLSearchParams({ url: 'https://example.com/ga-internal', name: 'ga-internal' }).toString(),
      headers: {
        'User-Agent': BROWSER_UA,
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: ORIGIN,
        Cookie: `owner=${owner}`,
      },
    });
    assert.equal(res.status, 303);
    const page = await worker.dispatchFetch(`${ORIGIN}/?new=ga-internal`, {
      redirect: 'manual',
      cf: { asn: 14061, asOrganization: 'DigitalOcean, LLC' },
      headers: { 'User-Agent': BROWSER_UA, Cookie: `owner=${owner}` },
    });
    const html = await page.text();
    assert.match(html, /gtag\('config', 'G-MEBVJJ00K8', \{ traffic_type: 'internal' \}\);/);
    assert.match(html, /gtag\('event', 'link_created'\)/);
  });
});

test('an unknown short link is a 404', async () => {
  assert.equal((await click('zzzzzz')).status, 404);
});

// ---------- your links, cookies, connector ----------

test('visiting Your links without a cookie writes nothing and sets no cookie', async () => {
  const tokensBefore = await count('SELECT COUNT(*) AS n FROM mcp_tokens');
  for (let i = 0; i < 3; i++) {
    const res = await request('/links');
    assert.equal(res.status, 200);
    assert.deepEqual(res.headers.getSetCookie(), []);
    assert.match(await res.text(), /Create a link first/);
  }
  assert.equal(await count('SELECT COUNT(*) AS n FROM mcp_tokens'), tokensBefore);

  // An owner whose only link was deleted has a cookie but no links: still no write.
  const { code, cookie } = await createLink();
  await post(`/links/${code}/delete`, {}, { cookie });
  assert.match(await (await request('/links', { cookie })).text(), /Create a link first/);
  assert.equal(await count('SELECT COUNT(*) AS n FROM mcp_tokens'), tokensBefore);
});

test('a returning owner gets the cookie renewed on every visit', async () => {
  const { cookie } = await createLink();
  for (const path of ['/', '/links']) {
    const owner = setCookies(await request(path, { cookie })).owner;
    assert.equal(`owner=${owner.value}`, cookie, path);
    assert.match(owner.line, /Max-Age=31536000/, path);
  }
});

test('an owner with a link gets one connector URL, reused on later visits', async () => {
  const { cookie } = await createLink();
  const ownerId = cookie.split('=')[1];
  const first = await request('/links', { cookie });
  const token = setCookies(first).mcp.value;
  assert.ok((await first.text()).includes(`${ORIGIN}/mcp/${token}`));
  const second = await request('/links', { cookie: `${cookie}; mcp=${token}` });
  assert.ok((await second.text()).includes(`${ORIGIN}/mcp/${token}`));
  assert.equal(await count('SELECT COUNT(*) AS n FROM mcp_tokens WHERE owner_id = ?', ownerId), 1);
});

test('the connector reports clicks, only for its own links, and reset replaces it', async () => {
  const mine = await createLink();
  const theirs = await createLink();
  await click(mine.code);
  await waitForClicks(mine.code, 1);
  const token = setCookies(await request('/links', { cookie: mine.cookie })).mcp.value;

  assert.equal((await rpc('a'.repeat(43), 'tools/list')).status, 401);
  assert.deepEqual(
    (await rpc(token, 'tools/list')).json.result.tools.map((t) => t.name),
    ['list_links', 'link_report', 'clicks_summary', 'create_link', 'get_qr_code', 'save_campaign', 'list_campaigns', 'get_campaign']
  );

  const list = JSON.parse((await rpc(token, 'tools/call', { name: 'list_links' })).json.result.content[0].text);
  assert.deepEqual(
    list.links.map((l) => [l.slug, l.clicks, l.unique_visitors]),
    [[mine.code, 1, 1]]
  );
  const report = (await rpc(token, 'tools/call', { name: 'link_report', arguments: { slug: mine.code, days: 7 } })).json.result;
  const data = JSON.parse(report.content[0].text);
  assert.equal(data.clicks, 1);
  assert.equal(data.daily.length, 7);
  const other = (await rpc(token, 'tools/call', { name: 'link_report', arguments: { slug: theirs.code } })).json.result;
  assert.equal(other.isError, true);

  const reset = await post('/mcp/reset', {}, { cookie: mine.cookie });
  assert.equal(reset.status, 303);
  const fresh = setCookies(reset).mcp.value;
  assert.notEqual(fresh, token);
  assert.equal((await rpc(token, 'tools/list')).status, 401);
  assert.equal((await rpc(fresh, 'tools/list')).status, 200);
  assert.equal((await post('/mcp/reset', {})).status, 401); // no cookie, nothing to reset
});

test('an agent can create links through the connector, with its own smaller limit', async () => {
  const ip = freshIp();
  const { code, cookie } = await createLink({ ip });
  const token = setCookies(await request('/links', { cookie })).mcp.value;

  const made = await toolCall(token, 'create_link', { url: 'example.com/from-agent', name: 'Agent Made' });
  assert.equal(made.isError, undefined);
  assert.deepEqual(JSON.parse(made.content[0].text), {
    slug: 'agent-made',
    short_url: `${ORIGIN}/agent-made`,
    destination: 'https://example.com/from-agent',
    qr_png_url: `${ORIGIN}/qr/agent-made.png`,
    qr_svg_url: `${ORIGIN}/qr/agent-made.svg`,
    scan_url: `${ORIGIN}/q/agent-made`,
  });
  assert.equal((await request('/agent-made')).headers.get('Location'), 'https://example.com/from-agent');
  const list = JSON.parse((await toolCall(token, 'list_links', {})).content[0].text);
  assert.deepEqual(list.links.map((l) => l.slug).sort(), ['agent-made', code].sort());
  assert.match(await (await request('/links', { cookie })).text(), /agent-made/);

  const again = JSON.parse((await toolCall(token, 'create_link', { url: 'https://example.com/2', name: 'agent-made' })).content[0].text);
  assert.match(again.slug, /^agent-made-[a-z2-9]{2}$/);
  assert.match(again.note, /already taken/);

  for (const args of [{}, { url: 'javascript:alert(1)' }, { url: 'https://linki.test/x' }, { url: 'https://example.com', name: 5 }]) {
    assert.equal((await toolCall(token, 'create_link', args)).isError, true, JSON.stringify(args));
  }

  // 10 an hour per connector: two are made, eight more fit, the next is refused.
  for (let i = 0; i < 8; i++) {
    assert.equal((await toolCall(token, 'create_link', { url: `https://example.com/n${i}` })).isError, undefined);
  }
  const refused = await toolCall(token, 'create_link', { url: 'https://example.com/too-many' });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /10 links an hour and 25 a day/);
  // The website limit is counted separately, per network address.
  await createLink({ cookie, ip });
});

const TRACK_QUESTION = "Want to track clicks from this link? Where are you sharing it and what's it for?";
const SAVE_OFFER = "Want me to save this setup as a campaign so next time it's one line?";
const CAMPAIGN_OFFER = 'You have a saved campaign, spring-sale. Use that?';

function toolJson(result) {
  assert.equal(result.isError, undefined, result.content && result.content[0] && result.content[0].text);
  return JSON.parse(result.content[0].text);
}

async function connector() {
  const made = await createLink();
  const token = setCookies(await request('/links', { cookie: made.cookie })).mcp.value;
  return { ...made, token, ownerId: made.cookie.slice('owner='.length) };
}

test('initialize tells every client to ask once, and elicitation uses the same words', async () => {
  const { token } = await connector();
  const plain = await rpc(token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} });
  assert.equal(plain.status, 200);
  assert.equal(plain.json.result.protocolVersion, '2025-06-18');
  assert.equal(plain.json.result.serverInfo.name, 'Linki');
  assert.equal(plain.json.result.serverInfo.title, 'Linki');
  assert.deepEqual(plain.json.result.capabilities, { tools: {} });
  const instructions = plain.json.result.instructions;
  assert.match(instructions, new RegExp(TRACK_QUESTION.replace(/[?]/g, '\\?')));
  assert.ok(instructions.includes(TRACK_QUESTION));
  assert.ok(instructions.includes(SAVE_OFFER));
  assert.ok(instructions.includes(CAMPAIGN_OFFER));
  assert.match(instructions, /If the user says no/);
  assert.match(instructions, /Ask nothing else/);
  assert.match(instructions, /a1h1 for angle 1 hook 1/);
  assert.match(instructions, /explicit argument overrides a saved campaign value, which overrides a tag already in the URL/);
  assert.match(instructions, /a\{angle\}h\{hook\}-\{lang\}/);
  assert.match(instructions, /short link's slug/);
  assert.match(instructions, /did not advertise elicitation/);
  assert.doesNotMatch(instructions, /elicitation\/create/);

  const elicited = await rpc(token, 'initialize', {
    protocolVersion: '2025-11-25',
    capabilities: { elicitation: {} },
    clientInfo: { name: 'test', version: '1' },
  });
  const elicitedText = elicited.json.result.instructions;
  assert.ok(elicitedText.includes(TRACK_QUESTION));
  assert.ok(elicitedText.includes(SAVE_OFFER));
  assert.match(elicitedText, /elicitation\/create/);
  assert.match(elicitedText, /One plain text answer/);
  assert.match(elicitedText, /works in every client/);
  assert.equal(elicited.json.result.protocolVersion, '2025-11-25');

  // Advertising elicitation does not change the tool. A plain call still creates.
  const made = toolJson(await toolCall(token, 'create_link', { url: 'https://example.com/ask-plain', name: 'ask-plain' }));
  assert.deepEqual(Object.keys(made), ['slug', 'short_url', 'destination', 'qr_png_url', 'qr_svg_url', 'scan_url']);
  assert.equal(made.destination, 'https://example.com/ask-plain');

  const tools = (await rpc(token, 'tools/list')).json.result.tools;
  const create = tools.find((tool) => tool.name === 'create_link');
  assert.equal(create.description.includes(TRACK_QUESTION), false);
  assert.equal(create.description.includes(SAVE_OFFER), false);
  assert.equal(create.description.includes(CAMPAIGN_OFFER), false);
  assert.ok(create.description.includes('10 links an hour and 25 a day'));
  assert.match(instructions, /Tell the user why in their language/);
  assert.match(instructions, /Do not retry with a different address for the same site/);
  assert.match(instructions, /pass that name as campaign/);
  assert.match(tools.find((tool) => tool.name === 'list_links').description, /Unique visitors are counted once per link per day/);
  assert.match(tools.find((tool) => tool.name === 'link_report').description, /days defaults to 30/);
  assert.match(tools.find((tool) => tool.name === 'clicks_summary').description, /days defaults to 7/);
  const removed = await rpc(token, 'tools/call', { name: 'delete_campaign', arguments: { name: 'spring-sale' } });
  assert.equal(removed.json.error.message, 'Unknown tool');
});

function collectDescriptions(node, found = []) {
  if (!node || typeof node !== 'object') return found;
  if (typeof node.description === 'string') found.push(node.description);
  for (const value of Object.values(node)) {
    if (value && typeof value === 'object') collectDescriptions(value, found);
  }
  return found;
}

test('public tool descriptions do not tell the model what to do', async () => {
  const { token } = await connector();
  const tools = (await rpc(token, 'tools/list')).json.result.tools;
  const phrases = ['ask the user', 'before you call', 'offer it', 'ask nothing else', 'use the real name', 'call it with'];
  assert.ok(tools.length > 0);
  for (const tool of tools) {
    const texts = collectDescriptions(tool);
    assert.ok(texts.length > 0, tool.name);
    for (const text of texts) {
      const lower = text.toLowerCase();
      for (const phrase of phrases) {
        assert.equal(lower.includes(phrase), false, `${tool.name} includes "${phrase}"`);
      }
    }
  }
  const listed = tools.find((tool) => tool.name === 'list_campaigns');
  assert.equal(listed.description.includes(CAMPAIGN_OFFER), false);
  const init = await rpc(token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} });
  assert.equal(init.json.result.serverInfo.version, '0.4.1');
  assert.equal(
    init.json.result.serverInfo.description,
    'Linki is a free link shortener with no sign-up: create short links and campaigns, read people-only click and unique counts for the browser that approved this connection, and fetch QR codes for public short links.'
  );
  assert.equal(tools.find((tool) => tool.name === 'get_qr_code').annotations.openWorldHint, true);
});

test('initialize lists connector icons at https URLs that resolve', async () => {
  const { token } = await connector();
  const icons = [
    { src: `${ORIGIN}/icon-512.png`, mimeType: 'image/png', sizes: ['512x512'] },
    { src: `${ORIGIN}/apple-touch-icon.png`, mimeType: 'image/png', sizes: ['180x180'] },
    { src: `${ORIGIN}/favicon.svg`, mimeType: 'image/svg+xml', sizes: ['any'] },
  ];
  const init = await rpc(token, 'initialize', { protocolVersion: '2025-11-25', capabilities: {} });
  assert.equal(init.status, 200);
  assert.equal(init.json.result.protocolVersion, '2025-11-25');
  assert.deepEqual(init.json.result.capabilities, { tools: {} });
  assert.deepEqual(init.json.result.serverInfo, {
    name: 'Linki',
    title: 'Linki',
    version: '0.4.1',
    description:
      'Linki is a free link shortener with no sign-up: create short links and campaigns, read people-only click and unique counts for the browser that approved this connection, and fetch QR codes for public short links.',
    websiteUrl: ORIGIN,
    icons,
  });
  for (const icon of icons) {
    assert.match(icon.src, /^https:\/\/linki\.test\//);
    const res = await request(new URL(icon.src).pathname);
    assert.equal(res.status, 200, icon.src);
    assert.equal(res.headers.get('Content-Type'), icon.mimeType, icon.src);
    if (icon.mimeType === 'image/png') {
      const [width, height] = icon.sizes[0].split('x').map(Number);
      assert.deepEqual(pngSize(await res.arrayBuffer()), { width, height }, icon.src);
    } else {
      assert.match(await res.text(), /^<svg/);
    }
  }

  const review = await reviewRequest(`/mcp-review/${REVIEW_KEY}`, {
    method: 'POST',
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {} },
    }),
    headers: { 'Content-Type': 'application/json' },
  });
  assert.equal(review.status, 200);
  const reviewInfo = (await review.json()).result.serverInfo;
  assert.deepEqual(reviewInfo, {
    name: 'Linki Review',
    title: 'Linki Review',
    version: '0.1.0',
    websiteUrl: ORIGIN,
    icons,
  });
});

test('UTM tags merge in order, stay encoded, and default utm_content to the slug', async () => {
  const { token } = await connector();
  const saved = toolJson(await toolCall(token, 'save_campaign', {
    name: 'Launch',
    utm_source: ' Facebook ',
    utm_medium: 'Social',
    utm_campaign: 'Launch',
    utm_content_pattern: 'A{Angle}H{Hook}-{Lang}',
    notes: '  Launch week  ',
  }));
  assert.equal(saved.saved, 'created');
  assert.equal(saved.utm_content_pattern, 'a{angle}h{hook}-{lang}');
  assert.equal(saved.utm_source, 'facebook');

  const destination = 'https://example.com/sale?ref=home&utm_source=newsletter&utm_medium=email&utm_campaign=old&utm_term=shoes#reviews';
  const made = toolJson(await toolCall(token, 'create_link', {
    url: destination,
    name: 'sale-utm',
    campaign: 'LAUNCH',
    utm_source: ' Threads ',
    utm_term: 'BOOTS',
  }));
  assert.equal(made.slug, 'sale-utm');
  assert.equal(made.campaign, 'launch');
  assert.equal(made.utm_content_pattern, 'a{angle}h{hook}-{lang}');
  assert.equal(
    made.destination,
    'https://example.com/sale?ref=home&utm_source=threads&utm_medium=social&utm_campaign=launch&utm_content=sale-utm&utm_term=boots#reviews'
  );
  assert.deepEqual(made.utm, {
    utm_source: 'threads',
    utm_medium: 'social',
    utm_campaign: 'launch',
    utm_content: 'sale-utm',
    utm_term: 'boots',
  });
  assert.equal(await goesTo('sale-utm'), made.destination);

  const encoded = toolJson(await toolCall(token, 'create_link', {
    url: 'https://example.com/a?ref=hello%20world#top',
    name: 'encoded-utm',
    utm_source: 'Spring Sale',
    utm_campaign: 'A+B',
  }));
  assert.equal(
    encoded.destination,
    'https://example.com/a?ref=hello%20world&utm_source=spring%20sale&utm_campaign=a%2Bb&utm_content=encoded-utm#top'
  );
  assert.equal(encoded.utm.utm_source, 'spring sale');
  assert.equal(encoded.utm.utm_campaign, 'a+b');
  assert.equal(encoded.utm.utm_content, 'encoded-utm');
  assert.equal(encoded.campaign, undefined);

  const dupes = toolJson(await toolCall(token, 'create_link', {
    url: 'https://example.com/d?UTM_Source=Newsletter&utm_source=old&y=2',
    name: 'dedupe-utm',
    utm_source: 'threads',
  }));
  assert.equal(
    dupes.destination,
    'https://example.com/d?y=2&utm_source=threads&utm_content=dedupe-utm'
  );

  const kept = toolJson(await toolCall(token, 'create_link', {
    url: 'https://example.com/k?utm_content=KeepMe&z=1',
    name: 'keep-content',
    utm_source: 'threads',
  }));
  assert.equal(kept.destination, 'https://example.com/k?utm_content=KeepMe&z=1&utm_source=threads');
  assert.equal(kept.utm.utm_content, 'KeepMe');

  const chosen = toolJson(await toolCall(token, 'create_link', {
    url: 'https://example.com/chosen?utm_content=old',
    name: 'chosen-content',
    utm_content: 'A1H1',
  }));
  assert.equal(chosen.destination, 'https://example.com/chosen?utm_content=a1h1');
  assert.equal(chosen.utm.utm_content, 'a1h1');

  await createLink({ url: 'https://example.com/taken-base', name: 'utm-taken' });
  const taken = toolJson(await toolCall(token, 'create_link', {
    url: 'https://example.com/taken',
    name: 'utm-taken',
    utm_medium: 'social',
  }));
  assert.match(taken.slug, /^utm-taken-[a-z2-9]{2}$/);
  assert.match(taken.note, /already taken/);
  assert.equal(taken.utm.utm_content, taken.slug);
  assert.equal(taken.destination, `https://example.com/taken?utm_medium=social&utm_content=${taken.slug}`);

  const random = toolJson(await toolCall(token, 'create_link', {
    url: 'https://example.com/random-utm',
    utm_term: 'shoes',
  }));
  assert.equal(random.utm.utm_content, random.slug);
  assert.equal(random.destination, `https://example.com/random-utm?utm_content=${random.slug}&utm_term=shoes`);

  const web = await createLink({ url: 'https://example.com/web-plain', name: 'web-plain-utm' });
  assert.equal(await storedDestination(web.code), 'https://example.com/web-plain');
});

test('saved campaigns are per connector, capped, validated, and never required for the old tools', async () => {
  const mine = await connector();
  const theirs = await connector();
  const pattern = 'a{angle}h{hook}-{lang}';
  const created = toolJson(await toolCall(mine.token, 'save_campaign', {
    name: 'spring-sale',
    utm_source: 'threads',
    utm_medium: 'social',
    utm_campaign: 'spring',
    utm_content_pattern: pattern,
    notes: 'Stories first',
  }));
  assert.equal(created.saved, 'created');
  assert.equal(created.utm_content_pattern, pattern);
  assert.equal(created.notes, 'Stories first');

  const kept = toolJson(await toolCall(mine.token, 'save_campaign', {
    name: 'SPRING-SALE',
    utm_source: 'newsletter',
    utm_medium: 'email',
    utm_campaign: 'spring',
  }));
  assert.equal(kept.saved, 'updated');
  assert.equal(kept.utm_source, 'newsletter');
  assert.equal(kept.utm_content_pattern, pattern);
  assert.equal(kept.notes, 'Stories first');
  assert.equal(kept.created, created.created);
  const row = await db.prepare('SELECT created_at, updated_at, utm_source FROM campaigns WHERE owner_id = ? AND name = ?')
    .bind(mine.ownerId, 'spring-sale')
    .first();
  assert.equal(row.utm_source, 'newsletter');
  assert.ok(row.updated_at >= row.created_at);

  const cleared = toolJson(await toolCall(mine.token, 'save_campaign', {
    name: 'spring-sale',
    utm_source: 'newsletter',
    utm_medium: 'email',
    utm_campaign: 'spring',
    utm_content_pattern: '',
    notes: '',
  }));
  assert.equal(cleared.utm_content_pattern, null);
  assert.equal(cleared.notes, null);
  // Put the pattern back for the create_link check below.
  await toolCall(mine.token, 'save_campaign', {
    name: 'spring-sale',
    utm_source: 'threads',
    utm_medium: 'social',
    utm_campaign: 'spring',
    utm_content_pattern: pattern,
    notes: 'Stories first',
  });

  toolJson(await toolCall(mine.token, 'save_campaign', {
    name: 'other',
    utm_source: 'x',
    utm_medium: 'y',
    utm_campaign: 'z',
  }));
  await db.prepare('UPDATE campaigns SET updated_at = 1 WHERE owner_id = ?').bind(mine.ownerId).run();
  await toolCall(mine.token, 'save_campaign', {
    name: 'other',
    utm_source: 'x',
    utm_medium: 'y',
    utm_campaign: 'z',
    utm_content_pattern: pattern,
  });
  const listed = toolJson(await toolCall(mine.token, 'list_campaigns', {}));
  assert.deepEqual(listed.campaigns.map((campaign) => campaign.name), ['other', 'spring-sale']);
  assert.equal(listed.campaigns[0].utm_content_pattern, pattern);

  const got = toolJson(await toolCall(mine.token, 'get_campaign', { name: 'Spring-Sale' }));
  assert.equal(got.utm_source, 'threads');
  assert.equal(got.utm_content_pattern, pattern);
  assert.equal(got.notes, 'Stories first');

  const foreign = await toolCall(theirs.token, 'get_campaign', { name: 'spring-sale' });
  assert.equal(foreign.isError, true);
  assert.match(foreign.content[0].text, /No campaign named "spring-sale"/);
  const theirList = toolJson(await toolCall(theirs.token, 'list_campaigns', {}));
  assert.deepEqual(theirList.campaigns, []);
  toolJson(await toolCall(theirs.token, 'save_campaign', {
    name: 'spring-sale',
    utm_source: 'ads',
    utm_medium: 'paid',
    utm_campaign: 'theirs',
  }));
  const mineStill = toolJson(await toolCall(mine.token, 'get_campaign', { name: 'spring-sale' }));
  assert.equal(mineStill.utm_source, 'threads');
  const theirsSeen = toolJson(await toolCall(theirs.token, 'get_campaign', { name: 'spring-sale' }));
  assert.equal(theirsSeen.utm_source, 'ads');

  const used = toolJson(await toolCall(mine.token, 'create_link', {
    url: 'https://example.com/from-campaign',
    name: 'from-campaign',
    campaign: 'spring-sale',
  }));
  assert.equal(used.campaign, 'spring-sale');
  assert.equal(used.utm_content_pattern, pattern);
  assert.equal(
    used.destination,
    'https://example.com/from-campaign?utm_source=threads&utm_medium=social&utm_campaign=spring&utm_content=from-campaign'
  );
  const linksBefore = await count('SELECT COUNT(*) AS n FROM links WHERE owner_id = ?', theirs.ownerId);
  const missed = await toolCall(theirs.token, 'create_link', {
    url: 'https://example.com/missing-campaign',
    name: 'missing-campaign',
    campaign: 'does-not-exist',
  });
  assert.equal(missed.isError, true);
  assert.match(missed.content[0].text, /No campaign named "does-not-exist"/);
  assert.equal(await count('SELECT COUNT(*) AS n FROM links WHERE owner_id = ?', theirs.ownerId), linksBefore);
  assert.equal(await count('SELECT COUNT(*) AS n FROM links WHERE code = ?', 'missing-campaign'), 0);

  const bad = [
    [{ name: 'spring sale', utm_source: 'a', utm_medium: 'b', utm_campaign: 'c' }, /letters, numbers and hyphens/],
    [{ name: 'ok', utm_medium: 'b', utm_campaign: 'c' }, /utm_source is required/],
    [{ name: 'ok', utm_source: 'A B!', utm_medium: 'b', utm_campaign: 'c' }, /utm_source can use letters/],
    [{ name: 'ok', utm_source: 'a', utm_medium: 'b', utm_campaign: 'c', utm_content_pattern: 'a{Bad Name}' }, /utm_content_pattern can use/],
    [{ name: 'ok', utm_source: 'a', utm_medium: 'b', utm_campaign: 'c', notes: 'x'.repeat(401) }, /notes is too long/],
    [{ name: 'ok', utm_source: 'a', utm_medium: 'b', utm_campaign: 'c', notes: 'bad\u0000note' }, /control characters/],
    [{ name: 'x'.repeat(41), utm_source: 'a', utm_medium: 'b', utm_campaign: 'c' }, /40 characters at most/],
    [{ name: 5, utm_source: 'a', utm_medium: 'b', utm_campaign: 'c' }, /name must be text/],
  ];
  for (const [args, message] of bad) {
    const result = await toolCall(mine.token, 'save_campaign', args);
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.match(result.content[0].text, message, JSON.stringify(args));
  }
  const longValue = 'a'.repeat(101);
  const longUtm = await toolCall(mine.token, 'create_link', {
    url: 'https://example.com/long-utm',
    utm_source: longValue,
  });
  assert.equal(longUtm.isError, true);
  assert.match(longUtm.content[0].text, /utm_source is too long/);
  const emptyUtm = await toolCall(mine.token, 'create_link', { url: 'https://example.com/empty-utm', utm_medium: '   ' });
  assert.equal(emptyUtm.isError, true);
  assert.match(emptyUtm.content[0].text, /utm_medium is empty/);
  const typed = await toolCall(mine.token, 'create_link', { url: 'https://example.com/typed', campaign: 5 });
  assert.equal(typed.isError, true);
  assert.match(typed.content[0].text, /campaign must be text/);
  assert.equal(await count('SELECT COUNT(*) AS n FROM links WHERE code = ?', 'long-utm'), 0);

  const tooLong = 'https://example.com/' + 'a'.repeat(2010);
  const overflow = await toolCall(mine.token, 'create_link', { url: tooLong, name: 'overflow-utm', utm_source: 'threads' });
  assert.equal(overflow.isError, true);
  assert.match(overflow.content[0].text, /too long once the tracking tags are added/);
  assert.equal(await count("SELECT COUNT(*) AS n FROM links WHERE code = 'overflow-utm' OR code LIKE 'overflow-utm-%'"), 0);

  const now = Math.floor(Date.now() / 1000);
  const seeded = [];
  for (let i = 0; i < 48; i++) {
    seeded.push(
      db.prepare(
        `INSERT INTO campaigns
           (owner_id, name, utm_source, utm_medium, utm_campaign, utm_content_pattern, notes, created_at, updated_at)
         VALUES (?, ?, 'src', 'med', 'camp', NULL, NULL, ?, ?)`
      ).bind(mine.ownerId, `cap-${i}`, now, now)
    );
  }
  await db.batch(seeded);
  assert.equal(await count('SELECT COUNT(*) AS n FROM campaigns WHERE owner_id = ?', mine.ownerId), 50);
  const capped = await toolCall(mine.token, 'save_campaign', {
    name: 'one-more',
    utm_source: 'a',
    utm_medium: 'b',
    utm_campaign: 'c',
  });
  assert.equal(capped.isError, true);
  assert.match(capped.content[0].text, /already has 50/);
  const updatedAtCap = toolJson(await toolCall(mine.token, 'save_campaign', {
    name: 'cap-0',
    utm_source: 'updated',
    utm_medium: 'med',
    utm_campaign: 'camp',
  }));
  assert.equal(updatedAtCap.saved, 'updated');
  assert.equal(updatedAtCap.utm_source, 'updated');
  assert.equal(await count('SELECT COUNT(*) AS n FROM campaigns WHERE owner_id = ?', mine.ownerId), 50);
  const theirCap = toolJson(await toolCall(theirs.token, 'save_campaign', {
    name: 'one-more',
    utm_source: 'a',
    utm_medium: 'b',
    utm_campaign: 'c',
  }));
  assert.equal(theirCap.saved, 'created');

  // The original tools return the same shape when campaigns exist and no tags are asked for.
  const plain = toolJson(await toolCall(mine.token, 'create_link', { url: 'https://example.com/still-plain', name: 'still-plain' }));
  assert.deepEqual(plain, {
    slug: 'still-plain',
    short_url: `${ORIGIN}/still-plain`,
    destination: 'https://example.com/still-plain',
    qr_png_url: `${ORIGIN}/qr/still-plain.png`,
    qr_svg_url: `${ORIGIN}/qr/still-plain.svg`,
    scan_url: `${ORIGIN}/q/still-plain`,
  });
  await click('still-plain', { ip: '198.51.100.40' });
  await waitForClicks('still-plain', 1);
  const list = toolJson(await toolCall(mine.token, 'list_links', {}));
  const rowLink = list.links.find((link) => link.slug === 'still-plain');
  assert.deepEqual(Object.keys(rowLink), ['slug', 'short_url', 'destination', 'label', 'created', 'clicks', 'qr_scans', 'unique_visitors']);
  assert.equal(rowLink.clicks, 1);
  assert.equal(rowLink.unique_visitors, 1);
  assert.equal(list.links.some((link) => link.slug === 'from-campaign'), true);
  const report = toolJson(await toolCall(mine.token, 'link_report', { slug: 'still-plain', days: 7 }));
  assert.equal(report.clicks, 1);
  assert.equal(report.daily.length, 7);
  assert.deepEqual(Object.keys(report), [
    'slug', 'short_url', 'destination', 'label', 'days', 'from', 'to', 'clicks', 'qr_scans', 'unique_visitors', 'daily', 'excluded', 'note',
  ]);
  assert.deepEqual(report.excluded, { bot: 0, datacenter: 0, internal: 0 });
  const summary = toolJson(await toolCall(mine.token, 'clicks_summary', { days: 7 }));
  assert.ok(summary.clicks >= 1);
  assert.deepEqual(Object.keys(summary.links[0]), ['slug', 'short_url', 'destination', 'label', 'clicks', 'qr_scans', 'unique_visitors']);
  const hidden = toolJson(await toolCall(theirs.token, 'list_links', {}));
  assert.equal(hidden.links.some((link) => link.slug === 'still-plain'), false);
  const yours = await (await request('/links', { cookie: `${mine.cookie}; mcp=${mine.token}` })).text();
  assert.match(yours, /ask before it adds tracking/);
  assert.match(yours, /reuse a saved campaign/);
});

test('the campaigns migration matches schema.sql and can run twice', async () => {
  const migration = readFileSync(`${ROOT}migrations/0005_campaigns.sql`, 'utf8');
  const schema = readFileSync(`${ROOT}schema.sql`, 'utf8');
  const create = migration.slice(migration.indexOf('CREATE TABLE IF NOT EXISTS campaigns')).trim();
  assert.ok(create.startsWith('CREATE TABLE IF NOT EXISTS campaigns'));
  assert.ok(create.includes('CREATE INDEX IF NOT EXISTS idx_campaigns_owner'));
  assert.ok(schema.includes(create));
  assert.doesNotMatch(migration, /\b(DROP|ALTER)\b/i);
  assert.doesNotMatch(schema, /\b(DROP|ALTER)\b/i);
  const statements = (sql) => sql.replace(/^--.*$/gm, '').split(';').map((part) => part.trim()).filter(Boolean);
  for (const statement of statements(migration)) {
    await db.prepare(statement).run();
    await db.prepare(statement).run();
  }
  for (const statement of statements(schema)) {
    await db.prepare(statement).run();
  }
});

test('the traffic migration only adds nullable columns', async () => {
  const migration = readFileSync(`${ROOT}migrations/0006_traffic.sql`, 'utf8');
  const schema = readFileSync(`${ROOT}schema.sql`, 'utf8');
  assert.match(migration, /ALTER TABLE links ADD COLUMN created_via TEXT;/);
  assert.match(migration, /ALTER TABLE links ADD COLUMN traffic TEXT;/);
  assert.match(migration, /ALTER TABLE clicks ADD COLUMN traffic TEXT;/);
  assert.doesNotMatch(migration, /\b(DROP|UPDATE|DELETE|CREATE)\b/i);
  assert.match(schema, /created_via\s+TEXT/);
  assert.match(schema, /traffic\s+TEXT/);
  assert.doesNotMatch(schema, /\bALTER\b/);
  const row = await db.prepare('SELECT created_via, traffic FROM links LIMIT 1').first();
  assert.ok(row === null || Object.prototype.hasOwnProperty.call(row, 'traffic'));
});

test('an owner in UNLIMITED_OWNERS can pass the hour and day limits, and spaces in the list are ignored', async () => {
  const listed = randomOwnerId();
  const other = randomOwnerId();
  // Spaces, a tab, and an empty entry. The id matches only after trimming.
  const secret = ` \t${listed} \t, , ${other} , `;
  await withWorker({ UNLIMITED_OWNERS: secret }, async (worker, database) => {
    const home = await worker.dispatchFetch(`${ORIGIN}/`, {
      redirect: 'manual',
      headers: { 'User-Agent': BROWSER_UA },
    });
    const homeHtml = await home.text();
    assertNoSecret(homeHtml, [listed, other, secret]);

    const ip = freshIp();
    const creator = sha(`test-secret|creator|${ip}`).slice(0, 32);
    // 20 in the last hour and 50 in the last day: the next create would be refused.
    await seedCreations(database, { prefix: 'ulwebh', ownerId: listed, creator, count: 20, ageSeconds: 30 });
    await seedCreations(database, { prefix: 'ulwebd', ownerId: listed, creator, count: 30, ageSeconds: 2 * 3600 });
    for (const name of ['launch-one', 'launch-two']) {
      const res = await workerPost(
        worker,
        { url: 'https://example.com/launch', name },
        { cookie: `owner=${listed}`, ip }
      );
      assert.equal(res.status, 303, name);
      assert.equal(res.headers.get('Location'), `/?new=${name}`);
      const page = await worker.dispatchFetch(`${ORIGIN}/?new=${name}`, {
        redirect: 'manual',
        headers: { 'User-Agent': BROWSER_UA, Cookie: `owner=${listed}` },
      });
      const html = await page.text();
      assert.match(html, new RegExp(name));
      assertNoSecret(html, [other, secret]);
    }

    const bad = await workerPost(
      worker,
      { url: 'javascript:alert(1)', name: 'nope' },
      { cookie: `owner=${listed}`, ip }
    );
    assert.equal(bad.status, 400);
    const badHtml = await bad.text();
    assert.match(badHtml, /Only http, https, and app links/);
    assertNoSecret(badHtml, [other, secret]);
    assert.equal(
      (await database.prepare('SELECT COUNT(*) AS n FROM links WHERE destination = ?').bind('https://example.com/launch').first()).n,
      2
    );

    const token = 'listed-owner-connector-token';
    // Opening the result page issued a connector. Swap it for a token this test knows.
    await database.prepare('DELETE FROM mcp_tokens WHERE owner_id = ?').bind(listed).run();
    await database
      .prepare('INSERT INTO mcp_tokens (token_hash, owner_id, created_at) VALUES (?, ?, ?)')
      .bind(sha(token), listed, Math.floor(Date.now() / 1000))
      .run();
    const mcpCreator = sha(`test-secret|mcp|${listed}`).slice(0, 32);
    await seedCreations(database, { prefix: 'ulmcph', ownerId: listed, creator: mcpCreator, count: 10, ageSeconds: 30 });
    await seedCreations(database, { prefix: 'ulmcpd', ownerId: listed, creator: mcpCreator, count: 15, ageSeconds: 2 * 3600 });
    const tools = await workerRpc(worker, token, 'tools/list');
    const toolsText = JSON.stringify(tools.json);
    assert.match(toolsText, /10 links an hour and 25 a day/);
    assertNoSecret(toolsText, [listed, other, secret]);
    for (const name of ['agent-one', 'agent-two']) {
      const made = await workerRpc(worker, token, 'tools/call', {
        name: 'create_link',
        arguments: { url: 'https://example.com/agent-launch', name },
      });
      assert.equal(made.json.result.isError, undefined, name);
      assert.equal(JSON.parse(made.json.result.content[0].text).slug, name);
      assertNoSecret(made.json.result.content[0].text, [listed, other, secret]);
    }
    const refused = await workerRpc(worker, token, 'tools/call', {
      name: 'create_link',
      arguments: { url: 'javascript:alert(1)' },
    });
    assert.equal(refused.json.result.isError, true);
    assert.match(refused.json.result.content[0].text, /Only http, https, and app links/);
    assertNoSecret(refused.json.result.content[0].text, [listed, other, secret]);
  });
});

test('an owner who is not in UNLIMITED_OWNERS is still limited', async () => {
  const listed = randomOwnerId();
  const other = randomOwnerId();
  const secret = ` ${listed} , , ${other} `;
  await withWorker({ UNLIMITED_OWNERS: secret }, async (worker, database) => {
    await assertStillLimited(worker, database, randomOwnerId(), [listed, other, secret]);
  });
});

test('an unset or empty UNLIMITED_OWNERS keeps the usual limits', async () => {
  // The suite Worker has no UNLIMITED_OWNERS binding.
  await assertStillLimited(mf, db, randomOwnerId());
  for (const value of ['', '   ,  ']) {
    await withWorker({ UNLIMITED_OWNERS: value }, async (worker, database) => {
      await assertStillLimited(worker, database, randomOwnerId());
    });
  }
});

// ---------- link detail, time zone, delete ----------

test('the detail page is only visible to the link owner', async () => {
  const { code, cookie } = await createLink({ name: 'Launch post' });
  const other = await createLink();
  await click(code);
  await waitForClicks(code, 1);
  const html = await (await request(`/links/${code}`, { cookie })).text();
  assert.match(html, /<h1>launch-post<\/h1>/);
  assert.match(html, /Unique(?:&nbsp;|\s)clicks<\/span><span class="num">1</);
  assert.match(html, /Days are in UTC\./);
  assert.equal((await request(`/links/${code}`, { cookie: other.cookie })).status, 404);
  assert.equal((await request(`/links/${code}`)).status, 404);
});

test('the chart counts days in the browser time zone when it is known', async (t) => {
  const now = Math.floor(Date.now() / 1000);
  const minuteOfDay = Math.floor((now % 86400) / 60);
  if (minuteOfDay >= 1438) return t.skip('too close to UTC midnight');
  // A click 30 minutes before the last UTC midnight is "yesterday" in UTC. Pick a
  // time zone whose next midnight is still ahead, so there it is "today".
  const localMidnight = Math.min(minuteOfDay + 60, 1439); // minutes after UTC midnight
  const tz = localMidnight <= 720 ? -localMidnight : 1440 - localMidnight;
  const { code, cookie } = await createLink();
  await db
    .prepare('INSERT INTO clicks (code, ts, visitor_hash) VALUES (?, ?, ?)')
    .bind(code, now - (now % 86400) - 1800, 'tz-test')
    .run();

  const utc = await (await request(`/links/${code}`, { cookie })).text();
  assert.match(utc, /Today · 0</);
  const local = await (await request(`/links/${code}`, { cookie: `${cookie}; tz=${tz}` })).text();
  assert.match(local, /Today · 1</);
  assert.match(local, /Days follow your time zone \(UTC[+-]\d/);
  const ignored = await (await request(`/links/${code}`, { cookie: `${cookie}; tz=99999` })).text();
  assert.match(ignored, /Days are in UTC\./);
});

test('a list delete is POST-only, and a JSON delete removes the link and its clicks', async () => {
  const { code, cookie } = await createLink();
  await click(code);
  await waitForClicks(code, 1);
  const home = await (await request('/', { cookie })).text();
  assert.match(home, new RegExp(`method="post" action="/links/${code}/delete"`));
  assert.doesNotMatch(home, new RegExp(`href="/links/${code}/delete"`));

  assert.equal((await request(`/links/${code}/delete`, { cookie })).status, 404);
  assert.equal(await count('SELECT COUNT(*) AS n FROM links WHERE code = ?', code), 1);

  const other = await createLink();
  const denied = await post(`/links/${code}/delete`, {}, {
    cookie: other.cookie,
    headers: { Accept: 'application/json' },
  });
  assert.equal(denied.status, 404);
  assert.equal((await denied.json()).error, 'This link is not in your list.');

  const blocked = await post(`/links/${code}/delete`, {}, {
    cookie,
    headers: { Accept: 'application/json', Origin: 'https://evil.example' },
  });
  assert.equal(blocked.status, 403);
  assert.equal(await count('SELECT COUNT(*) AS n FROM clicks WHERE code = ?', code), 1);

  const ok = await post(`/links/${code}/delete`, {}, {
    cookie,
    headers: { Accept: 'application/json' },
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true });
  assert.equal((await click(code)).status, 404);
  const missing = await (await click(code)).text();
  assert.match(missing, /Link not found/);
  assert.match(missing, /<link rel="icon" href="\/favicon\.svg"/);
  assert.equal(await count('SELECT COUNT(*) AS n FROM links WHERE code = ?', code), 0);
  assert.equal(await count('SELECT COUNT(*) AS n FROM clicks WHERE code = ?', code), 0);
  assert.equal(await count('SELECT COUNT(*) AS n FROM links WHERE code = ?', other.code), 1);
});

test('only the owner can delete a link, and deleting removes its clicks', async () => {
  const { code, cookie } = await createLink();
  const other = await createLink();
  await click(code);
  await waitForClicks(code, 1);

  assert.equal((await post(`/links/${code}/delete`, {}, { cookie: other.cookie })).status, 404);
  assert.equal((await post(`/links/${code}/delete`, {})).status, 404);
  const blocked = await post(`/links/${code}/delete`, {}, { cookie, headers: { Origin: 'https://evil.example' } });
  assert.equal(blocked.status, 403);
  assert.equal((await click(code, { method: 'HEAD' })).status, 302);

  const res = await post(`/links/${code}/delete`, {}, { cookie });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('Location'), '/links?deleted=1');
  assert.match(await (await request('/links?deleted=1', { cookie })).text(), /Link deleted/);
  assert.equal((await click(code)).status, 404);
  assert.equal(await count('SELECT COUNT(*) AS n FROM links WHERE code = ?', code), 0);
  assert.equal(await count('SELECT COUNT(*) AS n FROM clicks WHERE code = ?', code), 0);
  assert.equal(await count('SELECT COUNT(*) AS n FROM links WHERE code = ?', other.code), 1);
});

// ---------- cleanup job ----------

test('the daily job removes click rows older than the retention window and keeps totals', async () => {
  const { code } = await createLink();
  const now = Math.floor(Date.now() / 1000);
  await db.batch([
    db.prepare('INSERT INTO clicks (code, ts, visitor_hash) VALUES (?, ?, ?)').bind(code, now - 500 * 86400, 'old'),
    db.prepare('INSERT INTO clicks (code, ts, visitor_hash) VALUES (?, ?, ?)').bind(code, now - 300 * 86400, 'recent'),
    db.prepare('UPDATE links SET click_count = 2, unique_count = 2 WHERE code = ?').bind(code),
  ]);
  const worker = await mf.getWorker();
  await worker.scheduled({ cron: '17 3 * * *' });
  await waitFor(
    async () => (await count('SELECT COUNT(*) AS n FROM clicks WHERE visitor_hash = ?', 'old')) === 0,
    'old click pruned'
  );
  assert.equal(await count('SELECT COUNT(*) AS n FROM clicks WHERE visitor_hash = ?', 'recent'), 1);
  assert.deepEqual(await linkRow(code), { click_count: 2, unique_count: 2 });
});

// ---------- staging review mode ----------

test('without REVIEW_KEY every review route is the normal 404 and no comment UI is injected', async () => {
  assert.equal(await count("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'review_comments'"), 1);
  const paths = ['/review/comments', '/review/link', '/review/agent/test-review-key', '/mcp-review/test-review-key'];
  for (const path of paths) {
    const res = await request(path);
    assert.equal(res.status, 404, path);
    const html = await res.text();
    assert.match(html, /Page not found/, path);
    assert.doesNotMatch(html, /review-fab|data-review/, path);
  }
  for (const [path, headers] of [
    ['/review/comments', { 'Content-Type': 'application/json', Origin: ORIGIN }],
    ['/review/comments', { 'Content-Type': 'application/json', Origin: 'https://evil.example' }],
    ['/mcp-review/test-review-key', { 'Content-Type': 'application/json', Origin: 'https://evil.example' }],
    ['/review/agent/test-review-key/comments/1', { 'Content-Type': 'application/json', Origin: 'https://evil.example' }],
  ]) {
    const res = await request(path, { method: 'POST', body: '{}', headers });
    assert.equal(res.status, 404, path);
    assert.match(await res.text(), /Page not found/);
  }
  const hinted = await request('/?review=test-review-key');
  assert.equal(hinted.status, 200);
  assert.equal(setCookies(hinted).review, undefined);
  const hintedHtml = await hinted.text();
  assert.doesNotMatch(hintedHtml, /review-fab|data-review/);
  assert.match(hintedHtml, /a very good alternative to <span class="hl">bitly<\/span>/);
  const withCookie = await (await request('/', { cookie: `review=${REVIEW_HASH}` })).text();
  assert.doesNotMatch(withCookie, /review-fab|data-review/);
  assert.match(withCookie, /method="post" action="\/create"/);
});

test('a correct review key sets a hashed cookie and a wrong key sets nothing', async () => {
  const ok = await reviewRequest(`/?new=abcd&review=${REVIEW_KEY}`);
  assert.equal(ok.status, 302);
  assert.equal(ok.headers.get('Location'), '/?new=abcd');
  assert.equal(ok.headers.get('Cache-Control'), 'no-store');
  const cookie = setCookies(ok).review;
  assert.equal(cookie.value, REVIEW_HASH);
  assert.match(cookie.line, /HttpOnly/);
  assert.match(cookie.line, /Secure/);
  assert.match(cookie.line, /SameSite=Lax/);
  assert.equal(setCookies(ok).owner, undefined);

  const bad = await reviewRequest('/links?review=not-the-key');
  assert.equal(bad.status, 200);
  assert.equal(bad.headers.get('Location'), null);
  assert.equal(setCookies(bad).review, undefined);
  const html = await bad.text();
  assert.doesNotMatch(html, /review-fab/);

  const home = await reviewRequest('/', { cookie: `review=${REVIEW_HASH}` });
  const page = await home.text();
  assert.match(page, /<body class="review-on">/);
  assert.match(page, /review-fab/);
  assert.match(page, /crosshair/);
  assert.match(page, /Copy agent link/);
  assert.doesNotMatch(page, new RegExp(REVIEW_KEY));
  const csp = home.headers.get('Content-Security-Policy');
  const nonce = csp.match(/'nonce-([A-Za-z0-9_-]+)'/)[1];
  const scripts = [...page.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/g)].map((match) => match[1]);
  const review = scripts.find((src) => src.includes('review-fab'));
  assert.ok(review);
  assert.match(page, new RegExp(`<script nonce="${nonce}">[\\s\\S]*review-fab`));
  assert.doesNotMatch(review, /gtag|\/create/);
  assert.match(page, /<h1>a very good alternative to <span class="hl">bitly<\/span><\/h1>/);
  assert.match(page, /class="create"/);
  assert.match(page, /id="name" name="name"/);
  const made = await reviewRequest('/create', {
    method: 'POST',
    body: new URLSearchParams({ url: 'https://example.com/row', name: 'pinned-row' }).toString(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: ORIGIN },
  });
  assert.equal(made.status, 303);
  const yours = await (
    await reviewRequest('/links', { cookie: `review=${REVIEW_HASH}; owner=${setCookies(made).owner.value}` })
  ).text();
  assert.match(yours, /<h1>Your links<\/h1>/);
  assert.match(yours, /Use Linki from your AI agent/);
  assert.match(yours, /class="secondary del"/);
  assert.match(yours, /review-fab/);
});

test('a custom name cannot shadow /review or /mcp-review', async () => {
  for (const name of ['review', 'mcp-review']) {
    const made = await createLink({ name, url: `https://example.com/${name}` });
    assert.match(made.code, new RegExp(`^${name}-[a-z2-9]{2}$`));
    const page = await request(`/${name}`);
    assert.equal(page.status, 404);
    assert.equal(page.headers.get('Location'), null);
    assert.match(await page.text(), /Page not found/);
    assert.equal((await request(`/${made.code}`)).headers.get('Location'), `https://example.com/${name}`);
  }
  const renamed = await createLink({ name: 'keep-me' });
  const blocked = await post(`/links/${renamed.code}/rename`, { name: 'review' }, { cookie: renamed.cookie });
  assert.equal(blocked.status, 409);
  assert.equal((await request('/keep-me')).status, 302);
  assert.equal((await request('/review')).status, 404);

  assert.equal((await reviewRequest('/review/comments')).status, 401);
  const mcp = await reviewRequest('/mcp-review/not-the-key', {
    method: 'POST',
    body: '{}',
    headers: { 'Content-Type': 'application/json' },
  });
  assert.equal(mcp.status, 401);
});

test('review comments can be created, listed, replied to, and resolved only with the cookie', async () => {
  const cookie = await reviewCookie();
  const linksBefore = await reviewCount('SELECT COUNT(*) AS n FROM links');
  const denied = await reviewPost('/review/comments', SAMPLE_COMMENT);
  assert.equal(denied.status, 401);
  const tampered = await reviewPost('/review/comments', SAMPLE_COMMENT, `review=${'a'.repeat(64)}`);
  assert.equal(tampered.status, 401);

  const blocked = await reviewPost('/review/comments', SAMPLE_COMMENT, cookie, { Origin: 'https://evil.example' });
  assert.equal(blocked.status, 403);
  assert.equal(await reviewCount('SELECT COUNT(*) AS n FROM review_comments'), 0);

  const created = await reviewPost('/review/comments', SAMPLE_COMMENT, cookie);
  assert.equal(created.status, 201);
  assert.equal(created.headers.get('Cache-Control'), 'no-store');
  const comment = await created.json();
  assert.equal(comment.path, '/');
  assert.equal(comment.status, 'open');
  assert.deepEqual(comment.mentions, ['Claude']);
  assert.equal(comment.author, 'Kiet');
  assert.equal(comment.viewport_w, 1280);
  assert.equal(await reviewCount('SELECT COUNT(*) AS n FROM links'), linksBefore);

  const onLinks = await reviewPost('/review/comments', {
    ...SAMPLE_COMMENT,
    path: '/links',
    selector: 'button.del',
    element_desc: 'button "Delete" in row 2 of Your links',
    body: 'Move Delete away from Copy. Email kiet@example.com stays plain.',
    author: '',
  }, cookie);
  assert.equal(onLinks.status, 201);
  const second = await onLinks.json();
  assert.equal(second.author, 'Kiet');
  assert.deepEqual(second.mentions, []);
  assert.ok(second.id > comment.id);

  const tooLong = await reviewPost('/review/comments', { ...SAMPLE_COMMENT, body: 'x'.repeat(4001) }, cookie);
  assert.equal(tooLong.status, 400);

  const listed = await reviewRequest('/review/comments?path=/', { cookie });
  const pageComments = await listed.json();
  assert.deepEqual(pageComments.comments.map((row) => row.id), [comment.id]);
  const encoded = await reviewRequest('/review/comments?path=%2Flinks', { cookie });
  assert.deepEqual((await encoded.json()).comments.map((row) => row.id), [second.id]);

  const reply = await reviewPost(`/review/comments/${comment.id}/reply`, { body: 'I will look.', author: 'Kiet' }, cookie);
  assert.equal(reply.status, 201);
  const got = await reviewRequest(`/review/comments?path=${encodeURIComponent('/')}`, { cookie });
  const withReply = (await got.json()).comments[0];
  assert.equal(withReply.replies.length, 1);
  assert.equal(withReply.replies[0].body, 'I will look.');
  const updatedAt = withReply.updated_at;

  const readOnly = await reviewRequest(`/review/comments/${comment.id}`, { cookie });
  assert.equal(readOnly.status, 405);
  assert.equal((await reviewRequest(`/review/comments?path=/`, { cookie }).then((res) => res.json())).comments[0].updated_at, updatedAt);

  const resolved = await reviewPost(`/review/comments/${comment.id}`, { status: 'fixed', pr_url: 'https://example.com/should-be-ignored' }, cookie);
  assert.equal(resolved.status, 200);
  const fixed = await resolved.json();
  assert.equal(fixed.status, 'fixed');
  assert.equal(fixed.pr_url, null);

  const missing = await reviewPost('/review/comments/999999/reply', { body: 'nope', author: 'Kiet' }, cookie);
  assert.equal(missing.status, 404);
});

test('the agent link is markdown and JSON, and a wrong key is rejected', async () => {
  const wrong = await reviewRequest('/review/agent/not-the-key');
  assert.equal(wrong.status, 401);
  assert.equal(wrong.headers.get('Cache-Control'), 'no-store');
  assert.match(await wrong.text(), /Unauthorized/);

  const res = await reviewRequest(`/review/agent/${REVIEW_KEY}?status=open&mention=Claude`);
  assert.equal(res.headers.get('Content-Type'), 'text/markdown; charset=utf-8');
  const browser = await reviewRequest(`/review/agent/${REVIEW_KEY}`, { headers: { 'Sec-Fetch-Dest': 'document' } });
  assert.equal(browser.headers.get('Content-Type'), 'text/plain; charset=utf-8');
  assert.match(await browser.text(), /# Linki review/);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  const markdown = await res.text();
  assert.match(markdown, /https:\/\/github.com\/kiethuynhvn333\/linki/);
  assert.match(markdown, /Never push to main/);
  assert.match(markdown, /Kiet approves merges/);
  assert.doesNotMatch(markdown, /The hero is cramped/);
  assert.doesNotMatch(markdown, new RegExp(REVIEW_KEY));

  const openLinks = await reviewRequest(`/review/agent/${REVIEW_KEY}?status=open&path=/links`);
  const openMarkdown = await openLinks.text();
  assert.match(openMarkdown, /button "Delete" in row 2 of Your links/);
  assert.match(openMarkdown, /Viewport: 1280px/);
  assert.doesNotMatch(openMarkdown, /The hero is cramped/);

  const all = await (await reviewRequest(`/review/agent/${REVIEW_KEY}?format=json`)).json();
  assert.equal(all.repo, 'https://github.com/kiethuynhvn333/linki');
  assert.deepEqual(all.comments.map((row) => row.path), ['/links', '/']);
  assert.equal(all.comments[1].replies[0].body, 'I will look.');
  assert.equal(all.comments[1].status, 'fixed');

  const before = await reviewDb.prepare('SELECT updated_at FROM review_comments WHERE path = ?').bind('/links').first();
  await reviewRequest(`/review/agent/${REVIEW_KEY}`);
  const after = await reviewDb.prepare('SELECT updated_at FROM review_comments WHERE path = ?').bind('/links').first();
  assert.equal(after.updated_at, before.updated_at);
});

test('agents can update a comment over MCP and over plain POST without an Origin check', async () => {
  const cookie = await reviewCookie();
  const created = await (await reviewPost('/review/comments', {
    ...SAMPLE_COMMENT,
    path: '/links',
    body: 'Chart labels overlap. @Linki',
  }, cookie)).json();

  const denied = await reviewRequest('/mcp-review/not-the-key', {
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    headers: { 'Content-Type': 'application/json' },
  });
  assert.equal(denied.status, 401);

  const listed = await reviewRequest(`/mcp-review/${REVIEW_KEY}`, {
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' }),
    headers: { 'Content-Type': 'application/json', Origin: 'https://claude.ai' },
  });
  assert.equal(listed.status, 200);
  assert.equal(listed.headers.get('Cache-Control'), 'no-store');
  const tools = (await listed.json()).result.tools.map((tool) => tool.name);
  assert.deepEqual(tools, ['list_comments', 'get_comment', 'update_comment', 'reply']);

  const pr = 'https://github.com/kiethuynhvn333/linki/pull/12';
  const updated = await reviewRequest(`/mcp-review/${REVIEW_KEY}`, {
    method: 'POST',
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'update_comment', arguments: { id: created.id, status: 'in_progress', note: 'On a branch.', assignee: 'Claude' } },
    }),
    headers: { 'Content-Type': 'application/json' },
  });
  const progress = JSON.parse((await updated.json()).result.content[0].text);
  assert.equal(progress.status, 'in_progress');
  assert.equal(progress.assignee, 'Claude');

  const plain = await reviewRequest(`/review/agent/${REVIEW_KEY}/comments/${created.id}`, {
    method: 'POST',
    body: JSON.stringify({ status: 'fixed', pr_url: pr, note: 'Opened the pull request.' }),
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
  });
  assert.equal(plain.status, 200);
  const fixed = await plain.json();
  assert.equal(fixed.status, 'fixed');
  assert.equal(fixed.pr_url, pr);
  assert.equal(fixed.status_note, 'Opened the pull request.');

  const agentReply = await reviewRequest(`/review/agent/${REVIEW_KEY}/comments/${created.id}/reply`, {
    method: 'POST',
    body: JSON.stringify({ body: 'Marked fixed.', author: 'Claude' }),
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
  });
  assert.equal(agentReply.status, 201);

  const filtered = await (await reviewRequest(`/review/agent/${REVIEW_KEY}?status=fixed&mention=Linki&path=/links&format=json`)).json();
  assert.equal(filtered.comments.length, 1);
  assert.equal(filtered.comments[0].id, created.id);
  assert.equal(filtered.comments[0].replies.at(-1).body, 'Marked fixed.');

  const link = await (await reviewRequest('/review/link', { cookie })).json();
  assert.equal(link.url, `${ORIGIN}/review/agent/${REVIEW_KEY}`);
  assert.equal(link.text, `${link.url}\nRead this, fix open comments in the Linki repo, open a PR, mark them fixed.`);
  const linkDenied = await reviewRequest('/review/link');
  assert.equal(linkDenied.status, 401);
});

// ---------- oauth directory ----------

function pkcePair() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function registerClient(redirectUris, name = 'Claude') {
  const res = await request('/oauth/register', {
    method: 'POST',
    body: JSON.stringify({
      client_name: name,
      redirect_uris: redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
    headers: { 'Content-Type': 'application/json', Origin: 'https://claude.ai' },
  });
  assert.equal(res.status, 201);
  return res.json();
}

async function approveApp(client, redirectUri, { cookie, challenge, state = 'state-1', resource = `${ORIGIN}/mcp` } = {}) {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
    resource,
  });
  const page = await request(`/oauth/authorize?${params}`, { cookie });
  assert.equal(page.status, 200);
  const html = await page.text();
  const csrf = setCookies(page).oauth_csrf.value;
  assert.match(html, new RegExp(`name="csrf" value="${csrf}"`));
  const allow = await post(
    '/oauth/authorize',
    { csrf, decision: 'allow' },
    { cookie: `${cookie ? `${cookie}; ` : ''}oauth_csrf=${csrf}` }
  );
  assert.equal(allow.status, 302);
  const location = new URL(allow.headers.get('Location'));
  assert.equal(location.origin + location.pathname, redirectUri);
  assert.equal(location.searchParams.get('state'), state);
  assert.equal(location.searchParams.get('error'), null);
  const code = location.searchParams.get('code');
  assert.ok(code);
  assert.equal(location.href.includes('owner='), false);
  return { code, allow, html };
}

test('the icon is a square svg and a 512 png at stable urls', async () => {
  const svg = await request('/icon.svg');
  assert.equal(svg.status, 200);
  assert.equal(svg.headers.get('Content-Type'), 'image/svg+xml');
  assert.equal(await svg.text(), readFileSync(`${ROOT}assets/icon.svg`, 'utf8'));
  const png = await request('/icon.png');
  assert.equal(png.status, 200);
  assert.deepEqual(pngSize(await png.arrayBuffer()), { width: 512, height: 512 });
});

test('privacy, support, and the connector docs are public pages', async () => {
  for (const [path, heading] of [
    ['/privacy', 'Privacy'],
    ['/support', 'Support'],
    ['/docs/mcp', 'Connect an agent'],
  ]) {
    const res = await request(path);
    assert.equal(res.status, 200, path);
    const html = await res.text();
    assert.match(html, new RegExp(`<h1>${heading}</h1>`), path);
    assert.match(html, /<footer class="sitefoot"/, path);
    if (path !== '/docs/mcp') assert.match(html, /github.com\/kiethuynhvn333\/linki\/issues/, path);
    assert.deepEqual(res.headers.getSetCookie(), [], path);
  }
  const privacy = await (await request('/privacy')).text();
  assert.match(privacy, /400 days/);
  assert.match(privacy, /SHA-256/);
  assert.match(privacy, /Google Analytics 4/);
  assert.match(privacy, /no account/i);
  const docs = await (await request('/docs/mcp')).text();
  assert.match(docs, /https:\/\/linki\.test\/mcp/);
  assert.match(docs, /list_links/);
  assert.match(docs, /create_link/);
});

test('/terms returns the terms page, and HEAD matches GET', async () => {
  const get = await request('/terms');
  assert.equal(get.status, 200);
  const html = await get.text();
  assert.match(html, /<title>Terms — Linki<\/title>/);
  assert.match(html, /<h1>Terms<\/h1>/);
  assert.match(html, /Last updated 2026-12-08/);
  assert.match(html, /provided as is, with no warranty and no promise of uptime/);
  assert.match(html, /No account is needed\. Links are tied to your browser by a cookie/);
  assert.match(html, /Short links are public/);
  assert.match(html, /phishing, malware, spam, illegal content, or to hide where a link goes/);
  assert.match(html, /href="\/report"/);
  assert.match(html, /20 an hour and 50 a day/);
  assert.match(html, /10 an hour and 25 a day/);
  assert.match(html, /href="\/privacy">privacy page<\/a>/);
  assert.match(html, /href="\/support">Support<\/a>/);
  assert.match(html, /GitHub issues/);
  assert.match(html, /<footer class="sitefoot">.*<a href="\/privacy">Privacy<\/a><a href="\/terms">Terms<\/a>/);
  assert.doesNotMatch(html, /name="robots"/);

  const head = await request('/terms', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('Content-Type'), get.headers.get('Content-Type'));
  assert.equal(await head.text(), '');

  const home = await (await request('/')).text();
  assert.match(home, /<a href="\/privacy">Privacy<\/a><a href="\/terms">Terms<\/a>/);
  const sitemap = await (await request('/sitemap.xml')).text();
  assert.match(sitemap, /<loc>https:\/\/linki\.ing\/terms<\/loc><lastmod>2026-12-08<\/lastmod>/);
  const robots = await (await request('/robots.txt')).text();
  assert.equal(robotsAllows(robots, '*', '/terms'), true);
  assert.equal(robotsAllows(robots, '*', '/terms?x=1'), true);
  assert.equal(robotsAllows(robots, 'GPTBot', '/terms'), true);
  assert.equal(robotsAllows(robots, 'GPTBot', '/terms?x=1'), true);
});

test('an unauthenticated /mcp answers 401 with protected-resource metadata', async () => {
  const res = await request('/mcp', {
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    headers: { 'Content-Type': 'application/json', Origin: 'https://claude.ai' },
  });
  assert.equal(res.status, 401);
  const challenge = res.headers.get('WWW-Authenticate');
  assert.equal(
    challenge,
    'Bearer resource_metadata="https://linki.test/.well-known/oauth-protected-resource/mcp", scope="links"'
  );
  const body = await res.json();
  assert.equal(body.error, 'unauthorized');
  assert.match(body.error_description, /bearer access token/i);
  assert.equal((await request('/mcp/not-a-real-token', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } })).status, 401);

  const resource = await (await request('/.well-known/oauth-protected-resource/mcp')).json();
  const root = await (await request('/.well-known/oauth-protected-resource')).json();
  assert.deepEqual(resource, root);
  assert.equal(resource.resource, `${ORIGIN}/mcp`);
  assert.deepEqual(resource.authorization_servers, [ORIGIN]);

  const metadata = await (await request('/.well-known/oauth-authorization-server')).json();
  assert.equal(metadata.issuer, ORIGIN);
  assert.equal(metadata.authorization_endpoint, `${ORIGIN}/oauth/authorize`);
  assert.equal(metadata.token_endpoint, `${ORIGIN}/oauth/token`);
  assert.equal(metadata.registration_endpoint, `${ORIGIN}/oauth/register`);
  assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(metadata.grant_types_supported, ['authorization_code', 'refresh_token']);
  assert.deepEqual(metadata.response_types_supported, ['code']);
  assert.deepEqual(metadata.token_endpoint_auth_methods_supported, ['none']);
  assert.equal(metadata.client_id_metadata_document_supported, true);
});

test('oauth registration rejects a non-https redirect and accepts the directory callbacks', async () => {
  const bad = await request('/oauth/register', {
    method: 'POST',
    body: JSON.stringify({ client_name: 'Nope', redirect_uris: ['http://evil.example/callback'] }),
    headers: { 'Content-Type': 'application/json' },
  });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, 'invalid_redirect_uri');

  for (const uri of [
    'https://claude.ai/api/mcp/auth_callback',
    'https://claude.com/api/mcp/auth_callback',
    'https://chatgpt.com/connector_platform_oauth_redirect',
    'http://localhost:8787/callback',
    'http://127.0.0.1:3000/callback',
  ]) {
    const client = await registerClient([uri], 'Directory');
    assert.equal(client.token_endpoint_auth_method, 'none');
    assert.deepEqual(client.redirect_uris, [uri]);
    assert.equal(client.client_secret, undefined);
  }
});

test('a browser can approve an app, then the bearer token uses the same tools', async () => {
  const made = await createLink({ name: 'oauth-home' });
  const redirectUri = 'https://claude.ai/api/mcp/auth_callback';
  const client = await registerClient([redirectUri]);
  const { verifier, challenge } = pkcePair();
  const { code, html } = await approveApp(client, redirectUri, { cookie: made.cookie, challenge });
  assert.match(html, /Connect Claude to Linki/);
  assert.match(html, /See your links and their click counts/);
  assert.match(html, /Create new short links/);
  assert.match(html, /Only the links saved in this browser/);
  assert.doesNotMatch(html, /No links in this browser yet/);
  assert.doesNotMatch(html, /Create a link/);

  const forged = await post('/oauth/authorize', { csrf: 'forged', decision: 'allow' }, { cookie: made.cookie });
  assert.equal(forged.status, 200);
  assert.match(await forged.text(), /expired or was already used/);
  assert.equal(forged.headers.get('Location'), null);

  const tokenRes = await request('/oauth/token', {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: client.client_id,
      code_verifier: verifier,
      resource: `${ORIGIN}/mcp`,
    }).toString(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://claude.ai' },
  });
  assert.equal(tokenRes.status, 200);
  const issued = await tokenRes.json();
  assert.equal(issued.token_type, 'Bearer');
  assert.equal(issued.expires_in, 3600);
  assert.equal(issued.scope, 'links');
  assert.ok(issued.access_token);
  assert.ok(issued.refresh_token);
  const again = await request('/oauth/token', {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: client.client_id,
      code_verifier: verifier,
    }).toString(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  assert.equal(again.status, 400);
  assert.equal((await again.json()).error, 'invalid_grant');

  async function bearer(method, params, token = issued.access_token) {
    const res = await request('/mcp', {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    });
    return { status: res.status, json: await res.json() };
  }
  const init = await bearer('initialize', { protocolVersion: '2026-07-28', capabilities: {} });
  assert.equal(init.status, 200);
  assert.equal(init.json.result.protocolVersion, '2026-07-28');
  assert.equal(init.json.result.serverInfo.name, 'Linki');
  assert.equal(init.json.result.serverInfo.title, 'Linki');
  const tools = (await bearer('tools/list')).json.result.tools;
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ['list_links', 'link_report', 'clicks_summary', 'create_link', 'get_qr_code', 'save_campaign', 'list_campaigns', 'get_campaign']
  );
  for (const tool of tools) {
    assert.equal(typeof tool.title, 'string', tool.name);
    assert.equal(tool.annotations.title, tool.title, tool.name);
    assert.equal(typeof tool.annotations.readOnlyHint, 'boolean', tool.name);
    assert.equal(typeof tool.annotations.destructiveHint, 'boolean', tool.name);
    assert.equal(typeof tool.annotations.openWorldHint, 'boolean', tool.name);
    assert.ok(tool.outputSchema, tool.name);
  }
  const create = tools.find((tool) => tool.name === 'create_link');
  assert.equal(create.annotations.readOnlyHint, false);
  assert.equal(create.annotations.destructiveHint, false);
  assert.equal(create.annotations.openWorldHint, true);
  const list = tools.find((tool) => tool.name === 'list_links');
  assert.equal(list.annotations.readOnlyHint, true);
  assert.equal(list.annotations.destructiveHint, false);
  assert.equal(list.annotations.openWorldHint, false);
  const listed = JSON.parse((await bearer('tools/call', { name: 'list_links', arguments: {} })).json.result.content[0].text);
  assert.deepEqual(listed.links.map((link) => link.slug), ['oauth-home']);
  const created = JSON.parse(
    (await bearer('tools/call', { name: 'create_link', arguments: { url: 'https://example.com/from-oauth', name: 'from-oauth' } })).json.result.content[0].text
  );
  assert.equal(created.slug, 'from-oauth');
  const row = await db.prepare('SELECT created_via FROM links WHERE code = ?').bind('from-oauth').first();
  assert.equal(row.created_via, 'mcp');

  const stale = await bearer('tools/list', {}, 'not-a-token');
  assert.equal(stale.status, 401);
  assert.match(stale.json.error, /invalid_token|unauthorized/);

  const refreshed = await request('/oauth/token', {
    method: 'POST',
    body: JSON.stringify({
      grant_type: 'refresh_token',
      refresh_token: issued.refresh_token,
      client_id: client.client_id,
    }),
    headers: { 'Content-Type': 'application/json' },
  });
  assert.equal(refreshed.status, 200);
  const next = await refreshed.json();
  assert.notEqual(next.refresh_token, issued.refresh_token);
  assert.equal((await bearer('tools/list', {}, next.access_token)).status, 200);
  const linksHtml = await (await request('/links', { cookie: made.cookie })).text();
  assert.match(linksHtml, /Connected apps/);
  assert.match(linksHtml, />Claude</);
  const reused = await request('/oauth/token', {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: issued.refresh_token,
      client_id: client.client_id,
    }).toString(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  assert.equal(reused.status, 400);
  assert.match((await reused.json()).error_description, /already used/);
  assert.equal((await bearer('tools/list', {}, next.access_token)).status, 401);
  assert.doesNotMatch(await (await request('/links', { cookie: made.cookie })).text(), /Connected apps/);

  const another = pkcePair();
  const second = await approveApp(client, redirectUri, { cookie: made.cookie, challenge: another.challenge, state: 'revoke-me' });
  const secondToken = await request('/oauth/token', {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: second.code,
      redirect_uri: redirectUri,
      client_id: client.client_id,
      code_verifier: another.verifier,
    }).toString(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  assert.equal(secondToken.status, 200);
  const secondAccess = (await secondToken.json()).access_token;
  assert.match(await (await request('/links', { cookie: made.cookie })).text(), /Connected apps/);
  const revoke = await post('/oauth/revoke', { client_id: client.client_id }, { cookie: made.cookie });
  assert.equal(revoke.status, 303);
  assert.equal(revoke.headers.get('Location'), '/links?revoked=1');
  assert.match(await (await request('/links?revoked=1', { cookie: made.cookie })).text(), /App disconnected/);
  assert.doesNotMatch(await (await request('/links', { cookie: made.cookie })).text(), /Connected apps/);
  assert.equal((await bearer('tools/list', {}, secondAccess)).status, 401);
});

test('approving with no owner cookie creates one instead of failing', async () => {
  const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const client = await registerClient([redirectUri], 'ChatGPT');
  const { verifier, challenge } = pkcePair();
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: `${ORIGIN}/mcp`,
  });
  const page = await request(`/oauth/authorize?${params}`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Connect ChatGPT to Linki/);
  assert.match(html, /No links in this browser yet\. You can still connect\./);
  assert.doesNotMatch(html, /Create a link/);
  assert.doesNotMatch(html, /name="url"/);
  assert.equal(setCookies(page).owner, undefined);

  const fresh = pkcePair();
  const bare = await approveApp(client, redirectUri, { challenge: fresh.challenge, state: 'bare' });
  assert.ok(bare.code);
  const tokenRes = await request('/oauth/token', {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: bare.code,
      redirect_uri: redirectUri,
      client_id: client.client_id,
      code_verifier: fresh.verifier,
    }).toString(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  assert.equal(tokenRes.status, 200);
  const ownerCookie = setCookies(bare.allow).owner.value;
  const access = (await tokenRes.json()).access_token;
  const call = await request('/mcp', {
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_links', arguments: {} } }),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${access}` },
  });
  assert.equal(call.status, 200);
  const links = JSON.parse((await call.json()).result.content[0].text);
  assert.equal(links.links.length, 0);
  const stored = await db.prepare('SELECT owner_id FROM oauth_tokens WHERE token_hash = ?').bind(createHash('sha256').update(access).digest('hex')).first();
  assert.equal(stored.owner_id, ownerCookie);
});

function formActionDirective(res) {
  const csp = res.headers.get('Content-Security-Policy');
  return csp.split(';').map((part) => part.trim()).find((part) => part.startsWith('form-action'));
}

test('the consent page names the redirect origin in form-action, and a retry is not a 403', async () => {
  assert.equal(formActionDirective(await request('/')), "form-action 'self'");
  assert.equal(formActionDirective(await request('/links')), "form-action 'self'");
  assert.equal(formActionDirective(await request('/privacy')), "form-action 'self'");

  const cases = [
    ['https://claude.ai/api/mcp/auth_callback', 'https://claude.ai'],
    ['https://chatgpt.com/connector/oauth/XVt5DTYfMBUe', 'https://chatgpt.com'],
    ['http://localhost:8787/callback', 'http://localhost:8787'],
    ['http://127.0.0.1:3000/callback', 'http://127.0.0.1:3000'],
  ];
  for (const [redirectUri, origin] of cases) {
    const client = await registerClient([redirectUri], 'ChatGPT');
    const { challenge } = pkcePair();
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'csp',
      resource: `${ORIGIN}/mcp`,
    });
    const page = await request(`/oauth/authorize?${params}`);
    assert.equal(page.status, 200, redirectUri);
    assert.equal(formActionDirective(page), `form-action 'self' ${origin}`, redirectUri);
    const html = await page.text();
    assert.match(html, /Connect ChatGPT to Linki/, redirectUri);
    const nonce = page.headers.get('Content-Security-Policy').match(/'nonce-([A-Za-z0-9_-]+)'/)[1];
    assert.match(html, new RegExp(`<script nonce="${nonce}">`), redirectUri);
    assert.doesNotMatch(html, /<img /, redirectUri);
    assert.match(html, /class="badge">C</, redirectUri);
  }

  const redirectUri = 'https://chatgpt.com/connector/oauth/XVt5DTYfMBUe';
  const client = await registerClient([redirectUri], 'Tom & Jerry');
  const { verifier, challenge } = pkcePair();
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'retry',
    resource: `${ORIGIN}/mcp`,
  });
  const page = await request(`/oauth/authorize?${params}`);
  const html = await page.text();
  assert.match(html, /Connect Tom &amp; Jerry to Linki/);
  assert.doesNotMatch(html, /Connect Tom & Jerry/);
  const csrf = setCookies(page).oauth_csrf.value;

  const missing = await post('/oauth/authorize', { csrf, decision: 'allow' });
  assert.equal(missing.status, 200);
  const missingHtml = await missing.text();
  assert.match(missingHtml, /This approval link expired/);
  assert.match(missingHtml, /expired or was already used/);
  assert.match(missingHtml, /href="\/">Back to Linki/);
  assert.doesNotMatch(missingHtml, />403</);
  assert.equal(missing.headers.get('Location'), null);

  const mismatched = await post(
    '/oauth/authorize',
    { csrf: 'forged-token', decision: 'allow' },
    { cookie: `oauth_csrf=${csrf}` }
  );
  assert.equal(mismatched.status, 200);
  assert.match(await mismatched.text(), /expired or was already used/);

  const allow = await post(
    '/oauth/authorize',
    { csrf, decision: 'allow' },
    { cookie: `oauth_csrf=${csrf}` }
  );
  assert.equal(allow.status, 302);
  const location = new URL(allow.headers.get('Location'));
  assert.equal(location.origin, 'https://chatgpt.com');
  assert.equal(location.pathname, '/connector/oauth/XVt5DTYfMBUe');
  assert.equal(location.searchParams.get('state'), 'retry');
  assert.ok(location.searchParams.get('code'));

  const again = await post(
    '/oauth/authorize',
    { csrf, decision: 'allow' },
    { cookie: `oauth_csrf=${csrf}` }
  );
  assert.equal(again.status, 200);
  assert.match(await again.text(), /expired or was already used/);
  assert.equal(again.headers.get('Location'), null);
  const tokenRes = await request('/oauth/token', {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: location.searchParams.get('code'),
      redirect_uri: redirectUri,
      client_id: client.client_id,
      code_verifier: verifier,
    }).toString(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  assert.equal(tokenRes.status, 200);

  const expired = pkcePair();
  const expiredParams = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: redirectUri,
    code_challenge: expired.challenge,
    code_challenge_method: 'S256',
    resource: `${ORIGIN}/mcp`,
  });
  const expiredPage = await request(`/oauth/authorize?${expiredParams}`);
  const expiredCsrf = setCookies(expiredPage).oauth_csrf.value;
  const tokenHash = createHash('sha256').update(expiredCsrf).digest('hex');
  await db.prepare('UPDATE oauth_consents SET expires_at = ? WHERE token_hash = ?').bind(1, tokenHash).run();
  const stale = await post(
    '/oauth/authorize',
    { csrf: expiredCsrf, decision: 'allow' },
    { cookie: `oauth_csrf=${expiredCsrf}` }
  );
  assert.equal(stale.status, 200);
  assert.match(await stale.text(), /expired or was already used/);
  assert.equal(stale.headers.get('Location'), null);

  const denyClient = await registerClient(['https://claude.ai/api/mcp/auth_callback'], 'Claude');
  const deny = pkcePair();
  const denyParams = new URLSearchParams({
    response_type: 'code',
    client_id: denyClient.client_id,
    redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
    code_challenge: deny.challenge,
    code_challenge_method: 'S256',
    state: 'cancel',
    resource: `${ORIGIN}/mcp`,
  });
  const denyPage = await request(`/oauth/authorize?${denyParams}`);
  assert.equal(formActionDirective(denyPage), "form-action 'self' https://claude.ai");
  const denyCsrf = setCookies(denyPage).oauth_csrf.value;
  const cancelled = await post(
    '/oauth/authorize',
    { csrf: denyCsrf, decision: 'deny' },
    { cookie: `oauth_csrf=${denyCsrf}` }
  );
  assert.equal(cancelled.status, 302);
  const back = new URL(cancelled.headers.get('Location'));
  assert.equal(back.origin + back.pathname, 'https://claude.ai/api/mcp/auth_callback');
  assert.equal(back.searchParams.get('error'), 'access_denied');
  assert.equal(back.searchParams.get('state'), 'cancel');
});

test('an IPv6 loopback redirect finishes on a page, because CSP cannot name it', async () => {
  const redirectUri = 'http://[::1]:9898/callback';
  const client = await registerClient([redirectUri], 'Loop');
  const { verifier, challenge } = pkcePair();
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'v6',
    resource: `${ORIGIN}/mcp`,
  });
  const page = await request(`/oauth/authorize?${params}`);
  assert.equal(page.status, 200);
  assert.equal(formActionDirective(page), "form-action 'self'");
  const csrf = setCookies(page).oauth_csrf.value;
  const allow = await post('/oauth/authorize', { csrf, decision: 'allow' }, { cookie: `oauth_csrf=${csrf}` });
  assert.equal(allow.status, 200);
  assert.equal(allow.headers.get('Location'), null);
  const html = await allow.text();
  const nonce = allow.headers.get('Content-Security-Policy').match(/'nonce-([A-Za-z0-9_-]+)'/)[1];
  assert.match(html, new RegExp(`<script nonce="${nonce}">location\\.replace\\(`));
  const href = html.match(/class="button allow" href="([^"]+)"/)[1].replace(/&amp;/g, '&');
  const location = new URL(href);
  assert.equal(location.origin, 'http://[::1]:9898');
  assert.equal(location.pathname, '/callback');
  assert.equal(location.searchParams.get('state'), 'v6');
  const code = location.searchParams.get('code');
  assert.ok(code);
  const tokenRes = await request('/oauth/token', {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: client.client_id,
      code_verifier: verifier,
    }).toString(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  assert.equal(tokenRes.status, 200);
});

test('a client logo is shown only when the existing img-src allows it', async () => {
  const fetchMock = createFetchMock();
  fetchMock.disableNetConnect();
  const externalId = 'https://cimd.example/oauth/chatgpt.json';
  const selfId = 'https://assets.example/oauth/self.json';
  fetchMock.get('https://cimd.example').intercept({ path: '/oauth/chatgpt.json' }).reply(
    200,
    JSON.stringify({
      client_id: externalId,
      client_name: 'ChatGPT',
      redirect_uris: ['https://chatgpt.com/connector/oauth/abc'],
      logo_uri: 'https://chatgpt.com/logo.png',
    }),
    { headers: { 'content-type': 'application/json' } }
  );
  fetchMock.get('https://assets.example').intercept({ path: '/oauth/self.json' }).reply(
    200,
    JSON.stringify({
      client_id: selfId,
      client_name: 'Desk',
      redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
      logo_uri: 'https://linki.test/icon-512.png',
    }),
    { headers: { 'content-type': 'application/json' } }
  );
  const logoMf = new Miniflare({
    modules: true,
    scriptPath: `${ROOT}src/index.js`,
    modulesRules: MODULE_RULES,
    compatibilityDate: '2025-01-01',
    d1Databases: { DB: 'linki-logo-test' },
    bindings: { HASH_SECRET: 'test-secret' },
    fetchMock,
  });
  try {
    await applyMigrations(await logoMf.getD1Database('DB'));
    async function consent(clientId, redirect) {
      const params = new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirect,
        code_challenge: pkcePair().challenge,
        code_challenge_method: 'S256',
        resource: `${ORIGIN}/mcp`,
      });
      const res = await logoMf.dispatchFetch(`${ORIGIN}/oauth/authorize?${params}`, {
        headers: { 'User-Agent': BROWSER_UA },
        cf: HOME_CF,
      });
      assert.equal(res.status, 200, clientId);
      return { html: await res.text(), csp: res.headers.get('Content-Security-Policy') };
    }
    const blocked = await consent(externalId, 'https://chatgpt.com/connector/oauth/abc');
    assert.match(blocked.html, /class="badge">C</);
    assert.doesNotMatch(blocked.html, /chatgpt\.com\/logo\.png/);
    assert.doesNotMatch(blocked.html, /<img /);
    const imgSrc = blocked.csp.split(';').map((part) => part.trim()).find((part) => part.startsWith('img-src'));
    assert.equal(imgSrc, "img-src 'self' data: https://*.google-analytics.com https://*.googletagmanager.com");
    assert.match(blocked.csp, /form-action 'self' https:\/\/chatgpt\.com(?:;|$)/);
    const allowed = await consent(selfId, 'https://claude.ai/api/mcp/auth_callback');
    assert.match(allowed.html, /<img src="https:\/\/linki\.test\/icon-512\.png"/);
    assert.doesNotMatch(allowed.html, /class="badge"/);
  } finally {
    await logoMf.dispose();
  }
});

test('a mismatched redirect or resource is refused, and the legacy connector still works', async () => {
  const made = await createLink();
  const legacy = setCookies(await request('/links', { cookie: made.cookie })).mcp.value;
  assert.equal((await rpc(legacy, 'tools/list')).status, 200);
  assert.equal((await rpc('bad-token-value', 'tools/list')).status, 401);

  const client = await registerClient(['https://claude.ai/api/mcp/auth_callback']);
  const { challenge } = pkcePair();
  const wrong = await request(
    `/oauth/authorize?${new URLSearchParams({
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: 'https://evil.example/callback',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    })}`
  );
  assert.equal(wrong.status, 400);
  assert.match(await wrong.text(), /Redirect not allowed/);
  assert.equal(wrong.headers.get('Location'), null);

  const resource = await request(
    `/oauth/authorize?${new URLSearchParams({
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: `${ORIGIN}/somewhere-else`,
    })}`,
    { cookie: made.cookie }
  );
  assert.equal(resource.status, 302);
  assert.equal(new URL(resource.headers.get('Location')).searchParams.get('error'), 'invalid_target');
});

test('the oauth migration only adds tables and matches schema.sql', async () => {
  const migration = readFileSync(`${ROOT}migrations/0007_oauth.sql`, 'utf8');
  const schema = readFileSync(`${ROOT}schema.sql`, 'utf8');
  const create = migration.slice(migration.indexOf('CREATE TABLE IF NOT EXISTS oauth_clients')).trim();
  assert.ok(schema.includes(create));
  assert.doesNotMatch(migration, /\b(DROP|ALTER|DELETE)\b/i);
  const statements = (sql) => sql.replace(/^--.*$/gm, '').split(';').map((part) => part.trim()).filter(Boolean);
  for (const statement of statements(migration)) {
    await db.prepare(statement).run();
  }
  const now = Math.floor(Date.now() / 1000);
  await db.prepare(
    'INSERT INTO oauth_codes (code_hash, client_id, owner_id, redirect_uri, code_challenge, resource, scope, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind('expired-code', 'client', 'owner', 'https://claude.ai/cb', 'challenge', `${ORIGIN}/mcp`, 'links', now - 10, now - 20).run();
  await db.prepare(
    'INSERT INTO oauth_tokens (token_hash, kind, client_id, owner_id, grant_id, resource, scope, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind('expired-token', 'access', 'client', 'owner', 'grant', `${ORIGIN}/mcp`, 'links', now - 5, now - 10).run();
  const worker = await mf.getWorker();
  await worker.scheduled({ cron: '17 3 * * *' });
  await waitFor(async () => (await count('SELECT COUNT(*) AS n FROM oauth_codes WHERE code_hash = ?', 'expired-code')) === 0, 'expired code pruned');
  assert.equal(await count('SELECT COUNT(*) AS n FROM oauth_tokens WHERE token_hash = ?', 'expired-token'), 0);
});

// ---------- QR codes ----------

function scan(code, { ua = BROWSER_UA, ip = freshIp(), method = 'GET', headers = {}, cf = HOME_CF } = {}) {
  return request(`/q/${code}`, { method, cf, headers: { 'User-Agent': ua, 'CF-Connecting-IP': ip, ...headers } });
}

function qrScans(code) {
  return count(
    "SELECT COUNT(*) AS n FROM clicks WHERE code = ? AND src = 'qr' AND (traffic = 'human' OR traffic IS NULL)",
    code
  );
}

function pngHeader(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  assert.equal(String.fromCharCode(...bytes.slice(12, 16)), 'IHDR');
  return { width: view.getUint32(16), height: view.getUint32(20), depth: bytes[24], colour: bytes[25] };
}

test('a QR scan redirects like the short link, and the images are public', async () => {
  const { code } = await createLink({ url: 'https://example.com/page', name: 'qr-route' });

  const res = await scan(code);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('Location'), 'https://example.com/page');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.equal(res.headers.get('Set-Cookie'), null);
  await waitForClicks(code, 1);

  // No cookie: the images are as public as the short link.
  const svg = await request(`/qr/${code}.svg`);
  assert.equal(svg.status, 200);
  assert.match(svg.headers.get('Content-Type'), /^image\/svg\+xml/);
  assert.match(svg.headers.get('Cache-Control'), /max-age=86400/);
  assert.match(svg.headers.get('Cache-Control'), /public/);
  assert.equal(svg.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(svg.headers.get('Content-Disposition'), null);
  const svgBody = await svg.text();
  assert.match(svgBody, /^<svg\b/);
  assert.match(svgBody, /#111111/);
  assert.doesNotMatch(svgBody, /logo|watermark/i);
  assert.equal(svgBody, renderQrSvg(`${ORIGIN}/q/${code}`));

  const png = await request(`/qr/${code}.png`);
  assert.equal(png.status, 200);
  assert.equal(png.headers.get('Content-Type'), 'image/png');
  const pngBytes = new Uint8Array(await png.arrayBuffer());
  assert.deepEqual([...pngBytes.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  const size = pngHeader(pngBytes);
  assert.equal(size.width, size.height);
  assert.ok(size.width >= 1024);
  assert.equal(size.depth, 1);
  assert.equal(size.colour, 0);
  assert.deepEqual(pngBytes, await renderQrPng(`${ORIGIN}/q/${code}`));

  const dl = await request(`/qr/${code}.png?dl=1`);
  assert.equal(dl.headers.get('Content-Disposition'), `attachment; filename="linki-${code}.png"`);
  const dlSvg = await request(`/qr/${code}.svg?dl=1&c=red&logo=x`);
  assert.equal(dlSvg.status, 200);
  assert.equal(dlSvg.headers.get('Content-Disposition'), `attachment; filename="linki-${code}.svg"`);
  assert.equal(await dlSvg.text(), svgBody); // unknown keys change nothing

  // Images are never counted.
  assert.equal((await linkRow(code)).click_count, 1);

  assert.equal((await request('/qr/doesnotexist.png')).status, 404);
  assert.equal((await request('/qr/doesnotexist.svg')).status, 404);
  assert.equal((await request(`/qr/${code}.gif`)).status, 404);
  assert.equal((await request('/q/doesnotexist')).status, 404);
  // A trailing slash is a crawl redirect, not a scan, so it is not counted.
  const slashedScan = await request(`/q/${code}/`);
  assert.equal(slashedScan.status, 301);
  assert.equal(slashedScan.headers.get('Location'), `https://linki.test/q/${code}`);

  // Capitals in the path are the same link.
  const upper = await request(`/Q/${code.toUpperCase()}`, { headers: { 'User-Agent': 'curl/8.4.0' } });
  assert.equal(upper.status, 302);
  assert.equal(upper.headers.get('Location'), 'https://example.com/page');
  assert.equal((await request(`/QR/${code.toUpperCase()}.PNG`)).status, 200);
  // HEAD gets the same status and is not counted.
  assert.equal((await scan(code, { method: 'HEAD' })).status, 302);
  assert.equal((await request(`/qr/${code}.svg`, { method: 'HEAD' })).status, 200);
});

test('a QR scan counts as a click with src qr, and a plain click does not', async () => {
  const { code } = await createLink({ name: 'qr-count' });
  await scan(code);
  await waitForClicks(code, 1);
  let rows = (await db.prepare('SELECT src, traffic FROM clicks WHERE code = ?').bind(code).all()).results;
  assert.deepEqual(rows, [{ src: 'qr', traffic: 'human' }]);
  assert.equal(await qrScans(code), 1);

  await click(code, { ip: freshIp(), cf: HOME_CF });
  await waitForClicks(code, 2);
  rows = (await db.prepare('SELECT src, traffic FROM clicks WHERE code = ? ORDER BY id').bind(code).all()).results;
  assert.deepEqual(rows, [{ src: 'qr', traffic: 'human' }, { src: null, traffic: 'human' }]);
  assert.equal(await qrScans(code), 1);
  assert.equal((await linkRow(code)).click_count, 2);
});

test('bots, link previews, HEAD requests and prefetches on /q/ are not counted', async () => {
  const { code } = await createLink({ name: 'qr-bots' });
  const automated = [
    'curl/8.4.0',
    'ZaloBot/1.0',
    'facebookexternalhit/1.1',
    'WhatsApp/2.23.20.0',
    'TelegramBot (like TwitterBot)',
    'Iframely/1.3.1 (+https://iframely.com/docs/about)',
    'Mozilla/5.0 (compatible; Google-InspectionTool/1.0)',
    '',
  ];
  for (const ua of automated) assert.equal((await scan(code, { ua })).status, 302, ua);
  await scan(code, { method: 'HEAD' });
  await scan(code, { headers: { 'Sec-Purpose': 'prefetch;prerender' } });
  await scan(code, { headers: { Purpose: 'preview' } });
  await scan(code); // one real scan, so we know the writes have landed
  await waitForClicks(code, 1);
  assert.deepEqual(await linkRow(code), { click_count: 1, unique_count: 1 });
  assert.equal(await qrScans(code), 1);
});

test('a QR scan from a data center is stored with its label and left out of qr_scans', async () => {
  const { code } = await createLink({ name: 'qr-datacenter' });
  await scan(code, { cf: { asn: 16509, asOrganization: 'Amazon.com, Inc.' } });
  await waitForClicks(code, 1);
  const row = await db.prepare('SELECT src, traffic FROM clicks WHERE code = ?').bind(code).first();
  assert.deepEqual(row, { src: 'qr', traffic: 'datacenter' });
  assert.equal(await qrScans(code), 0);
});

test('a turned-off link has no QR redirect and no QR image', async () => {
  const { code } = await createLink({ name: 'qr-off' });
  assert.equal((await request(`/qr/${code}.png`)).status, 200);
  await db.prepare("UPDATE links SET status = 'disabled' WHERE code = ?").bind(code).run();
  const res = await scan(code);
  assert.equal(res.status, 410);
  assert.match(await res.text(), /Link unavailable/);
  assert.equal((await request(`/qr/${code}.png`)).status, 404);
  assert.equal((await request(`/qr/${code}.svg`)).status, 404);
  assert.equal((await click(code)).status, 410);
  assert.equal(await count('SELECT COUNT(*) AS n FROM clicks WHERE code = ?', code), 0);
});

test('after a rename the old QR code keeps working and counts on the new name', async () => {
  const mine = await createLink({ url: 'https://example.com/renamed-qr', name: 'qr-old-name' });
  const renamed = await post(`/links/${mine.code}/rename`, { name: 'qr-new-name', back: 'detail' }, { cookie: mine.cookie });
  assert.equal(renamed.status, 303);

  const res = await scan('qr-old-name');
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('Location'), 'https://example.com/renamed-qr');
  await waitForClicks('qr-new-name', 1);
  assert.equal(await qrScans('qr-new-name'), 1);
  assert.equal(await count('SELECT COUNT(*) AS n FROM clicks WHERE code = ?', 'qr-old-name'), 0);

  // The image for the old name still encodes the old name, which still redirects.
  const old = await request('/qr/qr-old-name.png');
  assert.equal(old.status, 200);
  assert.deepEqual(new Uint8Array(await old.arrayBuffer()), await renderQrPng(`${ORIGIN}/q/qr-old-name`));
  assert.equal(await (await request('/qr/qr-new-name.svg')).text(), renderQrSvg(`${ORIGIN}/q/qr-new-name`));

  // The detail page shows the new name's QR code and the scan.
  const page = await (await request('/links/qr-new-name', { cookie: mine.cookie })).text();
  assert.ok(page.includes('href="/qr/qr-new-name.png?dl=1"'));
  assert.match(page, /From QR scans<\/span><span class="num">1</);
});

test('the home page shows no QR until a link has just been created', async () => {
  const plain = await request('/');
  const plainHtml = await plain.text();
  // The page CSS names .qrbox for every page, so look at the body only.
  const plainBody = visibleBody(plainHtml);
  for (const text of ['qrbox', 'QR code', 'Mã QR', '/qr/', '/q/']) assert.equal(plainBody.includes(text), false, text);

  const mine = await createLink({ url: 'https://example.com/qr-card', name: 'qr-card' });
  const res = await request(mine.location, { cookie: mine.cookie });
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.equal((html.match(/<details class="qrbox">/g) || []).length, 1);
  assert.doesNotMatch(html, /<details class="qrbox"[^>]*\bopen\b/);
  assert.equal((html.match(/<summary>QR code<\/summary>/g) || []).length, 1);
  assert.equal((html.match(/href="\/qr\/qr-card\.png\?dl=1" download="linki-qr-card\.png">Download<\/a>/g) || []).length, 1);
  assert.equal((html.match(/href="\/qr\/qr-card\.svg\?dl=1">SVG<\/a>/g) || []).length, 1);
  assert.match(html, /Each scan is counted\. This QR code never expires\./);
  assert.match(html, /<svg role="img" aria-label="QR code for linki\.test\/qr-card" focusable="false" xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 37 37">/);
  // The QR block follows the Copy button inside the result card.
  const card = html.slice(html.indexOf('<section class="rc"'), html.indexOf('</section>', html.indexOf('<section class="rc"')));
  assert.ok(card.indexOf('class="cl"') < card.indexOf('class="qrbox"'));
  // The decorative preview card never gets one.
  assert.doesNotMatch(plainHtml, /class="rc pv"[\s\S]*?qrbox/);

  // Same policy and no extra scripts.
  const policy = (r) => r.headers.get('Content-Security-Policy').replace(/'nonce-[^']+'/, "'nonce'");
  assert.equal(policy(res), policy(plain));
  const csp = res.headers.get('Content-Security-Policy');
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /img-src 'self' data:/);
  const nonce = csp.match(/'nonce-([A-Za-z0-9_-]+)'/)[1];
  for (const tag of html.match(/<script[^>]*>/g)) assert.ok(tag.includes(`nonce="${nonce}"`), tag);
  const created = await createLink({ cookie: mine.cookie });
  const before = (await (await request(`/?new=${created.code}`, { cookie: mine.cookie })).text()).match(/<script/g).length;
  assert.equal(html.match(/<script/g).length, before);
});

test('the detail page has a QR section, and a fourth stat once a scan is counted', async () => {
  const mine = await createLink({ name: 'qr-detail' });
  const first = await (await request('/links/qr-detail', { cookie: mine.cookie })).text();
  assert.match(first, /<section class="qrcard">/);
  assert.match(first, /<h2>QR code<\/h2>/);
  assert.match(first, /Each scan is counted\. This QR code never expires\./);
  assert.ok(first.includes('href="/qr/qr-detail.png?dl=1" download="linki-qr-detail.png">Download</a>'));
  assert.ok(first.includes('href="/qr/qr-detail.svg?dl=1">SVG</a>'));
  assert.match(first, /aria-label="QR code for linki\.test\/qr-detail"/);
  assert.doesNotMatch(first, /From QR scans/);
  assert.doesNotMatch(visibleBody(first), /with-qr/);
  assert.equal((first.match(/class="stat t/g) || []).length, 3);
  // The QR section sits between the chart note and the rename box.
  assert.ok(first.indexOf('<p class="note">') < first.indexOf('class="qrcard"'));
  assert.ok(first.indexOf('class="qrcard"') < first.indexOf('<div class="rnz">'));

  await scan('qr-detail');
  await waitForClicks('qr-detail', 1);
  const after = await (await request('/links/qr-detail', { cookie: mine.cookie })).text();
  assert.match(after, /<div class="stats with-qr">/);
  assert.match(after, /<div class="stat t4"><span class="label">From QR scans<\/span><span class="num">1<\/span><\/div>/);
  assert.equal((after.match(/class="stat t/g) || []).length, 4);
});

test('a link made on /vi comes back to /vi with a Vietnamese result card', async () => {
  const viHome = await (await request('/vi')).text();
  assert.match(viHome, /<input type="hidden" name="lang" value="vi">/);
  assert.doesNotMatch(await (await request('/')).text(), /name="lang"/);

  const res = await post('/create', { url: 'https://example.com/vi-made', name: 'vi-made', lang: 'vi' }, {
    headers: { 'CF-Connecting-IP': freshIp() },
  });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('Location'), '/vi?new=vi-made');
  const cookie = `owner=${setCookies(res).owner.value}`;
  const html = await (await request('/vi?new=vi-made', { cookie })).text();
  assert.match(html, /<html lang="vi">/);
  assert.match(html, /Link ngắn của bạn đã sẵn sàng/);
  assert.match(html, /Dẫn tới https:\/\/example\.com\/vi-made/);
  assert.match(html, />Sao chép link<\/button>/);
  assert.match(html, /<summary>Mã QR<\/summary>/);
  assert.match(html, />Tải về<\/a>/);
  assert.match(html, />SVG<\/a>/);
  assert.match(html, /Mỗi lượt quét đều được đếm\. Mã QR này không bao giờ hết hạn\./);
  assert.match(html, /aria-label="Mã QR cho linki\.test\/vi-made"/);
  assert.doesNotMatch(html, /Your short link is ready|Copy link|>Download</);

  // A taken name keeps the language too.
  const taken = await post('/create', { url: 'https://example.com/vi-again', name: 'vi-made', lang: 'vi' }, {
    cookie,
    headers: { 'CF-Connecting-IP': freshIp() },
  });
  const location = taken.headers.get('Location');
  assert.match(location, /^\/vi\?new=vi-made-[a-z0-9]+&asked=vi-made$/);
  const takenHtml = (await (await request(location, { cookie })).text()).replace(/\u00a0|&nbsp;/g, ' ');
  assert.match(takenHtml, /“vi-made” đã được dùng, nên link của bạn có thêm đuôi ngắn\. Bạn có thể đổi tên ở trên\./);

  // A mistake on /vi shows the Vietnamese form again, not the English home page.
  const bad = await post('/create', { url: 'javascript:alert(1)', name: '', lang: 'vi' }, {
    headers: { 'CF-Connecting-IP': freshIp() },
  });
  assert.equal(bad.status, 400);
  const badHtml = await bad.text();
  assert.match(badHtml, /<html lang="vi">/);
  assert.match(badHtml, /Rút gọn link miễn phí, không cần đăng ký/);
  assert.match(badHtml, /name="lang" value="vi"/);

  // The English form still lands on /.
  assert.match((await createLink()).location, /^\/\?new=/);
});

test('the connector returns QR codes for any live link, and reports qr_scans', async () => {
  const mine = await createLink({ name: 'qr-agent' });
  const theirs = await createLink({ name: 'qr-theirs' });
  const token = setCookies(await request('/links', { cookie: mine.cookie })).mcp.value;

  const tools = (await rpc(token, 'tools/list')).json.result.tools;
  const tool = tools.find((t) => t.name === 'get_qr_code');
  assert.ok(tool);
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.annotations.openWorldHint, true);
  assert.deepEqual(tool.inputSchema.required, ['slug']);
  const create = tools.find((t) => t.name === 'create_link');
  assert.ok(create.outputSchema.properties.qr_png_url && create.outputSchema.properties.qr_svg_url);
  // A created link has slug, short_url and destination. A safety refusal
  // (isError) has error, category and message instead.
  assert.deepEqual(create.outputSchema.anyOf[0].required, ['slug', 'short_url', 'destination']);
  for (const name of ['link_report', 'clicks_summary']) {
    assert.ok(tools.find((t) => t.name === name).outputSchema.properties.qr_scans, name);
  }

  const result = await toolCall(token, 'get_qr_code', { slug: 'QR-Agent' });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, {
    slug: 'qr-agent',
    scan_url: `${ORIGIN}/q/qr-agent`,
    svg_url: `${ORIGIN}/qr/qr-agent.svg`,
    png_url: `${ORIGIN}/qr/qr-agent.png`,
  });
  assert.equal(result.content.length, 1); // svg by default: no image block

  // Public: another connector's link works too.
  const other = await toolCall(token, 'get_qr_code', { slug: theirs.code, format: 'png' });
  assert.equal(other.isError, undefined);
  assert.equal(other.structuredContent.scan_url, `${ORIGIN}/q/qr-theirs`);
  assert.equal(other.content[1].type, 'image');
  assert.equal(other.content[1].mimeType, 'image/png');
  assert.deepEqual(
    new Uint8Array(Buffer.from(other.content[1].data, 'base64')),
    await renderQrPng(`${ORIGIN}/q/qr-theirs`)
  );

  for (const slug of ['doesnotexist', 'a', '', 42]) {
    const missing = await toolCall(token, 'get_qr_code', { slug });
    assert.equal(missing.isError, true, String(slug));
    assert.equal(missing.content[0].text, 'Link not found.');
  }
  const badFormat = await toolCall(token, 'get_qr_code', { slug: 'qr-agent', format: 'gif' });
  assert.equal(badFormat.isError, true);
  assert.equal(badFormat.content[0].text, 'format must be svg or png.');
  await db.prepare("UPDATE links SET status = 'disabled' WHERE code = ?").bind(theirs.code).run();
  assert.equal((await toolCall(token, 'get_qr_code', { slug: theirs.code })).isError, true);

  // A brand-new link reports 0, never null.
  const fresh = toolJson(await toolCall(token, 'list_links', {})).links.find((l) => l.slug === 'qr-agent');
  assert.equal(fresh.qr_scans, 0);
  assert.equal(toolJson(await toolCall(token, 'link_report', { slug: 'qr-agent' })).qr_scans, 0);

  await scan('qr-agent');
  await waitForClicks('qr-agent', 1);
  await click('qr-agent', { ip: freshIp(), cf: HOME_CF });
  await waitForClicks('qr-agent', 2);
  const listed = toolJson(await toolCall(token, 'list_links', {})).links.find((l) => l.slug === 'qr-agent');
  assert.equal(listed.clicks, 2);
  assert.equal(listed.qr_scans, 1);
  const report = toolJson(await toolCall(token, 'link_report', { slug: 'qr-agent', days: 7 }));
  assert.equal(report.clicks, 2);
  assert.equal(report.qr_scans, 1);
  const summary = toolJson(await toolCall(token, 'clicks_summary', { days: 7 }));
  assert.equal(typeof summary.qr_scans, 'number');
  assert.ok(summary.qr_scans >= 1);
  assert.equal(summary.links.find((l) => l.slug === 'qr-agent').qr_scans, 1);
  assert.equal(summary.qr_scans, summary.links.reduce((sum, l) => sum + l.qr_scans, 0));
});

test('the QR migration only adds one nullable column', async () => {
  const migration = readFileSync(`${ROOT}migrations/0008_qr_src.sql`, 'utf8');
  const schema = readFileSync(`${ROOT}schema.sql`, 'utf8');
  assert.match(migration, /ALTER TABLE clicks ADD COLUMN src TEXT;/);
  assert.doesNotMatch(migration, /\b(DROP|UPDATE|DELETE|CREATE)\b/i);
  assert.equal((migration.replace(/^--.*$/gm, '').match(/;/g) || []).length, 1);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS clicks \([^)]*\bsrc\s+TEXT\s*\)/);
  assert.doesNotMatch(schema, /\bALTER\b/);
});

test('the FAQ and llms.txt describe QR codes', async () => {
  const faq = await (await request('/faq')).text();
  assert.match(faq, /<h2>Does my QR code expire\?<\/h2><p>No\. A Linki QR code is a normal short link/);
  assert.match(faq, /<h2>Is there a watermark\?<\/h2><p>No\.<\/p>/);
  assert.match(faq, /VietQR/);
  assert.match(faq, /Does a Linki QR code work if Linki is offline\?/);
  assert.match(faq, /Linki doesn&#39;t offer custom domains, and it doesn&#39;t record|Linki doesn't offer custom domains, and it doesn't record/);
  assert.doesNotMatch(faq, /or QR codes/);
  const vi = await (await request('/vi')).text();
  assert.match(vi, /<h3>Mã QR có hết hạn không\?<\/h3>/);
  assert.doesNotMatch(vi, /tên miền riêng và mã QR/);
  const llms = await (await request('/llms.txt')).text();
  assert.match(llms, /- Not offered: custom domains\.\n/);
  assert.doesNotMatch(llms, /Not offered:[^\n]*QR/);
  assert.match(llms, /Every short link has a QR code \(SVG and PNG\) that never expires/);
  assert.doesNotMatch(await (await request('/sitemap.xml')).text(), /\/q\/|\/qr\//);
});

// ---------- QR follow-ups ----------

test('a turned-off link shows no QR on its page or its result card', async () => {
  const mine = await createLink({ name: 'qr-hidden' });
  const before = await (await request('/links/qr-hidden', { cookie: mine.cookie })).text();
  assert.match(before, /class="qrcard"/);
  await db.prepare("UPDATE links SET status = 'disabled' WHERE code = ?").bind('qr-hidden').run();

  const detail = await request('/links/qr-hidden', { cookie: mine.cookie });
  assert.equal(detail.status, 200);
  const html = await detail.text();
  assert.equal(html.includes('class="qrcard"'), false);
  assert.equal(html.includes('/qr/qr-hidden.png'), false);
  assert.equal(html.includes('/qr/qr-hidden.svg'), false);
  assert.match(html, /<h1>qr-hidden<\/h1>/); // the rest of the page is still there

  const card = visibleBody(await (await request('/?new=qr-hidden', { cookie: mine.cookie })).text());
  assert.match(card, /<section class="rc"/);
  assert.equal(card.includes('qrbox'), false);
  assert.equal(card.includes('/qr/qr-hidden'), false);
});

test('a rename from the /vi result card comes back to /vi, and English stays on /', async () => {
  const made = await post('/create', { url: 'https://example.com/vi-rename', name: 'vi-rename', lang: 'vi' }, {
    headers: { 'CF-Connecting-IP': freshIp() },
  });
  assert.equal(made.headers.get('Location'), '/vi?new=vi-rename');
  const cookie = `owner=${setCookies(made).owner.value}`;
  const viCard = await (await request('/vi?new=vi-rename', { cookie })).text();
  const viForm = viCard.match(/<form class="rn[^"]*" method="post" action="\/links\/vi-rename\/rename"[\s\S]*?<\/form>/)[0];
  assert.match(viForm, /<input type="hidden" name="lang" value="vi">/);

  // The form post (no script) and the script's JSON post both come back to /vi.
  const plain = await post('/links/vi-rename/rename', { name: 'vi-renamed', back: 'home', lang: 'vi' }, { cookie });
  assert.equal(plain.status, 303);
  assert.equal(plain.headers.get('Location'), '/vi?new=vi-renamed');
  const json = await post('/links/vi-renamed/rename', { name: 'vi-renamed-2', back: 'home', lang: 'vi' }, {
    cookie,
    headers: { Accept: 'application/json' },
  });
  assert.equal(json.status, 200);
  assert.deepEqual(await json.json(), { ok: true, code: 'vi-renamed-2', location: '/vi?new=vi-renamed-2' });
  assert.match(await (await request('/vi?new=vi-renamed-2', { cookie })).text(), /Link ngắn của bạn đã sẵn sàng/);
  // From the detail page the language does not matter.
  const detail = await post('/links/vi-renamed-2/rename', { name: 'vi-renamed-3', back: 'detail', lang: 'vi' }, { cookie });
  assert.equal(detail.headers.get('Location'), '/links/vi-renamed-3');

  // English: no lang field on the card, and the rename lands on /.
  const en = await createLink({ name: 'en-rename' });
  const enCard = await (await request(en.location, { cookie: en.cookie })).text();
  assert.doesNotMatch(enCard, /name="lang"/);
  const enRenamed = await post('/links/en-rename/rename', { name: 'en-renamed', back: 'home' }, { cookie: en.cookie });
  assert.equal(enRenamed.headers.get('Location'), '/?new=en-renamed');
});

test('the recent links list is Vietnamese on /vi and English on /', async () => {
  const mine = await createLink({ name: 'list-today' });
  await createLink({ name: 'list-older', cookie: mine.cookie });
  // 4 Nov 2026, 12:00 UTC, so the date is the same in every time zone the test runs in.
  await db.prepare('UPDATE links SET created_at = ? WHERE code = ?').bind(1793793600, 'list-older').run();
  await click('list-today', { ip: freshIp() });
  await waitForClicks('list-today', 1);

  const vi = visibleBody(await (await request('/vi', { cookie: mine.cookie })).text());
  const viList = vi.slice(vi.indexOf('<h2>Link gần đây</h2>'), vi.indexOf('</aside>') + 8);
  assert.ok(viList.length > 100, 'the /vi page has a recent list');
  assert.match(viList, /<a href="\/links">Xem tất cả<\/a>/);
  assert.match(viList, /<ul class="links" data-deleted="Đã xóa" data-delete-error="Không xóa được link này\.">/);
  assert.match(viList, /<span class="date">Hôm nay<\/span>/);
  assert.match(viList, /<span class="date">4 thg 11<\/span>/);
  assert.match(viList, /<span class="num">1<\/span><span class="cc">lượt click<\/span>/);
  assert.match(viList, /<span class="num">0<\/span><span class="cc">lượt click<\/span>/);
  assert.match(viList, /data-copied="Đã sao chép" aria-label="Sao chép https:\/\/linki\.test\/list-today">Sao chép<\/button>/);
  assert.match(viList, /aria-label="Xóa https:\/\/linki\.test\/list-today">Xóa<\/button>/);
  assert.match(viList, /data-confirm="Xóa link này\? Link ngắn sẽ ngừng hoạt động và lịch sử click sẽ bị xóa\. Không thể hoàn tác\."/);
  assert.match(viList, /<aside class="mcpf" aria-label="Kết nối trợ lý AI">/);
  assert.match(viList, /<strong>Dùng link của bạn từ trợ lý AI\.<\/strong>/);
  assert.match(viList, />(Sao chép link MCP|Lấy link MCP)<\/(button|a)>/);
  assert.match(viList, />Cách kết nối<\/a>/);
  for (const english of ['Today', '4 Nov', 'click', '>Copy<', '>Delete<', 'Copy MCP link', 'Get MCP link', 'Use your links', 'How to connect', 'Delete this link?']) {
    assert.equal(viList.replace(/lượt click|lịch sử click/g, '').includes(english), false, english);
  }

  const en = visibleBody(await (await request('/', { cookie: mine.cookie })).text());
  const enList = en.slice(en.indexOf('<h2>Recent links</h2>'), en.indexOf('</aside>') + 8);
  assert.match(enList, /<ul class="links">/);
  assert.match(enList, /<span class="date">Today<\/span>/);
  assert.match(enList, /<span class="date">4 Nov<\/span>/);
  assert.match(enList, /<span class="cc">click<\/span>/);
  assert.match(enList, /<span class="cc">clicks<\/span>/);
  assert.match(enList, /aria-label="Copy https:\/\/linki\.test\/list-today">Copy<\/button>/);
  assert.match(enList, /aria-label="Delete https:\/\/linki\.test\/list-today">Delete<\/button>/);
  assert.match(enList, /<strong>Use your links from your AI agent\.<\/strong>/);
  for (const vietnamese of ['Hôm nay', 'thg', 'lượt click', 'Sao chép', 'Xóa', 'data-copied', 'data-deleted', 'trợ lý AI']) {
    assert.equal(enList.includes(vietnamese), false, vietnamese);
  }
  // Your links stays English too.
  const links = await (await request('/links', { cookie: mine.cookie })).text();
  assert.match(links, /<ul class="links">/);
  assert.doesNotMatch(visibleBody(links), /Hôm nay|Sao chép|lượt click/);
});

test('/vi form errors and the result-card rename box are Vietnamese; / stays English', async () => {
  const ip = () => ({ headers: { 'CF-Connecting-IP': freshIp() } });
  const viBad = await post('/create', { url: 'not a url', lang: 'vi' }, ip());
  assert.equal(viBad.status, 400);
  const viRaw = await viBad.text();
  assert.match(viRaw, /<html lang="vi">/);
  assert.match(viRaw, /Có vẻ đây không phải là một link hợp lệ\./);
  assert.doesNotMatch(visibleBody(viRaw), /That does not look like a valid URL/);

  const enRaw = await (await post('/create', { url: 'not a url' }, ip())).text();
  assert.match(enRaw, /<html lang="en">/);
  assert.match(enRaw, /That does not look like a valid URL\./);
  assert.doesNotMatch(visibleBody(enRaw), /Có vẻ đây không phải là một link hợp lệ/);

  const viCases = [
    [{ url: '' }, /Dán một link trước\./],
    [{ url: 'javascript:alert(1)' }, /Chỉ hỗ trợ link http, https và link ứng dụng \(như myapp:\/\/\)\./],
    [{ url: 'https://example.com/x', name: '!!' }, /Tên tùy chỉnh cần ít nhất 3 chữ hoặc số\./],
  ];
  for (const [fields, message] of viCases) {
    const html = await (await post('/create', { ...fields, lang: 'vi' }, ip())).text();
    assert.match(html, message);
    assert.match(html, /<html lang="vi">/);
  }
  const enCases = [
    [{ url: '' }, /Paste a URL first\./],
    [{ url: 'javascript:alert(1)' }, /Only http, https, and app links \(like myapp:\/\/\) are supported\./],
    [{ url: 'https://example.com/x', name: '!!' }, /A custom name needs at least 3 letters or numbers\./],
  ];
  for (const [fields, message] of enCases) {
    const html = await (await post('/create', fields, ip())).text();
    assert.match(html, message);
    assert.match(html, /<html lang="en">/);
    assert.doesNotMatch(visibleBody(html), /Dán một link|Chỉ hỗ trợ link|Tên tùy chỉnh cần/);
  }

  const made = await post('/create', { url: 'https://example.com/vi-words', name: 'vi-words', lang: 'vi' }, ip());
  assert.equal(made.headers.get('Location'), '/vi?new=vi-words');
  const cookie = `owner=${setCookies(made).owner.value}`;
  await click('vi-words');
  await waitForClicks('vi-words', 1);
  const viCard = visibleBody(await (await request('/vi?new=vi-words', { cookie })).text());
  const viBox = viCard.slice(viCard.indexOf('<form class="rn'), viCard.indexOf('class="rnmsg"') + 20);
  assert.match(viBox, /data-confirm="Đổi tên\? Địa chỉ cũ vẫn hoạt động và tự chuyển sang tên mới\."/);
  assert.match(viBox, /data-rename-error="Không đổi được tên\."/);
  assert.match(viBox, /aria-label="Đổi tên"/);
  assert.match(viBox, /<button type="submit" class="sv">Lưu<\/button>/);
  assert.doesNotMatch(viBox, /Change the name|Could not change the name|>Save</);

  const en = await createLink({ name: 'en-words' });
  await click('en-words');
  await waitForClicks('en-words', 1);
  const enCard = visibleBody(await (await request(`/?new=${en.code}`, { cookie: en.cookie })).text());
  const enBox = enCard.slice(enCard.indexOf('<form class="rn'), enCard.indexOf('class="rnmsg"') + 20);
  assert.match(enBox, /data-confirm="Change the name\? The old address keeps working and forwards to the new one\."/);
  assert.match(enBox, /aria-label="Change the name"/);
  assert.match(enBox, /<button type="submit" class="sv">Save<\/button>/);
  assert.doesNotMatch(enBox, /Đổi tên|Không đổi được tên|>Lưu</);
  assert.doesNotMatch(enBox, /data-rename-error/);

  const json = { Accept: 'application/json' };
  const takenVi = await post('/links/vi-words/rename', { name: 'en-words', lang: 'vi', back: 'home' }, { cookie, headers: json });
  assert.equal(takenVi.status, 409);
  assert.equal((await takenVi.json()).error, '“en-words” đã được dùng. Hãy thử tên khác.');
  const blankVi = await post('/links/vi-words/rename', { name: '', lang: 'vi' }, { cookie, headers: json });
  assert.equal(blankVi.status, 400);
  assert.equal((await blankVi.json()).error, 'Hãy nhập một tên trước.');

  const takenEn = await post('/links/en-words/rename', { name: 'vi-words', back: 'home' }, { cookie: en.cookie, headers: json });
  assert.equal(takenEn.status, 409);
  assert.equal((await takenEn.json()).error, '“vi-words” is already taken. Try another name.');
  const blankEn = await post('/links/en-words/rename', { name: '' }, { cookie: en.cookie, headers: json });
  assert.equal(blankEn.status, 400);
  assert.equal((await blankEn.json()).error, 'Type a name first.');
});

test('the recent list is one section, and Your links has an empty state for no links', async () => {
  const fresh = visibleBody(await (await request('/')).text());
  assert.equal(fresh.includes('class="recent"'), false);
  assert.equal(fresh.includes('Recent links'), false);

  const mine = await createLink({ name: 'one-left' });
  const home = await (await request('/', { cookie: mine.cookie })).text();
  assert.match(home, /<section class="recent">[\s\S]*<h2>Recent links<\/h2>[\s\S]*<ul class="links">[\s\S]*<aside class="mcpf"/);
  const vi = await (await request('/vi', { cookie: mine.cookie })).text();
  assert.match(vi, /<section class="recent">[\s\S]*<h2>Link gần đây<\/h2>/);
  // Removing the last row is done by the page script, which these tests do not run.
  assert.match(home, /closest\('\.recent'\)/);
  assert.match(home, /textContent = 'No links yet'/);
  assert.match(home, /textContent = 'Create your first link'/);

  const empty = visibleBody(await (await request('/links')).text());
  assert.match(empty, /<div class="empty"><p>No links yet<\/p><a class="button primary" href="\/">Create your first link<\/a><\/div>/);
});

// ---------- safety gate (PR A) ----------

const SAFETY_EN = {
  gambling: "Linki doesn't create short links to online gambling or betting sites. In Vietnam, online gambling is illegal.",
  adult: "Linki doesn't create short links to adult (18+) sites.",
  unsafe: "This address looks unsafe (phishing, scam or malware), so Linki can't shorten it.",
  shortener: 'This is already a short link. Paste the original address so Linki can check where it goes.',
  ip_address: "Links to a bare IP address aren't supported. Use the site's name instead.",
  strikes: 'Too many blocked links from this connection. Try again tomorrow.',
};

function htmlText(text) {
  return text.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

function refuse(url, { ip = freshIp(), lang, worker } = {}) {
  const fields = lang ? { url, lang } : { url };
  if (worker) return workerPost(worker, fields, { ip });
  return post('/create', fields, { headers: { 'CF-Connecting-IP': ip } });
}

// A DNS-over-HTTPS mock for Cloudflare's resolvers. answers maps
// "family host" or "security host" to a JSON body, an HTTP status, or
// { delay } for a slow answer. Anything else is not answered (no network).
function dnsMock(answers) {
  const mock = offlineFetch();
  for (const [key, answer] of Object.entries(answers)) {
    const [resolver, host] = key.split(' ');
    const scope = mock
      .get(`https://${resolver}.cloudflare-dns.com`)
      .intercept({ path: new RegExp(`^/dns-query\\?name=${host.replace(/\./g, '\\.')}&type=A$`) });
    if (typeof answer === 'number') scope.reply(answer, 'error').persist();
    else if (answer.delay) scope.reply(200, { Status: 0, Answer: [{ type: 1, data: '1.2.3.4' }] }).delay(answer.delay).persist();
    else scope.reply(200, answer, { headers: { 'content-type': 'application/dns-json' } }).persist();
  }
  return mock;
}
const DNS_FILTERED = { Status: 0, Answer: [{ name: 'x', type: 1, TTL: 60, data: '0.0.0.0' }], Comment: ['EDE(17): Filtered'] };
const DNS_CLEAN = { Status: 0, Answer: [{ name: 'x', type: 1, TTL: 60, data: '93.184.215.14' }] };

test('A1: every bad sentinel is refused with 422 and its reason, and nothing is stored', async () => {
  const cases = { gambling: SAFETY_EN.gambling, adult: SAFETY_EN.adult, phishing: SAFETY_EN.unsafe, malware: SAFETY_EN.unsafe };
  for (const [name, copy] of Object.entries(cases)) {
    const res = await refuse(`https://${name}.safetytest.example/x`);
    assert.equal(res.status, 422, name);
    const html = htmlText(await res.text());
    assert.ok(html.includes(copy), name);
    // The appeal link carries the refused host only, never the full address.
    assert.ok(html.includes(`<p class="appeal"><a href="/report?type=appeal&host=${name}.safetytest.example" rel="nofollow">Think this is a mistake? Tell us.</a></p>`), name);
    assert.match(html, /id="url"[^>]*aria-invalid="true"/);
    assert.equal(res.headers.get('Location'), null);
  }
  assert.equal(await count("SELECT COUNT(*) AS n FROM links WHERE dest_host LIKE '%safetytest.example' AND dest_host != 'ok.safetytest.example'"), 0);
  const { results } = await db
    .prepare("SELECT host, category, source, via FROM safety_events WHERE event = 'create_blocked' AND host IN ('gambling.safetytest.example', 'adult.safetytest.example', 'phishing.safetytest.example', 'malware.safetytest.example')")
    .all();
  assert.deepEqual(new Set(results.map((r) => `${r.host} ${r.category} ${r.source} ${r.via}`)), new Set([
    'gambling.safetytest.example gambling sentinel web',
    'adult.safetytest.example adult sentinel web',
    'phishing.safetytest.example phishing sentinel web',
    'malware.safetytest.example malware sentinel web',
  ]));
  // The host is kept, never the full URL.
  assert.equal(await count("SELECT COUNT(*) AS n FROM safety_events WHERE detail LIKE '%/x%' OR host LIKE '%/%'"), 0);
});

test('A1 on /vi: the refusal and the appeal line are Vietnamese', async () => {
  const res = await refuse('https://gambling.safetytest.example/', { lang: 'vi' });
  assert.equal(res.status, 422);
  const html = await res.text();
  assert.match(html, /Linki không tạo link rút gọn cho các trang cá cược, cá độ hay đánh bạc trực tuyến\. Tại Việt Nam, đánh bạc trực tuyến là bất hợp pháp\./);
  assert.match(html, /Bạn nghĩ đây là nhầm lẫn\? Báo cho chúng tôi\./);
  assert.doesNotMatch(html, /online gambling|Think this is a mistake/);
  for (const [url, copy] of [
    ['https://bit.ly/abc', 'Đây đã là link rút gọn. Hãy dán địa chỉ gốc để Linki kiểm tra link dẫn đến đâu.'],
    ['http://8.8.8.8/', 'Link dùng địa chỉ IP không được hỗ trợ. Hãy dùng tên trang web.'],
    ['https://adult.safetytest.example/', 'Linki không tạo link rút gọn cho các trang nội dung người lớn (18+).'],
    ['https://phishing.safetytest.example/', 'Địa chỉ này có dấu hiệu không an toàn (lừa đảo, giả mạo hoặc mã độc) nên Linki không thể rút gọn.'],
  ]) {
    const vi = await refuse(url, { lang: 'vi' });
    assert.equal(vi.status, 422, url);
    assert.ok((await vi.text()).includes(copy), url);
  }
});

test('A2: a clean sentinel is created with its host and check time', async () => {
  const { code, location } = await createLink({ url: 'https://ok.safetytest.example/' });
  assert.match(location, /^\/\?new=/);
  const row = await db.prepare('SELECT dest_host, status, safety_checked_at, safety_category FROM links WHERE code = ?').bind(code).first();
  assert.equal(row.dest_host, 'ok.safetytest.example');
  assert.equal(row.status, 'active');
  assert.equal(row.safety_category, null);
  assert.ok(row.safety_checked_at > 0, 'a sentinel needs no DNS, so the check is complete');
  const www = await createLink({ url: 'https://WWW.Example.COM./Page' });
  assert.equal((await db.prepare('SELECT dest_host FROM links WHERE code = ?').bind(www.code).first()).dest_host, 'example.com');
});

test('A6: when the DNS check cannot answer, the link is made and left for the daily check', async () => {
  // The suite has no network, so the DNS question fails at once: fail open.
  const { code } = await createLink({ url: 'https://unknown-honest-site.net/page' });
  const row = await db.prepare('SELECT status, safety_checked_at FROM links WHERE code = ?').bind(code).first();
  assert.deepEqual({ ...row }, { status: 'active', safety_checked_at: null });
});

test('A3: the connector refuses with a structured error an agent can explain', async () => {
  const { cookie } = await createLink();
  const token = setCookies(await request('/links', { cookie })).mcp.value;
  const res = await mf.dispatchFetch(`${ORIGIN}/mcp/${token}`, {
    method: 'POST',
    cf: HOME_CF,
    headers: { 'User-Agent': BROWSER_UA, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_link', arguments: { url: 'https://gambling.safetytest.example/' } } }),
  });
  const raw = await res.text();
  assert.equal((raw.match(/"blocked_destination"/g) || []).length >= 1, true);
  const result = JSON.parse(raw).result;
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, {
    error: 'blocked_destination',
    category: 'gambling',
    message: SAFETY_EN.gambling,
    message_vi: 'Linki không tạo link rút gọn cho các trang cá cược, cá độ hay đánh bạc trực tuyến. Tại Việt Nam, đánh bạc trực tuyến là bất hợp pháp.',
    appeal_url: `${ORIGIN}/report?type=appeal&host=gambling.safetytest.example`,
  });
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  // The UTM path checks the destination first, and refuses the same way.
  const tagged = await toolCall(token, 'create_link', { url: 'https://bit.ly/abc', utm_source: 'threads' });
  assert.equal(tagged.isError, true);
  assert.equal(tagged.structuredContent.category, 'shortener');
  const ip = await toolCall(token, 'create_link', { url: 'http://192.168.1.1/' });
  assert.equal(ip.structuredContent.category, 'ip_address');
  // The tool says what it checks and that it never opens the page.
  const { json } = await rpc(token, 'tools/list', {});
  const create = json.result.tools.find((t) => t.name === 'create_link');
  assert.match(create.description, /blocked_destination/);
  assert.match(create.description, /never opens the destination page/);
  assert.deepEqual(create.outputSchema.anyOf, [{ required: ['slug', 'short_url', 'destination'] }, { required: ['error', 'category', 'message'] }]);
});

test('A4: IP addresses, private or public, and other short-link services are refused', async () => {
  const ip = freshIp();
  for (const url of ['http://127.0.0.1/', 'http://192.168.1.1/', 'http://8.8.8.8/', 'http://2130706433/', 'http://0x7f.0.0.1/', 'http://[::1]/']) {
    const res = await refuse(url, { ip });
    assert.equal(res.status, 422, url);
    assert.ok(htmlText(await res.text()).includes(SAFETY_EN.ip_address), url);
  }
  for (const url of ['https://bit.ly/abc', 'https://tinyurl.com/abc', 't.co/x', 'https://www.rebrand.ly/x']) {
    const res = await refuse(url, { ip });
    assert.equal(res.status, 422, url);
    assert.ok(htmlText(await res.text()).includes(SAFETY_EN.shortener), url);
  }
  const lookalike = await refuse('https://xn--pypal-4ve.com/login', { ip });
  assert.equal(lookalike.status, 422);
  assert.match(htmlText(await lookalike.text()), /mixes letters from different alphabets/);
  // L0 refusals are input checks, not strikes: the same address can still create.
  assert.equal((await post('/create', { url: 'https://example.com/after-l0' }, { headers: { 'CF-Connecting-IP': ip } })).status, 303);
});

test('A5: a clean host with a bad URL in its query is refused', async () => {
  for (const url of [
    'https://ok.safetytest.example/r?u=https%3A%2F%2Fgambling.safetytest.example%2F',
    'https://www.google.com/url?q=https://fb88.com/',
    'https://ok.safetytest.example/r?next=https%253A%252F%252Fadult.safetytest.example',
  ]) {
    const res = await refuse(url);
    assert.equal(res.status, 422, url);
  }
  const row = await db.prepare("SELECT host, detail FROM safety_events WHERE event = 'create_blocked' AND host = 'fb88.com' ORDER BY id DESC").first();
  assert.equal(row.detail, 'embedded list:fb88.com');
});

test('A7: the bundled lists refuse listed gambling brands at creation', async () => {
  for (const host of ['fb88.com', 'w88.com', 'bong88.com', 'm.bet365.com']) {
    const res = await refuse(`https://${host}/`);
    assert.equal(res.status, 422, host);
    assert.ok(htmlText(await res.text()).includes(SAFETY_EN.gambling), host);
  }
  for (const host of ['bongdaplus.vn', 'vietlott.vn', 'essex.ac.uk', 'alphabet.com']) {
    assert.equal((await post('/create', { url: `https://${host}/` }, { headers: { 'CF-Connecting-IP': freshIp() } })).status, 303, host);
  }
});

test('A1 from one address: test sentinels are recorded but are never strikes', async () => {
  const ip = freshIp();
  for (let i = 0; i < 2; i++) {
    for (const name of ['gambling', 'adult', 'phishing', 'malware']) {
      assert.equal((await refuse(`https://${name}.safetytest.example/x`, { ip })).status, 422, name);
    }
  }
  assert.equal((await post('/create', { url: 'https://ok.safetytest.example/' }, { headers: { 'CF-Connecting-IP': ip } })).status, 303);
});

test('A14: three refused links in 24 hours stop that address, even for a clean link', async () => {
  const ip = freshIp();
  for (const host of ['fb88.com', 'w88.com', 'bong88.com']) assert.equal((await refuse(`https://${host}/`, { ip })).status, 422);
  const blocked = await post('/create', { url: 'https://example.com/clean' }, { headers: { 'CF-Connecting-IP': ip } });
  assert.equal(blocked.status, 429);
  assert.ok(htmlText(await blocked.text()).includes(SAFETY_EN.strikes));
  const vi = await post('/create', { url: 'https://example.com/clean', lang: 'vi' }, { headers: { 'CF-Connecting-IP': ip } });
  assert.match(await vi.text(), /Có quá nhiều link bị chặn từ kết nối này\. Vui lòng thử lại vào ngày mai\./);
  // Another address is not affected, and old strikes expire after 24 hours.
  assert.equal((await post('/create', { url: 'https://example.com/clean' }, { headers: { 'CF-Connecting-IP': freshIp() } })).status, 303);
  await db.prepare("UPDATE safety_events SET ts = ts - 90000 WHERE event = 'create_blocked' AND creator_hash = (SELECT creator_hash FROM safety_events WHERE event = 'create_blocked' ORDER BY id DESC LIMIT 1)").run();
  assert.equal((await post('/create', { url: 'https://example.com/clean' }, { headers: { 'CF-Connecting-IP': ip } })).status, 303);
});

test('A14 for agents: strikes count per connector and say so in the structured error', async () => {
  const { cookie } = await createLink();
  const token = setCookies(await request('/links', { cookie })).mcp.value;
  for (const host of ['fb88.com', 'nhacaiuytin.com', 'abc.casino']) assert.equal((await toolCall(token, 'create_link', { url: `https://${host}/` })).isError, true);
  const fourth = await toolCall(token, 'create_link', { url: 'https://example.com/fine' });
  assert.equal(fourth.isError, true);
  assert.equal(fourth.structuredContent.error, 'too_many_blocked');
  assert.equal(fourth.structuredContent.message, SAFETY_EN.strikes);
});

test('A8: a turned-off link shows the blocked page, no destination, no QR and no click', async () => {
  const { code } = await createLink({ url: 'https://example.com/secret-destination-path' });
  await db.prepare("UPDATE links SET status = 'blocked', safety_category = 'gambling' WHERE code = ?").bind(code).run();
  for (const path of [`/${code}`, `/q/${code}`]) {
    const res = await request(path, { headers: { 'CF-Connecting-IP': freshIp() } });
    assert.equal(res.status, 403, path);
    assert.equal(res.headers.get('Location'), null, path);
    assert.equal(res.headers.get('X-Robots-Tag'), 'noindex, nofollow');
    assert.equal(res.headers.get('Referrer-Policy'), 'no-referrer');
    const html = htmlText(await res.text());
    assert.doesNotMatch(html, /secret-destination-path|example\.com/);
    assert.match(html, /<h1>This link has been turned off\.<\/h1>/);
    assert.match(html, /may lead to gambling content\. Nothing was opened\./);
    assert.match(html, /<h2>Link này đã bị tắt\.<\/h2>/);
    assert.match(html, /có thể dẫn đến nội dung cá cược\./);
    assert.match(html, /name="robots" content="noindex"/);
    assert.match(html, new RegExp(`Report this link`));
  }
  assert.equal(await count('SELECT COUNT(*) AS n FROM clicks WHERE code = ?', code), 0);
  assert.equal((await request(`/qr/${code}.png`)).status, 404);
  assert.equal((await request(`/qr/${code}.svg`)).status, 404);
  // Vietnamese first when the browser asks for it; an unknown reason says "unsafe".
  await db.prepare("UPDATE links SET safety_category = NULL WHERE code = ?").bind(code).run();
  const vi = await request(`/${code}`, { headers: { 'Accept-Language': 'vi-VN,vi;q=0.9,en;q=0.8' } });
  const viHtml = htmlText(await vi.text());
  assert.match(viHtml, /<html lang="vi">/);
  assert.ok(viHtml.indexOf('Link này đã bị tắt.') < viHtml.indexOf('This link has been turned off.'));
  assert.match(viHtml, /<h1>Link này đã bị tắt\.<\/h1>/);
  assert.match(viHtml, /nội dung không an toàn/);
  assert.match(viHtml, /may lead to unsafe content/);
  // Any other non-active status keeps the old 410, still with no Location.
  await db.prepare("UPDATE links SET status = 'off' WHERE code = ?").bind(code).run();
  const other = await request(`/${code}`);
  assert.equal(other.status, 410);
  assert.equal(other.headers.get('Location'), null);
});

test('the blocked page sends the same security policy as every page', async () => {
  const { code } = await createLink({ url: 'https://example.com/csp' });
  await db.prepare("UPDATE links SET status = 'blocked' WHERE code = ?").bind(code).run();
  const strip = (csp) => csp.replace(/'nonce-[A-Za-z0-9_-]+'/, "'nonce-x'");
  const home = strip((await request('/')).headers.get('Content-Security-Policy'));
  assert.equal(strip((await request(`/${code}`)).headers.get('Content-Security-Policy')), home);
  // The policy on / is exactly what it was before the safety gate.
  assert.equal(
    home,
    "default-src 'none'; script-src 'nonce-x' https://*.googletagmanager.com; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: https://*.google-analytics.com https://*.googletagmanager.com; connect-src 'self' https://*.google-analytics.com https://*.analytics.google.com https://*.googletagmanager.com; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
  );
});

test('admin rows win: an allow row beats the lists, and a block row refuses with its category', async () => {
  const now = Math.floor(Date.now() / 1000);
  await db.batch([
    db.prepare("INSERT INTO safety_domains (host, verdict, category, source, note, created_at, updated_at) VALUES ('w88.com', 'allow', NULL, 'admin', 'test', ?, ?)").bind(now, now),
    db.prepare("INSERT INTO safety_domains (host, verdict, category, source, note, created_at, updated_at) VALUES ('admin-blocked.example', 'block', 'adult', 'admin', 'test', ?, ?)").bind(now, now),
  ]);
  const { code } = await createLink({ url: 'https://www.w88.com/' });
  assert.equal(await goesTo(code), 'https://www.w88.com/');
  const res = await refuse('https://cdn.admin-blocked.example/x');
  assert.equal(res.status, 422);
  assert.ok(htmlText(await res.text()).includes(SAFETY_EN.adult));
});

test('weak signals are only logged (shadow mode), and the link is made', async () => {
  const { code } = await createLink({ url: 'https://vip88.club/' });
  assert.equal((await db.prepare('SELECT status FROM links WHERE code = ?').bind(code).first()).status, 'active');
  const row = await db.prepare("SELECT category, detail FROM safety_events WHERE event = 'shadow' AND host = 'vip88.club'").first();
  assert.match(row.detail, /weak tld:club,word:vip \(would review\)/);
});

test('SAFETY_MODE log records would-be refusals and makes the link; off skips the lists but not L0', async () => {
  await withWorker({ SAFETY_MODE: 'log' }, async (worker, database) => {
    const res = await refuse('https://gambling.safetytest.example/', { worker });
    assert.equal(res.status, 303);
    const row = await database.prepare("SELECT event, category, detail FROM safety_events WHERE host = 'gambling.safetytest.example'").first();
    assert.deepEqual([row.event, row.category], ['shadow', 'gambling']);
    assert.match(row.detail, /would block/);
  });
  await withWorker({ SAFETY_MODE: 'off' }, async (worker, database) => {
    assert.equal((await refuse('https://fb88.com/', { worker })).status, 303);
    assert.equal((await refuse('https://bit.ly/x', { worker })).status, 422);
    assert.equal((await database.prepare('SELECT COUNT(*) AS n FROM safety_events').first()).n, 0);
  });
});

test('DNS: 1.1.1.3 alone means adult, both resolvers mean malware, and a slow or failed answer fails open', async () => {
  const mock = dnsMock({
    'family adult-w.mockdns.net': DNS_FILTERED,
    'security adult-w.mockdns.net': DNS_CLEAN,
    'family bad-w.mockdns.net': DNS_FILTERED,
    'security bad-w.mockdns.net': DNS_FILTERED,
    'family fine-w.mockdns.net': DNS_CLEAN,
    'family slow-w.mockdns.net': { delay: 1500 },
    'family down-w.mockdns.net': 503,
  });
  await withWorker({}, async (worker, database) => {
    const adult = await refuse('https://adult-w.mockdns.net/', { worker });
    assert.equal(adult.status, 422);
    assert.ok(htmlText(await adult.text()).includes(SAFETY_EN.adult));
    const bad = await refuse('https://bad-w.mockdns.net/', { worker });
    assert.equal(bad.status, 422);
    assert.ok(htmlText(await bad.text()).includes(SAFETY_EN.unsafe));
    const events = await database.prepare("SELECT host, category, source, detail FROM safety_events WHERE event = 'create_blocked' ORDER BY id").all();
    assert.deepEqual(events.results.map((r) => `${r.host} ${r.category} ${r.source} ${r.detail}`), [
      'adult-w.mockdns.net adult dns dns:family',
      'bad-w.mockdns.net malware dns dns:security',
    ]);
    const checkedAt = async (url) => {
      const res = await refuse(url, { worker });
      assert.equal(res.status, 303, url);
      const code = res.headers.get('Location').match(/new=([a-z0-9-]+)/)[1];
      return (await database.prepare('SELECT safety_checked_at FROM links WHERE code = ?').bind(code).first()).safety_checked_at;
    };
    assert.ok((await checkedAt('https://fine-w.mockdns.net/')) > 0);
    const started = Date.now();
    assert.equal(await checkedAt('https://slow-w.mockdns.net/'), null);
    assert.ok(Date.now() - started < 1400, 'the 700 ms deadline does not wait for the slow resolver');
    assert.equal(await checkedAt('https://down-w.mockdns.net/'), null);
  }, mock);
});

test('the daily job re-checks old links, blocks for the next click, and leaves admin decisions alone', async () => {
  const mock = dnsMock({
    'family adult-r.mockdns.net': DNS_FILTERED,
    'security adult-r.mockdns.net': DNS_CLEAN,
    'family clean-r.mockdns.net': DNS_CLEAN,
    'family down-r.mockdns.net': 503,
  });
  await withWorker({}, async (worker, database) => {
    const now = Math.floor(Date.now() / 1000);
    const rows = [
      // code, destination, dest_host, safety_source, safety_checked_at
      ['old-list', 'https://www.fb88.com/promo', null, null, null],
      ['old-admin', 'https://w88.com/', 'w88.com', 'admin', null],
      ['old-dns', 'https://adult-r.mockdns.net/', 'adult-r.mockdns.net', null, now - 8 * 86400],
      ['old-clean', 'https://clean-r.mockdns.net/', 'clean-r.mockdns.net', null, null],
      ['old-down', 'https://down-r.mockdns.net/', 'down-r.mockdns.net', null, null],
      ['old-short', 'https://bit.ly/abc', 'bit.ly', null, null],
      ['old-embed', 'https://shopee.vn/?r=https%3A%2F%2Fbong88.com', 'shopee.vn', null, null],
      ['old-app', 'chotot-app://www.fb88.com/promo', null, null, null],
      ['old-app-embed', 'myapp://open?u=https://bong88.com/', null, null, null],
      ['old-action', 'myapp://open/123', null, null, null],
      ['fresh-bad', 'https://jun88.club/', 'jun88.club', null, now - 3600],
    ];
    await database.batch(rows.map(([code, destination, host, source, checked]) =>
      database.prepare('INSERT INTO links (code, owner_id, destination, created_at, creator_hash, dest_host, safety_source, safety_checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(code, 'owner-x', destination, now - 30 * 86400, 'creator-x', host, source, checked)
    ));
    const runner = await worker.getWorker();
    await runner.scheduled({ cron: '17 3 * * *' });
    const state = async (code) => ({ ...(await database.prepare('SELECT status, safety_category, safety_source, dest_host, safety_checked_at FROM links WHERE code = ?').bind(code).first()) });
    await waitFor(async () => (await state('old-dns')).status === 'blocked', 'DNS re-check blocked the link');
    assert.deepEqual(await state('old-list'), { status: 'blocked', safety_category: 'gambling', safety_source: 'rescan', dest_host: 'fb88.com', safety_checked_at: (await state('old-list')).safety_checked_at });
    assert.equal((await state('old-dns')).safety_category, 'adult');
    assert.equal((await state('old-embed')).status, 'blocked');
    assert.equal((await state('old-admin')).status, 'active', 'an admin decision is final');
    assert.equal((await state('fresh-bad')).status, 'active', 'checked within 7 days: not due');
    assert.equal((await state('old-short')).status, 'active', 'an old link to another shortener is not turned off after the fact');
    assert.deepEqual(
      { status: (await state('old-app')).status, category: (await state('old-app')).safety_category, host: (await state('old-app')).dest_host },
      { status: 'blocked', category: 'gambling', host: 'fb88.com' }
    );
    const appEmbed = await state('old-app-embed');
    assert.equal(appEmbed.status, 'blocked');
    assert.equal(appEmbed.dest_host, 'open', 'the app action stays the host; the embedded site is what was blocked');
    const action = await state('old-action');
    assert.equal(action.status, 'active');
    assert.equal(action.dest_host, 'open');
    assert.ok(action.safety_checked_at >= now, 'an app action with no domain is checked without DNS');
    const clean = await state('old-clean');
    assert.equal(clean.status, 'active');
    assert.ok(clean.safety_checked_at >= now);
    assert.equal((await state('old-down')).safety_checked_at, null, 'no DNS answer: still due tomorrow');
    const events = await database.prepare("SELECT code, host, category, source, via, detail FROM safety_events WHERE event = 'rescan_blocked' ORDER BY code").all();
    assert.deepEqual(events.results.map((r) => `${r.code} ${r.host} ${r.category} ${r.source} ${r.via} ${r.detail}`), [
      'old-app fb88.com gambling list cron list:fb88.com',
      'old-app-embed bong88.com gambling list cron embedded list:bong88.com',
      'old-dns adult-r.mockdns.net adult dns cron dns:family',
      'old-embed bong88.com gambling list cron embedded list:bong88.com',
      'old-list fb88.com gambling list cron list:fb88.com',
    ]);
    // The next click sees the block.
    const res = await worker.dispatchFetch(`${ORIGIN}/old-list`, { redirect: 'manual', headers: { 'User-Agent': BROWSER_UA } });
    assert.equal(res.status, 403);
    assert.equal(res.headers.get('Location'), null);
  }, mock);
});

test('the daily job checks hundreds of links in a few writes and asks DNS at most 30 times', async () => {
  // 230 clean links on hosts that need no DNS, plus 60 distinct hosts that do.
  const answers = {};
  for (let i = 0; i < 60; i++) answers[`family h${i}.mockdns.net`] = DNS_CLEAN;
  const mock = dnsMock(answers);
  await withWorker({}, async (worker, database) => {
    const now = Math.floor(Date.now() / 1000);
    const insert = (code, destination, host) =>
      database.prepare('INSERT INTO links (code, owner_id, destination, created_at, creator_hash, dest_host) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(code, 'owner-x', destination, now - 30 * 86400, 'creator-x', host);
    const rows = [];
    for (let i = 0; i < 230; i++) rows.push(insert(`bulk-${i}`, `https://example.org/p/${i}`, 'example.org'));
    for (let i = 0; i < 60; i++) rows.push(insert(`dns-${i}`, `https://h${i}.mockdns.net/`, `h${i}.mockdns.net`));
    await database.batch(rows);
    const runner = await worker.getWorker();
    await runner.scheduled({ cron: '17 3 * * *' });
    const checked = async (prefix) =>
      (await database.prepare("SELECT COUNT(*) AS n FROM links WHERE code LIKE ? AND safety_checked_at IS NOT NULL").bind(`${prefix}%`).first()).n;
    await waitFor(async () => (await checked('bulk-')) === 230, 'every clean link was marked checked');
    const asked = await checked('dns-');
    assert.ok(asked > 0 && asked <= 30, `DNS answers used: ${asked}`);
    const left = await database.prepare("SELECT COUNT(*) AS n FROM links WHERE code LIKE 'dns-%' AND safety_checked_at IS NULL").first();
    assert.equal(left.n, 60 - asked, 'the rest stay due for tomorrow');
  }, mock);
});

test('the safety migration only adds, matches schema.sql, and schema.sql can run twice', async () => {
  const migration = readFileSync(`${ROOT}migrations/0009_safety.sql`, 'utf8');
  const code = migration.replace(/^--.*$/gm, '');
  assert.doesNotMatch(code, /\b(DROP|DELETE)\b/i);
  const statements = (sql) => sql.replace(/^--.*$/gm, '').split(';').map((part) => part.trim()).filter(Boolean);
  for (const statement of statements(code)) {
    assert.match(statement, /^(ALTER TABLE links ADD COLUMN \w+ (TEXT|INTEGER)|CREATE (TABLE|INDEX) IF NOT EXISTS|UPDATE links SET dest_host = )/, statement.slice(0, 60));
    if (statement.startsWith('UPDATE')) assert.match(statement, /WHERE dest_host IS NULL/);
  }
  const fresh = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response(); } }', compatibilityDate: '2025-01-01', d1Databases: { DB: 'linki-schema-only' } });
  try {
    const schemaDb = await fresh.getD1Database('DB');
    const schema = readFileSync(`${ROOT}schema.sql`, 'utf8');
    for (let pass = 0; pass < 2; pass++) for (const statement of statements(schema)) await schemaDb.prepare(statement).run();
    const columns = async (database, table) =>
      (await database.prepare(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('${table}') ORDER BY name`).all()).results;
    for (const table of ['links', 'safety_domains', 'abuse_reports', 'safety_events']) {
      assert.deepEqual(await columns(schemaDb, table), await columns(db, table), table);
    }
    const indexes = async (database) =>
      (await database.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()).results.map((r) => r.name);
    assert.deepEqual(await indexes(schemaDb), await indexes(db));
  } finally {
    await fresh.dispose();
  }
});

test('no code path deletes safety rows, and links and clicks keep only their old deletes', () => {
  const deletes = [];
  for (const file of ['src/index.js', 'src/safety.js', 'src/bloom.js', 'src/safety-terms.js', 'src/qr.js']) {
    const text = readFileSync(`${ROOT}${file}`, 'utf8');
    for (const match of text.matchAll(/DELETE\s+FROM\s+(\w+)/gi)) deletes.push(`${file} ${match[1]}`);
  }
  for (const entry of deletes) assert.doesNotMatch(entry, /safety_domains|abuse_reports|safety_events/, entry);
  // The owner's own delete (links, clicks) and the 400-day click prune existed
  // before the safety gate. A new delete of links or clicks fails this test.
  assert.deepEqual(deletes.filter((d) => / (links|clicks)$/.test(d)).sort(), [
    'src/index.js clicks',
    'src/index.js clicks',
    'src/index.js links',
  ]);
});

test('safety names are reserved and cannot be claimed as a short link', async () => {
  for (const name of ['safety', 'report', 'abuse', 'trust', 'blocked', 'preview', 'check']) {
    const { code } = await createLink({ name });
    assert.notEqual(code, name);
    assert.match(code, new RegExp(`^${name}-[a-z2-9]{2}$`));
  }
});

test('a renamed link keeps its safety fields, and deleting a blocked link keeps the evidence', async () => {
  const { code, cookie } = await createLink({ url: 'https://example.com/evidence', name: 'evidence-a' });
  const renamed = await post(`/links/${code}/rename`, { name: 'evidence-b' }, { cookie });
  assert.equal(renamed.status, 303);
  assert.equal((await db.prepare("SELECT dest_host FROM links WHERE code = 'evidence-b'").first()).dest_host, 'example.com');
  await db.batch([
    db.prepare("UPDATE links SET status = 'blocked', safety_category = 'gambling', safety_source = 'admin' WHERE code = 'evidence-b'"),
    db.prepare("INSERT INTO safety_events (ts, event, via, code, host, category, source) VALUES (?, 'admin_block', 'admin', 'evidence-b', 'example.com', 'gambling', 'admin')").bind(Math.floor(Date.now() / 1000)),
  ]);
  assert.equal((await post('/links/evidence-b/delete', {}, { cookie })).status, 303);
  assert.equal(await count("SELECT COUNT(*) AS n FROM links WHERE code = 'evidence-b'"), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM safety_events WHERE code = 'evidence-b'"), 1);
});

// ---------- safety: people and trust (PR B) ----------

const ADMIN_TEST_KEY = 'throwaway-admin-key-for-tests';

// Page text with entities decoded and no-break spaces as plain spaces.
function plain(html) {
  return htmlText(html).replace(/&nbsp;|\u00A0/g, ' ');
}

function reportPost(fields, { ip = freshIp(), path = '/report', worker, origin = ORIGIN } = {}) {
  const init = {
    method: 'POST',
    redirect: 'manual',
    cf: HOME_CF,
    body: new URLSearchParams(fields).toString(),
    headers: { 'User-Agent': BROWSER_UA, 'Content-Type': 'application/x-www-form-urlencoded', Origin: origin, 'CF-Connecting-IP': ip },
  };
  return (worker || mf).dispatchFetch(`${ORIGIN}${path}`, init);
}

async function adminRpc(worker, key, method, params = {}) {
  const res = await worker.dispatchFetch(`${ORIGIN}/mcp-admin/${key}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await res.text();
  return { res, json: /json/.test(res.headers.get('Content-Type') || '') && text ? JSON.parse(text) : null };
}

async function adminCall(worker, name, args = {}) {
  const { json } = await adminRpc(worker, ADMIN_TEST_KEY, 'tools/call', { name, arguments: args });
  return json.result;
}

async function linkState(database, code) {
  return { ...(await database.prepare('SELECT status, safety_category, safety_source FROM links WHERE code = ?').bind(code).first()) };
}

test('A9: a link under review shows "check before you continue", with no redirect, no QR and no click', async () => {
  const { code } = await createLink({ url: 'https://review.safetytest.example/page' });
  assert.deepEqual(await linkState(db, code), { status: 'review', safety_category: 'other', safety_source: 'sentinel' });
  const event = await db.prepare("SELECT event FROM safety_events WHERE host = 'review.safetytest.example' ORDER BY id DESC").first();
  assert.equal(event.event, 'create_review');
  for (const path of [`/${code}`, `/q/${code}`]) {
    const res = await click(path.slice(1), { ip: freshIp() });
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get('Location'), null, path);
    assert.equal(res.headers.get('X-Robots-Tag'), 'noindex, nofollow');
    assert.equal(res.headers.get('Referrer-Policy'), 'no-referrer');
    const html = plain(await res.text());
    assert.match(html, /<h1>Check before you continue\.<\/h1>/);
    assert.match(html, /This link goes to <strong>review\.safetytest\.example<\/strong>\. Linki couldn't confirm it is safe yet\./);
    assert.match(html, /<a class="button primary" href="\/" data-back>Go back<\/a>/);
    assert.ok(html.includes(`href="${path}?go=1" rel="nofollow noreferrer">Continue to review.safetytest.example</a>`), path);
    assert.doesNotMatch(html, /href="https:\/\/review\.safetytest\.example/, 'the destination is never a link on the page');
    assert.doesNotMatch(html, /http-equiv="refresh"/);
  }
  assert.equal((await request(`/qr/${code}.png`)).status, 404);
  assert.equal((await request(`/qr/${code}.svg`)).status, 404);
  // Continue goes through Linki and is still not counted.
  const go = await click(`${code}?go=1`, { ip: freshIp() });
  assert.equal(go.status, 302);
  assert.equal(go.headers.get('Location'), 'https://review.safetytest.example/page');
  assert.equal(go.headers.get('Referrer-Policy'), 'no-referrer');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(await count('SELECT COUNT(*) AS n FROM clicks WHERE code = ?', code), 0);
  const vi = plain(await (await request(`/${code}`, { headers: { 'Accept-Language': 'vi-VN,vi;q=0.9' } })).text());
  assert.match(vi, /<html lang="vi">/);
  assert.match(vi, /<h1>Kiểm tra trước khi tiếp tục\.<\/h1>/);
  assert.match(vi, /Link này dẫn đến <strong>review\.safetytest\.example<\/strong>\. Linki chưa xác nhận được là an toàn\./);
  assert.match(vi, />Quay lại<\/a>/);
  assert.match(vi, />Tiếp tục đến review\.safetytest\.example<\/a>/);
});

test('blocked and review links never send a Location, on any public path', async () => {
  const { code } = await createLink({ url: 'https://example.com/never-location' });
  for (const status of ['blocked', 'review']) {
    await db.prepare('UPDATE links SET status = ? WHERE code = ?').bind(status, code).run();
    for (const path of [`/${code}`, `/q/${code}`, `/${code}+`, `/${code}%2B`]) {
      const res = await request(path, { headers: { 'CF-Connecting-IP': freshIp() } });
      assert.equal(res.headers.get('Location'), null, `${status} ${path}`);
    }
  }
});

test('two weak signals put a new link under review once SAFETY_WEAK is review', async () => {
  await withWorker({ SAFETY_WEAK: 'review' }, async (worker, database) => {
    const res = await refuse('https://vip88.club/', { worker });
    assert.equal(res.status, 303);
    const code = res.headers.get('Location').match(/new=([a-z0-9-]+)/)[1];
    assert.deepEqual(await linkState(database, code), { status: 'review', safety_category: null, safety_source: 'heuristic' });
  });
});

test('A10: the report page is Vietnamese on /vi, noindex, and refuses a link it cannot find', async () => {
  const en = await request('/report');
  assert.equal(en.status, 200);
  assert.equal(en.headers.get('X-Robots-Tag'), 'noindex, nofollow');
  const enHtml = plain(await en.text());
  assert.match(enHtml, /<h1>Report a link<\/h1>/);
  assert.match(enHtml, /We don't turn a link off on one report, we review it\./);
  for (const option of ['Gambling or betting', 'Adult content', 'Phishing or scam', 'Malware', 'Other', 'Blocked by mistake']) assert.ok(enHtml.includes(`>${option}</option>`), option);
  assert.match(enHtml, /name="robots" content="noindex"/);
  const vi = plain(await (await request('/vi/report')).text());
  assert.match(vi, /<html lang="vi">/);
  assert.match(vi, /<h1>Báo cáo link<\/h1>/);
  assert.match(vi, /Một báo cáo chưa đủ để tắt link ngay, chúng tôi sẽ xem xét\./);
  for (const option of ['Cá cược, cá độ', 'Nội dung người lớn', 'Lừa đảo', 'Mã độc', 'Khác', 'Bị chặn nhầm']) assert.ok(vi.includes(`>${option}</option>`), option);
  assert.doesNotMatch(vi, />(Report a link|Send report|Privacy|Support|Connect an agent)</, 'no English left on /vi/report');
  const prefilled = plain(await (await request('/report?code=abc123')).text());
  assert.match(prefilled, /value="linki\.test\/abc123"/);
  const missing = await reportPost({ link: 'linki.test/no-such-link-zz', reason: 'gambling' });
  assert.equal(missing.status, 400);
  assert.match(plain(await missing.text()), /Paste a Linki short link, like linki\.test\/abc123\./);
  const external = await reportPost({ link: 'https://example.com/', reason: 'gambling' });
  assert.equal(external.status, 400, 'a report needs a Linki short link');
  const foreign = await reportPost({ link: 'abc123', reason: 'gambling' }, { origin: 'https://evil.example' });
  assert.equal(foreign.status, 403);
});

test('A10: one report never changes a link; three networks in a day put it under review', async () => {
  const { code } = await createLink({ url: 'https://example.com/reported' });
  const first = await reportPost({ link: `https://linki.test/${code}`, reason: 'gambling', note: 'casino ads' });
  assert.equal(first.status, 303);
  assert.equal(first.headers.get('Location'), '/report?sent=1');
  const row = await db.prepare('SELECT kind, code, host, reason, note, status, length(reporter_hash) AS hl FROM abuse_reports WHERE code = ?').bind(code).first();
  assert.deepEqual({ ...row }, { kind: 'report', code, host: 'example.com', reason: 'gambling', note: 'casino ads', status: 'open', hl: 32 });
  assert.equal((await linkState(db, code)).status, 'active');
  // The same network again still counts as one reporter.
  const again = freshIp();
  await reportPost({ link: code, reason: 'gambling' }, { ip: again });
  await reportPost({ link: `${code}+`, reason: 'gambling' }, { ip: again });
  assert.equal((await linkState(db, code)).status, 'active', 'two different reporters are not enough');
  await reportPost({ link: `linki.test/q/${code}`, reason: 'phishing' });
  assert.deepEqual(await linkState(db, code), { status: 'review', safety_category: null, safety_source: 'reports' });
  const event = await db.prepare("SELECT detail FROM safety_events WHERE event = 'review_reports' AND code = ?").bind(code).first();
  assert.equal(event.detail, '3 reporters in 24h');
  // Reports never block: only an admin, a list or DNS does.
  for (let i = 0; i < 3; i++) await reportPost({ link: code, reason: 'malware' });
  assert.equal((await linkState(db, code)).status, 'review');
});

test('A10: the sixth report in an hour from one network is refused, and the honeypot stores nothing', async () => {
  const { code } = await createLink({ url: 'https://example.com/limit' });
  const ip = freshIp();
  for (let i = 0; i < 5; i++) assert.equal((await reportPost({ link: code, reason: 'other' }, { ip })).status, 303, `report ${i + 1}`);
  const sixth = await reportPost({ link: code, reason: 'other' }, { ip });
  assert.equal(sixth.status, 429);
  assert.match(plain(await sixth.text()), /Too many reports from this network\. Please try again in an hour\./);
  const viSixth = await reportPost({ link: code, reason: 'other' }, { ip, path: '/vi/report' });
  assert.match(plain(await viSixth.text()), /Quá nhiều báo cáo từ mạng này/);
  const before = await count('SELECT COUNT(*) AS n FROM abuse_reports');
  const bot = await reportPost({ link: code, reason: 'gambling', website: 'http://spam.example' });
  assert.equal(bot.status, 303);
  assert.equal(await count('SELECT COUNT(*) AS n FROM abuse_reports'), before);
});

test('appeals: a refused site is appealed by host only, a turned-off link by its code', async () => {
  const form = plain(await (await request('/report?type=appeal&host=gambling.safetytest.example')).text());
  assert.match(form, /<h1>Blocked by mistake\?<\/h1>/);
  assert.match(form, /value="gambling\.safetytest\.example"/);
  assert.match(form, /<option value="mistake" selected>Blocked by mistake<\/option>/);
  const sent = await reportPost({ type: 'appeal', link: 'https://www.Some-Honest-Shop.vn/sale?x=1', reason: 'mistake', note: 'my shop' });
  assert.equal(sent.status, 303);
  assert.equal(sent.headers.get('Location'), '/report?sent=appeal');
  const row = await db.prepare("SELECT kind, code, host FROM abuse_reports WHERE note = 'my shop'").first();
  assert.deepEqual({ ...row }, { kind: 'appeal', code: null, host: 'some-honest-shop.vn' });
  const thanks = plain(await (await request('/vi/report?sent=appeal')).text());
  assert.match(thanks, /Chúng tôi xem xét khiếu nại trong vòng 2 ngày\./);
  const { code } = await createLink({ url: 'https://example.com/appeal-me' });
  await db.prepare("UPDATE links SET status = 'blocked', safety_category = 'gambling' WHERE code = ?").bind(code).run();
  await reportPost({ link: code, reason: 'mistake' });
  assert.equal((await db.prepare("SELECT kind FROM abuse_reports WHERE code = ? ORDER BY id DESC").bind(code).first()).kind, 'appeal');
  assert.equal((await linkState(db, code)).status, 'blocked', 'an appeal does not unblock by itself');
  // The blocked page and the home refusal point at the forms.
  const blocked = plain(await (await request(`/${code}`, { headers: { 'CF-Connecting-IP': freshIp() } })).text());
  assert.ok(blocked.includes(`href="/report?code=${code}" rel="nofollow">Report this link</a>`));
  assert.ok(blocked.includes(`href="/vi/report?code=${code}" rel="nofollow">Báo cáo link này</a>`));
});

test('A11: the admin MCP is a 404 without the secret or with a wrong key, and has no delete tool', async () => {
  for (const path of ['/mcp-admin', '/mcp-admin/', '/mcp-admin/anything']) {
    const res = await request(path, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } });
    assert.equal(res.status, 404, `unset ${path}`);
  }
  await withWorker({ ADMIN_KEY: ADMIN_TEST_KEY }, async (worker) => {
    const wrong = await adminRpc(worker, 'wrong-key', 'tools/list');
    assert.equal(wrong.res.status, 404);
    const get = await worker.dispatchFetch(`${ORIGIN}/mcp-admin/${ADMIN_TEST_KEY}`);
    assert.equal(get.status, 405);
    const init = await adminRpc(worker, ADMIN_TEST_KEY, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.equal(init.json.result.serverInfo.name, 'Linki Safety Admin');
    assert.equal(init.res.headers.get('X-Robots-Tag'), 'noindex, nofollow');
    const { json } = await adminRpc(worker, ADMIN_TEST_KEY, 'tools/list');
    const names = json.result.tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, ['allow_domain', 'block_domain', 'block_link', 'safety_link', 'safety_queue', 'safety_stats', 'unblock_link']);
    assert.ok(names.every((name) => !/delete|remove|purge|drop/.test(name)));
    for (const tool of json.result.tools) assert.equal(tool.annotations.destructiveHint, false, tool.name);
  });
});

test('admin: block and unblock a link, block and allow a domain, read the queue and the stats', async () => {
  await withWorker({ ADMIN_KEY: ADMIN_TEST_KEY }, async (worker, database) => {
    const make = async (url, ip = freshIp()) => {
      const res = await workerPost(worker, { url }, { ip });
      assert.equal(res.status, 303, url);
      return res.headers.get('Location').match(/new=([a-z0-9-]+)/)[1];
    };
    const one = await make('https://shop.example.net/a');
    const sub = await make('https://m.shop.example.net/b');
    const other = await make('https://notshop.example.net/c');
    await reportPost({ link: one, reason: 'gambling', note: 'bets' }, { worker });
    await reportPost({ link: one, reason: 'mistake' }, { worker });

    const queue = await adminCall(worker, 'safety_queue');
    assert.equal(queue.structuredContent.items.length, 2);
    assert.equal(queue.structuredContent.items[0].short_url, `${ORIGIN}/${one}`);
    assert.equal(queue.structuredContent.items[1].reports_for_link, 1);

    const blocked = await adminCall(worker, 'block_link', { code: `${ORIGIN}/${one}`, category: 'gambling', note: 'casino' });
    assert.deepEqual(blocked.structuredContent, { code: one, status: 'blocked', category: 'gambling', source: 'admin' });
    const resolved = await database.prepare('SELECT kind, status, resolution_note FROM abuse_reports WHERE code = ? ORDER BY id').bind(one).all();
    assert.deepEqual(resolved.results.map((r) => `${r.kind} ${r.status} ${r.resolution_note}`), ['report blocked casino', 'appeal dismissed casino']);
    assert.equal((await worker.dispatchFetch(`${ORIGIN}/${one}`, { redirect: 'manual', headers: { 'User-Agent': BROWSER_UA } })).status, 403);
    assert.equal((await adminCall(worker, 'block_link', { code: one, category: 'casino' })).isError, true);

    const record = await adminCall(worker, 'safety_link', { code: one });
    assert.equal(record.structuredContent.status, 'blocked');
    assert.equal(record.structuredContent.host, 'shop.example.net');
    assert.equal(record.structuredContent.reports.length, 2);
    assert.equal(record.structuredContent.events[0].event, 'admin_blocked');

    const back = await adminCall(worker, 'unblock_link', { code: one, note: 'ok after review' });
    assert.deepEqual(back.structuredContent, { code: one, status: 'active', category: null, source: 'admin' });

    const domain = await adminCall(worker, 'block_domain', { host: 'https://Shop.Example.net/path', category: 'phishing', note: 'kit' });
    assert.deepEqual(domain.structuredContent, { host: 'shop.example.net', verdict: 'block', category: 'phishing', links_changed: 2 });
    assert.equal((await linkState(database, sub)).status, 'blocked', 'subdomains are included');
    assert.equal((await linkState(database, other)).status, 'active', 'notshop.example.net is a different host');
    const refused = await workerPost(worker, { url: 'https://shop.example.net/new' }, { ip: freshIp() });
    assert.equal(refused.status, 422, 'new links to a blocked domain are refused');

    const allowed = await adminCall(worker, 'allow_domain', { host: 'shop.example.net' });
    assert.equal(allowed.structuredContent.links_changed, 2);
    assert.equal((await linkState(database, sub)).status, 'active');
    const row = await database.prepare("SELECT verdict, source FROM safety_domains WHERE host = 'shop.example.net'").first();
    assert.deepEqual({ ...row }, { verdict: 'allow', source: 'admin' });
    assert.equal((await database.prepare('SELECT COUNT(*) AS n FROM safety_domains').first()).n, 1, 'one row, updated in place');

    const stats = await adminCall(worker, 'safety_stats', { days: 7 });
    const events = stats.structuredContent.events.map((e) => e.event);
    for (const event of ['admin_blocked', 'admin_unblocked', 'domain_blocked', 'domain_allowed']) assert.ok(events.includes(event), event);
    assert.equal(typeof stats.structuredContent.median_hours_to_resolve, 'number');
    assert.equal((await adminCall(worker, 'safety_link', { code: 'no-such-zz' })).isError, true);
    assert.equal((await adminCall(worker, 'block_domain', { host: 'localhost', category: 'adult' })).isError, true);
  });
});

test('A12: /safety and /vi/safety explain the rules, show live counts without test hosts, and pair up', async () => {
  await withWorker({}, async (worker, database) => {
    const now = Math.floor(Date.now() / 1000);
    await database.batch([
      database.prepare("INSERT INTO safety_events (ts, event, host, category, source) VALUES (?, 'create_blocked', 'a.example', 'gambling', 'list')").bind(now),
      database.prepare("INSERT INTO safety_events (ts, event, host, category, source) VALUES (?, 'rescan_blocked', 'b.example', 'phishing', 'list')").bind(now),
      database.prepare("INSERT INTO safety_events (ts, event, host, category, source) VALUES (?, 'create_blocked', 'gambling.safetytest.example', 'gambling', 'sentinel')").bind(now),
      database.prepare("INSERT INTO safety_events (ts, event, host, category, source) VALUES (?, 'create_blocked', 'old.example', 'adult', 'list')").bind(now - 40 * 86400),
    ]);
    const get = (path) => worker.dispatchFetch(`${ORIGIN}${path}`, { headers: { 'User-Agent': BROWSER_UA } });
    const en = await get('/safety');
    assert.equal(en.status, 200);
    const html = plain(await en.text());
    assert.match(html, /<h1>How Linki keeps links safe<\/h1>/);
    assert.match(html, /<strong>1<\/strong> Gambling links refused or turned off in the last 30 days/);
    assert.match(html, /<strong>0<\/strong> Adult links refused or turned off/);
    assert.match(html, /<strong>1<\/strong> Phishing, scam and malware links/);
    assert.match(html, /Blocklist Project \(Unlicense\)/);
    assert.match(html, /We review appeals within 2 days\./);
    assert.match(html, /<link rel="alternate" hreflang="vi" href="https:\/\/linki\.test\/vi\/safety">/);
    assert.doesNotMatch(html, /name="robots" content="noindex"/);
    assert.match(html, /<a href="\/vi\/safety">Tiếng Việt<\/a>/);
    const vi = plain(await (await get('/vi/safety')).text());
    assert.match(vi, /<html lang="vi">/);
    assert.match(vi, /<h1>Cách Linki giữ link an toàn<\/h1>/);
    assert.match(vi, /<strong>1<\/strong> link cá cược bị từ chối hoặc bị tắt trong 30 ngày qua/);
    assert.match(vi, /<a href="\/safety">English<\/a>/);
    assert.doesNotMatch(vi, />(Privacy|Support|Connect an agent|Safety|Report a link|Your links)</, 'no English left on /vi/safety');
  });
});

test('the footer links Safety and Report, in Vietnamese on /vi', async () => {
  const home = await (await request('/')).text();
  assert.match(home, /<footer class="sitefoot"><a href="\/docs\/mcp">Connect an agent<\/a><a href="\/privacy">Privacy<\/a><a href="\/terms">Terms<\/a><a href="\/support">Support<\/a><a href="\/safety">Safety<\/a><a href="\/report">Report a link<\/a><a href="\/vs\/bitly">Linki vs Bitly<\/a><a href="\/faq">FAQ<\/a><a href="\/vi">Tiếng Việt<\/a><\/footer>/);
  const vi = await (await request('/vi')).text();
  assert.match(vi, /<footer class="sitefoot"><a href="\/docs\/mcp">Kết nối agent<\/a><a href="\/privacy">Quyền riêng tư<\/a><a href="\/terms">Terms<\/a><a href="\/support">Hỗ trợ<\/a><a href="\/vi\/safety">An toàn<\/a><a href="\/vi\/report">Báo cáo link<\/a><a href="\/vi\/vs\/bitly">So sánh với Bitly<\/a><a href="\/">English<\/a><\/footer>/);
});

test('the + preview shows where a link goes and its last check, never counts a click, and hides a turned-off host', async () => {
  const { code } = await createLink({ url: 'https://example.com/preview-me' });
  await db.prepare('UPDATE links SET safety_checked_at = NULL WHERE code = ?').bind(code).run();
  const fresh = await request(`/${code}+`, { headers: { 'CF-Connecting-IP': freshIp() } });
  assert.equal(fresh.status, 200);
  assert.equal(fresh.headers.get('X-Robots-Tag'), 'noindex, nofollow');
  const html = plain(await fresh.text());
  assert.ok(html.includes(`<h1>linki.test/${code} goes to <strong>example.com</strong>.</h1>`));
  assert.match(html, /Not checked yet\./);
  assert.ok(html.includes(`<a class="button primary" href="/${code}" rel="nofollow">Open the link</a>`));
  assert.ok(html.includes(`href="/report?code=${code}" rel="nofollow">Report</a>`));
  const checkedAt = Date.UTC(2026, 11, 3, 12) / 1000;
  await db.prepare('UPDATE links SET safety_checked_at = ? WHERE code = ?').bind(checkedAt, code).run();
  assert.match(plain(await (await request(`/${code}%2B`)).text()), /Checked on 3 Dec 2026: no known threats\./);
  const vi = plain(await (await request(`/${code.toUpperCase()}+`, { headers: { 'Accept-Language': 'vi' } })).text());
  assert.ok(vi.includes(`linki.test/${code} dẫn đến <strong>example.com</strong>.`));
  assert.match(vi, /Đã kiểm tra ngày 3\/12\/2026: chưa phát hiện mối nguy\./);
  assert.match(vi, />Mở link<\/a>/);
  await db.prepare("UPDATE links SET status = 'review' WHERE code = ?").bind(code).run();
  assert.match(plain(await (await request(`/${code}+`)).text()), /Under review: Linki couldn't confirm it is safe yet\./);
  await db.prepare("UPDATE links SET status = 'blocked', safety_category = 'adult' WHERE code = ?").bind(code).run();
  const off = plain(await (await request(`/${code}+`)).text());
  assert.ok(off.includes(`<h1>linki.test/${code} has been turned off.</h1>`));
  assert.match(off, /may lead to adult content/);
  assert.doesNotMatch(off, /example\.com|Open the link/);
  assert.equal(await count('SELECT COUNT(*) AS n FROM clicks WHERE code = ?', code), 0);
  assert.equal((await request('/no-such-link-zz+')).status, 404);
});

test('Your links shows a safety badge per link, and a held link page shows its destination as text', async () => {
  const made = await createLink({ url: 'https://example.com/badge-ok' });
  const cookie = made.cookie;
  const review = await createLink({ url: 'https://example.com/badge-review', cookie });
  const off = await createLink({ url: 'https://example.com/badge-off', cookie });
  const fresh = await createLink({ url: 'https://example.com/badge-new', cookie });
  const now = Math.floor(Date.now() / 1000);
  await db.batch([
    db.prepare('UPDATE links SET safety_checked_at = ? WHERE code = ?').bind(now, made.code),
    db.prepare("UPDATE links SET status = 'review' WHERE code = ?").bind(review.code),
    db.prepare("UPDATE links SET status = 'blocked', safety_category = 'gambling' WHERE code = ?").bind(off.code),
    db.prepare('UPDATE links SET safety_checked_at = NULL WHERE code = ?').bind(fresh.code),
  ]);
  const html = plain(await (await request('/links', { cookie })).text());
  const row = (code) => html.slice(html.indexOf(`href="/links/${code}"`), html.indexOf('</li>', html.indexOf(`href="/links/${code}"`)));
  assert.match(row(made.code), /<span class="sb ok">✓ Checked<\/span>/);
  assert.match(row(review.code), /<span class="sb rv">Under review<\/span>/);
  assert.match(row(off.code), /<span class="sb off">Turned off: gambling<\/span>/);
  assert.doesNotMatch(row(fresh.code), /class="sb/);
  const home = plain(await (await request('/', { cookie })).text());
  assert.doesNotMatch(home, /class="sb /, 'badges stay on Your links, not the home page');
  const detail = plain(await (await request(`/links/${off.code}`, { cookie })).text());
  assert.doesNotMatch(detail, /<a href="https:\/\/example\.com\/badge-off"/);
  assert.match(detail, /Goes to <span>https:\/\/example\.com\/badge-off<\/span>/);
  assert.match(detail, /Turned off\. Linki turned this link off because it may lead to gambling content\./);
  assert.ok(detail.includes(`<a href="/report?type=appeal&code=${off.code}">Blocked by mistake?</a>`));
  const okDetail = plain(await (await request(`/links/${made.code}`, { cookie })).text());
  assert.match(okDetail, /Goes to <a href="https:\/\/example\.com\/badge-ok"/);
});

test('the daily canary opens one queue entry when linki.ing itself is filtered', async () => {
  const mock = dnsMock({ 'family linki.ing': DNS_FILTERED, 'security linki.ing': DNS_CLEAN });
  await withWorker({}, async (worker, database) => {
    const runner = await worker.getWorker();
    for (let i = 0; i < 2; i++) {
      await runner.scheduled({ cron: '17 3 * * *' });
      await waitFor(async () => (await database.prepare("SELECT COUNT(*) AS n FROM safety_events WHERE event = 'canary_filtered'").first()).n === i + 1, 'canary ran');
    }
    const rows = await database.prepare("SELECT kind, code, host, reason, status FROM abuse_reports WHERE reason = 'canary'").all();
    assert.deepEqual(rows.results.map((r) => ({ ...r })), [{ kind: 'report', code: null, host: 'linki.ing', reason: 'canary', status: 'open' }]);
  }, mock);
  // Not filtered (or no answer): nothing is written.
  await withWorker({}, async (worker, database) => {
    const runner = await worker.getWorker();
    await runner.scheduled({ cron: '17 3 * * *' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal((await database.prepare("SELECT COUNT(*) AS n FROM abuse_reports").first()).n, 0);
  }, dnsMock({ 'family linki.ing': DNS_CLEAN }));
});

// ---------- read-only MCP token ----------

const READ_ONLY_OWNER = 'readonly-glama-test';
const READ_ONLY_ERROR = 'This token is read-only and cannot modify links.';
const MCP_TOOL_NAMES = [
  'list_links',
  'link_report',
  'clicks_summary',
  'create_link',
  'get_qr_code',
  'save_campaign',
  'list_campaigns',
  'get_campaign',
];

async function insertMcpToken(token, ownerId, { readOnly = 0 } = {}) {
  await db.prepare('DELETE FROM mcp_tokens WHERE owner_id = ?').bind(ownerId).run();
  await db
    .prepare('INSERT INTO mcp_tokens (token_hash, owner_id, created_at, read_only) VALUES (?, ?, ?, ?)')
    .bind(sha(token), ownerId, Math.floor(Date.now() / 1000), readOnly)
    .run();
}

async function bearerRpc(token, method, params) {
  const res = await request('/mcp', {
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null, headers: res.headers };
}

async function d1WriteCounts() {
  return {
    links: await count('SELECT COUNT(*) AS n FROM links'),
    campaigns: await count('SELECT COUNT(*) AS n FROM campaigns'),
    clicks: await count('SELECT COUNT(*) AS n FROM clicks'),
    tokens: await count('SELECT COUNT(*) AS n FROM mcp_tokens'),
  };
}

test('the read-only MCP migration only adds one column and matches schema.sql', async () => {
  const migration = readFileSync(`${ROOT}migrations/0010_mcp_read_only.sql`, 'utf8');
  const schema = readFileSync(`${ROOT}schema.sql`, 'utf8');
  const code = migration.replace(/^--.*$/gm, '');
  assert.match(code, /ALTER TABLE mcp_tokens ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0;/);
  assert.doesNotMatch(code, /\b(DROP|UPDATE|DELETE|CREATE|INSERT)\b/i);
  assert.equal((code.match(/;/g) || []).length, 1);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS mcp_tokens \([^)]*\bread_only\s+INTEGER NOT NULL DEFAULT 0\s*\)/);
  assert.doesNotMatch(schema, /\bALTER\b/);
  const columns = (await db.prepare("SELECT name, type, \"notnull\", dflt_value FROM pragma_table_info('mcp_tokens') ORDER BY cid").all()).results;
  assert.deepEqual(
    columns.map((column) => column.name),
    ['token_hash', 'owner_id', 'created_at', 'read_only']
  );
  const readOnly = columns.find((column) => column.name === 'read_only');
  assert.equal(readOnly.type, 'INTEGER');
  assert.equal(readOnly.notnull, 1);
  assert.equal(String(readOnly.dflt_value), '0');
  const ownerId = randomOwnerId();
  const token = `legacy-token-${ownerId}`;
  await db
    .prepare('INSERT INTO mcp_tokens (token_hash, owner_id, created_at) VALUES (?, ?, ?)')
    .bind(sha(token), ownerId, Math.floor(Date.now() / 1000))
    .run();
  const row = await db.prepare('SELECT read_only FROM mcp_tokens WHERE owner_id = ?').bind(ownerId).first();
  assert.equal(row.read_only, 0);
  await db.prepare('DELETE FROM mcp_tokens WHERE owner_id = ?').bind(ownerId).run();
});

test('POST /mcp accepts a read-only token as Bearer and refuses every write', async () => {
  const token = `readonly-bearer-${randomBytes(16).toString('hex')}`;
  await insertMcpToken(token, READ_ONLY_OWNER, { readOnly: 1 });
  const before = await d1WriteCounts();

  const init = await bearerRpc(token, 'initialize', { protocolVersion: '2026-07-28', capabilities: {} });
  assert.equal(init.status, 200);
  assert.equal(init.json.result.serverInfo.name, 'Linki');

  const ping = await bearerRpc(token, 'ping', {});
  assert.equal(ping.status, 200);
  assert.deepEqual(ping.json.result, {});

  const notified = await request('/mcp', {
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
  });
  assert.equal(notified.status, 202);

  const tools = (await bearerRpc(token, 'tools/list', {})).json.result.tools;
  assert.deepEqual(
    tools.map((tool) => tool.name),
    MCP_TOOL_NAMES
  );

  const listed = JSON.parse((await bearerRpc(token, 'tools/call', { name: 'list_links', arguments: {} })).json.result.content[0].text);
  assert.deepEqual(listed.links, []);
  const summary = JSON.parse(
    (await bearerRpc(token, 'tools/call', { name: 'clicks_summary', arguments: { days: 7 } })).json.result.content[0].text
  );
  assert.equal(summary.clicks, 0);
  assert.equal(summary.unique_visitors, 0);
  const report = (await bearerRpc(token, 'tools/call', { name: 'link_report', arguments: { slug: 'no-such-link', days: 7 } })).json.result;
  assert.equal(report.isError, true);
  assert.doesNotMatch(report.content[0].text, /read-only/);

  for (const [name, args] of [
    ['create_link', { url: 'https://example.com/readonly-should-fail', name: 'readonly-fail' }],
    ['save_campaign', { name: 'spring-sale', utm_source: 'threads', utm_medium: 'social', utm_campaign: 'spring-sale' }],
    ['get_qr_code', { slug: 'hello' }],
    ['list_campaigns', {}],
    ['get_campaign', { name: 'spring-sale' }],
    ['rename_link', { slug: 'hello', name: 'renamed' }],
    ['delete_link', { slug: 'hello' }],
    ['not_a_tool', {}],
  ]) {
    const refused = await bearerRpc(token, 'tools/call', { name, arguments: args });
    assert.equal(refused.status, 200, name);
    assert.equal(refused.json.result.isError, true, name);
    assert.equal(refused.json.result.content[0].text, READ_ONLY_ERROR, name);
  }

  assert.deepEqual(await d1WriteCounts(), before);
  assert.equal(await count('SELECT COUNT(*) AS n FROM links WHERE owner_id = ?', READ_ONLY_OWNER), 0);
  assert.equal(await count('SELECT COUNT(*) AS n FROM campaigns WHERE owner_id = ?', READ_ONLY_OWNER), 0);
});

test('POST /mcp still rejects a regular mcp_tokens token as Bearer', async () => {
  const made = await createLink({ name: 'bearer-legacy' });
  const token = setCookies(await request('/links', { cookie: made.cookie })).mcp.value;
  const res = await bearerRpc(token, 'tools/list', {});
  assert.equal(res.status, 401);
  assert.match(res.json.error, /invalid_token|unauthorized/);
  assert.equal((await rpc(token, 'tools/list')).status, 200);
  const created = await toolCall(token, 'create_link', { url: 'https://example.com/legacy-path', name: 'legacy-path' });
  assert.equal(created.isError, undefined);
  assert.equal(JSON.parse(created.content[0].text).slug, 'legacy-path');
});

test('POST /mcp/<read-only token> enforces read-only the same way as Bearer', async () => {
  const token = `readonly-path-${randomBytes(16).toString('hex')}`;
  await insertMcpToken(token, `${READ_ONLY_OWNER}-path`, { readOnly: 1 });
  const before = await d1WriteCounts();

  assert.equal((await rpc(token, 'initialize', { protocolVersion: '2026-07-28', capabilities: {} })).status, 200);
  assert.equal((await rpc(token, 'ping', {})).status, 200);
  assert.deepEqual(
    (await rpc(token, 'tools/list')).json.result.tools.map((tool) => tool.name),
    MCP_TOOL_NAMES
  );
  const listed = JSON.parse((await rpc(token, 'tools/call', { name: 'list_links' })).json.result.content[0].text);
  assert.deepEqual(listed.links, []);
  const summary = JSON.parse((await rpc(token, 'tools/call', { name: 'clicks_summary', arguments: { days: 7 } })).json.result.content[0].text);
  assert.equal(summary.clicks, 0);

  for (const name of ['create_link', 'save_campaign', 'get_qr_code', 'rename_link', 'delete_link']) {
    const refused = await rpc(token, 'tools/call', {
      name,
      arguments: name === 'create_link' ? { url: 'https://example.com/path-readonly' } : { name: 'spring-sale', slug: 'hello' },
    });
    assert.equal(refused.status, 200, name);
    assert.equal(refused.json.result.isError, true, name);
    assert.equal(refused.json.result.content[0].text, READ_ONLY_ERROR, name);
  }
  assert.deepEqual(await d1WriteCounts(), before);
});

test('mint-readonly-token writes a 0600 file and SQL without printing the token', () => {
  const dir = mkdtempSync(join(tmpdir(), 'linki-readonly-'));
  const out = join(dir, 'token');
  const sqlOut = join(dir, 'rotate.sql');
  try {
    const ran = spawnSync(process.execPath, [`${ROOT}scripts/mint-readonly-token.mjs`, '--out', out, '--sql-out', sqlOut], {
      encoding: 'utf8',
    });
    assert.equal(ran.status, 0, ran.stderr);
    const token = readFileSync(out, 'utf8').trim();
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(statSync(out).mode & 0o777, 0o600);
    assert.equal(ran.stdout.includes(token), false);
    assert.equal(ran.stderr.includes(token), false);
    assert.match(ran.stdout, /DELETE FROM mcp_tokens WHERE owner_id = 'readonly-glama-test';/);
    assert.match(ran.stdout, /INSERT INTO mcp_tokens \(token_hash, owner_id, created_at, read_only\) VALUES \('[0-9a-f]{64}', 'readonly-glama-test', \d+, 1\);/);
    assert.equal(ran.stdout.includes(sha(token)), true);
    assert.equal(readFileSync(sqlOut, 'utf8'), ran.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
