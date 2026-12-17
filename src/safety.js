// Linki safety gate: decides whether a destination may become a short link.
//
// L0 (inspectDestination): cheap, no I/O. Refuses IP-literal hosts, other
// short-link services and look-alike letters, and pulls out http(s) URLs
// hidden in query values (open-redirect shapes, depth 1).
// An app deep link with a domain host (chotot-app://www.chotot.com/...) is
// checked like an http link. An action with no dot (myapp://open/123) is not
// a domain: it is left out, and only embedded http(s) URLs are checked.
// L1 (classifyHosts): per host, most certain first, network last:
//   1 test sentinels (*.safetytest.example)  2 admin rows (D1 safety_domains)
//   3 curated allow list  4 bundled lists (Bloom)  5 heuristics  6 Cloudflare DoH.
// A block from steps 1 to 5 on any host stops everything: nothing is fetched
// for a known-bad host. DoH has one shared timeout and fails open.
//
// This file does no I/O of its own: D1 and fetch are passed in, so the tests
// and scripts/safety-check.mjs run it with no network.

import {
  ALLOW_DOMAINS,
  BOUNDED_TOKENS,
  PUBLIC_SUFFIXES,
  RISKY_TLDS,
  SHORTENERS,
  SHORT_TOKEN_TAILS,
  STRONG_TOKENS,
  WEAK_TLDS,
  WEAK_TOKENS,
} from './safety-terms.js';

export const SENTINEL_SUFFIX = '.safetytest.example';
const SENTINELS = {
  gambling: { verdict: 'block', category: 'gambling' },
  adult: { verdict: 'block', category: 'adult' },
  phishing: { verdict: 'block', category: 'phishing' },
  malware: { verdict: 'block', category: 'malware' },
  review: { verdict: 'review', category: 'other' },
  ok: { verdict: 'clear' },
};
// Names that never resolve to a real site: no DNS question is worth asking.
const RESERVED_TLDS = new Set(['example', 'test', 'invalid', 'localhost', 'local', 'internal']);
const RESERVED_HOSTS = new Set(['example.com', 'example.net', 'example.org']);
export const DOH_TIMEOUT_MS = 700;
const DOH_FAMILY = 'family.cloudflare-dns.com';
const DOH_SECURITY = 'security.cloudflare-dns.com';
const MAX_EMBEDDED = 5;

// ---------- hosts ----------

// Lowercase, no trailing dot, no leading www. The form stored in dest_host.
export function bareDestHost(hostname) {
  let host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (host.startsWith('www.')) host = host.slice(4);
  return host;
}

export function isIpLiteral(hostname) {
  // The URL parser already turns decimal, octal and hex forms
  // (http://2130706433/, http://0x7f.1/) into dotted IPv4 for http(s).
  // safetyHost does the same for a dotted host on a custom scheme.
  // A dotless name (myapp://123, myapp://2130706433) stays an app action.
  return /^\d{1,3}(?:\.\d{1,3}){3}\.?$/.test(hostname) || hostname.startsWith('[');
}

// Percent-decoding a custom-scheme host, at most twice. The http parser
// decodes this itself; a custom scheme leaves %2e in the hostname.
// Stop if decoding would add a delimiter or a control character.
function percentDecodeHost(hostname) {
  let host = String(hostname || '');
  for (let i = 0; i < 2 && /%[0-9a-f]{2}/i.test(host); i++) {
    let decoded;
    try {
      decoded = decodeURIComponent(host);
    } catch {
      break;
    }
    if (decoded === host) break;
    if (/[\u0000-\u001f\u007f\u0080-\u009f@\\/?#\s]/.test(decoded)) break;
    host = decoded;
  }
  return host;
}

// The host the safety checks should see. Dotted names go through the http
// parser so Unicode, %2e and 0x7f.1 land in the same form as an http link.
// A name with no dot is returned as-is: it is an app action, and the http
// parser would turn a long number into an IP address.
export function safetyHost(hostname) {
  const decoded = percentDecodeHost(hostname);
  if (!decoded.includes('.')) return decoded;
  try {
    const via = new URL(`http://${decoded}`);
    if (via.username || via.password || via.pathname !== '/' || via.search || via.hash) return decoded;
    return via.hostname || decoded;
  } catch {
    return decoded;
  }
}

// bareDestHost of safetyHost: the value stored in dest_host.
export function destinationHost(hostname) {
  return bareDestHost(safetyHost(hostname));
}

// The host and each parent, most specific first, stopping before a public
// suffix (com.vn, github.io) or a bare top-level domain.
export function domainLevels(host) {
  const labels = host.split('.');
  const out = [];
  for (let i = 0; labels.length - i >= 2; i++) {
    const candidate = labels.slice(i).join('.');
    if (PUBLIC_SUFFIXES.has(candidate)) break;
    out.push(candidate);
  }
  return out;
}

// RFC 3492 punycode decoding for one label (without the xn-- prefix).
function punycodeDecode(input) {
  const base = 36;
  let n = 128;
  let i = 0;
  let bias = 72;
  const output = [];
  const basic = input.lastIndexOf('-');
  for (let j = 0; j < Math.max(basic, 0); j++) output.push(input.charCodeAt(j));
  const digit = (c) => (c - 48 < 10 ? c - 22 : c - 65 < 26 ? c - 65 : c - 97 < 26 ? c - 97 : base);
  for (let index = basic > 0 ? basic + 1 : 0; index < input.length; ) {
    const oldi = i;
    for (let w = 1, k = base; ; k += base) {
      if (index >= input.length) throw new Error('bad punycode');
      const d = digit(input.charCodeAt(index++));
      if (d >= base) throw new Error('bad punycode');
      i += d * w;
      const t = k <= bias ? 1 : k >= bias + 26 ? 26 : k - bias;
      if (d < t) break;
      w *= base - t;
    }
    const len = output.length + 1;
    let delta = oldi === 0 ? Math.floor((i - oldi) / 700) : (i - oldi) >> 1;
    delta += Math.floor(delta / len);
    let k = 0;
    while (delta > 455) {
      delta = Math.floor(delta / 35);
      k += base;
    }
    bias = k + Math.floor((36 * delta) / (delta + 38));
    n += Math.floor(i / len);
    i %= len;
    output.splice(i++, 0, n);
  }
  return String.fromCodePoint(...output);
}

export function toUnicode(host) {
  return host
    .split('.')
    .map((label) => {
      if (!label.startsWith('xn--')) return label;
      try {
        return punycodeDecode(label.slice(4));
      } catch {
        return label;
      }
    })
    .join('.');
}

// Latin (with Vietnamese letters), Cyrillic, Greek, Armenian, Cherokee.
function scriptOf(cp) {
  if ((cp >= 0x61 && cp <= 0x7a) || (cp >= 0xc0 && cp <= 0x24f) || (cp >= 0x1e00 && cp <= 0x1eff)) return 'latin';
  if (cp >= 0x400 && cp <= 0x52f) return 'cyrillic';
  if (cp >= 0x370 && cp <= 0x3ff) return 'greek';
  if (cp >= 0x530 && cp <= 0x58f) return 'armenian';
  if (cp >= 0x13a0 && cp <= 0x13ff) return 'cherokee';
  return null;
}
// Cyrillic letters that look like Latin ones.
const CYRILLIC_LOOKALIKES = new Set('аеорсухіјѕԁӏһԛԝ');

// A label that mixes Latin with another alphabet (pаypal with a Cyrillic а),
// or an all-Cyrillic label made only of Latin look-alikes under a Latin
// top-level domain (аррӏе.com).
export function isLookalike(unicodeHost) {
  const labels = unicodeHost.split('.');
  const tld = labels[labels.length - 1];
  for (const label of labels) {
    const scripts = new Set();
    let allLookalike = true;
    let letters = 0;
    for (const ch of label) {
      const script = scriptOf(ch.codePointAt(0));
      if (!script) continue;
      letters += 1;
      scripts.add(script);
      if (!CYRILLIC_LOOKALIKES.has(ch)) allLookalike = false;
    }
    if (scripts.size > 1 && scripts.has('latin')) return true;
    if (letters && scripts.size === 1 && scripts.has('cyrillic') && allLookalike && /^[a-z]+$/.test(tld)) return true;
  }
  return false;
}

// ---------- L0: inspect the URL ----------

function hostInfo(hostname) {
  const ascii = destinationHost(hostname);
  return { host: ascii, unicode: toUnicode(ascii) };
}

function refusalFor(hostname) {
  const host = safetyHost(hostname);
  if (isIpLiteral(host)) return 'ip_address';
  const bare = bareDestHost(host);
  if (SHORTENERS.has(bare)) return 'shortener';
  if (isLookalike(toUnicode(bare))) return 'lookalike';
  return null;
}

// Query values that are themselves http(s) URLs, decoded once more when they
// were encoded twice. Depth 1: their own query is not opened.
export function embeddedUrls(parsed) {
  const out = [];
  for (const [, raw] of parsed.searchParams) {
    let value = raw.trim();
    if (/^https?%3a/i.test(value)) {
      try {
        value = decodeURIComponent(value);
      } catch {
        continue;
      }
    }
    if (!/^https?:\/\//i.test(value)) continue;
    let inner;
    try {
      inner = new URL(value);
    } catch {
      continue;
    }
    if (inner.protocol !== 'http:' && inner.protocol !== 'https:') continue;
    out.push(inner);
    if (out.length >= MAX_EMBEDDED) break;
  }
  return out;
}

// Returns { refuse: 'ip_address' | 'shortener' | 'lookalike', embedded } or
// { hosts: [{ host, unicode, embedded }] } with the destination host first.
// strict false (the daily re-check) never refuses: it lists the hosts that
// can be classified and leaves out IP literals, so an old link to another
// short-link service is not turned off after the fact.
export function inspectDestination(parsed, { strict = true } = {}) {
  const hosts = [];
  const add = (hostname, embedded) => {
    const refuse = refusalFor(hostname);
    if (refuse && strict) return { refuse, embedded };
    if (refuse === 'ip_address') return null;
    // myapp://open has no domain. Do not send "open" to the word lists or DNS.
    // An embedded http(s) URL is still added by the caller.
    if (!embedded && !destinationHost(hostname).includes('.')) return null;
    const info = hostInfo(hostname);
    if (info.host && !hosts.some((h) => h.host === info.host)) hosts.push({ ...info, embedded });
    return null;
  };
  const own = add(parsed.hostname, false);
  if (own) return own;
  for (const inner of embeddedUrls(parsed)) {
    const refused = add(inner.hostname, true);
    if (refused) return refused;
  }
  return { hosts };
}

// ---------- L1 step 5: heuristics ----------

export function foldText(text) {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();
}

function strongMatch(part, token) {
  if (part === token) return true;
  if (part.startsWith(token)) {
    if (!BOUNDED_TOKENS.has(token)) return true;
    const rest = part.slice(token.length);
    return /^\d/.test(rest) || SHORT_TOKEN_TAILS.some((tail) => rest.startsWith(tail));
  }
  return token.length >= 6 && part.endsWith(token);
}

function weakMatch(part, token) {
  return part === token || (part.startsWith(token) && /^\d/.test(part.slice(token.length)));
}

// { strong: { token, category } | null, weak: ['word:bet', 'tld:vip', …] }
export function heuristics(unicodeHost) {
  const labels = foldText(unicodeHost).split('.');
  const tld = labels[labels.length - 1];
  const weak = [];
  if (RISKY_TLDS[tld]) return { strong: { token: `.${tld}`, category: RISKY_TLDS[tld] }, weak };
  if (WEAK_TLDS.includes(tld)) weak.push(`tld:${tld}`);
  const names = labels.slice(0, -1);
  for (const label of names) {
    // The label, the label with its hyphens removed (ca-cuoc-bong-da is
    // cacuocbongda), and each hyphen-separated part.
    const joined = label.replace(/-/g, '');
    const parts = [...new Set([label, joined, ...label.split('-').filter(Boolean)])];
    for (const [token, category] of STRONG_TOKENS) {
      const candidates = token.includes('-') ? [label] : parts;
      if (candidates.some((part) => strongMatch(part, token))) return { strong: { token, category }, weak };
    }
    for (const token of WEAK_TOKENS) {
      if (parts.some((part) => weakMatch(part, token)) && !weak.includes(`word:${token}`)) weak.push(`word:${token}`);
    }
  }
  return { strong: null, weak };
}

// ---------- L1 step 6: Cloudflare DNS-over-HTTPS ----------

// Cloudflare's JSON answer. A filtered name answers 0.0.0.0 and carries
// extended DNS error 17 ("Filtered") in Comment. Either sign counts.
// Throws on a body that is not a DNS answer, so the caller fails open.
export function parseDoh(body) {
  if (!body || typeof body !== 'object' || typeof body.Status !== 'number') throw new Error('not a DNS answer');
  const comments = [].concat(body.Comment || []).map(String).join(' ');
  if (/EDE\(17\)|\bFiltered\b/i.test(comments)) return 'filtered';
  const answers = (Array.isArray(body.Answer) ? body.Answer : []).filter((a) => a && a.type === 1).map((a) => a.data);
  if (answers.length && answers.every((a) => a === '0.0.0.0')) return 'filtered';
  return 'clear';
}

async function askResolver(fetchImpl, resolver, host, signal) {
  const res = await fetchImpl(`https://${resolver}/dns-query?name=${encodeURIComponent(host)}&type=A`, {
    headers: { accept: 'application/dns-json' },
    signal,
  });
  if (res.status !== 200) throw new Error(`DoH HTTP ${res.status}`);
  return parseDoh(await res.json());
}

// 1.1.1.3 filters adult, malware and phishing. Only when it filters is
// 1.1.1.2 (malware and phishing only) asked, to tell the two apart.
// Returns { ok: true, category: null | 'adult' | 'malware' } or { ok: false }.
export async function dohCategory(host, { fetchImpl, signal, counter }) {
  try {
    if (counter) counter.used += 1;
    if ((await askResolver(fetchImpl, DOH_FAMILY, host, signal)) === 'clear') return { ok: true, category: null };
    try {
      if (counter) counter.used += 1;
      const security = await askResolver(fetchImpl, DOH_SECURITY, host, signal);
      return { ok: true, category: security === 'filtered' ? 'malware' : 'adult', detail: `dns:${security === 'filtered' ? 'security' : 'family'}` };
    } catch {
      // Filtered by 1.1.1.3, and 1.1.1.2 did not answer: still a block.
      return { ok: true, category: 'adult', detail: 'dns:family (security unanswered)' };
    }
  } catch {
    return { ok: false };
  }
}

// Per isolate: host → DoH result for 5 minutes, so a burst of links to one
// host asks once. Only successful answers are kept.
const dohMemo = new Map();
const DOH_MEMO_MS = 5 * 60 * 1000;

async function memoDoh(host, options) {
  const now = Date.now();
  const hit = dohMemo.get(host);
  if (hit && hit.expires > now) return hit.result;
  const result = await dohCategory(host, options);
  if (result.ok) {
    if (dohMemo.size >= 500) dohMemo.delete(dohMemo.keys().next().value);
    dohMemo.set(host, { result, expires: now + DOH_MEMO_MS });
  }
  return result;
}

// Every host's answer within one shared deadline. The abort signal stops the
// requests; the timer makes sure the gate moves on even if a fetch ignores it.
// A host that misses the deadline is { ok: false }: fail open.
export async function askWithin(hosts, options, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, timeoutMs);
  });
  const answers = hosts.map((host) => memoDoh(host, { ...options, signal: controller.signal }));
  const all = await Promise.race([Promise.all(answers), deadline]);
  clearTimeout(timer);
  if (all) return all;
  // Keep whatever finished in time.
  const settled = await Promise.all(answers.map((p) => Promise.race([p, Promise.resolve({ ok: false })])));
  return settled;
}

export function needsDns(host) {
  const tld = host.slice(host.lastIndexOf('.') + 1);
  return !RESERVED_TLDS.has(tld) && !RESERVED_HOSTS.has(host);
}

// ---------- L1: classify ----------

function sentinelVerdict(host) {
  if (!host.endsWith(SENTINEL_SUFFIX)) return null;
  const name = host.slice(0, -SENTINEL_SUFFIX.length);
  const fixed = SENTINELS[name] || SENTINELS.ok;
  return { ...fixed, source: 'sentinel', detail: `sentinel:${name}` };
}

// Admin rows for every level of every host, in one D1 read.
export async function adminRows(db, hosts) {
  if (!db) return new Map();
  const levels = [...new Set(hosts.flatMap((h) => domainLevels(h.host)))];
  if (!levels.length) return new Map();
  const { results } = await db
    .prepare(`SELECT host, verdict, category FROM safety_domains WHERE host IN (${levels.map(() => '?').join(', ')})`)
    .bind(...levels)
    .all();
  return new Map(results.map((row) => [row.host, row]));
}

// Steps 1 to 5 for one host, with no network. Returns a verdict, or
// { verdict: 'unknown', weak } when only DNS could still say more.
export function classifyOffline(info, { admin = new Map(), filters = null } = {}) {
  const { host, unicode } = info;
  const sentinel = sentinelVerdict(host);
  if (sentinel) return sentinel;
  const levels = domainLevels(host);
  for (const level of levels) {
    const row = admin.get(level);
    if (!row) continue;
    if (row.verdict === 'allow') return { verdict: 'allow', source: 'admin', detail: `admin:${level}` };
    return {
      verdict: row.verdict === 'review' ? 'review' : 'block',
      category: row.category || 'other',
      source: 'admin',
      detail: `admin:${level}`,
    };
  }
  const allowed = levels.find((level) => ALLOW_DOMAINS.has(level));
  if (allowed) return { verdict: 'allow', source: 'allowlist', detail: `allowlist:${allowed}` };
  if (filters) {
    for (const level of levels) {
      const category = filters.lookup(level);
      if (category) return { verdict: 'block', category, source: 'list', detail: `list:${level}` };
    }
  }
  const signals = heuristics(unicode);
  if (signals.strong) {
    return { verdict: 'block', category: signals.strong.category, source: 'heuristic', detail: `token:${signals.strong.token}`, weak: signals.weak };
  }
  return { verdict: 'unknown', weak: signals.weak };
}

// The whole gate for the hosts from inspectDestination. options:
//   db (D1 or null), filters (openFilters result), fetchImpl (null = no DNS),
//   timeoutMs, counter ({ used } subrequests), dns (false skips step 6).
// Returns { verdict: 'block' | 'review' | 'clear', category, source, host,
//   embedded, detail, weak, checked }. checked is false when a DNS question
// went unanswered (fail open): the daily job asks again.
export async function classifyHosts(hosts, options = {}) {
  if (!hosts || !hosts.length) {
    return {
      verdict: 'clear',
      category: null,
      source: null,
      detail: null,
      host: null,
      embedded: false,
      weak: [],
      checked: true,
      weakReview: false,
    };
  }
  const admin = await adminRows(options.db, hosts);
  const results = hosts.map((info) => ({ info, result: classifyOffline(info, { admin, filters: options.filters }) }));
  const pick = (verdict) => results.find((r) => r.result.verdict === verdict);
  const finish = (r, extra = {}) => ({
    verdict: r.result.verdict === 'allow' || r.result.verdict === 'unknown' ? 'clear' : r.result.verdict,
    category: r.result.category || null,
    source: r.result.source || null,
    detail: r.result.detail || null,
    host: r.info.host,
    embedded: r.info.embedded,
    weak: results.flatMap((x) => x.result.weak || []),
    checked: true,
    ...extra,
  });
  const blocked = pick('block');
  if (blocked) return finish(blocked);

  // Hosts only DNS could still condemn. With no fetch (or dns: false) they
  // stay unchecked, and the daily job asks later.
  const dnsHosts = results.filter((r) => r.result.verdict === 'unknown' && needsDns(r.info.host));
  let checked = dnsHosts.length === 0;
  if (dnsHosts.length && options.dns !== false && options.fetchImpl) {
    checked = true;
    const answers = await askWithin(
      dnsHosts.map((r) => r.info.host),
      { fetchImpl: options.fetchImpl, counter: options.counter },
      options.timeoutMs || DOH_TIMEOUT_MS
    );
    dnsHosts.forEach((r, i) => {
      const answer = answers[i];
      if (!answer.ok) checked = false;
      else if (answer.category) {
        r.result = { verdict: 'block', category: answer.category, source: 'dns', detail: answer.detail, weak: r.result.weak };
      }
    });
    const dnsBlocked = pick('block');
    if (dnsBlocked) return finish(dnsBlocked);
  }
  const review = pick('review');
  if (review) return finish(review, { checked });
  const outcome = finish(results[0], { checked });
  // Two weak signals on one host would make it 'review'. The caller decides
  // whether that is enforced or only logged (shadow mode).
  outcome.weakReview = results.some((r) => (r.result.weak || []).length >= 2);
  return outcome;
}

// Test hook: forget cached DNS answers.
export function clearDohMemo() {
  dohMemo.clear();
}
