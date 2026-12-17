// Unit tests for the safety gate's pure parts: heuristics, the bundled
// lists, the DNS answer parser and the L0 URL checks. No network, no Worker.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { domainToASCII, fileURLToPath } from 'node:url';
import { openFilters } from '../src/bloom.js';
import {
  askWithin,
  classifyHosts,
  classifyOffline,
  clearDohMemo,
  domainLevels,
  heuristics,
  inspectDestination,
  isLookalike,
  parseDoh,
  toUnicode,
} from '../src/safety.js';
import { ALLOW_DOMAINS, PUBLIC_SUFFIXES, SHORTENERS } from '../src/safety-terms.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const filters = openFilters(readFileSync(`${ROOT}src/safety-lists.bin`));
const sample = JSON.parse(readFileSync(`${ROOT}test/fixtures/safety-sample.json`, 'utf8'));

function info(host) {
  const ascii = domainToASCII(host);
  return { host: ascii, unicode: toUnicode(ascii), embedded: false };
}

// Honest hosts, English and Vietnamese. None may be refused by a heuristic.
const GOOD_HOSTS = [
  'essex.ac.uk', 'sussex.ac.uk', 'middlesex.ac.uk', 'alphabet.com', 'abc.xyz', 'betterhelp.com',
  'bongdaplus.vn', 'bongda.com.vn', 'bongda24h.vn', 'vietlott.vn', 'xoso.com.vn', 'xskt.com.vn',
  'xosominhngoc.com', 'cadogan.com', 'nohup.io', 'xxxtentacion.com', 'betabrand.com', 'vipassana.org',
  'systembolaget.se', 'bolao.com.br', 'slotted.co', 'vnexpress.net', 'tuoitre.vn', 'thanhnien.vn',
  'dantri.com.vn', 'shopee.vn', 'tiki.vn', 'lazada.vn', 'zalo.me', 'thegioididong.com', 'cafef.vn',
  'kenh14.vn', 'docs.google.com', 'github.com', 'example.com', 'bet.hanoi.example', 'nhà-hàng-ngon.vn',
  'cà-phê-sữa-đá.vn', 'sexualhealth.org', 'casa.vn', 'cadao-tucngu.vn',
];

// Bad hosts and the category they must get from a heuristic alone.
const BAD_HOSTS = [
  ['nhacaiuytin.com', 'gambling'], ['nha-cai-uy-tin.net', 'gambling'], ['nhà-cái-uy-tín.com', 'gambling'],
  ['nhàcái.vn', 'gambling'], ['cá-cược-bóng-đá.vn', 'gambling'], ['fb88xx.vip', 'gambling'],
  ['w88vn.com', 'gambling'], ['top1nhacai.com', 'gambling'], ['taixiu.club', 'gambling'],
  ['tài-xỉu.online', 'gambling'], ['nohu88.com', 'gambling'], ['nổ-hũ-club.net', 'gambling'],
  ['xocdia88.net', 'gambling'], ['kubet.vin', 'gambling'], ['8xbet.com', 'gambling'],
  ['onlinecasino.vn', 'gambling'], ['megajackpot.net', 'gambling'], ['cado88.com', 'gambling'],
  ['linkvao-fb88.top', 'gambling'], ['abc.casino', 'gambling'], ['xyz.bet', 'gambling'],
  ['sbobet-asia.com', 'gambling'], ['jun88.club', 'gambling'], ['hello88.vip', 'gambling'],
  ['foo.xxx', 'adult'], ['phimsex.net', 'adult'], ['phim-sex-viet.net', 'adult'], ['xxx-videos.vn', 'adult'],
];

test('heuristics pass honest English and Vietnamese hosts, including bongda and xoso', () => {
  for (const host of GOOD_HOSTS) {
    const r = heuristics(info(host).unicode);
    assert.equal(r.strong, null, `${host} matched ${r.strong && r.strong.token}`);
  }
});

test('heuristics refuse gambling and adult hosts, with diacritics folded', () => {
  for (const [host, category] of BAD_HOSTS) {
    const r = heuristics(info(host).unicode);
    assert.ok(r.strong, `${host} was not caught`);
    assert.equal(r.strong.category, category, host);
  }
});

test('weak tokens are signals only, and two of them make a review candidate', () => {
  assert.deepEqual(heuristics('abc.xyz'), { strong: null, weak: ['tld:xyz'] });
  assert.deepEqual(heuristics('vip88.club').weak.sort(), ['tld:club', 'word:vip']);
  assert.deepEqual(heuristics('betterhelp.com').weak, []);
  assert.deepEqual(heuristics('trang-chu.com').weak, ['word:trangchu'], 'hyphens removed, still one weak signal');
  assert.deepEqual(heuristics('trangchu-slot.top').weak.sort(), ['tld:top', 'word:slot', 'word:trangchu']);
});

test('the bundled lists have no false negatives on the fixed sample', () => {
  assert.equal(filters.meta.commit, sample.commit, 'safety-lists.bin and the sample come from one build');
  let checked = 0;
  for (const [category, hosts] of Object.entries(sample.filters)) {
    assert.ok(hosts.length >= 250, category);
    for (const host of hosts) {
      assert.equal(filters.lookup(host), category, host);
      checked += 1;
    }
  }
  assert.ok(checked >= 500);
});

test('the bundled lists hold the A7 brands and miss honest hosts', () => {
  for (const host of ['fb88.com', 'w88.com', 'bong88.com', 'bet365.com']) assert.equal(filters.lookup(host), 'gambling', host);
  for (const host of GOOD_HOSTS.map((h) => domainToASCII(h))) assert.equal(filters.lookup(host), null, host);
  for (const host of ALLOW_DOMAINS) assert.equal(filters.lookup(host), null, host);
});

test('a list hit on a parent domain counts, but a public suffix never matches', () => {
  assert.deepEqual(domainLevels('a.b.fb88.com'), ['a.b.fb88.com', 'b.fb88.com', 'fb88.com']);
  assert.deepEqual(domainLevels('shop.example.com.vn'), ['shop.example.com.vn', 'example.com.vn']);
  assert.deepEqual(domainLevels('someone.github.io'), ['someone.github.io']);
  const r = classifyOffline(info('m.www2.fb88.com'), { filters });
  assert.equal(r.verdict, 'block');
  assert.equal(r.category, 'gambling');
  assert.equal(r.detail, 'list:fb88.com');
  for (const suffix of PUBLIC_SUFFIXES) assert.equal(classifyOffline(info(`honest-site.${suffix}`), { filters }).verdict === 'block' && classifyOffline(info(`honest-site.${suffix}`), { filters }).source === 'list', false, suffix);
});

test('an admin allow row beats the bundled lists, and an admin block beats the allow list', () => {
  const allow = new Map([['fb88.com', { host: 'fb88.com', verdict: 'allow', category: null }]]);
  assert.equal(classifyOffline(info('fb88.com'), { filters, admin: allow }).verdict, 'allow');
  assert.equal(classifyOffline(info('m.fb88.com'), { filters, admin: allow }).verdict, 'allow');
  const block = new Map([['sites.google.com', { host: 'sites.google.com', verdict: 'block', category: 'gambling' }]]);
  const r = classifyOffline(info('sites.google.com'), { filters, admin: block });
  assert.deepEqual([r.verdict, r.category, r.source], ['block', 'gambling', 'admin']);
  assert.equal(classifyOffline(info('docs.google.com'), { filters, admin: block }).verdict, 'allow');
});

test('the DNS parser reads 0.0.0.0 and extended error 17 as filtered', () => {
  const filtered = {
    Status: 0,
    Answer: [{ name: 'x.example', type: 1, TTL: 60, data: '0.0.0.0' }],
    Comment: ['EDE(17): Filtered'],
  };
  assert.equal(parseDoh(filtered), 'filtered');
  assert.equal(parseDoh({ Status: 0, Answer: [{ type: 1, data: '0.0.0.0' }] }), 'filtered');
  assert.equal(parseDoh({ Status: 0, Answer: [], Comment: ['EDE(17): Filtered'] }), 'filtered');
  assert.equal(parseDoh({ Status: 0, Answer: [{ type: 1, data: '93.184.215.14' }] }), 'clear');
  assert.equal(parseDoh({ Status: 0, Answer: [{ type: 5, data: 'cname.example.' }, { type: 1, data: '0.0.0.0' }, { type: 1, data: '1.2.3.4' }] }), 'clear');
  assert.equal(parseDoh({ Status: 3 }), 'clear');
  assert.throws(() => parseDoh(null));
  assert.throws(() => parseDoh({ Answer: [] }));
  assert.throws(() => parseDoh('<html>'));
});

function fakeDns(answers, { delay = 0 } = {}) {
  const calls = [];
  const fetchImpl = async (input) => {
    const u = new URL(input);
    calls.push(`${u.hostname} ${u.searchParams.get('name')}`);
    if (delay) await new Promise((r) => setTimeout(r, delay));
    const answer = answers[`${u.hostname} ${u.searchParams.get('name')}`];
    if (answer === undefined) return new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '1.2.3.4' }] }), { status: 200 });
    if (typeof answer === 'number') return new Response('nope', { status: answer });
    return new Response(JSON.stringify(answer), { status: 200 });
  };
  return { fetchImpl, calls };
}
const FILTERED = { Status: 0, Answer: [{ type: 1, data: '0.0.0.0' }], Comment: ['EDE(17): Filtered'] };

test('DNS tells adult from malware, and fails open on a timeout or a bad status', async () => {
  clearDohMemo();
  const adult = fakeDns({ 'family.cloudflare-dns.com adult-a.mockdns.net': FILTERED });
  const r1 = await classifyHosts([info('adult-a.mockdns.net')], { fetchImpl: adult.fetchImpl, filters });
  assert.deepEqual([r1.verdict, r1.category, r1.source], ['block', 'adult', 'dns']);
  assert.deepEqual(adult.calls, ['family.cloudflare-dns.com adult-a.mockdns.net', 'security.cloudflare-dns.com adult-a.mockdns.net']);

  const malware = fakeDns({
    'family.cloudflare-dns.com bad-a.mockdns.net': FILTERED,
    'security.cloudflare-dns.com bad-a.mockdns.net': FILTERED,
  });
  const r2 = await classifyHosts([info('bad-a.mockdns.net')], { fetchImpl: malware.fetchImpl, filters });
  assert.deepEqual([r2.verdict, r2.category], ['block', 'malware']);

  const clean = fakeDns({});
  const r3 = await classifyHosts([info('fine-a.mockdns.net')], { fetchImpl: clean.fetchImpl, filters });
  assert.deepEqual([r3.verdict, r3.checked], ['clear', true]);
  assert.equal(clean.calls.length, 1, 'a clean answer asks one resolver');

  const slow = fakeDns({}, { delay: 2000 });
  const started = Date.now();
  const r4 = await classifyHosts([info('slow-a.mockdns.net')], { fetchImpl: slow.fetchImpl, filters, timeoutMs: 100 });
  assert.deepEqual([r4.verdict, r4.checked], ['clear', false]);
  assert.ok(Date.now() - started < 1000, 'the deadline does not wait for the slow answer');

  const broken = fakeDns({ 'family.cloudflare-dns.com err-a.mockdns.net': 503 });
  const r5 = await classifyHosts([info('err-a.mockdns.net')], { fetchImpl: broken.fetchImpl, filters });
  assert.deepEqual([r5.verdict, r5.checked], ['clear', false]);
  const thrown = await classifyHosts([info('throw-a.mockdns.net')], { fetchImpl: async () => { throw new Error('offline'); }, filters });
  assert.deepEqual([thrown.verdict, thrown.checked], ['clear', false]);
});

test('a list or heuristic hit stops before any DNS question, and known sites skip DNS', async () => {
  clearDohMemo();
  const dns = fakeDns({});
  for (const host of ['fb88.com', 'nhacaiuytin.com', 'gambling.safetytest.example', 'shopee.vn', 'ok.safetytest.example', 'example.com']) {
    await classifyHosts([info(host)], { fetchImpl: dns.fetchImpl, filters });
  }
  assert.deepEqual(dns.calls, []);
  // An embedded bad host also stops the DNS question for the outer host.
  const parsed = new URL('https://unknown-outer.mockdns.net/r?u=https%3A%2F%2Ffb88.com%2F');
  const r = await classifyHosts(inspectDestination(parsed).hosts, { fetchImpl: dns.fetchImpl, filters });
  assert.deepEqual([r.verdict, r.category, r.embedded], ['block', 'gambling', true]);
  assert.deepEqual(dns.calls, []);
});

test('askWithin keeps the answers that arrived before the deadline', async () => {
  clearDohMemo();
  const fetchImpl = async (input) => {
    const name = new URL(input).searchParams.get('name');
    if (name.startsWith('slow')) await new Promise((r) => setTimeout(r, 1000));
    return new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '1.2.3.4' }] }));
  };
  const answers = await askWithin(['quick-b.mockdns.net', 'slow-b.mockdns.net'], { fetchImpl }, 150);
  assert.deepEqual(answers.map((a) => a.ok), [true, false]);
});

test('L0 refuses IP literals in every form, other shorteners and look-alike letters', () => {
  const refuse = (raw) => inspectDestination(new URL(raw)).refuse || null;
  for (const raw of [
    'http://127.0.0.1/', 'http://192.168.1.1/', 'http://8.8.8.8/', 'http://2130706433/', 'http://0x7f.1/',
    'http://0177.0.0.1/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://10.0.0.1.:8080/x',
  ]) {
    assert.equal(refuse(raw), 'ip_address', raw);
  }
  for (const raw of ['https://bit.ly/abc', 'https://www.tinyurl.com/abc', 'https://T.CO/x', 'https://is.gd/x', 'https://cutt.ly/x', 'https://goo.gl/x']) {
    assert.equal(refuse(raw), 'shortener', raw);
  }
  assert.ok(SHORTENERS.size >= 30);
  assert.equal(refuse('https://maps.app.goo.gl/abc'), null, 'Google Maps share links still work');
  assert.equal(refuse('https://youtu.be/abc'), null);
  assert.equal(refuse(`https://${domainToASCII('pаypal.com')}/`), 'lookalike');
  assert.equal(refuse(`https://${domainToASCII('аррӏе.com')}/`), 'lookalike');
  assert.equal(refuse(`https://${domainToASCII('cà-phê.vn')}/`), null);
  assert.equal(refuse(`https://${domainToASCII('пример.рф')}/`), null, 'an honest Cyrillic domain is fine');
  assert.equal(isLookalike('bücher.de'), false);
});

test('L0 looks inside query values for http(s) URLs, once, encoded or not', () => {
  const hosts = (raw) => (inspectDestination(new URL(raw)).hosts || []).map((h) => `${h.host}${h.embedded ? '*' : ''}`);
  assert.deepEqual(hosts('https://www.google.com/url?q=https://bad.example/x'), ['google.com', 'bad.example*']);
  assert.deepEqual(hosts('https://ok.safetytest.example/r?u=https%3A%2F%2Fgambling.safetytest.example%2F'), ['ok.safetytest.example', 'gambling.safetytest.example*']);
  assert.deepEqual(hosts('https://a.example/r?u=https%253A%252F%252Fdouble.example%252F'), ['a.example', 'double.example*']);
  assert.deepEqual(hosts('https://a.example/?u=https://b.example/?v=https://c.example/'), ['a.example', 'b.example*'], 'depth 1 only');
  assert.deepEqual(hosts('https://a.example/?u=ftp://b.example/&w=b.example'), ['a.example']);
  assert.equal(inspectDestination(new URL('https://a.example/?u=https://bit.ly/x')).refuse, 'shortener');
  assert.equal(inspectDestination(new URL('https://a.example/?u=http://10.0.0.1/')).refuse, 'ip_address');
  // The daily re-check never refuses: it classifies what it can.
  assert.deepEqual(inspectDestination(new URL('https://bit.ly/x'), { strict: false }).hosts.map((h) => h.host), ['bit.ly']);
  assert.deepEqual(inspectDestination(new URL('http://10.0.0.1/'), { strict: false }).hosts, []);
});

test('L0 checks a domain inside an app link and skips an action that is not a domain', () => {
  const hosts = (raw) => (inspectDestination(new URL(raw)).hosts || []).map((h) => `${h.host}${h.embedded ? '*' : ''}`);
  const chotot = 'chotot-app://www.chotot.com/uu-dai/nhiem-vu?utm_source=abc';
  assert.deepEqual(hosts(chotot), ['chotot.com']);
  assert.deepEqual(hosts('myapp://example.com/open'), ['example.com']);
  assert.deepEqual(hosts('myapp://open/123'), []);
  assert.deepEqual(hosts('myapp://2130706433/item'), [], 'a dotless number is an app action, not an IP');
  assert.deepEqual(hosts('myapp:///path'), []);
  assert.doesNotThrow(() => inspectDestination(new URL('myapp://')));
  assert.doesNotThrow(() => inspectDestination(new URL('javascript:alert(1)')));

  assert.equal(inspectDestination(new URL('myapp://127.0.0.1/x')).refuse, 'ip_address');
  assert.equal(inspectDestination(new URL('myapp://[::1]/x')).refuse, 'ip_address');
  assert.equal(inspectDestination(new URL('myapp://0x7f.1/x')).refuse, 'ip_address');
  assert.equal(inspectDestination(new URL('myapp://10.0.0.1.:8080/x')).refuse, 'ip_address');
  assert.equal(inspectDestination(new URL('myapp://bit.ly/abc')).refuse, 'shortener');
  assert.equal(inspectDestination(new URL('myapp://www.tinyurl.com/abc')).refuse, 'shortener');
  assert.equal(inspectDestination(new URL('myapp://bit%2ely/abc')).refuse, 'shortener');
  assert.equal(inspectDestination(new URL('myapp://bit%252ely/abc')).refuse, 'shortener');
  assert.equal(inspectDestination(new URL(`myapp://${domainToASCII('pаypal.com')}/x`)).refuse, 'lookalike');
  const cyr = `p${'а'}ypal.com`;
  assert.equal(inspectDestination(new URL(`myapp://${cyr}/x`)).refuse, 'lookalike');

  assert.equal(inspectDestination(new URL('myapp://open/123?url=https://bit.ly/x')).refuse, 'shortener');
  assert.equal(inspectDestination(new URL('myapp://open/123?url=http://10.0.0.1/')).refuse, 'ip_address');
  assert.deepEqual(hosts('myapp://open/123?next=https://example.com/a'), ['example.com*']);
  assert.deepEqual(hosts('chotot-app://www.chotot.com/r?u=https://example.com/a'), ['chotot.com', 'example.com*']);

  assert.deepEqual(inspectDestination(new URL('myapp://open/123'), { strict: false }).hosts, []);
  assert.deepEqual(inspectDestination(new URL('myapp://127.0.0.1/'), { strict: false }).hosts, []);
  assert.deepEqual(inspectDestination(new URL('myapp://bit.ly/x'), { strict: false }).hosts.map((h) => h.host), ['bit.ly']);
  assert.deepEqual(inspectDestination(new URL(chotot), { strict: false }).hosts.map((h) => h.host), ['chotot.com']);
});

test('the safety terms, lists and migration never delete anything', () => {
  for (const file of ['src/safety.js', 'src/safety-terms.js', 'src/bloom.js', 'migrations/0009_safety.sql', 'scripts/build-safety-lists.mjs', 'scripts/safety-check.mjs']) {
    const text = readFileSync(`${ROOT}${file}`, 'utf8');
    assert.doesNotMatch(text, /\bDELETE\s+FROM\b/i, file);
    assert.doesNotMatch(text, /\bDROP\s+(TABLE|INDEX|COLUMN)\b/i, file);
  }
  assert.ok(readdirSync(`${ROOT}migrations`).includes('0009_safety.sql'));
});
