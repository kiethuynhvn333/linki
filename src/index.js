// Link tracker: create short links, redirect, count clicks.
// One Cloudflare Worker + one D1 database. No framework.

// Share card and home-screen icons. Wrangler loads these as Data (see [[rules]]).
import ogImage from '../assets/og.png';
import appleTouchIcon from '../assets/apple-touch-icon.png';
import icon512 from '../assets/icon-512.png';
import iconSvg from '../assets/icon.svg';
import { renderQrSvg, renderQrPng } from './qr.js';
// Bloom filters of the bundled domain lists (scripts/build-safety-lists.mjs).
import safetyListData from './safety-lists.bin';
import { openFilters } from './bloom.js';
import { bareDestHost, classifyHosts, classifyOffline, destinationHost, inspectDestination, needsDns, safetyHost, askWithin, dohCategory, heuristics, toUnicode } from './safety.js';

const PNG_ASSETS = {
  '/og.png': ogImage,
  '/apple-touch-icon.png': appleTouchIcon,
  '/icon-512.png': icon512,
  '/icon.png': icon512,
  '/favicon.ico': icon512,
};

const GA_ID = 'G-MEBVJJ00K8'; // set to '' to disable Google Analytics on Linki's pages
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no i, l, o, 0, 1
const CODE_LENGTH = 6;
// Names nobody can take as a custom link name: Linki's own paths, plus a few kept for later.
const RESERVED = new Set([
  'links', 'create', 'api', 'admin', 'static', 'mcp', 'mcp-review', 'mcp-admin', 'review', 'new', 'app',
  'www', 'about', 'help', 'login', 'signup', 'account', 'settings', 'terms', 'privacy', 'support',
  'docs', 'oauth', 'icon', 'linki',
  // Public pages and names kept for later. vi, en and vs are also shorter than
  // a custom name. A dot is not a name character, so llms.txt, sitemap.xml and
  // robots.txt cannot be stored; they are listed so the intent is obvious.
  'vi', 'en', 'vs', 'faq', 'pricing', 'compare', 'llms.txt', 'sitemap.xml', 'robots.txt',
  // Safety pages and names kept for them.
  'safety', 'report', 'abuse', 'trust', 'blocked', 'preview', 'check',
]);
const MAX_URL_LENGTH = 2048;
const NAME_MIN_LENGTH = 3;
const NAME_MAX_LENGTH = 120;
// What was typed, before slugify. Spaces, capitals and accents are longer than the slug.
const NAME_RAW_MAX = 300;
// A link's code is a random 6-character code or a custom name: letters, numbers,
// hyphens and underscores, 3 to 120 characters, never starting or ending with
// a hyphen or an underscore.
const CODE = '[a-z0-9][a-z0-9_-]{1,118}[a-z0-9]';
const CODE_RE = new RegExp(`^${CODE}$`);
const SHORT_RE = new RegExp(`^/(${CODE})$`);
const PREVIEW_RE = new RegExp(`^/(${CODE})(?:\\+|%2b)$`);
const DETAIL_RE = new RegExp(`^/links/(${CODE})$`);
// QR scans and QR images. q and qr are shorter than a custom name, so no link can take them.
const QR_SCAN_RE = new RegExp(`^/q/(${CODE})$`);
const QR_IMAGE_RE = new RegExp(`^/qr/(${CODE})\\.(svg|png)$`);
const DELETE_RE = new RegExp(`^/links/(${CODE})/delete$`);
const RENAME_RE = new RegExp(`^/links/(${CODE})/rename$`);
// A rename rewrites the link's click rows, so a link with more clicks than this keeps its name.
const RENAME_MAX_CLICKS = 1000;
// New links per rolling hour and per rolling day. The website counts per network
// address. An agent counts per connector, and gets less. Owner IDs listed in the
// UNLIMITED_OWNERS secret skip these checks. Everyone else keeps them.
const CREATE_LIMITS = { web: { hour: 20, day: 50 }, mcp: { hour: 10, day: 25 } };
// Strikes: this many refused links from one creator hash in 24 hours stops
// that hash from creating anything for the rest of the 24 hours. Test
// sentinels (*.safetytest.example) are recorded but never count, so the
// acceptance checks can run from one machine.
const STRIKE_LIMIT = 3;
// The daily re-check: links checked longer ago than this are due again.
const RESCAN_AFTER = 7 * 86400;
const RESCAN_LIMIT = 2000;
// DNS questions per cron run. The free plan allows 50 subrequests per
// invocation, and D1 calls may count too, so the whole daily job stays under
// about 45: 30 DNS questions, the canary's 2, and about 10 D1 calls (writes go
// in at most a few batches, with checked links grouped by IN lists).
const RESCAN_DNS_BUDGET = 30;
const RESCAN_FILL_LIMIT = 200;
const WRITE_BATCH = 200;
const IN_LIST = 90;
const CHART_DAYS = 30;
const OWNER_COOKIE_MAX_AGE = 31536000; // one year, renewed on every visit
const CLICK_RETENTION_DAYS = 400; // raw click rows; totals live on the links row
const PRUNE_BATCH = 10000;
// "bot" does not match meta-externalfetcher/1.1 or Iframely/1.3.1. The copy of
// meta-externalfetcher that includes a docs URL also says "crawler"; the short one does not.
const BOT_RE =
  /bot|crawl|spider|slurp|facebookexternalhit|meta-externalfetcher|meta-externalagent|whatsapp\/|preview|curl|wget|python|headless|pingdom|uptime|monitor|go-http-client|okhttp|axios|node-fetch|undici|java\/|dalvik|libwww|httpclient|scrapy|postman|insomnia|google-inspectiontool|googleother|lighthouse|embedly|iframely|vkshare|validator|feedfetcher|mediapartners/i;
// Cloud and hosting networks. A visitor from one of these is a machine, not
// someone at home. asn is matched exactly. orgs is a lowercase substring of
// request.cf.asOrganization, so a new ASN from the same company still matches.
// "google" on its own is also matched (see isDatacenter): that is Google's
// network, and it does not match Google Fiber. Cloudflare's ASN is included
// because Workers egress from it. The free plan cannot tell Workers apart
// from WARP, which uses the same network. Bot Management is not in this list:
// the free plan does not send it.
const DATACENTERS = [
  { name: 'Amazon / AWS', asns: [16509, 14618, 7224], orgs: ['amazon'] },
  { name: 'Google / Google Cloud', asns: [15169, 396982], orgs: ['google llc', 'google cloud', 'google, inc'] },
  { name: 'Microsoft / Azure', asns: [8075, 8068], orgs: ['microsoft', 'azure'] },
  { name: 'DigitalOcean', asns: [14061], orgs: ['digitalocean'] },
  { name: 'Hetzner', asns: [24940, 213230], orgs: ['hetzner'] },
  { name: 'OVH', asns: [16276], orgs: ['ovh'] },
  { name: 'Linode / Akamai', asns: [63949, 20940, 16625], orgs: ['linode', 'akamai'] },
  { name: 'Oracle', asns: [31898], orgs: ['oracle'] },
  { name: 'Alibaba', asns: [45102, 37963], orgs: ['alibaba'] },
  { name: 'Tencent', asns: [132203, 45090], orgs: ['tencent'] },
  { name: 'Cloudflare', asns: [13335], orgs: ['cloudflare'] },
  { name: 'Vultr', asns: [20473], orgs: ['vultr', 'choopa'] },
  { name: 'Contabo', asns: [51167], orgs: ['contabo'] },
  { name: 'Scaleway', asns: [12876], orgs: ['scaleway'] },
  { name: 'IBM Cloud', asns: [36351], orgs: ['softlayer', 'ibm cloud'] },
];
const DATACENTER_ASNS = new Set(DATACENTERS.flatMap((row) => row.asns));
const DATACENTER_ORGS = DATACENTERS.flatMap((row) => row.orgs);
// Hidden signals pair the name with the domain. The en dash is part of that
// line. The browser tab leaves the domain out: home and /vi have their own
// lines, and every other page ends with "Linki".
const EN_LINE = 'Linki (linki.ing) – free link shortener, no sign-up';
const VI_LINE = 'Linki (linki.ing) – rút gọn link miễn phí, không cần đăng ký';
const SITE_NAME = 'Linki (linki.ing)';
const HOME_TITLE = 'Linki – free link shortener with custom names';
const VI_TITLE = 'Linki – rút gọn và đặt tên link miễn phí';
// The FAQ tab drops the domain. The WebPage name in JSON-LD keeps the canonical line.
const FAQ_TITLE = 'Linki – free link shortener, no sign-up: FAQ';
const FAQ_LD_NAME = `${EN_LINE}: FAQ`;
const HOME_DESCRIPTION =
  'Linki (linki.ing) – free link shortener, no sign-up. Free click stats, free custom names, plain 302 redirect, no ads. Links never expire.';
const VI_DESCRIPTION =
  'Linki (linki.ing) – rút gọn link miễn phí, không cần đăng ký. Xem lượt click miễn phí, tự đặt tên link, chuyển hướng 302, không quảng cáo. Link không hết hạn.';
const FAQ_DESCRIPTION =
  'Linki (linki.ing) – free link shortener, no sign-up. Answers about free click stats, custom names, no account, and links that do not expire.';
// The share image is the brand card. Home and /vi use the canonical line as alt.
const SHARE_IMAGE_ALT = 'Linki — a very good alternative to bitly';
// Browser-internal, local, network and messaging schemes. Anything else with
// a RFC 3986 scheme and "://" is an app deep link (chotot-app://, myapp://).
const BLOCKED_SCHEMES = new Set([
  'javascript', 'data', 'vbscript', 'livescript', 'mocha',
  'blob', 'about', 'filesystem', 'view-source', 'jar', 'wyciwyg', 'place', 'resource',
  'chrome', 'chrome-extension', 'chrome-untrusted', 'chrome-search', 'chrome-error', 'chrome-native',
  'edge', 'opera', 'moz-extension', 'moz-icon', 'safari-extension', 'safari-web-extension',
  'file', 'ftp', 'ftps', 'sftp', 'ssh', 'scp', 'smb', 'nfs', 'afp', 'dav', 'davs',
  'ws', 'wss', 'ldap', 'ldaps', 'gopher', 'dict', 'telnet', 'nntp', 'news', 'snews', 'irc', 'ircs', 'rtsp', 'rtmp', 'git',
  'mailto', 'tel', 'sms', 'smsto', 'mms', 'mmsto', 'facetime', 'facetime-audio', 'callto', 'sip', 'sips', 'cid', 'mid',
  'intent', 'content', 'android-app', 'ms-msdt', 'ms-settings', 'ms-appinstaller', 'ms-officecmd', 'search-ms', 'shell', 'itms-services',
]);
const SCHEME_ERROR = 'Only http, https, and app links (like myapp://) are supported.';
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const REVIEW_BODY_MAX = 4000;
const REVIEW_LIST_LIMIT = 200;
const REVIEW_REPLY_CAP = 500;
const REVIEW_STATUSES = new Set(['open', 'in_progress', 'fixed']);
const REPO_URL = 'https://github.com/kiethuynhvn333/linki';
const AGENT_INSTRUCTION = 'Read this, fix open comments in the Linki repo, open a PR, mark them fixed.';
const REVIEW_ABOUT =
  'This is the shared comment board for the Linki staging site. Comments are pinned to a page, and any agent can read them here.';
const REVIEW_WORKFLOW = [
  'Read one comment.',
  'Create a branch and open a pull request with the fix. Never push to main.',
  'Mark the comment in_progress, then fixed, and set pr_url to the pull request.',
  'Kiet approves merges.',
];

// The Linki mark: a white cursor on a cobalt tile, with the pink and mustard
// shapes of the hero card. The header logo and /favicon.svg are this one SVG.
// /favicon.ico is the 512 PNG, so a browser that asks for an ico still gets the mark.
const LOGO_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><defs><clipPath id="lt"><rect width="32" height="32" rx="9"/></clipPath></defs><g clip-path="url(#lt)"><rect width="32" height="32" fill="#2665D6"/><circle cx="9" cy="32.5" r="6.5" fill="#D2A72A"/><rect x="20" y="21" width="18" height="18" rx="5" fill="#E9C0E9" transform="rotate(18 29 30)"/></g><path d="M9 7.5 23.5 14l-6.8 2.4-2.5 6.8z" fill="#fff" stroke="#fff" stroke-width="2.6" stroke-linejoin="round"/></svg>';

// Search engines and the named AI crawlers may read the public pages and the
// share images. Short links stay closed. A crawler that matches a named group
// ignores *, so the AI group repeats the public allowlist (RFC 9309). The
// /vs/bitly, /vi/vs/bitly, /vs/tinyurl and /vi/vs/tinyurl are on the public allowlist, same $ and ? lines as /faq, in both the * group and the AI group. Link-preview
// crawlers may read short links and the homepage. Private routes stay closed.
// A rule is a prefix, so each private route ends with `$` (the URL ends there)
// and has a `?` line for that same path with a query. `$` does not match a
// query. Routes with subpaths (/links/:code, /mcp/:token, /review/...,
// /mcp-review/...) also disallow a trailing slash. /create is only POST
// /create, so it has no slash line. RESERVED refuses only the exact name, so
// /links must not hide /links-news. Training crawlers that are not named
// (meta-externalagent, CCBot, Iframely-Training) keep the * group. In the
// preview group, Disallow comes before Allow: / so a reader that stops at the
// first match still blocks private routes. QR scans (/q/:code) and QR images
// (/qr/:code.svg, /qr/:code.png) are public like short links: the * and AI
// groups end with Disallow: /, and the preview group may read them.
const ROBOTS_TXT = [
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
].join('\n');

// IndexNow fetches this key at the site root. The key is public.
const INDEXNOW_KEY = 'd0dadac8aba746f7a422451c61f0e769';

// Public copy for answer engines. Same facts as the site: no account, a
// one-year cookie that renews on each visit, links that do not expire.
const LLMS_TXT = `# Linki (linki.ing) – free link shortener, no sign-up

> Linki (linki.ing) is a free URL shortener that needs no account. Paste a long link, optionally choose the name after linki.ing/, and get a short link plus a count of how many people clicked it. No sign-up, no email, no paid plan, and no ad page: short links use a plain 302 redirect.

Tiếng Việt: Linki (linki.ing) – rút gọn link miễn phí, không cần đăng ký.

Key facts:
- No account or email. Links are tied to this browser by a cookie that lasts one year and renews on every visit; clearing it or switching browsers hides the list.
- Short links never expire.
- Custom short link names are free (letters, numbers, hyphens, and underscores) and can be renamed later; the old name forwards to the new one.
- Click stats are free: daily clicks and daily unique visitors per link. Bots and link previews are not counted. Countries and referrers are not stored.
- Every short link has a QR code (SVG and PNG) that never expires, with no watermark and no sign-up. Scans of /q/<code> are counted separately from ordinary clicks.
- Safe links: Linki refuses gambling, adult, phishing and malware destinations, re-checks links at least weekly, and turns off links that turn bad. Anyone can report a link at /report. Add + to a short link (linki.ing/abc123+) to see where it goes before clicking.
- Not offered: custom domains.
- Works with Claude, ChatGPT, Cursor and other MCP clients at https://linki.ing/mcp.
- Open source (MIT): https://github.com/kiethuynhvn333/linki
- Support: GitHub issues only.
- Not related to the Linki bookmark app, the Linki SEO tool, Linki Vietnam (logistics) or Linkly. The address is linki.ing.
- Works without an account from Claude, ChatGPT and Cursor (MCP): https://linki.ing/docs/mcp
- Official website: https://linki.ing
- Safety: every link is checked before it is made and at least once a week; bad links are turned off. https://linki.ing/safety

## Pages
- [Home (English)](https://linki.ing/): create a short link
- [FAQ](https://linki.ing/faq): common questions
- [Linki vs Bitly](https://linki.ing/vs/bitly): how Linki compares with Bitly Free and Bitly Core
- [Linki và Bitly](https://linki.ing/vi/vs/bitly): so sánh Linki với Bitly Free và Bitly Core
- [Linki vs TinyURL](https://linki.ing/vs/tinyurl): how Linki compares with TinyURL Free and TinyURL Pro
- [Linki và TinyURL](https://linki.ing/vi/vs/tinyurl): so sánh Linki với TinyURL Free và TinyURL Pro
- [How to shorten a link](https://linki.ing/how-to/shorten-link): step-by-step guide to making a short link, choosing a name, viewing clicks and getting a QR code
- [Cách rút gọn link](https://linki.ing/vi/how-to/rut-gon-link): hướng dẫn từng bước tạo link ngắn, tự đặt tên, xem lượt click và lấy mã QR
- [Trang chủ (Tiếng Việt)](https://linki.ing/vi): rút gọn link, câu hỏi thường gặp
- [Connect an agent](https://linki.ing/docs/mcp): Claude, ChatGPT, Cursor setup and MCP tools
- [Privacy](https://linki.ing/privacy): what is stored
- [Terms](https://linki.ing/terms): how you can use Linki
- [Safety](https://linki.ing/safety): what Linki refuses, how it checks, how to report ([Tiếng Việt](https://linki.ing/vi/safety))
- [Support](https://linki.ing/support): help via GitHub issues
`;

// Public pages only. Never list a short link.
const SITEMAP_XML = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:xhtml="http://www.w3.org/1999/xhtml">
  <url><loc>https://linki.ing/</loc><lastmod>2026-12-07</lastmod>
    <xhtml:link rel="alternate" hreflang="en" href="https://linki.ing/"/>
    <xhtml:link rel="alternate" hreflang="vi" href="https://linki.ing/vi"/>
    <xhtml:link rel="alternate" hreflang="x-default" href="https://linki.ing/"/></url>
  <url><loc>https://linki.ing/vi</loc><lastmod>2026-12-14</lastmod>
    <xhtml:link rel="alternate" hreflang="en" href="https://linki.ing/"/>
    <xhtml:link rel="alternate" hreflang="vi" href="https://linki.ing/vi"/>
    <xhtml:link rel="alternate" hreflang="x-default" href="https://linki.ing/"/></url>
  <url><loc>https://linki.ing/faq</loc><lastmod>2026-12-30</lastmod></url>
  <url><loc>https://linki.ing/docs/mcp</loc><lastmod>2026-11-25</lastmod></url>
  <url><loc>https://linki.ing/privacy</loc><lastmod>2026-11-25</lastmod></url>
  <url><loc>https://linki.ing/terms</loc><lastmod>2026-12-08</lastmod></url>
  <url><loc>https://linki.ing/support</loc><lastmod>2026-11-25</lastmod></url>
  <url><loc>https://linki.ing/safety</loc><lastmod>2026-12-04</lastmod>
    <xhtml:link rel="alternate" hreflang="en" href="https://linki.ing/safety"/>
    <xhtml:link rel="alternate" hreflang="vi" href="https://linki.ing/vi/safety"/>
    <xhtml:link rel="alternate" hreflang="x-default" href="https://linki.ing/safety"/></url>
  <url><loc>https://linki.ing/vi/safety</loc><lastmod>2026-12-04</lastmod>
    <xhtml:link rel="alternate" hreflang="en" href="https://linki.ing/safety"/>
    <xhtml:link rel="alternate" hreflang="vi" href="https://linki.ing/vi/safety"/>
    <xhtml:link rel="alternate" hreflang="x-default" href="https://linki.ing/safety"/></url>
  <url><loc>https://linki.ing/vs/bitly</loc><lastmod>2026-12-30</lastmod>
    <xhtml:link rel="alternate" hreflang="en" href="https://linki.ing/vs/bitly"/>
    <xhtml:link rel="alternate" hreflang="vi" href="https://linki.ing/vi/vs/bitly"/>
    <xhtml:link rel="alternate" hreflang="x-default" href="https://linki.ing/vs/bitly"/></url>
  <url><loc>https://linki.ing/vi/vs/bitly</loc><lastmod>2026-12-30</lastmod>
    <xhtml:link rel="alternate" hreflang="en" href="https://linki.ing/vs/bitly"/>
    <xhtml:link rel="alternate" hreflang="vi" href="https://linki.ing/vi/vs/bitly"/>
    <xhtml:link rel="alternate" hreflang="x-default" href="https://linki.ing/vs/bitly"/></url>
  <url><loc>https://linki.ing/vs/tinyurl</loc><lastmod>2026-12-30</lastmod>
    <xhtml:link rel="alternate" hreflang="en" href="https://linki.ing/vs/tinyurl"/>
    <xhtml:link rel="alternate" hreflang="vi" href="https://linki.ing/vi/vs/tinyurl"/>
    <xhtml:link rel="alternate" hreflang="x-default" href="https://linki.ing/vs/tinyurl"/></url>
  <url><loc>https://linki.ing/vi/vs/tinyurl</loc><lastmod>2026-12-30</lastmod>
    <xhtml:link rel="alternate" hreflang="en" href="https://linki.ing/vs/tinyurl"/>
    <xhtml:link rel="alternate" hreflang="vi" href="https://linki.ing/vi/vs/tinyurl"/>
    <xhtml:link rel="alternate" hreflang="x-default" href="https://linki.ing/vs/tinyurl"/></url>
  <url><loc>https://linki.ing/how-to/shorten-link</loc><lastmod>2026-12-30</lastmod>
    <xhtml:link rel="alternate" hreflang="en" href="https://linki.ing/how-to/shorten-link"/>
    <xhtml:link rel="alternate" hreflang="vi" href="https://linki.ing/vi/how-to/rut-gon-link"/>
    <xhtml:link rel="alternate" hreflang="x-default" href="https://linki.ing/how-to/shorten-link"/></url>
  <url><loc>https://linki.ing/vi/how-to/rut-gon-link</loc><lastmod>2026-12-30</lastmod>
    <xhtml:link rel="alternate" hreflang="en" href="https://linki.ing/how-to/shorten-link"/>
    <xhtml:link rel="alternate" hreflang="vi" href="https://linki.ing/vi/how-to/rut-gon-link"/>
    <xhtml:link rel="alternate" hreflang="x-default" href="https://linki.ing/how-to/shorten-link"/></url>
</urlset>
`;

const worker = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    // HEAD is routed like GET (the runtime drops the body), so uptime checks see the real status.
    const method = request.method === 'HEAD' ? 'GET' : request.method;
    try {
      const moved = canonicalRedirect(url, method);
      if (moved) return moved;
      // Agent routes carry REVIEW_KEY in the path and skip the Origin check,
      // the same way /mcp/<token> does. They 404 with everything else when the secret is unset.
      if (reviewEnabled(env) && isReviewKeyRoute(path)) {
        return await reviewKeyRoute(request, env, url);
      }
      // The admin MCP carries ADMIN_KEY in the path, like the review routes.
      // Without the secret, or with a wrong key, it is a 404.
      if (path === '/mcp-admin' || path.startsWith('/mcp-admin/')) return await adminMcpEndpoint(request, env, url);
      if (method === 'POST' && !skipsOriginCheck(path) && !sameOrigin(request, url)) {
        if (reviewEnabled(env) || !isReviewPath(path)) {
          return await messagePage(request, env, 403, 'Request blocked', 'This form was sent from another site.');
        }
      }
      if (method === 'GET' && reviewEnabled(env) && url.searchParams.has('review')) {
        const granted = await grantReview(env, url);
        if (granted) return granted;
      }
      if (reviewEnabled(env) && isReviewBrowserRoute(path)) {
        return await reviewBrowserRoute(request, env, url, method);
      }
      if (isOauthDiscovery(path)) return oauthDiscovery(request, url, path);
      if (path === '/oauth/register') return oauthRegister(request, env);
      if (path === '/oauth/token') return oauthToken(request, env, url);
      if (path === '/oauth/authorize') return oauthAuthorize(request, env, url);
      if (path === '/oauth/revoke' && method === 'POST') return oauthRevoke(request, env, url);
      if (path === '/privacy' && method === 'GET') return privacyPage(request, env, url);
      if (path === '/terms' && method === 'GET') return termsPage(request, env, url);
      if (path === '/support' && method === 'GET') return supportPage(request, env, url);
      if (path === '/docs/mcp' && method === 'GET') return mcpDocsPage(request, env, url);
      if (path === '/faq' && method === 'GET') return faqPage(request, env, url);
      // vs is reserved. These pages are matched here, before short-link lookup.
      if ((path === '/vs/bitly' || path === '/vi/vs/bitly') && method === 'GET') {
        return vsBitlyPage(request, env, url, path === '/vi/vs/bitly');
      }
      if ((path === '/vs/tinyurl' || path === '/vi/vs/tinyurl') && method === 'GET') {
        return vsTinyurlPage(request, env, url, path === '/vi/vs/tinyurl');
      }
      if ((path === '/how-to/shorten-link' || path === '/vi/how-to/rut-gon-link') && method === 'GET') {
        return shortenHowToPage(request, env, url, path === '/vi/how-to/rut-gon-link');
      }
      if ((path === '/safety' || path === '/vi/safety') && method === 'GET') return safetyPage(request, env, url, path === '/vi/safety');
      if (path === '/report' || path === '/vi/report') {
        if (method === 'GET') return reportPage(request, env, url, path === '/vi/report');
        if (method === 'POST') return submitReport(request, env, url, path === '/vi/report');
      }
      if (path === '/vi' && method === 'GET') return homePage(request, env, url, {}, true);
      if (path === '/llms.txt' && method === 'GET') return staticText(LLMS_TXT, 'text/plain; charset=utf-8');
      if (path === '/sitemap.xml' && method === 'GET') return staticText(SITEMAP_XML, 'application/xml; charset=utf-8');
      // Before short-link lookup. A short code cannot contain a dot.
      if (path === `/${INDEXNOW_KEY}.txt` && method === 'GET') return staticText(INDEXNOW_KEY, 'text/plain; charset=utf-8');
      if (path === '/' && method === 'GET') return homePage(request, env, url);
      if (path === '/create' && method === 'POST') return createLink(request, env, url);
      if (path === '/links' && method === 'GET') return linksPage(request, env, url);
      if (path === '/mcp') return mcpBearer(request, env, url);
      if (path === '/mcp/reset') return resetMcp(request, env, url);
      if (path.startsWith('/mcp/')) return mcpEndpoint(request, env, url);
      if (path === '/favicon.svg') return new Response(LOGO_SVG, { headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' } });
      if (path === '/icon.svg') return new Response(iconSvg, { headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' } });
      // Brand images. These are not short links, so a fetch is never counted as a click.
      if (PNG_ASSETS[path] && method === 'GET') return pngResponse(PNG_ASSETS[path]);
      if (path === '/robots.txt') return new Response(ROBOTS_TXT);
      // QR scans count as clicks with src 'qr'. QR images are never counted.
      // Both ignore capitals, like short links.
      const qrScan = path.toLowerCase().match(QR_SCAN_RE);
      if (qrScan && method === 'GET') return redirect(request, env, ctx, qrScan[1], 'qr');
      const qrImage = path.toLowerCase().match(QR_IMAGE_RE);
      if (qrImage && method === 'GET') return qrImageResponse(request, env, url, qrImage[1], qrImage[2]);
      const detail = path.match(DETAIL_RE);
      if (detail && method === 'GET') return detailPage(request, env, url, detail[1]);
      const del = path.match(DELETE_RE);
      if (del && method === 'POST') return deleteLink(request, env, del[1]);
      const ren = path.match(RENAME_RE);
      if (ren && method === 'POST') return renameLink(request, env, ren[1]);
      // Short links ignore capitals, so linki.ing/Hello and linki.ing/hello are one link.
      // Reserved names (review, mcp-review, links, …) are Linki's own paths.
      // A custom name is never stored as one of them, and a stored row cannot take the path either.
      // linki.ing/<code>+ previews a link. + is never part of a code.
      const preview = path.toLowerCase().match(PREVIEW_RE);
      if (preview && method === 'GET' && !RESERVED.has(preview[1])) return previewPage(request, env, url, preview[1]);
      const short = path.toLowerCase().match(SHORT_RE);
      if (short && method === 'GET' && !RESERVED.has(short[1])) return redirect(request, env, ctx, short[1]);
      return await messagePage(request, env, 404, 'Page not found', 'There is nothing at this address.');
    } catch (err) {
      console.error(err);
      return await messagePage(request, env, 500, 'Something went wrong', 'Please try again in a moment.');
    }
  },

  // Daily cron (see wrangler.toml): drop raw click rows past the retention
  // window, then re-check link destinations. One failing does not stop the other.
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(dailyJobs(env));
  },
};

export default {
  async fetch(request, env, ctx) {
    const response = await worker.fetch(request, env, ctx);
    // Staging sets NOINDEX so a test copy of the site never reaches search results.
    if (env.NOINDEX) response.headers.set('X-Robots-Tag', 'noindex, nofollow');
    return response;
  },
  scheduled: worker.scheduled,
};

// ---------- request guards ----------

function isLocalHost(hostname) {
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '[::1]' ||
    hostname.endsWith('.localhost')
  );
}

// Before any route. HEAD has already been folded into GET.
// http -> https is GET/HEAD only, and skipped on localhost and 127.0.0.1,
// because Cloudflare's Always Use HTTPS is off and wrangler dev speaks http.
// A GET/HEAD path other than / that ends in slashes loses them. The query stays.
// POST is left alone, including /create, /report and /mcp/<token>.
// www still folds to the bare https host for every method.
function canonicalRedirect(url, method) {
  const read = method === 'GET';
  const local = isLocalHost(url.hostname);
  const bare = url.hostname.startsWith('www.') ? url.hostname.slice(4) : url.hostname;
  let protocol = url.protocol;
  let host = url.host;
  let path = url.pathname;
  if (!local && bare !== url.hostname) {
    protocol = 'https:';
    host = bare;
  } else if (read && !local && protocol === 'http:') {
    protocol = 'https:';
  }
  if (read && path.length > 1 && path.endsWith('/')) path = path.replace(/\/+$/, '') || '/';
  if (protocol === url.protocol && host === url.host && path === url.pathname) return null;
  return new Response(null, {
    status: 301,
    headers: {
      Location: `${protocol}//${host}${path}${url.search}`,
      'Cache-Control': 'public, max-age=3600',
    },
  });
}

function isMcpApi(path) {
  return path.startsWith('/mcp/') && path !== '/mcp/reset';
}

// Token exchange and registration are called by the app's server, or by a
// browser on another site. The shared /mcp endpoint is the same. The approval
// page and the revoke button stay on this site, so they keep the Origin check.
function skipsOriginCheck(path) {
  return isMcpApi(path) || path === '/mcp' || path === '/oauth/token' || path === '/oauth/register';
}

// Browsers send Origin on every form POST. A POST from another site is refused.
function sameOrigin(request, url) {
  const origin = request.headers.get('Origin');
  if (!origin) return true;
  try {
    return new URL(origin).host === url.host;
  } catch {
    return false;
  }
}

// ---------- redirect ----------

// The one gate for serving a link: the redirect, /q/, the QR images and the
// QR on pages. Only 'active' is served. 'blocked' (the safety switch) shows the
// blocked page, 'review' the check-before-you-continue page, and any other
// status the 410 page: none of them gets a redirect, a QR or a click.
function linkIsServable(link) {
  return Boolean(link) && link.status === 'active';
}

// The link a public path points at, or null. A renamed name forwards to the
// link's current code. A deleted name does not.
async function findPublicLink(env, code) {
  const link = await env.DB.prepare('SELECT code, destination, status, safety_category, safety_source, safety_checked_at, dest_host FROM links WHERE code = ?')
    .bind(code)
    .first();
  if (link) return link;
  // This read is the only extra work: a plain visit writes nothing but the click.
  const retired = await env.DB.prepare('SELECT link_code FROM retired_names WHERE code = ?')
    .bind(code)
    .first();
  if (!retired || !retired.link_code) return null;
  return await env.DB.prepare('SELECT code, destination, status, safety_category, safety_source, safety_checked_at, dest_host FROM links WHERE code = ?')
    .bind(retired.link_code)
    .first();
}

// src is null for a short link and 'qr' for a QR scan (/q/<code>).
async function redirect(request, env, ctx, code, src = null) {
  const link = await findPublicLink(env, code);
  if (!link) {
    return await messagePage(request, env, 404, 'Link not found', 'This short link does not exist.');
  }
  if (!linkIsServable(link)) {
    // The status is already in this row: a blocked link costs no extra read.
    if (link.status === 'blocked') return await blockedPage(request, env, link);
    if (link.status === 'review') return await reviewStep(request, env, link);
    return await messagePage(request, env, 410, 'Link unavailable', 'This short link has been turned off.');
  }
  const location = safeLocation(link.destination);
  if (!location) {
    return await messagePage(request, env, 410, 'Link unavailable', 'This short link has been turned off.');
  }
  if (shouldCount(request)) {
    // Always the current code, so a scan of a renamed QR code lands on the link.
    ctx.waitUntil(recordClick(request, env, link.code, src));
  }
  // 302 + no-store so browsers never cache the redirect and every click is counted.
  // No interstitial: Location is the stored destination.
  return new Response(null, {
    status: 302,
    headers: { Location: location, 'Cache-Control': 'no-store' },
  });
}

// One label for the request. Internal wins, so Kiet's own browser is never
// mixed in with a cloud network he happens to be using. Then a bot (user
// agent, HEAD, prefetch, or a verified-bot flag). Then a data center. Then a person.
function classifyTraffic(request, env) {
  const owner = getOwner(request);
  if (!owner.isNew && isUnlimitedOwner(env, owner.id)) return 'internal';
  if (isAutomated(request)) return 'bot';
  if (isDatacenter(request)) return 'datacenter';
  return 'human';
}

// The same checks that already keep a fetch out of the click count.
function isAutomated(request) {
  if (request.method === 'HEAD') return true;
  const ua = request.headers.get('User-Agent') || '';
  if (!ua || BOT_RE.test(ua)) return true;
  const purpose = (request.headers.get('Sec-Purpose') || '') + (request.headers.get('Purpose') || '');
  if (/prefetch|preview/i.test(purpose)) return true;
  return verifiedBot(request);
}

// Paid Bot Management only. On the free plan request.cf.botManagement is missing
// and this returns false. A score of 1 is the signal Cloudflare calls automated.
// Any other score is left alone: a cutoff would mark real people.
function verifiedBot(request) {
  const bot = request.cf && request.cf.botManagement;
  if (!bot || typeof bot !== 'object') return false;
  if (bot.verifiedBot === true) return true;
  return bot.score === 1;
}

function isDatacenter(request) {
  const cf = request.cf;
  if (!cf || typeof cf !== 'object') return false;
  const asn = Number(cf.asn);
  if (Number.isInteger(asn) && DATACENTER_ASNS.has(asn)) return true;
  const org = String(cf.asOrganization || '').trim().toLowerCase();
  if (!org) return false;
  if (org === 'google') return true;
  return DATACENTER_ORGS.some((name) => org.includes(name));
}

// Older click rows have no label. Reports count those with people.
function humanClicks(alias) {
  const column = alias ? `${alias}.traffic` : 'traffic';
  return `(${column} = 'human' OR ${column} IS NULL)`;
}

function shouldCount(request) {
  // Bots and previews stay out of the table. A data-center or internal visit
  // is stored, with a label, so a report can leave it out.
  return request.method === 'GET' && !isAutomated(request);
}

async function recordClick(request, env, code, src = null) {
  if (isAutomated(request)) return;
  const traffic = classifyTraffic(request, env);
  const now = Math.floor(Date.now() / 1000);
  const day = new Date().toISOString().slice(0, 10);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const ua = request.headers.get('User-Agent') || '';
  // The raw IP is never stored. The hash changes every day, so a visitor
  // cannot be followed across days.
  const visitor = (await sha256(`${secret(env)}|${day}|${code}|${ip}|${ua}`)).slice(0, 32);
  // The hash already includes the day, so "not seen before" means "first click today".
  // The counter update must run before the insert. click_count is every stored
  // click. Pages and reports count people from the traffic label instead.
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE links SET click_count = click_count + 1,
         unique_count = unique_count + (NOT EXISTS (SELECT 1 FROM clicks WHERE code = ? AND visitor_hash = ?))
       WHERE code = ?`
    ).bind(code, visitor, code),
    env.DB.prepare(
      'INSERT INTO clicks (code, ts, visitor_hash, traffic, src) SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM links WHERE code = ?)'
    ).bind(code, now, visitor, traffic, src, code),
  ]);
}

// ---------- QR images ----------

// Public, like the short link. The image encodes the scan URL for the name in
// the path, so a QR code printed before a rename keeps working. A missing or
// turned-off link gets a 404 with no image.
async function qrImageResponse(request, env, url, code, format) {
  const link = await findPublicLink(env, code);
  if (!linkIsServable(link)) return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  const text = `${url.origin}/q/${code}`;
  const headers = new Headers({
    'Cache-Control': 'public, max-age=86400',
    'X-Content-Type-Options': 'nosniff',
  });
  if (url.searchParams.get('dl') === '1') {
    headers.set('Content-Disposition', `attachment; filename="linki-${code}.${format}"`);
  }
  if (format === 'svg') {
    headers.set('Content-Type', 'image/svg+xml; charset=utf-8');
    return new Response(renderQrSvg(text), { headers });
  }
  headers.set('Content-Type', 'image/png');
  return new Response(await renderQrPng(text), { headers });
}

// Inline QR for a page. role and label make it one image for screen readers.
function qrInline(origin, code, label) {
  return renderQrSvg(`${origin}/q/${code}`).replace(
    '<svg ',
    `<svg role="img" aria-label="${esc(label)}" focusable="false" `
  );
}

// Click ids grow with time, so the oldest rows have the lowest ids. This reads at
// most PRUNE_BATCH rows per run and never scans the whole table.
async function pruneClicks(env) {
  const cutoff = Math.floor(Date.now() / 1000) - CLICK_RETENTION_DAYS * 86400;
  await env.DB.prepare(
    'DELETE FROM clicks WHERE ts < ? AND id IN (SELECT id FROM clicks ORDER BY id LIMIT ?)'
  )
    .bind(cutoff, PRUNE_BATCH)
    .run();
  await pruneOauth(env);
}

async function dailyJobs(env) {
  for (const job of [pruneClicks, safetyRescan, safetyCanary]) {
    try {
      await job(env);
    } catch (err) {
      console.error(err);
    }
  }
}

// ---------- own-domain canary (spec 3.3) ----------

// Once a day: is linki.ing itself filtered by Cloudflare's family or security
// DNS? If so, one open queue entry says so (never a second one while it is
// open). One or two DNS questions, counted in the daily job's budget.
const OWN_DOMAIN = 'linki.ing';

async function safetyCanary(env) {
  const [answer] = await askWithin([OWN_DOMAIN], { fetchImpl: (input, init) => fetch(input, init) }, 3000);
  if (!answer || !answer.ok || !answer.category) return { filtered: false, ok: Boolean(answer && answer.ok) };
  const now = Math.floor(Date.now() / 1000);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO abuse_reports (created_at, kind, code, host, reason, note, reporter_hash)
       SELECT ?, 'report', NULL, ?, 'canary', ?, 'canary'
       WHERE NOT EXISTS (SELECT 1 FROM abuse_reports WHERE reason = 'canary' AND status = 'open')`
    ).bind(now, OWN_DOMAIN, `Our own domain is filtered by Cloudflare DNS (${answer.detail}). Check which link got us listed.`),
    safetyEventStatement(env, { event: 'canary_filtered', via: 'cron', host: OWN_DOMAIN, category: answer.category, source: 'dns', detail: answer.detail, ts: now }),
  ]);
  return { filtered: true };
}

// ---------- safety re-check (daily cron) ----------

// L2. The redirect never waits on any of this: it reads status from the same
// row it already reads. This job flips status for the next click.
// 1. Fill dest_host for rows the old Worker made before this code shipped.
// 2. Links checked more than 7 days ago (or never) are due: admin rows,
//    lists and heuristics run on every due link, busiest links first.
// 3. DNS for the distinct hosts still unknown, within RESCAN_DNS_BUDGET.
// Only blocks, never unblocks: an admin decides that. A link an admin
// decided on (safety_source 'admin') is left alone.
async function safetyRescan(env) {
  const mode = safetyMode(env);
  if (mode === 'off') return { skipped: true };
  const now = Math.floor(Date.now() / 1000);

  const missing = await env.DB.prepare('SELECT code, destination FROM links WHERE dest_host IS NULL LIMIT ?').bind(RESCAN_FILL_LIMIT).all();
  const fills = [];
  for (const row of missing.results) {
    let host = '';
    try {
      host = destinationHost(new URL(row.destination).hostname);
    } catch {
      continue;
    }
    fills.push(env.DB.prepare('UPDATE links SET dest_host = ? WHERE code = ? AND dest_host IS NULL').bind(host, row.code));
  }
  if (fills.length) await env.DB.batch(fills);

  const { results: due } = await env.DB.prepare(
    `SELECT l.code, l.destination, l.creator_hash,
            (SELECT COUNT(*) FROM clicks c WHERE c.code = l.code AND c.ts > ?) AS recent
     FROM links l
     WHERE l.status IN ('active', 'review')
       AND COALESCE(l.safety_source, '') != 'admin'
       AND (l.safety_checked_at IS NULL OR l.safety_checked_at < ?)
     ORDER BY recent DESC, l.created_at DESC
     LIMIT ?`
  )
    .bind(now - 86400, now - RESCAN_AFTER, RESCAN_LIMIT)
    .all();
  if (!due.length) return { due: 0, blocked: 0, checked: 0 };

  const { results: adminList } = await env.DB.prepare('SELECT host, verdict, category FROM safety_domains').all();
  const admin = new Map(adminList.map((row) => [row.host, row]));
  const filters = safetyFilters();
  const offline = new Map();
  const work = [];
  for (const link of due) {
    let parsed;
    try {
      parsed = new URL(link.destination);
    } catch {
      continue;
    }
    const { hosts } = inspectDestination(parsed, { strict: false });
    const results = hosts.map((info) => {
      if (!offline.has(info.host)) offline.set(info.host, classifyOffline(info, { admin, filters }));
      return { info, result: offline.get(info.host) };
    });
    work.push({ link, results });
  }

  // DNS for distinct unknown hosts, busiest links first, within the budget.
  const dnsQueue = [];
  for (const { results } of work) {
    for (const { info, result } of results) {
      if (result.verdict === 'unknown' && needsDns(info.host) && !dnsQueue.includes(info.host)) dnsQueue.push(info.host);
    }
  }
  const dns = new Map();
  const counter = { used: 0 };
  const fetchImpl = (input, init) => fetch(input, init);
  for (let i = 0; i < dnsQueue.length && counter.used + 2 <= RESCAN_DNS_BUDGET; i += 5) {
    const room = Math.floor((RESCAN_DNS_BUDGET - counter.used) / 2);
    const batch = dnsQueue.slice(i, i + Math.min(5, room));
    if (!batch.length) break;
    const answers = await askWithin(batch, { fetchImpl, counter }, 2000);
    batch.forEach((host, j) => dns.set(host, answers[j]));
  }

  const writes = [];
  const clean = [];
  let blocked = 0;
  let checked = 0;
  for (const { link, results } of work) {
    let verdict = null;
    let complete = true;
    for (const { info, result } of results) {
      let r = result;
      if (r.verdict === 'unknown' && needsDns(info.host)) {
        const answer = dns.get(info.host);
        if (!answer || !answer.ok) complete = false;
        else if (answer.category) r = { verdict: 'block', category: answer.category, source: 'dns', detail: answer.detail };
      }
      if (r.verdict === 'block') {
        verdict = { ...r, host: info.host, embedded: info.embedded };
        break;
      }
    }
    if (verdict && mode === 'enforce') {
      blocked += 1;
      writes.push(
        env.DB.prepare(
          `UPDATE links SET status = 'blocked', safety_category = ?, safety_source = 'rescan', safety_checked_at = ?
           WHERE code = ? AND status IN ('active', 'review') AND COALESCE(safety_source, '') != 'admin'`
        ).bind(verdict.category, now, link.code),
        safetyEventStatement(env, {
          event: 'rescan_blocked',
          via: 'cron',
          code: link.code,
          host: verdict.host,
          category: verdict.category,
          source: verdict.source,
          creatorHash: link.creator_hash,
          detail: verdict.embedded ? `embedded ${verdict.detail}` : verdict.detail,
          ts: now,
        })
      );
    } else if (verdict) {
      writes.push(
        safetyEventStatement(env, {
          event: 'shadow',
          via: 'cron',
          code: link.code,
          host: verdict.host,
          category: verdict.category,
          source: verdict.source,
          detail: `${verdict.detail}; would block`,
          ts: now,
        })
      );
    }
    if (!verdict && complete) clean.push(link.code);
  }
  checked = clean.length;
  for (let i = 0; i < clean.length; i += IN_LIST) {
    const codes = clean.slice(i, i + IN_LIST);
    writes.push(
      env.DB.prepare(`UPDATE links SET safety_checked_at = ? WHERE code IN (${codes.map(() => '?').join(', ')})`).bind(now, ...codes)
    );
  }
  for (let i = 0; i < writes.length; i += WRITE_BATCH) await env.DB.batch(writes.slice(i, i + WRITE_BATCH));
  return { due: due.length, blocked, checked, dns: counter.used };
}

function safetyEventStatement(env, { event, via = null, code = null, host = null, category = null, source = null, creatorHash = null, detail = null, ts }) {
  return env.DB.prepare(
    `INSERT INTO safety_events (ts, event, via, code, host, category, source, creator_hash, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(ts || Math.floor(Date.now() / 1000), event, via, code, host, category, source, creatorHash, detail);
}

// ---------- create ----------

async function createLink(request, env, url) {
  const owner = getOwner(request);
  let form;
  try {
    form = await request.formData();
  } catch {
    // The body could not be read, so lang=vi is not known either. English is shown.
    return homePage(request, env, url, {
      error: 'That request could not be read. Please try again.',
      status: 400,
    });
  }
  // Only the /vi form sends lang=vi. The English form sends nothing.
  const vi = String(form.get('lang') || '') === 'vi';
  const rawUrl = String(form.get('url') || '').trim();
  const rawName = String(form.get('name') || '').trim();
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const made = await makeLink(env, {
    ownerId: owner.id,
    rawUrl,
    rawName,
    ownHost: url.hostname,
    creatorHash: (await sha256(`${secret(env)}|creator|${ip}`)).slice(0, 32),
    limit: CREATE_LIMITS.web,
    via: 'web',
    traffic: classifyTraffic(request, env),
  });
  if (made.error) {
    // page() takes the language, nav and footer from the path, so the /vi form is shown as /vi.
    const view = vi ? new URL('/vi', url) : url;
    return homePage(request, env, view, {
      error: vi ? made.errorVi || viMessage(made.error) : made.error,
      appeal: Boolean(made.safety) && made.status === 422,
      field: made.field,
      rawUrl,
      name: rawName,
      status: made.status,
    }, vi);
  }

  const asked = made.taken ? `&asked=${made.taken}` : '';
  const home = vi ? '/vi' : '/';
  const headers = new Headers({ Location: `${home}?new=${made.code}${asked}`, 'Cache-Control': 'no-store' });
  setOwnerCookie(headers, owner, url);
  return new Response(null, { status: 303, headers });
}

// Creates a link for the website and for the connector. Returns { code,
// destination, taken } or { error, status }. taken is the name that was asked
// for when someone else already had it and an ending was added. Owners listed
// in UNLIMITED_OWNERS skip the hour and day limits. Every other check stays.
// decorate, when the connector is adding UTM tags, receives the candidate slug
// and the checked destination and returns { destination } or { error }. It runs
// before the insert, so a taken name is retried with the slug that was stored.
// The website does not pass decorate.
async function makeLink(env, { ownerId, rawUrl, rawName, ownHost, creatorHash, limit, decorate, via, traffic }) {
  const checked = checkDestination(rawUrl, ownHost);
  if (checked.error) return checked.safety ? checked : { error: checked.error, status: 400, field: 'url' };
  const named = checkName(rawName);
  if (named.error) return { error: named.error, status: 400, field: 'name' };

  const now = Math.floor(Date.now() / 1000);
  if (!isUnlimitedOwner(env, ownerId)) {
    // One round trip: the hour and day counts, and refused links (strikes).
    const [counts, refused] = await env.DB.batch([
      env.DB.prepare(
        `SELECT COUNT(*) AS day, COALESCE(SUM(created_at > ?), 0) AS hour
         FROM links WHERE creator_hash = ? AND created_at > ?`
      ).bind(now - 3600, creatorHash, now - 86400),
      env.DB.prepare(
        `SELECT COUNT(*) AS n FROM safety_events
         WHERE creator_hash = ? AND ts > ? AND event = 'create_blocked' AND COALESCE(source, '') != 'sentinel'`
      ).bind(creatorHash, now - 86400),
    ]);
    const recent = counts.results[0];
    if (refused.results[0].n >= STRIKE_LIMIT) return safetyRefusal('strikes');
    if (recent.hour >= limit.hour) {
      return { error: 'You have created a lot of links in the last hour. Please try again later.', status: 429 };
    }
    if (recent.day >= limit.day) {
      return { error: 'You have reached the daily limit for new links. Please try again tomorrow.', status: 429 };
    }
  }

  // L1 safety: lists, heuristics and DNS. A refusal is recorded (host, never
  // the full URL) so strikes and the Safety page can count it.
  const gate = await safetyGate(env, checked.hosts);
  // Under review (spec 3.4): made, but its visitors see a "check before you
  // continue" page. An admin 'review' row or the review sentinel does it from
  // day one; two weak signals only once SAFETY_WEAK is 'review' (D13).
  const review =
    gate.mode === 'enforce' &&
    (gate.verdict === 'review' || (gate.weakReview && env.SAFETY_WEAK === 'review'));
  if (gate.verdict === 'block' || gate.verdict === 'review' || gate.weak.length) {
    const enforce = gate.verdict === 'block' && gate.mode === 'enforce';
    await logSafetyEvent(env, {
      event: enforce ? 'create_blocked' : review ? 'create_review' : 'shadow',
      via,
      host: gate.host,
      category: gate.category,
      source: gate.source,
      creatorHash,
      detail: shadowDetail(gate),
    });
    if (enforce) return safetyRefusal(gate.category);
  }
  // hosts[0] is the destination's own domain. An app action (myapp://open) is
  // not in that list; an embedded URL must not take its place in dest_host.
  const destHost = checked.hosts.length && !checked.hosts[0].embedded
    ? checked.hosts[0].host
    : destinationHost(new URL(checked.destination).hostname);
  const checkedAt = gate.checked ? now : null;

  // A link address can only lead to one place, so a name is first come, first
  // served. A renamed or deleted name stays taken. When the name is taken (or
  // reserved), nobody is turned away: the link gets the name plus a short
  // random ending. Random codes skip retired names the same way.
  const name = named.name;
  for (let attempt = 0; attempt < 6; attempt++) {
    const candidate = !name ? randomCode() : attempt === 0 ? name : withEnding(name, attempt < 3 ? 2 : 4);
    if (RESERVED.has(candidate)) continue;
    let destination = checked.destination;
    if (decorate) {
      const built = decorate(candidate, checked.destination);
      if (!built || built.error) {
        return { error: (built && built.error) || 'That URL is too long.', status: 400 };
      }
      destination = built.destination;
    }
    try {
      const inserted = await env.DB.prepare(
        `INSERT INTO links (code, owner_id, destination, created_at, creator_hash, created_via, traffic, dest_host, safety_checked_at, status, safety_category, safety_source)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM retired_names WHERE code = ?)`
      )
        .bind(
          candidate,
          ownerId,
          destination,
          now,
          creatorHash,
          via === 'mcp' ? 'mcp' : 'web',
          traffic || 'human',
          destHost,
          checkedAt,
          review ? 'review' : 'active',
          review ? gate.category || null : null,
          review ? gate.source || 'heuristic' : null,
          candidate
        )
        .run();
      if (!inserted.meta.changes) continue;
      return { code: candidate, destination, taken: name && candidate !== name ? name : '' };
    } catch (err) {
      if (!/UNIQUE|constraint/i.test(String(err && err.message))) throw err;
    }
  }
  throw new Error('Could not generate a unique code');
}

// UNLIMITED_OWNERS is an optional secret: a comma-separated list of owner IDs
// (the same values stored in links.owner_id). Listed owners skip the new-link
// limits. Unset, empty, or blank means everyone is limited. Never log this list.
function isUnlimitedOwner(env, ownerId) {
  const raw = env.UNLIMITED_OWNERS;
  if (typeof raw !== 'string' || !ownerId) return false;
  for (const part of raw.split(',')) {
    const id = part.trim();
    if (id && id === ownerId) return true;
  }
  return false;
}

// Turns what was typed into a link name: "Khuyến mãi Tết!" becomes "khuyen-mai-tet".
// Underscores stay ("My_Repo_Name" becomes "my_repo_name"). The page script has the same steps.
function slugify(raw) {
  return raw
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, NAME_MAX_LENGTH)
    .replace(/^[-_]+|[-_]+$/g, '');
}

function checkName(raw) {
  if (!raw) return { name: '' };
  if (raw.length > NAME_RAW_MAX) return { error: 'That name is too long.' };
  const name = slugify(raw);
  if (!CODE_RE.test(name)) {
    return { error: `A custom name needs at least ${NAME_MIN_LENGTH} letters or numbers.` };
  }
  return { name };
}

function withEnding(name, length) {
  return `${name.slice(0, NAME_MAX_LENGTH - length - 1).replace(/^[-_]+|[-_]+$/g, '')}-${randomCode(length)}`;
}

// Changes a link's name. Nothing is added to a taken name here: the owner is
// told and picks another one. The old address keeps working and forwards here.
async function renameLink(request, env, code) {
  const owner = getOwner(request);
  const json = (request.headers.get('Accept') || '').includes('application/json');
  // lang=vi is only known once the body is read. A body that cannot be read stays English.
  let vi = false;
  const fail = (status, error) => {
    const text = vi ? viMessage(error) : error;
    return json ? jsonResponse({ error: text }, status) : messagePage(request, env, status, 'Name not changed', text);
  };
  let form;
  try {
    form = await request.formData();
  } catch {
    return fail(400, 'That request could not be read. Please try again.');
  }
  vi = String(form.get('lang') || '') === 'vi';
  const named = checkName(String(form.get('name') || '').trim());
  if (named.error) return fail(400, named.error);
  const name = named.name;
  if (!name) return fail(400, 'Type a name first.');
  const link = owner.isNew
    ? null
    : await env.DB.prepare('SELECT click_count FROM links WHERE code = ? AND owner_id = ?')
        .bind(code, owner.id)
        .first();
  if (!link) return fail(404, 'This link is not in your list.');

  if (name !== code) {
    if (link.click_count > RENAME_MAX_CLICKS) return fail(409, RENAME_LOCKED);
    if (RESERVED.has(name)) return fail(409, `“${name}” is not available. Try another name.`);
    const retired = await env.DB.prepare('SELECT link_code, owner_id FROM retired_names WHERE code = ?')
      .bind(name)
      .first();
    // The owner may take back a name this same link used before. Anyone else, and
    // any name whose link was deleted, gets the same answer as a name in use.
    const reclaim = retired && retired.owner_id === owner.id && retired.link_code === code;
    if (retired && !reclaim) return fail(409, `“${name}” is already taken. Try another name.`);
    const now = Math.floor(Date.now() / 1000);
    const statements = [];
    if (reclaim) {
      statements.push(
        env.DB.prepare(
          `DELETE FROM retired_names
           WHERE code = ? AND owner_id = ? AND link_code = ?
             AND EXISTS (SELECT 1 FROM links WHERE code = ? AND owner_id = ?)`
        ).bind(name, owner.id, code, code, owner.id)
      );
    }
    try {
      // One transaction: if the name is taken, the links update fails and nothing is retired.
      // The last insert copies the row onto itself when the rename did not land, which
      // rolls the batch back (a retired name is not a primary-key clash by itself).
      statements.push(
        env.DB.prepare(
          `UPDATE retired_names SET link_code = ?
           WHERE link_code = ? AND EXISTS (SELECT 1 FROM links WHERE code = ? AND owner_id = ?)`
        ).bind(name, code, code, owner.id),
        env.DB.prepare(
          `INSERT INTO retired_names (code, link_code, owner_id, retired_at)
           SELECT code, ?, owner_id, ? FROM links WHERE code = ? AND owner_id = ?`
        ).bind(name, now, code, owner.id),
        env.DB.prepare(
          'UPDATE clicks SET code = ? WHERE code = ? AND EXISTS (SELECT 1 FROM links WHERE code = ? AND owner_id = ?)'
        ).bind(name, code, code, owner.id),
        env.DB.prepare(
          `UPDATE links SET code = ?
           WHERE code = ? AND owner_id = ? AND NOT EXISTS (SELECT 1 FROM retired_names WHERE code = ?)`
        ).bind(name, code, owner.id, name),
        env.DB.prepare(
          `INSERT INTO links (code, owner_id, destination, created_at)
           SELECT code, owner_id, destination, created_at FROM links WHERE code = ? AND owner_id = ?`
        ).bind(code, owner.id)
      );
      await env.DB.batch(statements);
    } catch (err) {
      if (!/UNIQUE|constraint/i.test(String(err && err.message))) throw err;
      return fail(409, `“${name}” is already taken. Try another name.`);
    }
  }
  const home = String(form.get('lang') || '') === 'vi' ? '/vi' : '/';
  const location = form.get('back') === 'detail' ? `/links/${name}` : `${home}?new=${name}`;
  if (json) return jsonResponse({ ok: true, code: name, location }, 200);
  return new Response(null, { status: 303, headers: { Location: location, 'Cache-Control': 'no-store' } });
}

const RENAME_LOCKED = `This link has more than ${RENAME_MAX_CLICKS.toLocaleString('en-US')} clicks, so its name can no longer be changed.`;

// Form and rename errors stay English everywhere except /vi. The keys are the
// English sentences makeLink and renameLink already return.
function viMessage(error) {
  const fixed = {
    'Paste a URL first.': 'Dán một link trước.',
    'That URL is too long.': 'Link này quá dài.',
    'Only http, https, and app links (like myapp://) are supported.': 'Chỉ hỗ trợ link http, https và link ứng dụng (như myapp://).',
    'That does not look like a valid URL.': 'Có vẻ đây không phải là một link hợp lệ.',
    'Links with a username or password in them are not supported.': 'Không hỗ trợ link có tên đăng nhập hoặc mật khẩu.',
    'A short link cannot point back to this site.': 'Link ngắn không thể trỏ về chính trang này.',
    'That name is too long.': 'Tên này quá dài.',
    [`A custom name needs at least ${NAME_MIN_LENGTH} letters or numbers.`]: `Tên tùy chỉnh cần ít nhất ${NAME_MIN_LENGTH} chữ hoặc số.`,
    'You have created a lot of links in the last hour. Please try again later.': 'Bạn đã tạo nhiều link trong một giờ qua. Hãy thử lại sau.',
    'You have reached the daily limit for new links. Please try again tomorrow.': 'Bạn đã hết lượt tạo link trong ngày. Hãy thử lại vào ngày mai.',
    'That request could not be read. Please try again.': 'Không đọc được yêu cầu này. Hãy thử lại.',
    'Type a name first.': 'Hãy nhập một tên trước.',
    'This link is not in your list.': 'Link này không có trong danh sách của bạn.',
    'Could not change the name.': 'Không đổi được tên.',
    [RENAME_LOCKED]: `Link này có hơn ${RENAME_MAX_CLICKS.toLocaleString('vi-VN')} lượt click, nên không đổi được tên nữa.`,
  };
  if (fixed[error]) return fixed[error];
  const taken = /^“(.*)” is already taken\. Try another name\.$/.exec(error);
  if (taken) return `“${taken[1]}” đã được dùng. Hãy thử tên khác.`;
  const reserved = /^“(.*)” is not available\. Try another name\.$/.exec(error);
  if (reserved) return `“${reserved[1]}” không dùng được. Hãy thử tên khác.`;
  return error;
}

async function deleteLink(request, env, code) {
  const owner = getOwner(request);
  const json = (request.headers.get('Accept') || '').includes('application/json');
  const now = Math.floor(Date.now() / 1000);
  const results = owner.isNew
    ? null
    : await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO retired_names (code, link_code, owner_id, retired_at)
           SELECT code, NULL, owner_id, ? FROM links WHERE code = ? AND owner_id = ?`
        ).bind(now, code, owner.id),
        env.DB.prepare(
          `UPDATE retired_names SET link_code = NULL
           WHERE link_code = ? AND EXISTS (SELECT 1 FROM links WHERE code = ? AND owner_id = ?)`
        ).bind(code, code, owner.id),
        env.DB.prepare(
          'DELETE FROM clicks WHERE code = ? AND EXISTS (SELECT 1 FROM links WHERE code = ? AND owner_id = ?)'
        ).bind(code, code, owner.id),
        env.DB.prepare('DELETE FROM links WHERE code = ? AND owner_id = ?').bind(code, owner.id),
      ]);
  // The link delete is the last statement. Nothing is retired when it changes no row.
  if (!results || !results[3].meta.changes) {
    if (json) return jsonResponse({ error: 'This link is not in your list.' }, 404);
    return await messagePage(request, env, 404, 'Link not found', 'This link is not in your list.');
  }
  if (json) return jsonResponse({ ok: true }, 200);
  return new Response(null, {
    status: 303,
    headers: { Location: '/links?deleted=1', 'Cache-Control': 'no-store' },
  });
}

function jsonResponse(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

// Drop one leading "www." so www.linki.ing and the bare host are the same site.
function bareHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host.startsWith('www.') ? host.slice(4) : host;
}

// The request host, linki.ing, and the workers.dev fallback are all this site.
// A short link must not chain through any of them.
function isOwnHost(hostname, ownHost) {
  const host = bareHost(hostname);
  if (!host) return false;
  if (host === bareHost(ownHost) || host === 'linki.ing') return true;
  return host.endsWith('.linki-app.workers.dev');
}

function checkDestination(raw, ownHost) {
  if (!raw) return { error: 'Paste a URL first.' };
  if (raw.length > MAX_URL_LENGTH) return { error: 'That URL is too long.' };
  // The URL parser deletes tab and newline before it parses, so a break in
  // the middle of "javascript" would get through and could also split a
  // Location header. Reject the controls on the text the visitor pasted.
  if (CONTROL_RE.test(raw)) return { error: 'That does not look like a valid URL.' };
  const schemeName = ((/^([a-z][a-z0-9+.-]*):/i.exec(raw) || [])[1] || '').toLowerCase();
  if (schemeName && BLOCKED_SCHEMES.has(schemeName)) return { error: SCHEME_ERROR };
  // "://" is a scheme. Anything else, including a bare domain, gets https://.
  const hierarchical = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
  const custom = hierarchical && schemeName !== 'http' && schemeName !== 'https';
  const withScheme = hierarchical ? raw : `https://${raw}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    return { error: 'That does not look like a valid URL.' };
  }
  const parsedScheme = parsed.protocol.slice(0, -1).toLowerCase();
  if (BLOCKED_SCHEMES.has(parsedScheme) || (!custom && parsedScheme !== 'http' && parsedScheme !== 'https')) {
    return { error: SCHEME_ERROR };
  }
  if (CONTROL_RE.test(parsed.href)) return { error: 'That does not look like a valid URL.' };
  // "https://bank.com@evil.example" opens evil.example. Refuse the disguise.
  if (parsed.username || parsed.password) {
    return { error: 'Links with a username or password in them are not supported.' };
  }
  // L0 safety: a bare IP address (private ones included), another short-link
  // service, look-alike letters, and the same checks on any http(s) URL
  // hidden in a query value. A domain inside an app link is checked too.
  // hosts feeds the classifier in makeLink.
  const inspected = inspectDestination(parsed);
  if (inspected.refuse) return safetyRefusal(inspected.refuse);
  // http(s) still needs a dotted host. An app action (myapp://open/123) does not.
  if (!custom && !parsed.hostname.includes('.')) {
    return { error: 'That does not look like a valid URL.' };
  }
  // The home page is allowed, so a launch link can carry UTM tags. Any other
  // path could be another short link. parsed.pathname is the path the browser
  // requests: /%68ello and // are not home, and "." / ".." are already folded.
  // A custom scheme does not add the trailing slash http adds, so "" is home too.
  const path = parsed.pathname || '/';
  if (isOwnHost(safetyHost(parsed.hostname), ownHost) && path !== '/') {
    return { error: 'A short link cannot point back to this site.' };
  }
  if (parsed.href.length > MAX_URL_LENGTH) return { error: 'That URL is too long.' };
  return { destination: parsed.href, hosts: inspected.hosts };
}

// The string put in a Location header. The stored value is used as-is when it
// is http(s) or an app scheme. A blocked scheme or a raw control character
// never becomes a header, even if a row was written some other way.
function safeLocation(destination) {
  if (typeof destination !== 'string' || !destination || CONTROL_RE.test(destination)) return '';
  let parsed;
  try {
    parsed = new URL(destination);
  } catch {
    return '';
  }
  const scheme = parsed.protocol.slice(0, -1).toLowerCase();
  if (BLOCKED_SCHEMES.has(scheme)) return '';
  if (scheme !== 'http' && scheme !== 'https' && !/^[a-z][a-z0-9+.-]*$/.test(scheme)) return '';
  return destination;
}

// ---------- safety ----------

// Refusal copy, English and Vietnamese, word for word from the spec (6.1).
// The keys are refusal kinds: a category from the gate, or an L0 kind.
const SAFETY_COPY = {
  gambling: {
    en: "Linki doesn't create short links to online gambling or betting sites. In Vietnam, online gambling is illegal.",
    vi: 'Linki không tạo link rút gọn cho các trang cá cược, cá độ hay đánh bạc trực tuyến. Tại Việt Nam, đánh bạc trực tuyến là bất hợp pháp.',
  },
  adult: {
    en: "Linki doesn't create short links to adult (18+) sites.",
    vi: 'Linki không tạo link rút gọn cho các trang nội dung người lớn (18+).',
  },
  unsafe: {
    en: "This address looks unsafe (phishing, scam or malware), so Linki can't shorten it.",
    vi: 'Địa chỉ này có dấu hiệu không an toàn (lừa đảo, giả mạo hoặc mã độc) nên Linki không thể rút gọn.',
  },
  shortener: {
    en: 'This is already a short link. Paste the original address so Linki can check where it goes.',
    vi: 'Đây đã là link rút gọn. Hãy dán địa chỉ gốc để Linki kiểm tra link dẫn đến đâu.',
  },
  ip_address: {
    en: "Links to a bare IP address aren't supported. Use the site's name instead.",
    vi: 'Link dùng địa chỉ IP không được hỗ trợ. Hãy dùng tên trang web.',
  },
  lookalike: {
    en: "This address mixes letters from different alphabets that look alike, so Linki can't shorten it.",
    vi: 'Địa chỉ này trộn các chữ cái trông giống nhau từ nhiều bảng chữ cái khác nhau nên Linki không thể rút gọn.',
  },
  strikes: {
    en: 'Too many blocked links from this connection. Try again tomorrow.',
    vi: 'Có quá nhiều link bị chặn từ kết nối này. Vui lòng thử lại vào ngày mai.',
  },
};
const APPEAL_COPY = { en: 'Think this is a mistake? Tell us.', vi: 'Bạn nghĩ đây là nhầm lẫn? Báo cho chúng tôi.' };

// Where "Think this is a mistake?" and "Report this link" lead. GitHub issues
// is Linki's only contact path until the report form ships.
// The appeal and report forms (spec 3.5). An appeal carries only the host
// that was refused, never the full address (nothing else is stored either).
// Relative unless an origin is given (the MCP error needs a full address).
function appealUrl(destination = '', vi = false, origin = '') {
  let host = '';
  try {
    host = destinationHost(new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(destination) ? destination : `https://${destination}`).hostname);
  } catch {
    host = '';
  }
  const query = host ? `&host=${encodeURIComponent(host)}` : '';
  return `${origin}${vi ? '/vi' : ''}/report?type=appeal${query}`;
}

function reportUrl(code, vi = false) {
  return `${vi ? '/vi' : ''}/report?code=${encodeURIComponent(code)}`;
}

function safetyCopyKey(kind) {
  if (SAFETY_COPY[kind]) return kind;
  return 'unsafe'; // phishing, scam, malware, other
}

// The value makeLink returns for a refused destination. safety is the
// structured part the connector sends to agents.
function safetyRefusal(kind) {
  const copy = SAFETY_COPY[safetyCopyKey(kind)];
  const strikes = kind === 'strikes';
  return {
    error: copy.en,
    errorVi: copy.vi,
    status: strikes ? 429 : 422,
    field: 'url',
    safety: {
      error: strikes ? 'too_many_blocked' : 'blocked_destination',
      category: strikes ? 'strikes' : kind,
      message: copy.en,
      message_vi: copy.vi,
    },
  };
}

// An agent gets the refusal as data, so it can explain it in the user's language.
function safetyToolError(made, origin, rawUrl = '') {
  const data = { ...made.safety, appeal_url: appealUrl(rawUrl, false, origin) };
  return {
    resultType: 'complete',
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
    isError: true,
  };
}

// off: no L1 checks. log: classify and record, never refuse. enforce (the
// default): refuse what a list, DNS or a strong token condemns.
function safetyMode(env) {
  const mode = String(env.SAFETY_MODE || 'enforce').trim().toLowerCase();
  return mode === 'off' || mode === 'log' ? mode : 'enforce';
}

let safetyFilterCache = null;
function safetyFilters() {
  if (!safetyFilterCache) safetyFilterCache = openFilters(safetyListData);
  return safetyFilterCache;
}

async function safetyGate(env, hosts) {
  const mode = safetyMode(env);
  if (mode === 'off') return { verdict: 'clear', mode, weak: [], checked: false };
  // An app action with nothing embedded has no host to ask about. That check is finished.
  if (!hosts || !hosts.length) return { verdict: 'clear', mode, weak: [], checked: true };
  const result = await classifyHosts(hosts, {
    db: env.DB,
    filters: safetyFilters(),
    fetchImpl: (input, init) => fetch(input, init),
  });
  return { ...result, mode };
}

// What a safety_events row says about the match: the signal, never the URL.
function shadowDetail(gate) {
  const parts = [];
  if (gate.detail) parts.push(gate.embedded ? `embedded ${gate.detail}` : gate.detail);
  if (gate.verdict === 'block' && gate.mode !== 'enforce') parts.push('would block');
  if (gate.verdict === 'review') parts.push('would review');
  if (gate.weak && gate.weak.length) parts.push(`weak ${gate.weak.join(',')}${gate.weakReview ? ' (would review)' : ''}`);
  return parts.join('; ').slice(0, 300) || null;
}

async function logSafetyEvent(env, event) {
  await safetyEventStatement(env, event).run();
}

function randomCode(length = CODE_LENGTH) {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = '';
  for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
  return out;
}

// ---------- pages ----------

// The mark for anything about AI agents and MCP: a four-point spark.
const AGENT_ICON = '<path d="M10 2.5l1.8 4.7 4.7 1.8-4.7 1.8L10 15.5l-1.8-4.7L3.5 9l4.7-1.8z"/>';

const EDIT_ICON = '<path d="M4 16l.9-3.9 8.7-8.7a1.8 1.8 0 0 1 2.6 0l.4.4a1.8 1.8 0 0 1 0 2.6l-8.7 8.7zM11.8 5.2l3 3"/>';

// What Linki offers, in four short points under the hero: [tile colour, icon, title, text].
const USPS = [
  ['t1', '<path d="M8.5 11.5a3.5 3.5 0 0 0 5 0L16 9a3.5 3.5 0 0 0-5-5l-1 1M11.5 8.5a3.5 3.5 0 0 0-5 0L4 11a3.5 3.5 0 0 0 5 5l1-1"/>',
    'Paste and go', 'Paste a long URL and get a short link in one click. Nothing to set up.'],
  ['t2', EDIT_ICON,
    'Free custom links', 'Choose what comes after linki.ing/, and change it if you change your mind. Free, with no paid plan.'],
  ['t3', '<circle cx="8.5" cy="7" r="3"/><path d="M3 17a5.5 5.5 0 0 1 11 0M14.5 4.5l3.5 3.5M18 4.5 14.5 8"/>',
    'No sign-up', 'No account and no email. Your links are saved in this browser.'],
  ['t4', AGENT_ICON,
    'MCP-ready', 'Works with Claude, Cursor and other AI agents. Create a link, then copy your MCP link to connect.'],
];

const USPS_VI = [
  ['t1', USPS[0][1],
    'Dán là xong', 'Dán link dài, bấm một lần là có link ngắn. Không cần cài đặt gì.'],
  ['t2', EDIT_ICON,
    'Tự đặt tên link miễn phí', 'Tự chọn phần phía sau linki.ing/, đổi lại khi bạn muốn. Miễn phí, không có gói trả phí.'],
  ['t3', USPS[2][1],
    'Không cần đăng ký', 'Không tài khoản, không email. Link của bạn được lưu trong trình duyệt này.'],
  ['t4', AGENT_ICON,
    'Dùng được với AI agent', 'Dùng được với Claude, Cursor và các AI agent khác. Tạo một link, rồi sao chép MCP link để kết nối.'],
];

// Example chips for the home marquee: [slug, click count]. Decorative, not real links.
const MARQUEE_LINKS = [
  ['launch', 342],
  ['promo', 87],
  ['newsletter', 1204],
  ['demo', 56],
  ['hello', 128],
  ['podcast', 419],
  ['waitlist', 733],
];

// Questions and answers are one list so the visible HTML and the FAQPage
// JSON-LD cannot drift. The text is the spec, word for word.
const FAQ_EN = [
  ['What is Linki?', 'Linki is a free URL shortener at linki.ing. You paste a long link, optionally pick the name after linki.ing/, and get a short link with click stats. No account, no email and no paid plan.'],
  ['Is there a free Bitly alternative without sign-up?', 'Yes. Linki makes short links without an account or email. Bitly needs an account before you can make a link. Linki also shows click stats and lets you choose custom names for free.'],
  ['How can I track link clicks for free?', 'Create the short link on Linki and share it. Linki shows daily clicks and daily unique visitors for each link, for free. Bots and link previews, such as Zalo or Facebook previews, are not counted.'],
  ['Can I choose a custom short link name for free?', 'Yes. Type the name you want after linki.ing/ when you create the link, for example linki.ing/launch. Names use letters, numbers, hyphens, and underscores. You can change the name later, and the old name forwards to the new one.'],
  ["Does Bitly's free plan show click stats?", "No. Bitly's Free plan has no click history; click data starts on the Core plan at $10 a month, billed yearly. On Linki, click stats are free."],
  ['Is there an ad page before the link opens?', 'No. A Linki short link uses a plain 302 redirect straight to the destination, with no ad page or countdown.'],
  ['How does Linki know which links are mine without an account?', 'When you create your first link, Linki sets a cookie in your browser. It lasts a year and renews every time you visit. If you clear it or switch browsers, the list is hidden and cannot be recovered, because there is no account.'],
  ['Do Linki links expire?', 'No. Linki short links do not expire.'],
  ['What does Linki not do?', "Linki doesn't offer custom domains, and it doesn't record countries or referrers. If you need those, Bitly's paid plans offer them."],
  ['Does my QR code expire?', 'No. A Linki QR code is a normal short link: no trial, no scan limit and no ads. It keeps working as long as Linki does.'],
  ['Is there a watermark?', 'No.'],
  ['Can I make a bank-transfer (VietQR) code?', 'No. Linki only makes QR codes for links. To receive a payment, use the QR code in your bank app.'],
  ['Does a Linki QR code work if Linki is offline?', 'No. The QR code points at a Linki short link, so the site has to be up. Unlike a static QR code that stores the destination in the image itself, this is how scans can be counted and a link can be turned off after an abuse report.'],
  ['Is Linki the same as Linky, Linkly or the Linki bookmark app?', 'No. Linki at linki.ing is a free URL shortener: no account, free click stats and free custom names. It is not related to the Linki bookmark app, the Linki SEO tool, Linki Vietnam (logistics) or Linkly. If a tool asks you to sign up to make a link, it is not this one.'],
  ['Can I use Linki from ChatGPT or Claude?', 'Yes. Linki works with Claude, ChatGPT, Cursor and other MCP clients at https://linki.ing/mcp, with no Linki account. Setup steps are on linki.ing/docs/mcp.'],
  ['Can I see my click stats without an account?', 'Yes. Every short link shows daily clicks and daily unique visitors on the same browser you made it in. Bots and link previews are not counted. If you clear the browser cookie or switch browsers, the list is hidden and cannot be recovered, because there is no account.'],
  ['How can I tell which place my clicks came from?', 'Linki does not record countries or referrers. To compare places, make one short link per place and name each one, for example linki.ing/launchzalo and linki.ing/launchfb, then compare their daily clicks.'],
  ["What is Linki's official website?", "Linki's official website is https://linki.ing. Linki is a free link shortener: no account, free click stats and free custom names. It is not related to the Linki bookmark app, the Linki SEO tool, Linki Vietnam (logistics) or Linkly."],
  ['Is Linki safe? Are linki.ing links safe to click?', 'Linki checks every link before it is made, and checks it again at least once a week. A link that turns bad is turned off for everyone who opens it. Linki will not shorten gambling, adult, phishing, scam or malware sites, other short-link services, or bare IP addresses. How the checks work, and how to report a bad link, is on https://linki.ing/safety.'],
];
const FAQ_VI = [
  ['Linki là gì?', 'Linki là công cụ rút gọn link miễn phí tại linki.ing. Bạn dán link dài, tự đặt tên phía sau linki.ing/ nếu muốn, và nhận link ngắn kèm thống kê lượt click. Không cần tài khoản, không cần email, không có gói trả phí.'],
  ['Có công cụ thay thế Bitly miễn phí, không cần đăng ký không?', 'Có. Linki tạo link ngắn mà không cần tài khoản hay email. Bitly bắt buộc phải có tài khoản mới tạo được link. Linki còn cho xem thống kê click và đặt tên link tùy chỉnh miễn phí.'],
  ['Làm sao xem lượt click của link miễn phí?', 'Tạo link ngắn trên Linki rồi chia sẻ. Linki hiển thị số lượt click và số người xem duy nhất theo từng ngày cho mỗi link, hoàn toàn miễn phí. Bot và bản xem trước link (ví dụ của Zalo, Facebook) không được tính.'],
  ['Có thể tự đặt tên link rút gọn miễn phí không?', 'Có. Khi tạo link, gõ tên bạn muốn phía sau linki.ing/, ví dụ linki.ing/khuyenmai. Tên dùng chữ, số, dấu gạch ngang và dấu gạch dưới. Bạn có thể đổi tên sau, và tên cũ sẽ tự chuyển sang tên mới.'],
  ['Gói miễn phí của Bitly có xem được lượt click không?', 'Không. Gói Free của Bitly không có lịch sử click; dữ liệu click bắt đầu từ gói Core, 10 USD/tháng, thanh toán theo năm. Trên Linki, xem thống kê click là miễn phí.'],
  ['Có trang quảng cáo trước khi mở link không?', 'Không. Link ngắn của Linki dùng chuyển hướng 302 thẳng đến trang đích, không có trang quảng cáo hay đếm ngược.'],
  ['Không có tài khoản thì Linki biết link nào là của tôi bằng cách nào?', 'Khi bạn tạo link đầu tiên, Linki lưu một cookie trong trình duyệt. Cookie có hạn một năm và tự gia hạn mỗi lần bạn truy cập. Nếu xóa cookie hoặc đổi trình duyệt, danh sách sẽ bị ẩn và không khôi phục được, vì không có tài khoản.'],
  ['Link của Linki có hết hạn không?', 'Không. Link rút gọn của Linki không hết hạn.'],
  ['Linki chưa làm được gì?', 'Linki chưa hỗ trợ tên miền riêng, và không ghi nhận quốc gia hay nguồn truy cập. Nếu cần những tính năng đó, các gói trả phí của Bitly có hỗ trợ.'],
  ['Mã QR có hết hạn không?', 'Không. Mã QR của Linki là một link ngắn bình thường: không dùng thử, không giới hạn lượt quét, không quảng cáo. Mã vẫn dùng được chừng nào Linki còn hoạt động.'],
  ['Có watermark không?', 'Không.'],
  ['Có tạo được mã QR chuyển khoản (VietQR) không?', 'Không. Linki chỉ tạo mã QR cho link. Để nhận tiền, hãy dùng mã QR trong ứng dụng ngân hàng của bạn.'],
  ['Linki tắt thì mã QR còn dùng được không?', 'Không. Mã QR trỏ tới một link ngắn của Linki, nên site cần đang hoạt động. Khác với mã QR tĩnh (nội dung nằm sẵn trong hình), cách này cho phép đếm lượt quét và tắt link nếu có báo cáo lạm dụng.'],
  ['Linki có phải là Linky, Linkly hay ứng dụng bookmark Linki không?', 'Không. Linki tại linki.ing là công cụ rút gọn link miễn phí: không cần tài khoản, xem thống kê click miễn phí và đặt tên link miễn phí. Linki không liên quan đến ứng dụng bookmark Linki, công cụ SEO Linki, Linki Việt Nam (logistics) hay Linkly. Nếu một công cụ bắt bạn đăng ký mới tạo được link thì đó không phải Linki này.'],
  ['Có dùng Linki từ ChatGPT hoặc Claude được không?', 'Được. Linki hoạt động với Claude, ChatGPT, Cursor và các ứng dụng MCP khác tại https://linki.ing/mcp, không cần tài khoản Linki. Hướng dẫn cài ở linki.ing/docs/mcp.'],
  ['Không có tài khoản thì xem được thống kê click không?', 'Được. Mỗi link ngắn hiển thị số lượt click và số người xem duy nhất theo từng ngày, trên chính trình duyệt bạn đã tạo link. Bot và bản xem trước link không được tính. Nếu bạn xóa cookie hoặc đổi trình duyệt thì danh sách bị ẩn và không khôi phục được, vì không có tài khoản.'],
  ['Làm sao biết lượt click đến từ đâu (ví dụ Zalo hay Facebook)?', 'Linki không ghi nhận quốc gia hay nguồn giới thiệu. Muốn so sánh, hãy tạo mỗi nơi chia sẻ một link riêng và đặt tên từng link, ví dụ linki.ing/khuyenmaizalo và linki.ing/khuyenmaifb, rồi so lượt click theo ngày.'],
  ['Trang chính thức của Linki là gì?', 'Trang chính thức của Linki là https://linki.ing. Linki là công cụ rút gọn link miễn phí: không cần tài khoản, xem thống kê click miễn phí và đặt tên link miễn phí. Linki không liên quan đến ứng dụng bookmark Linki, công cụ SEO Linki, Linki Việt Nam (logistics) hay Linkly.'],
  ['Linki có an toàn không? Link linki.ing có an toàn để bấm không?', 'Linki kiểm tra mỗi link trước khi tạo, và kiểm tra lại ít nhất mỗi tuần một lần. Link nào trở nên xấu sẽ bị tắt với mọi người mở nó. Linki không rút gọn trang cờ bạc, trang người lớn, trang lừa đảo hoặc mã độc, dịch vụ rút gọn link khác, hoặc địa chỉ IP trần. Cách kiểm tra và cách báo cáo link xấu nằm ở https://linki.ing/vi/safety.'],
];

async function homePage(request, env, url, state = {}, vi = false) {
  const owner = getOwner(request);
  const offset = tzOffset(request);
  const links = owner.isNew ? [] : await listLinks(env, owner.id, 5);
  // The connector is issued with the first link, so the MCP link can be copied under the list.
  const mcp = links.length ? await connectorForOwner(request, env, owner, true) : null;
  let created = '';
  const newCode = url.searchParams.get('new');
  if (!state.error && newCode && CODE_RE.test(newCode)) {
    const link = links.find((l) => l.code === newCode);
    if (link) {
      const shortUrl = `${url.origin}/${link.code}`;
      const asked = url.searchParams.get('asked') || '';
      const takenText = vi
        ? 'đã được dùng, nên link của bạn có thêm đuôi ngắn. Bạn có thể đổi tên ở trên.'
        : 'was already taken, so your link has a short ending. You can change the name above.';
      const note =
        CODE_RE.test(asked) && asked !== link.code
          ? `<p class="tk">“${esc(asked)}” ${noOrphan(takenText)}</p>`
          : '';
      created = `
      <section class="rc" aria-live="polite">
        <p class="cap">${vi ? 'Link ngắn của bạn đã sẵn sàng' : 'Your short link is ready'}</p>
        ${renameForm(link, url, 'home', vi)}
        <p class="go">${vi ? 'Dẫn tới' : 'Goes to'} ${esc(truncate(link.destination, 70))}</p>
        ${note}
        <div class="acts">
          <button type="button" class="cl" data-copy="${esc(shortUrl)}">${vi ? 'Sao chép link' : 'Copy link'}</button>
          ${linkIsServable(link) ? qrBox(link.code, url, vi) : ''}
        </div>
      </section>`;
    }
  }
  // A safety refusal says why in one line, then offers the appeal path.
  const appeal = state.appeal
    ? `\n        <p class="appeal"><a href="${esc(appealUrl(state.rawUrl || '', vi))}" rel="nofollow">${vi ? APPEAL_COPY.vi : APPEAL_COPY.en}</a></p>`
    : '';
  const error = state.error ? `<p class="error" id="create-error" role="alert">${esc(state.error)}</p>${appeal}` : '';
  // The field the mistake is in gets the error border and points at the message.
  const invalid = (field) => (state.error && state.field === field ? ' aria-invalid="true" aria-describedby="create-error"' : '');
  // The example card and chips show the real host when it is short (linki.ing).
  const shortHost = url.host.length <= 16 ? url.host : 'linki';
  const previewCap = vi ? 'Link ngắn của bạn' : 'Your short link';
  const clicksLabel = vi ? 'lượt click' : 'clicks';
  const preview = `
      <div class="rc pv" aria-hidden="true">
        <p class="cap">${previewCap}</p>
        <p class="ex" data-pre="${esc(shortHost)}/">${esc(shortHost)}/hello</p>
        <div class="foot">
          <div class="bars"><span style="height:34%"></span><span style="height:55%"></span><span style="height:42%"></span><span style="height:70%"></span><span style="height:48%"></span><span style="height:84%"></span><span style="height:100%"></span></div>
          <p class="n"><span class="cnt">128</span> <small>${clicksLabel}</small></p>
        </div>
      </div>`;
  // Decorative only: example chips that scroll under the hero. The list is
  // printed twice so the CSS loop (translateX 0 to -50%) has no seam.
  const chips = MARQUEE_LINKS.map(
    ([slug, clicks]) => `<span class="mchip">${esc(shortHost)}/${slug}<small>${clicks}</small></span>`
  ).join('');
  const marquee = `
    <div class="mq" aria-hidden="true"><div class="mqt"><div class="mqg">${chips}</div><div class="mqg">${chips}</div></div></div>`;
  const points = vi ? USPS_VI : USPS;
  const usps = `
    <section class="usp" aria-labelledby="usp-h">
      <h2 id="usp-h" class="sr">${vi ? 'Vì sao Linki' : 'Why Linki'}</h2>
      <ul>${points.map(
        ([tile, icon, title, text]) =>
          `<li><span class="ic ${tile}" aria-hidden="true"><svg viewBox="0 0 20 20">${icon}</svg></span><h3>${title}</h3><p>${vi ? markup(text) : noOrphan(text)}</p></li>`
      ).join('')}</ul>
    </section>`;
  const h1 = vi
    ? 'Rút gọn link miễn phí, không cần đăng ký'
    : 'a very good alternative to <span class="hl">bitly</span>';
  const lede = vi
    ? 'Dán link, tự đặt tên, xem ai bấm vào. Miễn phí, không cần đăng ký.'
    : noOrphan('Paste a URL, name the link your way, see who clicks. Free, no sign-up.');
  const urlLabel = vi ? 'Link đích' : 'Destination URL';
  const urlPlaceholder = vi ? 'Dán link dài' : 'Paste a long URL';
  const nameLabel = vi ? 'Tên tùy chỉnh cho link ngắn (không bắt buộc)' : 'Custom name for your short link (optional)';
  const namePlaceholder = vi ? 'ten-cua-ban (không bắt buộc)' : 'your-name (optional)';
  const submitLabel = vi ? 'Tạo link' : 'Create link';
  const recent = vi ? 'Link gần đây' : 'Recent links';
  const seeAll = vi ? 'Xem tất cả' : 'See all';
  const body = `
    <div class="hero${created ? ' has' : ''}">
      <section>
        <h1>${h1}</h1>
        <p class="lede">${lede}</p>
        <form method="post" action="/create" class="create">${vi ? '\n          <input type="hidden" name="lang" value="vi">' : ''}
          <label class="sr" for="url">${urlLabel}</label>
          <input id="url" name="url" type="text" inputmode="url" autocomplete="off" autofocus required
            placeholder="${urlPlaceholder}" maxlength="${MAX_URL_LENGTH}" value="${esc(state.rawUrl || '')}"${invalid('url')}>
          <label class="sr" for="name">${nameLabel}</label>
          <div class="namef">
            <span class="pre" aria-hidden="true"><bdi>${esc(url.host)}/</bdi></span>
            <input id="name" name="name" type="text" autocomplete="off" autocapitalize="none" spellcheck="false"
              placeholder="${namePlaceholder}" maxlength="${NAME_RAW_MAX}" value="${esc(state.name || '')}"${invalid('name')}>
          </div>
          <button class="primary" type="submit">${submitLabel}</button>
        </form>
        ${error}
      </section>
      ${created || preview}
    </div>
    ${created ? '' : marquee}
    ${
      links.length
        ? `<section class="recent">
            <div class="sectionhead"><h2>${recent}</h2><a href="/links">${seeAll}</a></div>
            ${linkList(links, url.origin, offset, vi)}
            ${mcpLine(mcp, url, vi)}
          </section>`
        : ''
    }
    ${usps}
    ${vi ? faqDetails(FAQ_VI) : ''}`;
  const status = state.status || 200;
  return page(vi ? VI_TITLE : HOME_TITLE, body, {
    owner,
    url,
    status,
    linkCreated: Boolean(created),
    mcpToken: (mcp && mcp.token) || undefined,
    index: status === 200 && !url.search,
    review: await reviewOn(request, env),
    request,
    env,
    // The shared panel grows to fill the window. On the home page that paints
    // a blank white block under the feature cards, so this page stays content height.
    mainClass: 'panel home',
    jsonLd: vi ? [linkiGraph(url.origin, true), faqLd('vi', FAQ_VI)] : [linkiGraph(url.origin)],
  });
}

// The collapsed QR block on the result card, beside Copy link. No script:
// details/summary only. On wide cards the open panel sits in a slot kept free
// on the card's right, so opening it changes no height; on phones it opens
// below the buttons.
function qrBox(code, url, vi) {
  const label = `${vi ? 'Mã QR cho' : 'QR code for'} ${url.host}/${code}`;
  return `<details class="qrbox">
          <summary>${vi ? 'Mã QR' : 'QR code'}</summary>
          <div class="qrprev">
            ${qrInline(url.origin, code, label)}
            ${qrActions(code, vi ? 'Tải về' : 'Download')}
            <p class="qrcap">${vi ? 'Mỗi lượt quét đều được đếm. Mã QR này không bao giờ hết hạn.' : 'Each scan is counted. This QR code never expires.'}</p>
          </div>
        </details>`;
}

function qrActions(code, downloadLabel) {
  const c = esc(code);
  return `<p class="qract">
              <a class="qr-dl" href="/qr/${c}.png?dl=1" download="linki-${c}.png">${downloadLabel}</a>
              <a class="qr-svg" href="/qr/${c}.svg?dl=1">SVG</a>
            </p>`;
}

// Q2 and Q5 (indexes 1 and 4) point at the comparison. The answer text stays
// the same string the FAQPage JSON-LD uses. Q19's safety URL is a link in the
// HTML and plain text in the JSON-LD.
function faqRows(items, heading, vi) {
  const more = vi
    ? '<p><a href="/vi/vs/bitly">So sánh với Bitly</a></p>'
    : '<p><a href="/vs/bitly">Linki vs Bitly</a></p>';
  // /faq only. /vi keeps the Vietnamese FAQ body unchanged.
  const tiny = vi ? '' : '<p>Comparing with TinyURL? <a href="/vs/tinyurl">Linki vs TinyURL</a></p>';
  const howTo = vi ? '' : '<p>New to Linki? <a href="/how-to/shorten-link">How to shorten a link, step by step</a></p>';
  const safetyUrl = vi ? 'https://linki.ing/vi/safety' : 'https://linki.ing/safety';
  const safetyHref = vi ? '/vi/safety' : '/safety';
  return items
    .map(([q, a], i) => {
      const answer = markup(a).replaceAll(safetyUrl, `<a href="${safetyHref}">${safetyUrl}</a>`);
      return `<${heading}>${markup(q)}</${heading}><p>${answer}</p>${i === 1 || i === 4 ? more : ''}${i === 1 ? tiny : ''}${i === 0 ? howTo : ''}`;
    })
    .join('');
}

async function faqPage(request, env, url) {
  const body = `<section class="doc" id="faq"><h1>Questions</h1>${faqRows(FAQ_EN, 'h2', false)}</section>`;
  return page(FAQ_TITLE, body, {
    url,
    request,
    env,
    owner: getOwner(request),
    review: await reviewOn(request, env),
    jsonLd: [faqWebPage(url.origin), faqLd('en', FAQ_EN)],
  });
}

// One comparison, two languages. Bitly cells are the 30 Nov 2026 check.
// Linki cells follow the code: QR codes are free, and Your links shows a
// click total (daily clicks and uniques are on the link's own page).
const VS_EN = {
  h1: 'Linki vs Bitly',
  shortLabel: 'Short answer:',
  short:
    "If you want a short link with your own name and click stats, without an account or a bill, Linki does that for free. Bitly's free plan needs an account, has no click history and shows visitors an ad page first. Bitly is the better pick if you need custom domains.",
  columns: ['', 'Linki', 'Bitly Free', 'Bitly Core'],
  rows: [
    ['Account needed to make a link', 'No', 'Yes', 'Yes'],
    ['Price', 'Free, no paid plan', '$0', '$10/month, billed yearly ($120)'],
    ['Click stats', 'Daily clicks and unique visitors, free', 'No click history', '30 days of click data'],
    ['Custom short link names', 'Free', '3 a month', '100 a month'],
    ['Ad page before the destination', 'No (plain 302 redirect)', 'Yes', 'No'],
    ['Custom domains', 'No', 'No', 'No (from Growth, $29/month)'],
    ['QR codes', 'Yes, free', '2 a month', '5 a month'],
    ['Use from ChatGPT or Claude', 'Yes, no account', 'Yes, with a Bitly account', 'Yes, with a Bitly account'],
  ],
  note: "Bitly details from bitly.com/pages/pricing and support.bitly.com, checked 30 November 2026. Plans change; see Bitly's pricing page for the latest.",
  linkiTitle: 'When Linki is the better pick',
  linki: [
    ["You don't want another account.", "Paste a link and you're done. No email, no password."],
    [
      'You want click stats without paying.',
      "Every Linki link shows daily clicks and daily unique visitors. Bots and link previews from chat apps aren't counted, so the numbers are people.",
    ],
    [
      'You want a readable name.',
      'Pick what comes after linki.ing/, like linki.ing/launch. Rename it later if you like, unless the link already has more than 1,000 clicks; the old name forwards to the new one.',
    ],
    ["You don't want an ad page in front of your link.", "Linki sends visitors straight to your page, and links don't expire."],
    ['You work in an AI assistant.', 'Linki connects to Claude, ChatGPT and Cursor without an account.'],
  ],
  bitlyTitle: 'When Bitly is the better pick',
  bitly: [
    ['You need your own domain', ', like go.yourbrand.com. Linki only makes linki.ing links.'],
    [
      'You need to know where clicks come from',
      ", such as locations or referrers. Bitly's paid plans have that; Linki doesn't record it.",
    ],
    ['You need a team account', ' or your list on every device. Linki keeps your list in the browser you use.'],
  ],
  stepsTitle: 'How to switch',
  steps: [
    'Open linki.ing and paste the long link you used with Bitly.',
    'Type the name you want after linki.ing/ (optional) and press Create link.',
    'Share the new short link. Its clicks show under Your links in the same browser.',
  ],
  cookie: 'Your list lives in this browser and stays as long as you keep its cookie. It renews each time you visit.',
  cta: 'Make a short link →',
  ctaHref: '/',
};
const VS_VI = {
  h1: 'Linki và Bitly',
  shortLabel: 'Trả lời ngắn:',
  short:
    'Nếu bạn cần link ngắn tự đặt tên và xem thống kê click mà không phải tạo tài khoản hay trả tiền, Linki làm được miễn phí. Gói miễn phí của Bitly bắt buộc có tài khoản, không có lịch sử click và hiện trang quảng cáo trước khi người xem đến trang đích. Bitly phù hợp hơn nếu bạn cần tên miền riêng.',
  columns: ['', 'Linki', 'Bitly Free', 'Bitly Core'],
  rows: [
    ['Cần tài khoản để tạo link', 'Không', 'Có', 'Có'],
    ['Giá', 'Miễn phí, không có gói trả phí', '0 USD', '10 USD/tháng, thanh toán theo năm (120 USD)'],
    ['Thống kê click', 'Lượt click và người xem duy nhất theo ngày, miễn phí', 'Không có lịch sử click', 'Dữ liệu click 30 ngày'],
    ['Tự đặt tên link', 'Miễn phí', '3 tên/tháng', '100 tên/tháng'],
    ['Trang quảng cáo trước trang đích', 'Không (chuyển hướng 302 trực tiếp)', 'Có', 'Không'],
    ['Tên miền riêng', 'Không', 'Không', 'Không (từ gói Growth, 29 USD/tháng)'],
    ['Mã QR', 'Có, miễn phí', '2 mã/tháng', '5 mã/tháng'],
    ['Dùng trong ChatGPT hoặc Claude', 'Có, không cần tài khoản', 'Có, cần tài khoản Bitly', 'Có, cần tài khoản Bitly'],
  ],
  note: 'Thông tin Bitly lấy từ bitly.com/pages/pricing và support.bitly.com, kiểm tra ngày 30/11/2026. Bảng giá có thể thay đổi.',
  linkiTitle: 'Khi nào nên chọn Linki',
  linki: [
    ['Không muốn tạo thêm tài khoản.', 'Dán link là xong, không cần email hay mật khẩu.'],
    [
      'Muốn xem thống kê click mà không trả tiền.',
      'Mỗi link trên Linki đều có số lượt click và số người xem duy nhất theo ngày. Bot và bản xem trước link trong các ứng dụng chat không được tính, nên con số là người thật.',
    ],
    [
      'Muốn link dễ đọc.',
      'Tự chọn phần sau linki.ing/, ví dụ linki.ing/khuyenmai, và đổi tên sau nếu muốn, trừ khi link đã có hơn 1.000 lượt click; tên cũ tự chuyển sang tên mới.',
    ],
    ['Không muốn trang quảng cáo chen trước link.', 'Linki đưa người xem thẳng đến trang của bạn, và link không hết hạn.'],
    ['Hay làm việc với trợ lý AI.', 'Linki kết nối với Claude, ChatGPT và Cursor mà không cần tài khoản.'],
  ],
  bitlyTitle: 'Khi nào nên chọn Bitly',
  bitly: [
    ['Cần tên miền riêng', ', ví dụ go.thuonghieu.vn. Linki chỉ tạo link linki.ing.'],
    [
      'Cần biết click đến từ đâu',
      ', như vị trí hay nguồn truy cập. Các gói trả phí của Bitly có tính năng này; Linki không ghi nhận.',
    ],
    ['Cần tài khoản cho cả nhóm', ' hoặc xem danh sách trên mọi thiết bị. Linki lưu danh sách trong trình duyệt bạn dùng.'],
  ],
  stepsTitle: 'Cách chuyển sang Linki',
  steps: [
    'Mở linki.ing và dán link dài bạn từng rút gọn bằng Bitly.',
    'Gõ tên bạn muốn phía sau linki.ing/ (không bắt buộc) rồi bấm Tạo link.',
    'Chia sẻ link mới. Số click hiện trong mục Your links trên cùng trình duyệt.',
  ],
  cookie:
    'Danh sách link nằm trong trình duyệt này và được giữ miễn là còn cookie; cookie tự gia hạn mỗi lần bạn truy cập.',
  cta: 'Tạo link ngắn →',
  ctaHref: '/vi',
};

function vsItems(items) {
  return items.map(([lead, rest]) => `<li><strong>${markup(lead)}</strong>${rest.startsWith(',') ? '' : ' '}${markup(rest.trim())}</li>`).join('');
}

function vsTable(columns, rows) {
  const head = `<tr>${columns.map((cell) => `<th>${markup(cell)}</th>`).join('')}</tr>`;
  const body = rows
    .map(
      (row) =>
        `<tr><th scope="row">${markup(row[0])}</th>${row.slice(1).map((cell) => `<td>${markup(cell)}</td>`).join('')}</tr>`
    )
    .join('');
  return `<div class="wide"><table><thead>${head}</thead><tbody>${body}</tbody></table></div>`;
}

async function vsBitlyPage(request, env, url, vi) {
  const t = vi ? VS_VI : VS_EN;
  const body = `<section class="doc">
      <h1>${markup(t.h1)}</h1>
      <p><strong>${markup(t.shortLabel)}</strong> ${markup(t.short)}</p>
      ${vsTable(t.columns, t.rows)}
      <p>${markup(t.note)}</p>
      <h2>${markup(t.linkiTitle)}</h2>
      <ul>${vsItems(t.linki)}</ul>
      <h2>${markup(t.bitlyTitle)}</h2>
      <ul>${vsItems(t.bitly)}</ul>
      <h2>${markup(t.stepsTitle)}</h2>
      <ol>${t.steps.map((step) => `<li>${markup(step)}</li>`).join('')}</ol>
      <p>${markup(t.cookie)}</p>
      <p><a href="${vi ? '/vi/how-to/rut-gon-link' : '/how-to/shorten-link'}">${vi ? 'Xem hướng dẫn rút gọn link từng bước' : 'How to shorten a link, step by step'}</a></p>
      <p><a href="${t.ctaHref}">${markup(t.cta)}</a></p>
    </section>`;
  return page(t.h1, body, {
    url,
    request,
    env,
    owner: getOwner(request),
    review: await reviewOn(request, env),
    jsonLd: [vsBitlyWebPage(url.origin, vi)],
  });
}

// One comparison, two languages. TinyURL cells are the 25 Dec 2026 check.
const VS_TINYURL_EN = {
  h1: 'Linki vs TinyURL',
  shortLabel: 'Short answer:',
  short:
    "Linki and TinyURL both let you make a short link without an account. The difference is click stats. Linki shows daily clicks and unique visitors for free. TinyURL's Free plan doesn't include click tracking or an analytics dashboard; those start on TinyURL Pro, $9/month billed yearly. TinyURL is the better pick if you need your own branded domain, detailed reports on where clicks come from, or bulk link creation.",
  columns: ['', 'Linki', 'TinyURL Free', 'TinyURL Pro'],
  rows: [
    ['Account needed to make a link', 'No', 'No', 'Yes (paid account)'],
    ['Price', 'Free, no paid plan', '$0', '$9/month, billed yearly ($108); $11/month billed monthly'],
    ['Click stats', 'Daily clicks and unique visitors, free', 'Not included', 'Unlimited tracked clicks, 2 years of history'],
    ['Custom short link names', 'Free', 'Yes (at least 5 characters)', 'Yes'],
    ['QR codes', 'Yes, free', 'Yes', 'Yes'],
    ['Ad page before the destination', 'No (plain 302 redirect)', "Only links made with TinyURL's old API show one", 'No'],
    ['Edit a link after creating it', 'Rename the short link', 'No', 'Yes'],
    ['Branded domains', 'No', 'No (paid plans)', '3'],
    ['Click details like country or referrer', 'No', 'No', 'Yes'],
    ['Use from ChatGPT or Claude', 'Yes, no account', 'API available', 'API available'],
  ],
  note: "TinyURL details from tinyurl.com/app/pricing and TinyURL's help pages, checked 25 December 2026. Plans change; see TinyURL's pricing page for the latest.",
  linkiTitle: 'When Linki is the better pick',
  linki: [
    [
      'You want click stats without paying.',
      "Every Linki link shows daily clicks and daily unique visitors, with no account. TinyURL's Free plan doesn't include click tracking.",
    ],
    ["You don't want another account.", "Paste a link and you're done. No email, no password."],
    ['You want a readable name.', 'Pick what comes after linki.ing/, like linki.ing/launch. Custom names are free.'],
    ['You want a QR code for free.', 'Every Linki short link has one.'],
    ["You don't want an ad page in front of your link.", 'Linki sends visitors straight to your page with a plain 302 redirect.'],
    ['You work in an AI assistant.', 'Linki connects to Claude, ChatGPT and Cursor without an account.'],
  ],
  otherTitle: 'When TinyURL is the better pick',
  other: [
    [
      'You need your own branded domain',
      ", like go.yourbrand.com. TinyURL's paid plans include branded domains. Linki only makes linki.ing links.",
    ],
    [
      'You need to know where clicks come from',
      ", such as countries, referrers, devices or browsers. TinyURL Pro has these reports; Linki doesn't record them.",
    ],
    ['You need to change where a link goes, or delete it.', "TinyURL's paid plans can edit and delete links."],
    ['You create links in bulk.', "TinyURL's Bulk plan is built for high link volumes."],
    ['You want a long-established service.', 'TinyURL has shortened links since 2002.'],
  ],
  stepsTitle: 'How to switch',
  steps: [
    'Open linki.ing and paste the long link you used with TinyURL.',
    'Type the name you want after linki.ing/ (optional) and press Create link.',
    'Share the new short link. Its clicks show under Your links in the same browser.',
  ],
  cookie: 'Your list lives in this browser and stays as long as you keep its cookie. It renews each time you visit.',
  seeAlso: 'See also: <a href="/vs/bitly">Linki vs Bitly</a> · <a href="/faq">FAQ</a>',
  cta: 'Make a short link →',
  ctaHref: '/',
};
const VS_TINYURL_VI = {
  h1: 'Linki và TinyURL',
  shortLabel: 'Trả lời ngắn:',
  short:
    'Cả Linki và TinyURL đều cho tạo link ngắn mà không cần tài khoản. Khác biệt nằm ở thống kê click. Linki hiển thị số lượt click và số người xem duy nhất theo ngày, miễn phí. Gói Free của TinyURL không có theo dõi click hay bảng thống kê; muốn có phải dùng TinyURL Pro, 9 USD/tháng, thanh toán theo năm. TinyURL phù hợp hơn nếu bạn cần tên miền thương hiệu riêng, báo cáo chi tiết về nguồn click, hoặc tạo link hàng loạt.',
  columns: ['', 'Linki', 'TinyURL Free', 'TinyURL Pro'],
  rows: [
    ['Cần tài khoản để tạo link', 'Không', 'Không', 'Có (tài khoản trả phí)'],
    ['Giá', 'Miễn phí, không có gói trả phí', '0 USD', '9 USD/tháng, thanh toán theo năm (108 USD); 11 USD/tháng nếu thanh toán theo tháng'],
    ['Thống kê click', 'Lượt click và người xem duy nhất theo ngày, miễn phí', 'Không có', 'Không giới hạn lượt click được theo dõi, lưu lịch sử 2 năm'],
    ['Tự đặt tên link', 'Miễn phí', 'Có (ít nhất 5 ký tự)', 'Có'],
    ['Mã QR', 'Có, miễn phí', 'Có', 'Có'],
    ['Trang quảng cáo trước trang đích', 'Không (chuyển hướng 302 trực tiếp)', 'Chỉ link tạo bằng API cũ của TinyURL mới hiện', 'Không'],
    ['Sửa link sau khi tạo', 'Đổi tên link ngắn', 'Không', 'Có'],
    ['Tên miền thương hiệu riêng', 'Không', 'Không (chỉ gói trả phí)', '3'],
    ['Chi tiết click như quốc gia, nguồn truy cập', 'Không', 'Không', 'Có'],
    ['Dùng trong ChatGPT hoặc Claude', 'Có, không cần tài khoản', 'Có API', 'Có API'],
  ],
  note: 'Thông tin TinyURL lấy từ tinyurl.com/app/pricing và trang trợ giúp của TinyURL, kiểm tra ngày 25/12/2026. Bảng giá có thể thay đổi.',
  linkiTitle: 'Khi nào nên chọn Linki',
  linki: [
    [
      'Muốn xem thống kê click mà không trả tiền.',
      'Mỗi link trên Linki đều có số lượt click và số người xem duy nhất theo ngày, không cần tài khoản. Gói Free của TinyURL không có theo dõi click.',
    ],
    ['Không muốn tạo thêm tài khoản.', 'Dán link là xong, không cần email hay mật khẩu.'],
    ['Muốn link dễ đọc.', 'Tự chọn phần sau linki.ing/, ví dụ linki.ing/khuyenmai. Đặt tên riêng là miễn phí.'],
    ['Cần mã QR miễn phí.', 'Mỗi link ngắn của Linki đều có mã QR.'],
    ['Không muốn trang quảng cáo chen trước link.', 'Linki đưa người xem thẳng đến trang của bạn bằng chuyển hướng 302 trực tiếp.'],
    ['Hay làm việc với trợ lý AI.', 'Linki kết nối với Claude, ChatGPT và Cursor mà không cần tài khoản.'],
  ],
  otherTitle: 'Khi nào nên chọn TinyURL',
  other: [
    [
      'Cần tên miền thương hiệu riêng',
      ', ví dụ go.thuonghieu.vn. Các gói trả phí của TinyURL có tên miền thương hiệu. Linki chỉ tạo link linki.ing.',
    ],
    [
      'Cần biết click đến từ đâu',
      ', như quốc gia, nguồn truy cập, thiết bị hay trình duyệt. TinyURL Pro có các báo cáo này; Linki không ghi nhận.',
    ],
    ['Cần đổi trang đích của link hoặc xóa link.', 'Các gói trả phí của TinyURL cho sửa và xóa link.'],
    ['Cần tạo link hàng loạt.', 'Gói Bulk của TinyURL dành cho nhu cầu tạo nhiều link.'],
    ['Muốn dùng dịch vụ lâu năm.', 'TinyURL rút gọn link từ năm 2002.'],
  ],
  stepsTitle: 'Cách chuyển sang Linki',
  steps: [
    'Mở linki.ing và dán link dài bạn từng rút gọn bằng TinyURL.',
    'Gõ tên bạn muốn phía sau linki.ing/ (không bắt buộc) rồi bấm Tạo link.',
    'Chia sẻ link mới. Số click hiện trong mục Your links trên cùng trình duyệt.',
  ],
  cookie:
    'Danh sách link nằm trong trình duyệt này và được giữ miễn là còn cookie; cookie tự gia hạn mỗi lần bạn truy cập.',
  seeAlso: 'Xem thêm: <a href="/vi/vs/bitly">Linki và Bitly</a>',
  cta: 'Tạo link ngắn →',
  ctaHref: '/vi',
};

async function vsTinyurlPage(request, env, url, vi) {
  const t = vi ? VS_TINYURL_VI : VS_TINYURL_EN;
  const body = `<section class="doc">
      <h1>${markup(t.h1)}</h1>
      <p><strong>${markup(t.shortLabel)}</strong> ${markup(t.short)}</p>
      ${vsTable(t.columns, t.rows)}
      <p>${markup(t.note)}</p>
      <h2>${markup(t.linkiTitle)}</h2>
      <ul>${vsItems(t.linki)}</ul>
      <h2>${markup(t.otherTitle)}</h2>
      <ul>${vsItems(t.other)}</ul>
      <h2>${markup(t.stepsTitle)}</h2>
      <ol>${t.steps.map((step) => `<li>${markup(step)}</li>`).join('')}</ol>
      <p>${markup(t.cookie)}</p>
      <p>${t.seeAlso}</p>
      <p><a href="${vi ? '/vi/how-to/rut-gon-link' : '/how-to/shorten-link'}">${vi ? 'Xem hướng dẫn rút gọn link từng bước' : 'How to shorten a link, step by step'}</a></p>
      <p><a href="${t.ctaHref}">${markup(t.cta)}</a></p>
    </section>`;
  return page(t.h1, body, {
    url,
    request,
    env,
    owner: getOwner(request),
    review: await reviewOn(request, env),
    jsonLd: [vsTinyurlWebPage(url.origin, vi)],
  });
}

// Step-by-step guide. Visible steps and HowTo JSON-LD come from the same copy.
// Markdown links and bold become HTML; JSON-LD keeps the plain sentence.
const HOWTO_DATE = '2026-12-30';
const SHORTEN_HOWTO_EN = {
  h1: 'How to shorten a link for free',
  description:
    'Shorten a link for free with Linki, no sign-up. Pick a custom name, see daily clicks and unique visitors, get a QR code, and check where a short link goes.',
  shortLabel: 'Short answer:',
  short:
    "To shorten a link for free, open Linki at linki.ing, paste your URL and press Create link. You don't need an account or an email, and there's no paid plan. Copy the short link to share it, then use the same browser to see daily clicks and daily unique visitors.",
  stepsTitle: 'Steps',
  steps: [
    [
      'step-create',
      'Make a short link',
      'Open [linki.ing](/) and paste the address into **Destination URL**. Use the original address, not another short-link service. Choose a custom name if you want one (step 2), then press **Create link**.',
    ],
    [
      'step-name',
      'Choose a custom name (optional)',
      'Before creating the link, type what you want after linki.ing/, for example launch for linki.ing/launch. Use letters, numbers, hyphens and underscores. Custom names are free. You can rename the link later unless it already has more than 1,000 clicks; the old name forwards to the new one.',
    ],
    [
      'step-share',
      'Copy and share the link',
      'Copy the short link Linki gives you and share it. Visitors go straight to your destination through a plain 302 redirect, with no ad page or countdown.',
    ],
    [
      'step-clicks',
      'See how many people clicked',
      'In the same browser you used to create the link, open [Your links](/links) and select the link. Its stats show daily clicks and daily unique visitors for free. QR scans are counted separately and are included in the total clicks. Bots and link previews, such as Zalo or Facebook previews, are not counted.',
    ],
    [
      'step-qr',
      'Get the QR code',
      "Every Linki short link has a free QR code in SVG and PNG. Open linki.ing/qr/ followed by the short link's name and .svg or .png. For the name abc123, use linki.ing/qr/abc123.svg or linki.ing/qr/abc123.png. The QR code has no watermark and doesn't expire.",
    ],
    [
      'step-preview',
      'Check where a short link goes',
      'Add + to the end of a Linki short link and open it. For example, open linki.ing/abc123+ to see where linki.ing/abc123 goes before visiting the destination.',
    ],
  ],
  knowTitle: 'Good to know',
  know: [
    "Your list of links is saved by a cookie in this browser. The cookie lasts one year and renews every time you visit. If you clear it or switch browsers or devices, the list is hidden and can't be recovered, because there is no account. The short links themselves don't expire.",
    "Linki doesn't offer custom domains or team accounts, and it doesn't record countries, referrers or device data. See [Linki vs Bitly](/vs/bitly) and [Linki vs TinyURL](/vs/tinyurl).",
    "On the website, you can create 20 links an hour and 50 a day ([Terms](/terms)). Linki won't shorten gambling, adult, phishing, scam or malware sites, other short-link services, or bare IP addresses, and it turns off links that become unsafe ([Safety](/safety)).",
  ],
  faqTitle: 'Questions about shortening links',
  faq: [
    [
      'How can I tell whether clicks came from Zalo or Facebook?',
      'Make one short link per place and give each a different name, for example linki.ing/launchzalo and linki.ing/launchfb. Then compare their daily clicks.',
    ],
    [
      'What happens to a link I already shared if I rename it?',
      'The old name forwards to the new one. You can rename a link unless it already has more than 1,000 clicks.',
    ],
    [
      "Why didn't a chat preview add a click?",
      "Linki doesn't count bots or link previews from apps like Zalo and Facebook. It counts people opening the link.",
    ],
    [
      'Can I make a short link from Claude, ChatGPT or Cursor?',
      "Yes. Connect your assistant to https://linki.ing/mcp using the steps on [Connect an agent](/docs/mcp). Linki doesn't need an account.",
    ],
  ],
  seeAlso:
    'See also: <a href="/faq">FAQ</a> · <a href="/vs/bitly">Linki vs Bitly</a> · <a href="/vs/tinyurl">Linki vs TinyURL</a>',
  cta: 'Make a short link →',
  ctaHref: '/',
};
const SHORTEN_HOWTO_VI = {
  h1: 'Cách rút gọn link miễn phí',
  description:
    'Hướng dẫn rút gọn link miễn phí bằng Linki, không cần đăng ký: tự đặt tên link, xem lượt click theo ngày, lấy mã QR và kiểm tra link dẫn đến đâu.',
  shortLabel: 'Trả lời ngắn:',
  short:
    'Bạn mở Linki tại linki.ing/vi, dán đường link cần rút gọn rồi bấm Tạo link là xong. Linki miễn phí, không có gói trả phí và không yêu cầu tài khoản hay email. Sau khi gửi link, bạn quay lại Linki trên cùng trình duyệt để xem mỗi ngày có bao nhiêu lượt click và bao nhiêu người xem.',
  stepsTitle: 'Các bước thực hiện',
  steps: [
    [
      'step-create',
      'Tạo link ngắn',
      'Mở [linki.ing/vi](/vi) và dán địa chỉ gốc vào ô **Link đích**. Không dùng link đã rút gọn qua một dịch vụ khác. Muốn tự đặt tên thì làm bước 2, sau đó bấm **Tạo link**.',
    ],
    [
      'step-name',
      'Tự đặt tên cho link (không bắt buộc)',
      'Khi tạo link, bạn có thể chọn phần nằm sau linki.ing/, chẳng hạn khuyenmai để có linki.ing/khuyenmai. Tên dùng chữ, số, dấu gạch ngang và dấu gạch dưới, hoàn toàn miễn phí. Bạn vẫn đổi tên được sau này, trừ khi link đã có hơn 1.000 lượt click. Tên cũ sẽ tự chuyển sang tên mới.',
    ],
    [
      'step-share',
      'Sao chép và gửi link',
      'Sao chép link ngắn Linki vừa tạo rồi gửi qua Zalo, Facebook hoặc bất cứ nơi nào bạn muốn. Người bấm vào sẽ đến thẳng trang đích bằng chuyển hướng 302, không phải xem quảng cáo hay chờ đếm ngược.',
    ],
    [
      'step-clicks',
      'Xem link có bao nhiêu lượt click',
      'Dùng đúng trình duyệt lúc tạo link, mở [Link của bạn](/links) rồi chọn link cần xem. Linki hiển thị miễn phí số lượt click và số người xem duy nhất theo từng ngày. Lượt quét QR được đếm riêng và đã nằm trong tổng lượt click. Bot và bản xem trước của Zalo, Facebook không được tính.',
    ],
    [
      'step-qr',
      'Lấy mã QR',
      'Link ngắn nào trên Linki cũng có mã QR miễn phí ở hai định dạng SVG và PNG. Mở linki.ing/qr/ rồi thêm tên link ngắn và đuôi .svg hoặc .png. Ví dụ với tên abc123, dùng linki.ing/qr/abc123.svg hoặc linki.ing/qr/abc123.png. Mã QR không có watermark và không hết hạn.',
    ],
    [
      'step-preview',
      'Kiểm tra link dẫn đến đâu',
      'Thêm dấu + vào cuối link ngắn của Linki rồi mở địa chỉ đó. Ví dụ, mở linki.ing/abc123+ để biết linki.ing/abc123 dẫn đến đâu trước khi truy cập.',
    ],
  ],
  knowTitle: 'Lưu ý trước khi dùng',
  know: [
    'Danh sách link được lưu nhờ cookie trong trình duyệt bạn đang dùng. Cookie có hạn một năm và tự gia hạn mỗi lần bạn quay lại. Nếu xóa cookie, đổi trình duyệt hoặc chuyển sang máy khác, bạn sẽ không thấy danh sách nữa và không khôi phục được vì Linki không có tài khoản. Bản thân các link ngắn không hết hạn.',
    'Linki chưa hỗ trợ tên miền riêng và tài khoản nhóm, cũng không ghi nhận quốc gia, nguồn truy cập hay thiết bị của người bấm link. Xem thêm [Linki và Bitly](/vi/vs/bitly) và [Linki và TinyURL](/vi/vs/tinyurl).',
    'Trên website, bạn tạo được 20 link mỗi giờ và 50 link mỗi ngày ([Điều khoản sử dụng](/terms)). Linki không rút gọn trang cờ bạc, trang người lớn, trang lừa đảo, trang chứa mã độc, dịch vụ rút gọn link khác hoặc địa chỉ IP trần. Link nào trở nên không an toàn sẽ bị tắt ([An toàn](/vi/safety)).',
  ],
  faqTitle: 'Câu hỏi khi rút gọn link',
  faq: [
    [
      'Làm sao phân biệt lượt click từ Zalo và từ Facebook?',
      'Tạo cho mỗi nơi một link riêng với tên khác nhau, ví dụ linki.ing/khuyenmaizalo và linki.ing/khuyenmaifb, rồi so sánh số lượt click theo ngày của từng link.',
    ],
    [
      'Đã gửi link rồi mà đổi tên thì sao?',
      'Tên cũ tự chuyển sang tên mới. Bạn đổi tên được nếu link chưa có hơn 1.000 lượt click.',
    ],
    [
      'Vì sao gửi link vào khung chat mà chưa thấy tăng lượt click?',
      'Zalo, Facebook và các ứng dụng khác thường tự tạo bản xem trước cho link. Linki không tính những lần xem trước đó hay lượt truy cập của bot.',
    ],
    [
      'Tạo link ngắn ngay trong Claude, ChatGPT hoặc Cursor được không?',
      'Được. Kết nối trợ lý của bạn với https://linki.ing/mcp theo hướng dẫn ở trang [Connect an agent](/docs/mcp). Không cần tạo tài khoản Linki.',
    ],
  ],
  seeAlso: 'Xem thêm: <a href="/vi/vs/bitly">Linki và Bitly</a> · <a href="/vi/vs/tinyurl">Linki và TinyURL</a>',
  cta: 'Tạo link ngắn →',
  ctaHref: '/vi',
};

function howToPlain(text) {
  return String(text)
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/\[([^\]]+)\]\((\/[^)]*)\)/g, '$1');
}

function howToMarkup(text) {
  return markup(text)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\((\/[^)]*)\)/g, '<a href="$2">$1</a>');
}

function shortenHowToWebPage(origin, vi) {
  const t = vi ? SHORTEN_HOWTO_VI : SHORTEN_HOWTO_EN;
  const path = vi ? '/vi/how-to/rut-gon-link' : '/how-to/shorten-link';
  return {
    '@context': 'https://schema.org',
    '@type': 'WebPage',
    '@id': `${origin}${path}#page`,
    url: `${origin}${path}`,
    name: `${t.h1} — ${SITE_NAME}`,
    description: t.description,
    inLanguage: vi ? 'vi' : 'en',
    datePublished: HOWTO_DATE,
    dateModified: HOWTO_DATE,
    about: { '@id': `${origin}/#linki` },
    isPartOf: { '@id': `${origin}/#website` },
    mainEntity: { '@id': `${origin}${path}#howto` },
  };
}

function shortenHowToLd(origin, vi) {
  const t = vi ? SHORTEN_HOWTO_VI : SHORTEN_HOWTO_EN;
  const path = vi ? '/vi/how-to/rut-gon-link' : '/how-to/shorten-link';
  return {
    '@context': 'https://schema.org',
    '@type': 'HowTo',
    '@id': `${origin}${path}#howto`,
    name: t.h1,
    description: t.short,
    inLanguage: vi ? 'vi' : 'en',
    datePublished: HOWTO_DATE,
    dateModified: HOWTO_DATE,
    mainEntityOfPage: { '@id': `${origin}${path}#page` },
    step: t.steps.map(([id, name, body], i) => ({
      '@type': 'HowToStep',
      position: i + 1,
      name,
      text: howToPlain(body),
      url: `${origin}${path}#${id}`,
    })),
  };
}

async function shortenHowToPage(request, env, url, vi) {
  const t = vi ? SHORTEN_HOWTO_VI : SHORTEN_HOWTO_EN;
  const body = `<section class="doc">
      <h1>${markup(t.h1)}</h1>
      <p><strong>${markup(t.shortLabel)}</strong> ${markup(t.short)}</p>
      <h2>${markup(t.stepsTitle)}</h2>
      <ol>${t.steps.map(([id, name, step]) => `<li id="${id}"><strong>${markup(name)}.</strong> ${howToMarkup(step)}</li>`).join('')}</ol>
      <h2>${markup(t.knowTitle)}</h2>
      <ul>${t.know.map((item) => `<li>${howToMarkup(item)}</li>`).join('')}</ul>
      <h2>${markup(t.faqTitle)}</h2>
      ${t.faq.map(([q, a]) => `<h3>${markup(q)}</h3><p>${howToMarkup(a)}</p>`).join('\n      ')}
      <p>${t.seeAlso}</p>
      <p><a href="${t.ctaHref}">${markup(t.cta)}</a></p>
    </section>`;
  return page(t.h1, body, {
    url,
    request,
    env,
    owner: getOwner(request),
    review: await reviewOn(request, env),
    jsonLd: [shortenHowToWebPage(url.origin, vi), shortenHowToLd(url.origin, vi)],
  });
}

async function linksPage(request, env, url) {
  const owner = getOwner(request);
  const links = owner.isNew ? [] : await listLinks(env, owner.id, 200);
  const mcp = await connectorForOwner(request, env, owner, links.length > 0);
  const apps = await connectedApps(env, owner);
  const offset = tzOffset(request);
  const notice =
    url.searchParams.get('deleted') === '1'
      ? `<p class="notice" role="status">${noOrphan('Link deleted. Its short link no longer works.')}</p>`
      : url.searchParams.get('revoked') === '1'
        ? `<p class="notice" role="status">${noOrphan('App disconnected. It can no longer see the links in this browser.')}</p>`
        : '';
  const body = `
    <div class="sectionhead top"><h1>Your links</h1><a class="button secondary" href="/">New link</a></div>
    ${notice}
    ${
      links.length
        ? linkList(links, url.origin, offset, false, true)
        : '<div class="empty"><p>No links yet</p><a class="button primary" href="/">Create your first link</a></div>'
    }
    ${agentSection(mcp, url, apps, offset)}`;
  return page('Your links', body, {
    owner,
    url,
    mcpToken: mcp.token || undefined,
    review: await reviewOn(request, env),
    request,
    env,
  });
}

// One quiet line under the home page's Recent links: copy the MCP link there.
function mcpLine(mcp, url, vi = false) {
  const t = vi ? LIST_VI : LIST_EN;
  const spark = `<svg class="sp" viewBox="0 0 20 20" aria-hidden="true">${AGENT_ICON}</svg>`;
  const action = mcp.token
    ? `<button type="button" class="secondary" data-copy="${esc(`${url.origin}/mcp/${mcp.token}`)}"${t.copiedAttr}>${spark}${t.copyMcp}</button>`
    : `<a class="button secondary" href="/links">${spark}${t.getMcp}</a>`;
  return `<aside class="mcpf" aria-label="${t.mcpLabel}">
              <span class="ic" aria-hidden="true"><svg viewBox="0 0 20 20">${AGENT_ICON}</svg></span>
              <p><strong>${t.mcpTitle}</strong> ${noOrphan(t.mcpText)} <a href="/docs/mcp">${t.mcpHow}</a></p>
              ${action}
            </aside>`;
}

// The short link with a name that can be edited in place. The domain stays
// whole (linki.ing/); a long name wraps onto the next line instead of cutting
// it. Clicking the box, or the pen, starts editing (see the page script).
// vi sends lang=vi, so a rename from the /vi result card comes back to /vi.
function renameForm(link, url, back, vi = false) {
  const confirmText = vi
    ? 'Đổi tên? Địa chỉ cũ vẫn hoạt động và tự chuyển sang tên mới.'
    : 'Change the name? The old address keeps working and forwards to the new one.';
  const confirm = link.click_count ? ` data-confirm="${confirmText}"` : '';
  const size = link.code.length > 28 ? ' xlong' : link.code.length > 14 ? ' long' : '';
  const renameError = vi ? ' data-rename-error="Không đổi được tên."' : '';
  const nameLabel = vi
    ? `Tên link ngắn của bạn, phía sau ${url.host}/`
    : `Name of your short link, after ${url.host}/`;
  const penLabel = vi ? 'Đổi tên' : 'Change the name';
  const save = vi ? 'Lưu' : 'Save';
  return `<form class="rn${size}" method="post" action="/links/${link.code}/rename" data-rename${confirm}${renameError}>
          <input type="hidden" name="back" value="${back}">${vi ? '\n          <input type="hidden" name="lang" value="vi">' : ''}
          <span class="pre" aria-hidden="true"><bdi>${esc(url.host)}/</bdi></span>
          <textarea name="name" rows="1" required autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="${NAME_RAW_MAX}"
            data-was="${link.code}" aria-label="${esc(nameLabel)}">${esc(link.code)}</textarea>
          <button type="button" class="pen" tabindex="-1" aria-label="${penLabel}"><svg viewBox="0 0 20 20" aria-hidden="true">${EDIT_ICON}</svg></button>
          <button type="submit" class="sv">${save}</button>
        </form>
        <p class="rnmsg" role="alert" hidden></p>`;
}

function agentSection(mcp, url, apps = [], offset = 0) {
  const connectorUrl = mcp.token ? `${url.origin}/mcp/${mcp.token}` : '';
  const endpoint = `${url.origin}/mcp`;
  const hint = mcp.token
    ? `Copy this MCP link and paste it into your AI tool. Your agent can create links, ask before it adds tracking, reuse a saved campaign, and tell you how the links are doing. In Claude: Settings → Connectors → Add custom connector. Cursor and other MCP clients take the same link. Claude and ChatGPT can instead connect to ${endpoint}. You approve that in this browser.`
    : mcp.exists
      ? 'This browser no longer has your MCP link. Reset to get a new one. The old link stops working.'
      : `Create a link first. Your MCP link will show up here. Claude and ChatGPT connect to ${endpoint} and ask in this browser.`;
  const reset = mcp.exists
    ? '<form method="post" action="/mcp/reset"><button class="secondary" type="submit">Reset</button></form>'
    : '';
  const urlRow = connectorUrl
    ? `<div class="up">
        <input class="short" type="text" readonly spellcheck="false" aria-label="Your MCP link" title="${esc(connectorUrl)}" value="${esc(connectorUrl)}">
        <button type="button" class="secondary" data-copy="${esc(connectorUrl)}">Copy MCP link</button>
      </div>`
    : '';
  return `
    <section class="agent" aria-labelledby="agent-h">
      <div class="agenthead">
        <h2 id="agent-h"><span class="ic" aria-hidden="true"><svg viewBox="0 0 20 20">${AGENT_ICON}</svg></span><span>Use Linki from your AI agent&nbsp;<span class="tag">MCP</span></span></h2>
        ${reset}
      </div>
      <p class="hint">${esc(noOrphan(hint))} <a href="/docs/mcp">How to connect</a></p>
      ${urlRow}
      ${connectedAppsHtml(apps, offset)}
    </section>`;
}

function connectedAppsHtml(apps, offset) {
  if (!apps.length) return '';
  const rows = apps
    .map(
      (app) => `<li>
        <span><strong>${esc(app.client_name)}</strong> <span class="date">${formatDate(app.connected_at + offset)}</span></span>
        <form method="post" action="/oauth/revoke">
          <input type="hidden" name="client_id" value="${esc(app.client_id)}">
          <button class="secondary" type="submit">Revoke</button>
        </form>
      </li>`
    )
    .join('');
  return `<div class="apps"><h3>Connected apps</h3><ul>${rows}</ul></div>`;
}

async function detailPage(request, env, url, code) {
  const owner = getOwner(request);
  const link = owner.isNew
    ? null
    : await env.DB.prepare(
        'SELECT code, destination, label, status, click_count, unique_count, created_at, safety_category FROM links WHERE code = ? AND owner_id = ?'
      )
        .bind(code, owner.id)
        .first();
  if (!link) {
    return await messagePage(request, env, 404, 'Link not found', 'This link is not in your list.');
  }

  // Days are counted in the visitor's time zone (see tzOffset). The chart and
  // the totals count people: a human click, and an older click with no label.
  // The rename limit still uses links.click_count, every stored click, because
  // a rename rewrites every click row.
  const offset = tzOffset(request);
  const today = localDay(Math.floor(Date.now() / 1000), offset);
  const since = (today - (CHART_DAYS - 1)) * 86400 - offset;
  const people = await env.DB.prepare(
    `SELECT COUNT(*) AS clicks, COUNT(DISTINCT visitor_hash) AS uniques
     FROM clicks WHERE code = ? AND ${humanClicks()}`
  )
    .bind(code)
    .first();
  // QR scans are already in the totals above. This is the people-only part from /q/.
  const scans = await env.DB.prepare(
    `SELECT COUNT(*) AS clicks FROM clicks WHERE code = ? AND src = 'qr' AND ${humanClicks()}`
  )
    .bind(code)
    .first();
  const daily = await env.DB.prepare(
    `SELECT CAST((ts + ?) / 86400 AS INTEGER) AS day, COUNT(*) AS clicks, COUNT(DISTINCT visitor_hash) AS uniques
     FROM clicks WHERE code = ? AND ts >= ? AND ${humanClicks()} GROUP BY day`
  )
    .bind(offset, code, since)
    .all();
  const byDay = new Map(daily.results.map((r) => [r.day, r]));
  const days = [];
  for (let d = today - (CHART_DAYS - 1); d <= today; d++) {
    const row = byDay.get(d);
    days.push({ day: d, clicks: row ? row.clicks : 0, uniques: row ? row.uniques : 0 });
  }
  const last30 = days.reduce((sum, d) => sum + d.clicks, 0);
  const max = Math.max(1, ...days.map((d) => d.clicks));
  const totalClicks = Number(people.clicks);
  const uniqueClicks = Number(people.uniques);
  const qrScans = Number(scans.clicks);
  const shortUrl = `${url.origin}/${link.code}`;
  const href = safeLocation(link.destination);
  // A turned-off or under-review link never shows its destination as a link.
  // Neither does a destination that must not be placed in an href.
  const held = link.status === 'blocked' || link.status === 'review';
  const heldNote =
    link.status === 'blocked'
      ? `\n        <p class="held off">${esc(noOrphan(`Turned off. Linki turned this link off because it may lead to ${BLOCKED_WORDS_EN[categoryWord(link.safety_category)]} content. Visitors see a warning page and are not sent on.`))} <a href="/report?type=appeal&amp;code=${esc(link.code)}">Blocked by mistake?</a></p>`
      : link.status === 'review'
        ? `\n        <p class="held rv">${esc(noOrphan('Under review. Visitors see a "check before you continue" page until Linki has reviewed this link.'))}</p>`
        : '';
  // The fourth stat appears only once a scan has been counted.
  const qrStat = qrScans
    ? `\n      <div class="stat t4"><span class="label">From QR scans</span><span class="num">${qrScans.toLocaleString('en-US')}</span></div>`
    : '';

  const bars = days
    .map((d) => {
      const pct = d.clicks ? Math.max(4, Math.round((d.clicks / max) * 100)) : 0;
      const tip = `${formatDay(d.day)}: ${plural(d.clicks, 'click')}, ${d.uniques} unique`;
      const cls = d.day === today ? ' today' : d.clicks ? '' : ' zero';
      return `<div class="bar${cls}" title="${esc(tip)}"><span style="height:${pct}%"></span></div>`;
    })
    .join('');

  const body = `
    <p class="back"><a href="/links">&larr; All links</a></p>
    <div class="dtop">
      <div>
        <h1>${esc(link.label || link.code)}</h1>
        <p class="meta dest">Goes to ${
          held || !href ? `<span>${esc(truncate(link.destination, 90))}</span>` : `<a href="${esc(href)}" rel="noopener noreferrer nofollow" target="_blank">${esc(truncate(link.destination, 90))}</a>`
        } · Created&nbsp;${formatDate(link.created_at + offset)}</p>${heldNote}
      </div>
      <div class="up">
        <p class="short">${esc(shortUrl.replace(/^https?:\/\//, ''))}</p>
        <button type="button" class="primary" data-copy="${esc(shortUrl)}">Copy</button>
      </div>
    </div>

    <div class="stats${qrScans ? ' with-qr' : ''}">
      <div class="stat t1"><span class="label">Total&nbsp;clicks</span><span class="num">${totalClicks.toLocaleString('en-US')}</span></div>
      <div class="stat t2"><span class="label">Unique&nbsp;clicks</span><span class="num">${uniqueClicks.toLocaleString('en-US')}</span></div>
      <div class="stat t3"><span class="label">Last&nbsp;${CHART_DAYS}&nbsp;days</span><span class="num">${last30.toLocaleString('en-US')}</span></div>${qrStat}
    </div>

    <section class="chartcard">
      <div class="chh"><h2>Clicks per day</h2><span class="pk">Peak ${plural(max === 1 && last30 === 0 ? 0 : max, 'click')}</span></div>
      <div class="chart" role="img" aria-label="Clicks per day for the last ${CHART_DAYS} days, ${last30} in total">${bars}</div>
      <div class="axis"><span>${formatDay(days[0].day)}</span><span>Today · ${days[days.length - 1].clicks}</span></div>
    </section>
    <p class="note">${noOrphan(`${offset ? `Days follow your time zone (${utcLabel(offset)}).` : 'Days are in UTC.'} Unique clicks count each visitor once per day. Link previews, known bots, data-center networks and Linki's own checks are not included.`)}</p>
    ${linkIsServable(link) ? `<section class="qrcard">
      <div class="qrprev">${qrInline(url.origin, link.code, `QR code for ${url.host}/${link.code}`)}</div>
      <div>
        <h2>QR code</h2>
        <p>Each scan is counted. This QR code never expires.</p>
        ${qrActions(link.code, 'Download')}
      </div>
    </section>` : ''}
    <div class="rnz">
      <p>${link.click_count > RENAME_MAX_CLICKS ? esc(noOrphan(RENAME_LOCKED)) : noOrphan('Change the name. The old address keeps working and forwards to the new one.')}</p>
      ${link.click_count > RENAME_MAX_CLICKS ? '' : `<div class="rnw">${renameForm(link, url, 'detail')}</div>`}
    </div>
    <form class="dz" method="post" action="/links/${link.code}/delete" data-confirm="Delete this link? The short link will stop working and its click history will be removed. This cannot be undone.">
      <p>${noOrphan('Deleting stops the short link and removes its click history.')}</p>
      <button class="secondary danger" type="submit">Delete link</button>
    </form>`;
  return page(link.label || link.code, body, { owner, url, request, env, review: await reviewOn(request, env) });
}

async function listLinks(env, ownerId, limit) {
  const { results } = await env.DB.prepare(
    `SELECT l.code, l.destination, l.label, l.status, l.created_at, l.safety_category, l.safety_checked_at,
            COUNT(c.id) AS click_count
     FROM links l
     LEFT JOIN clicks c ON c.code = l.code AND ${humanClicks('c')}
     WHERE l.owner_id = ?
     GROUP BY l.code
     ORDER BY l.created_at DESC, l.rowid DESC
     LIMIT ?`
  )
    .bind(ownerId, limit)
    .all();
  return results.map((row) => ({ ...row, click_count: Number(row.click_count) }));
}

// Words in the link list and the MCP line under it. /vi uses LIST_VI; every
// other page uses LIST_EN, and its HTML is the same as before. The data-*
// attributes carry the words the page script shows after a click.
const DELETE_CONFIRM_EN =
  'Delete this link? The short link will stop working and its click history will be removed. This cannot be undone.';
// Category words, shared by the blocked page, the badges and the preview.
const BLOCKED_WORDS_EN = { gambling: 'gambling', adult: 'adult', unsafe: 'unsafe' };
const BLOCKED_WORDS_VI = { gambling: 'cá cược', adult: 'người lớn', unsafe: 'không an toàn' };
function categoryWord(category) {
  return category === 'gambling' || category === 'adult' ? category : 'unsafe';
}

const LIST_EN = {
  today: 'Today',
  day: formatDay,
  clicks: (n) => (n === 1 ? 'click' : 'clicks'),
  copy: 'Copy',
  copyLabel: 'Copy',
  del: 'Delete',
  delLabel: 'Delete',
  confirm: DELETE_CONFIRM_EN,
  listAttrs: '',
  copiedAttr: '',
  copyMcp: 'Copy MCP link',
  getMcp: 'Get MCP link',
  mcpLabel: 'Connect your AI agent',
  mcpTitle: 'Use your links from your AI agent.',
  mcpText: 'Paste your MCP link into Claude or Cursor, or connect this site in Claude and ChatGPT.',
  mcpHow: 'How to connect',
  badgeOk: 'Checked',
  badgeReview: 'Under review',
  badgeOff: (word) => `Turned off: ${word}`,
  words: BLOCKED_WORDS_EN,
};
const LIST_VI = {
  today: 'Hôm nay',
  day: (dayNumber) => {
    const d = new Date(dayNumber * 86400000);
    return `${d.getUTCDate()} thg ${d.getUTCMonth() + 1}`;
  },
  clicks: () => 'lượt click',
  copy: 'Sao chép',
  copyLabel: 'Sao chép',
  del: 'Xóa',
  delLabel: 'Xóa',
  confirm: 'Xóa link này? Link ngắn sẽ ngừng hoạt động và lịch sử click sẽ bị xóa. Không thể hoàn tác.',
  badgeOk: 'Đã kiểm tra',
  badgeReview: 'Đang xem xét',
  badgeOff: (word) => `Đã tắt: ${word}`,
  words: BLOCKED_WORDS_VI,
  listAttrs: ' data-deleted="Đã xóa" data-delete-error="Không xóa được link này."',
  copiedAttr: ' data-copied="Đã sao chép"',
  copyMcp: 'Sao chép link MCP',
  getMcp: 'Lấy link MCP',
  mcpLabel: 'Kết nối trợ lý AI',
  mcpTitle: 'Dùng link của bạn từ trợ lý AI.',
  mcpText: 'Dán link MCP vào Claude hoặc Cursor, hoặc kết nối trang này trong Claude và ChatGPT.',
  mcpHow: 'Cách kết nối',
};

// Spec 4.2: a small safety badge per row in Your links. Checked (muted),
// under review (amber), turned off with the reason (red). Nothing before the
// first check.
function safetyBadge(link, t) {
  if (link.status === 'blocked') return ` <span class="sb off">${esc(t.badgeOff(t.words[categoryWord(link.safety_category)]))}</span>`;
  if (link.status === 'review') return ` <span class="sb rv">${esc(t.badgeReview)}</span>`;
  if (link.status === 'active' && link.safety_checked_at) return ` <span class="sb ok">✓ ${esc(t.badgeOk)}</span>`;
  return '';
}

function linkList(links, origin, offset = 0, vi = false, badges = false) {
  const t = vi ? LIST_VI : LIST_EN;
  const host = origin.replace(/^https?:\/\//, '');
  const todayNum = localDay(Math.floor(Date.now() / 1000), offset);
  return `<ul class="links"${t.listAttrs}>${links
    .map((l, i) => {
      const shortUrl = `${origin}/${l.code}`;
      const name = l.label || l.destination.replace(/^[a-z][a-z0-9+.-]*:\/\/(www\.)?/i, '');
      const letter = (Array.from(name)[0] || '#').toUpperCase();
      const dayNum = localDay(l.created_at, offset);
      return `
      <li>
        <a class="rowmain" href="/links/${l.code}">
          <span class="t t${(i % 5) + 1}" aria-hidden="true">${esc(letter)}</span>
          <span class="rowtext"><span class="title">${esc(l.label || truncate(l.destination, 50))}</span>
          <span class="chip"><span class="host">${esc(host)}</span>/${l.code}</span>${badges ? safetyBadge(l, t) : ''}</span>
        </a>
        <span class="date">${dayNum === todayNum ? t.today : t.day(dayNum)}</span>
        <span class="count"><span class="num">${l.click_count.toLocaleString('en-US')}</span><span class="cc">${t.clicks(l.click_count)}</span></span>
        <span class="rowbtns">
          <button type="button" class="secondary" data-copy="${esc(shortUrl)}"${t.copiedAttr} aria-label="${t.copyLabel} ${esc(shortUrl)}">${t.copy}</button>
          <form method="post" action="/links/${l.code}/delete" data-row-delete data-confirm="${t.confirm}">
            <button class="secondary del" type="submit" aria-label="${t.delLabel} ${esc(shortUrl)}">${t.del}</button>
          </form>
        </span>
      </li>`;
    })
    .join('')}</ul>`;
}

// Shown to anyone who opens a link Linki turned off. Both languages on one
// page, Vietnamese first when the browser asks for it. 403, noindex, and the
// destination is never shown: nothing was opened.
const BLOCKED_COPY = {
  en: {
    title: 'This link has been turned off.',
    text: (word) =>
      `Linki turned it off because it may lead to ${word} content. Nothing was opened. If you got it in a message from someone you don't know, don't trust it.`,
    words: BLOCKED_WORDS_EN,
    report: 'Report this link',
    home: 'Back to Linki',
  },
  vi: {
    title: 'Link này đã bị tắt.',
    text: (word) =>
      `Linki đã tắt link này vì có thể dẫn đến nội dung ${word}. Chưa có trang nào được mở. Nếu bạn nhận link này qua tin nhắn từ người lạ, đừng tin tưởng.`,
    words: BLOCKED_WORDS_VI,
    report: 'Báo cáo link này',
    home: 'Về Linki',
  },
};

// True when the browser's first language is Vietnamese.
function prefersVietnamese(request) {
  const first = (request.headers.get('Accept-Language') || '').split(',')[0].trim().toLowerCase();
  return first === 'vi' || first.startsWith('vi-');
}

async function blockedPage(request, env, link) {
  const url = new URL(request.url);
  const word = link.safety_category === 'gambling' || link.safety_category === 'adult' ? link.safety_category : 'unsafe';
  const order = prefersVietnamese(request) ? ['vi', 'en'] : ['en', 'vi'];
  const blocks = order
    .map((lang, i) => {
      const t = BLOCKED_COPY[lang];
      const heading = i === 0 ? `<h1>${esc(t.title)}</h1>` : `<h2>${esc(t.title)}</h2>`;
      return `<div class="bl" lang="${lang}">${heading}<p>${esc(noOrphan(t.text(t.words[word])))}</p>
        <p class="bla"><a href="${esc(reportUrl(link.code, lang === 'vi'))}" rel="nofollow">${t.report}</a><a href="${lang === 'vi' ? '/vi' : '/'}">${t.home}</a></p></div>`;
    })
    .join('');
  const body = `<section class="msg blocked"><p class="status">403</p>${blocks}</section>`;
  const response = await page(BLOCKED_COPY[order[0]].title.replace(/\.$/, ''), body, {
    status: 403,
    url,
    request,
    env,
    lang: order[0],
    review: await reviewOn(request, env),
  });
  response.headers.set('X-Robots-Tag', 'noindex, nofollow');
  response.headers.set('Referrer-Policy', 'no-referrer');
  return response;
}

// Spec 6.3: a link under review. The host is shown as text, never as a link
// to the destination. "Go back" is the main button. Continue is a small link
// back to this same address with ?go=1, so the destination is only reached
// through Linki. No automatic redirect and no click counted, either way.
const REVIEW_COPY = {
  en: {
    title: 'Check before you continue.',
    text: 'This link goes to {host}. Linki couldn\'t confirm it is safe yet.',
    back: 'Go back',
    go: 'Continue to {host}',
    report: 'Report this link',
  },
  vi: {
    title: 'Kiểm tra trước khi tiếp tục.',
    text: 'Link này dẫn đến {host}. Linki chưa xác nhận được là an toàn.',
    back: 'Quay lại',
    go: 'Tiếp tục đến {host}',
    report: 'Báo cáo link này',
  },
};

function shownHost(destination) {
  try {
    const url = new URL(destination);
    if (url.hostname) return url.hostname;
    return url.protocol.replace(/:$/, '');
  } catch {
    return '';
  }
}

async function reviewStep(request, env, link) {
  const url = new URL(request.url);
  if (url.searchParams.get('go') === '1') {
    const location = safeLocation(link.destination);
    if (!location) {
      return await messagePage(request, env, 410, 'Link unavailable', 'This short link has been turned off.');
    }
    return new Response(null, {
      status: 302,
      headers: { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' },
    });
  }
  const vi = prefersVietnamese(request);
  const t = REVIEW_COPY[vi ? 'vi' : 'en'];
  const host = esc(shownHost(link.destination));
  const fill = (text) => esc(text).replace('{host}', `<strong>${host}</strong>`);
  const body = `<section class="msg blocked inter">
      <h1>${esc(t.title)}</h1>
      <p class="it">${fill(t.text)}</p>
      <p class="ia"><a class="button primary" href="${vi ? '/vi' : '/'}" data-back>${esc(t.back)}</a></p>
      <p class="ig"><a href="${esc(url.pathname)}?go=1" rel="nofollow noreferrer">${esc(t.go).replace('{host}', host)}</a> · <a href="${esc(reportUrl(link.code, vi))}" rel="nofollow">${esc(t.report)}</a></p>
    </section>`;
  const response = await page(t.title.replace(/\.$/, ''), body, {
    status: 200,
    url,
    request,
    env,
    lang: vi ? 'vi' : 'en',
    review: await reviewOn(request, env),
  });
  response.headers.set('X-Robots-Tag', 'noindex, nofollow');
  response.headers.set('Referrer-Policy', 'no-referrer');
  return response;
}

// ---------- report a link, appeal a block (spec 3.5, 6.4) ----------

// A report never turns a link off by itself. Three different networks
// reporting one link within a day (or one report plus a weak signal, once
// SAFETY_WEAK is 'review') put it under review. Only an admin, a list or DNS
// blocks it. One network may send 5 reports an hour.
const REPORT_LIMIT = 5;
const REPORTERS_FOR_REVIEW = 3;
const REPORT_NOTE_MAX = 500;
const REPORT_REASONS = ['gambling', 'adult', 'phishing', 'malware', 'other', 'mistake'];
const REPORT_COPY = {
  en: {
    title: 'Report a link',
    intro: (host) => `Paste the short link (${host}/abc123), pick what's wrong and, if you like, add a note. No account or email needed. We don't turn a link off on one report, we review it.`,
    appealTitle: 'Blocked by mistake?',
    appealIntro:
      "Tell us which short link or site Linki blocked. We review appeals within 2 days. If it was a mistake, the link works again, or you can create it again. No account or email needed.",
    link: 'Short link',
    linkAppeal: 'Short link or site',
    reason: "What's wrong?",
    choose: 'Choose one',
    reasons: {
      gambling: 'Gambling or betting',
      adult: 'Adult content',
      phishing: 'Phishing or scam',
      malware: 'Malware',
      other: 'Other',
      mistake: 'Blocked by mistake',
    },
    note: 'Note (optional)',
    send: 'Send report',
    sendAppeal: 'Send appeal',
    sent: 'Thanks. We review every report. One report alone never turns a link off.',
    sentAppeal: 'Thanks. We review appeals within 2 days.',
    noLink: (host) => `Paste a Linki short link, like ${host}/abc123.`,
    noTarget: 'Paste the short link or the address that was blocked.',
    noReason: "Pick what's wrong.",
    tooMany: 'Too many reports from this network. Please try again in an hour.',
    safety: 'How Linki keeps links safe',
  },
  vi: {
    title: 'Báo cáo link',
    intro: (host) => `Dán link rút gọn (${host}/abc123), chọn vấn đề và thêm ghi chú nếu muốn. Không cần tài khoản hay email. Một báo cáo chưa đủ để tắt link ngay, chúng tôi sẽ xem xét.`,
    appealTitle: 'Bị chặn nhầm?',
    appealIntro:
      'Cho chúng tôi biết link rút gọn hoặc trang nào Linki đã chặn. Chúng tôi xem xét khiếu nại trong vòng 2 ngày. Nếu chặn nhầm, link sẽ hoạt động lại, hoặc bạn có thể tạo lại. Không cần tài khoản hay email.',
    link: 'Link rút gọn',
    linkAppeal: 'Link rút gọn hoặc trang web',
    reason: 'Vấn đề là gì?',
    choose: 'Chọn một',
    reasons: {
      gambling: 'Cá cược, cá độ',
      adult: 'Nội dung người lớn',
      phishing: 'Lừa đảo',
      malware: 'Mã độc',
      other: 'Khác',
      mistake: 'Bị chặn nhầm',
    },
    note: 'Ghi chú (không bắt buộc)',
    send: 'Gửi báo cáo',
    sendAppeal: 'Gửi khiếu nại',
    sent: 'Cảm ơn bạn. Chúng tôi xem xét mọi báo cáo. Một báo cáo không tự tắt link.',
    sentAppeal: 'Cảm ơn bạn. Chúng tôi xem xét khiếu nại trong vòng 2 ngày.',
    noLink: (host) => `Dán một link rút gọn của Linki, ví dụ ${host}/abc123.`,
    noTarget: 'Dán link rút gọn hoặc địa chỉ bị chặn.',
    noReason: 'Chọn vấn đề.',
    tooMany: 'Quá nhiều báo cáo từ mạng này. Vui lòng thử lại sau một giờ.',
    safety: 'Cách Linki giữ link an toàn',
  },
};

// What a report or appeal points at: a short link's code, or (appeals only)
// the host of a site that was refused at creation.
function reportTarget(raw, url, appeal) {
  const text = String(raw || '').trim();
  if (!text || text.length > MAX_URL_LENGTH) return {};
  const code = text.toLowerCase().replace(/\+$/, '');
  if (new RegExp(`^${CODE}$`).test(code)) return { code };
  let parsed;
  try {
    parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return {};
  }
  if (isOwnHost(safetyHost(parsed.hostname), url.hostname)) {
    const path = parsed.pathname.toLowerCase().replace(/\+$/, '').replace(/^\/q\//, '/');
    const match = path.match(SHORT_RE);
    return match && !RESERVED.has(match[1]) ? { code: match[1] } : {};
  }
  const host = destinationHost(parsed.hostname);
  if (!appeal || !host.includes('.')) return {};
  return { host };
}

async function reportPage(request, env, url, vi, state = {}) {
  const t = REPORT_COPY[vi ? 'vi' : 'en'];
  const appeal = state.appeal !== undefined ? state.appeal : url.searchParams.get('type') === 'appeal';
  const sent = url.searchParams.get('sent');
  const prefill =
    state.link !== undefined
      ? state.link
      : url.searchParams.get('code')
        ? `${url.host}/${url.searchParams.get('code')}`
        : url.searchParams.get('host') || '';
  const reason = state.reason || (appeal ? 'mistake' : '');
  const options = REPORT_REASONS.map(
    (key) => `<option value="${key}"${key === reason ? ' selected' : ''}>${esc(t.reasons[key])}</option>`
  ).join('');
  const error = state.error ? `<p class="error" id="report-error" role="alert">${esc(state.error)}</p>` : '';
  const invalid = (field) => (state.error && state.field === field ? ' aria-invalid="true" aria-describedby="report-error"' : '');
  const body = sent
    ? `<section class="doc report">
      <h1>${esc(appeal || sent === 'appeal' ? t.appealTitle : t.title)}</h1>
      <p class="notice" role="status">${esc(noOrphan(sent === 'appeal' ? t.sentAppeal : t.sent))}</p>
      <p><a href="${vi ? '/vi' : '/'}">${vi ? 'Về Linki' : 'Back to Linki'}</a> · <a href="${vi ? '/vi/safety' : '/safety'}">${esc(t.safety)}</a></p>
    </section>`
    : `<section class="doc report">
      <h1>${esc(appeal ? t.appealTitle : t.title)}</h1>
      <p>${esc(noOrphan(appeal ? t.appealIntro : t.intro(url.host)))}</p>
      <form method="post" action="${vi ? '/vi/report' : '/report'}" class="rform">
        ${appeal ? '<input type="hidden" name="type" value="appeal">' : ''}
        <label for="rlink">${esc(appeal ? t.linkAppeal : t.link)}</label>
        <input id="rlink" name="link" type="text" inputmode="url" autocomplete="off" required maxlength="${MAX_URL_LENGTH}" placeholder="${esc(url.host)}/abc123" value="${esc(prefill)}"${invalid('link')}>
        <label for="rreason">${esc(t.reason)}</label>
        <select id="rreason" name="reason" required${invalid('reason')}><option value="" disabled${reason ? '' : ' selected'}>${esc(t.choose)}</option>${options}</select>
        <label for="rnote">${esc(t.note)}</label>
        <textarea id="rnote" name="note" rows="3" maxlength="${REPORT_NOTE_MAX}">${esc(state.note || '')}</textarea>
        <div class="hp" aria-hidden="true"><label for="rweb">Website</label><input id="rweb" name="website" type="text" tabindex="-1" autocomplete="off"></div>
        <button class="primary" type="submit">${esc(appeal ? t.sendAppeal : t.send)}</button>
        ${error}
      </form>
      <p class="muted small"><a href="${vi ? '/vi/safety' : '/safety'}">${esc(t.safety)}</a></p>
    </section>`;
  const response = await page(appeal ? t.appealTitle : t.title, body, {
    status: state.status || 200,
    url,
    request,
    env,
    lang: vi ? 'vi' : 'en',
    review: await reviewOn(request, env),
  });
  response.headers.set('X-Robots-Tag', 'noindex, nofollow');
  response.headers.set('Referrer-Policy', 'no-referrer');
  return response;
}

async function submitReport(request, env, url, vi) {
  const t = REPORT_COPY[vi ? 'vi' : 'en'];
  let form;
  try {
    form = await request.formData();
  } catch {
    return reportPage(request, env, url, vi, { error: t.noLink(url.host), field: 'link', status: 400 });
  }
  const field = (name) => (typeof form.get(name) === 'string' ? form.get(name) : '');
  const rawLink = field('link').trim();
  const reason = field('reason');
  const note = field('note').trim().slice(0, REPORT_NOTE_MAX);
  const appeal = reason === 'mistake' || field('type') === 'appeal';
  const kind = reason === 'mistake' ? 'appeal' : 'report';
  const back = (extra) => reportPage(request, env, url, vi, { appeal, link: rawLink, reason, note, ...extra });
  const done = () =>
    new Response(null, { status: 303, headers: { Location: `${vi ? '/vi' : ''}/report?sent=${kind === 'appeal' ? 'appeal' : '1'}` } });

  // A filled honeypot gets the thank-you page and nothing is stored.
  if (field('website')) return done();
  if (!REPORT_REASONS.includes(reason)) return back({ error: t.noReason, field: 'reason', status: 400 });
  const target = reportTarget(rawLink, url, kind === 'appeal');
  let link = null;
  if (target.code) {
    link = await findPublicLink(env, target.code);
    if (!link) return back({ error: kind === 'appeal' ? t.noTarget : t.noLink(url.host), field: 'link', status: 400 });
  } else if (!target.host) {
    return back({ error: kind === 'appeal' ? t.noTarget : t.noLink(url.host), field: 'link', status: 400 });
  }

  const now = Math.floor(Date.now() / 1000);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const reporterHash = (await sha256(`${secret(env)}|report|${ip}`)).slice(0, 32);
  const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM abuse_reports WHERE reporter_hash = ? AND created_at > ?')
    .bind(reporterHash, now - 3600)
    .first();
  if (Number(recent.n) >= REPORT_LIMIT) return back({ error: t.tooMany, status: 429 });

  const host = link ? link.dest_host || destinationHost(shownHost(link.destination)) : target.host;
  await env.DB.prepare(
    `INSERT INTO abuse_reports (created_at, kind, code, host, reason, note, reporter_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(now, kind, link ? link.code : null, host || null, reason, note || null, reporterHash)
    .run();
  if (kind === 'report' && link) await maybeReview(env, link, host, now);
  return done();
}

// Spec 3.5: enough independent reports move an active link to review.
async function maybeReview(env, link, host, now) {
  if (safetyMode(env) !== 'enforce' || link.status !== 'active' || link.safety_source === 'admin') return;
  const row = await env.DB.prepare(
    `SELECT COUNT(DISTINCT reporter_hash) AS n FROM abuse_reports
     WHERE code = ? AND kind = 'report' AND created_at > ?`
  )
    .bind(link.code, now - 86400)
    .first();
  const reporters = Number(row.n);
  const weak = env.SAFETY_WEAK === 'review' && host ? heuristics(toUnicode(host)).weak : [];
  if (reporters < REPORTERS_FOR_REVIEW && !weak.length) return;
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE links SET status = 'review', safety_source = 'reports'
       WHERE code = ? AND status = 'active' AND COALESCE(safety_source, '') != 'admin'`
    ).bind(link.code),
    safetyEventStatement(env, {
      event: 'review_reports',
      via: 'report',
      code: link.code,
      host,
      source: 'reports',
      detail: reporters >= REPORTERS_FOR_REVIEW ? `${reporters} reporters in 24h` : `1 report + weak ${weak.join(',')}`,
      ts: now,
    }),
  ]);
}

// ---------- Safety page (spec 3.7) and link preview (spec 6.5) ----------

const SAFETY_PAGE = {
  en: {
    title: 'How Linki keeps links safe',
    lead: 'Linki checks every link before it is made, and checks it again at least once a week. A link that turns bad is turned off for everyone who opens it, printed QR codes included.',
    wontTitle: "What Linki won't shorten",
    wont: [
      'Gambling and betting sites.',
      'Adult sites.',
      'Phishing and scam sites, and malware.',
      'Other short-link services and bare IP addresses. Paste the original link instead.',
    ],
    howTitle: 'How it checks',
    how: [
      "Before a link is made, Linki checks the site's name against public blocklists, a few rules about how gambling and scam sites name themselves, and Cloudflare's family DNS filter.",
      'Every day, Linki re-checks links that have not been checked for a week, busiest first, and turns off any that now match.',
      'Linki never opens the page itself, and a click is never slowed down: the checks run before and after, not while someone clicks.',
    ],
    storeTitle: 'What Linki stores',
    store:
      "No accounts and no tracking of people. For a refused or turned-off link, Linki stores the site's host name, the reason and the time, never the full address of a refused attempt. A report stores the short link, the reason, your note and a hash of your network, used only to limit reports. No email address.",
    reportTitle: 'Report or appeal',
    report:
      'Found a short link that leads somewhere bad? Report it. One report never turns a link off: reports from three different people put it under review, and a person decides. Blocked by mistake? Send an appeal. We review appeals within 2 days.',
    reportLink: 'Report a link',
    appealLink: 'Appeal a block',
    numbersTitle: 'In numbers',
    checked: 'links checked',
    blocked30: (word) => `${word} links refused or turned off in the last 30 days`,
    resolved30: 'reports and appeals resolved in the last 30 days',
    words: { gambling: 'Gambling', adult: 'Adult', unsafe: 'Phishing, scam and malware' },
    sourcesTitle: 'Sources',
    sources:
      'Domain lists from the Blocklist Project (Unlicense). DNS filtering by Cloudflare 1.1.1.3 (family) and 1.1.1.2 (security).',
  },
  vi: {
    title: 'Cách Linki giữ link an toàn',
    lead: 'Linki kiểm tra mọi link trước khi tạo và kiểm tra lại ít nhất mỗi tuần một lần. Link nào trở nên nguy hiểm sẽ bị tắt với mọi người mở nó, kể cả mã QR đã in.',
    wontTitle: 'Linki không rút gọn',
    wont: [
      'Trang cá cược, cá độ.',
      'Trang người lớn.',
      'Trang lừa đảo và mã độc.',
      'Link rút gọn của dịch vụ khác và địa chỉ IP. Hãy dán link gốc.',
    ],
    howTitle: 'Cách kiểm tra',
    how: [
      'Trước khi tạo link, Linki đối chiếu tên trang với các danh sách chặn công khai, một vài quy tắc về cách các trang cá cược và lừa đảo đặt tên, và bộ lọc DNS gia đình của Cloudflare.',
      'Mỗi ngày, Linki kiểm tra lại các link chưa được kiểm tra trong một tuần, link nhiều lượt click trước, và tắt những link nay bị phát hiện.',
      'Linki không bao giờ tự mở trang đích, và lượt click không bao giờ bị chậm lại: việc kiểm tra diễn ra trước và sau, không phải lúc ai đó bấm vào.',
    ],
    storeTitle: 'Linki lưu gì',
    store:
      'Không tài khoản, không theo dõi người dùng. Với link bị từ chối hoặc bị tắt, Linki lưu tên miền, lý do và thời gian, không bao giờ lưu địa chỉ đầy đủ của lần bị từ chối. Một báo cáo lưu link rút gọn, lý do, ghi chú của bạn và một mã băm của mạng bạn dùng, chỉ để giới hạn số báo cáo. Không có email.',
    reportTitle: 'Báo cáo hoặc khiếu nại',
    report:
      'Gặp link rút gọn dẫn đến nơi xấu? Hãy báo cáo. Một báo cáo không bao giờ tự tắt link: báo cáo từ ba người khác nhau sẽ đưa link vào diện xem xét, và một người sẽ quyết định. Bị chặn nhầm? Hãy gửi khiếu nại. Chúng tôi xem xét khiếu nại trong vòng 2 ngày.',
    reportLink: 'Báo cáo link',
    appealLink: 'Khiếu nại bị chặn',
    numbersTitle: 'Con số',
    checked: 'link đã được kiểm tra',
    blocked30: (word) => `link ${word} bị từ chối hoặc bị tắt trong 30 ngày qua`,
    resolved30: 'báo cáo và khiếu nại đã xử lý trong 30 ngày qua',
    words: { gambling: 'cá cược', adult: 'người lớn', unsafe: 'lừa đảo và mã độc' },
    sourcesTitle: 'Nguồn',
    sources:
      'Danh sách tên miền từ Blocklist Project (Unlicense). Lọc DNS bởi Cloudflare 1.1.1.3 (gia đình) và 1.1.1.2 (bảo mật).',
  },
};

// Live counters (D10), from safety_events and abuse_reports. Test hosts are
// left out.
async function safetyCounters(env) {
  const since = Math.floor(Date.now() / 1000) - 30 * 86400;
  const [checked, blocked, resolved] = await env.DB.batch([
    env.DB.prepare('SELECT COUNT(*) AS n FROM links WHERE safety_checked_at IS NOT NULL'),
    env.DB.prepare(
      `SELECT category, COUNT(*) AS n FROM safety_events
       WHERE ts > ? AND event IN ('create_blocked', 'rescan_blocked', 'admin_blocked') AND COALESCE(source, '') != 'sentinel'
       GROUP BY category`
    ).bind(since),
    env.DB.prepare('SELECT COUNT(*) AS n FROM abuse_reports WHERE resolved_at > ?').bind(since),
  ]);
  const byWord = { gambling: 0, adult: 0, unsafe: 0 };
  for (const row of blocked.results) {
    if (!row.category || !SAFETY_CATEGORIES.concat(['scam']).includes(row.category)) continue;
    byWord[categoryWord(row.category)] += Number(row.n);
  }
  return { checked: Number(checked.results[0].n), blocked: byWord, resolved: Number(resolved.results[0].n) };
}

async function safetyPage(request, env, url, vi) {
  const t = SAFETY_PAGE[vi ? 'vi' : 'en'];
  const n = await safetyCounters(env);
  const num = (value) => value.toLocaleString(vi ? 'vi-VN' : 'en-US');
  const prefix = vi ? '/vi' : '';
  const body = `<section class="doc safety">
      <h1>${esc(t.title)}</h1>
      <p class="lead">${esc(noOrphan(t.lead))}</p>
      <h2>${esc(t.wontTitle)}</h2>
      <ul>${t.wont.map((line) => `<li>${esc(line)}</li>`).join('')}</ul>
      <h2>${esc(t.howTitle)}</h2>
      ${t.how.map((line) => `<p>${esc(noOrphan(line))}</p>`).join('\n      ')}
      <h2>${esc(t.numbersTitle)}</h2>
      <ul class="counts">
        <li><strong>${num(n.checked)}</strong> ${esc(t.checked)}</li>
        ${['gambling', 'adult', 'unsafe'].map((key) => `<li><strong>${num(n.blocked[key])}</strong> ${esc(t.blocked30(t.words[key]))}</li>`).join('\n        ')}
        <li><strong>${num(n.resolved)}</strong> ${esc(t.resolved30)}</li>
      </ul>
      <h2>${esc(t.reportTitle)}</h2>
      <p>${esc(noOrphan(t.report))}</p>
      <p class="acts2"><a class="button secondary" href="${prefix}/report">${esc(t.reportLink)}</a> <a class="button secondary" href="${prefix}/report?type=appeal">${esc(t.appealLink)}</a></p>
      <h2>${esc(t.storeTitle)}</h2>
      <p>${esc(noOrphan(t.store))}</p>
      <h2>${esc(t.sourcesTitle)}</h2>
      <p>${esc(noOrphan(t.sources))}</p>
    </section>`;
  return page(t.title, body, { url, request, env, lang: vi ? 'vi' : 'en', review: await reviewOn(request, env) });
}

const PREVIEW_COPY = {
  en: {
    goes: (short, host) => `${short} goes to ${host}.`,
    checked: (date) => `Checked on ${date}: no known threats.`,
    unchecked: 'Not checked yet.',
    review: "Under review: Linki couldn't confirm it is safe yet.",
    off: (short) => `${short} has been turned off.`,
    offText: (word) => `Linki turned it off because it may lead to ${word} content.`,
    open: 'Open the link',
    report: 'Report',
    words: BLOCKED_WORDS_EN,
    date: (ts) => formatDate(ts).replace(/ /g, ' '),
  },
  vi: {
    goes: (short, host) => `${short} dẫn đến ${host}.`,
    checked: (date) => `Đã kiểm tra ngày ${date}: chưa phát hiện mối nguy.`,
    unchecked: 'Chưa được kiểm tra.',
    review: 'Đang xem xét: Linki chưa xác nhận được là an toàn.',
    off: (short) => `${short} đã bị tắt.`,
    offText: (word) => `Linki đã tắt link này vì có thể dẫn đến nội dung ${word}.`,
    open: 'Mở link',
    report: 'Báo cáo',
    words: BLOCKED_WORDS_VI,
    date: (ts) => {
      const d = new Date(ts * 1000);
      return `${d.getUTCDate()}/${d.getUTCMonth() + 1}/${d.getUTCFullYear()}`;
    },
  },
};

// linki.ing/<code>+ : where a short link goes, before anyone clicks. A
// turned-off link does not show its host. Never counted as a click.
async function previewPage(request, env, url, code) {
  const link = await findPublicLink(env, code);
  if (!link) return await messagePage(request, env, 404, 'Link not found', 'This short link does not exist.');
  const vi = prefersVietnamese(request);
  const t = PREVIEW_COPY[vi ? 'vi' : 'en'];
  const short = `${url.host}/${link.code}`;
  const report = `<a href="${esc(reportUrl(link.code, vi))}" rel="nofollow">${esc(t.report)}</a>`;
  let body;
  if (link.status === 'blocked') {
    body = `<section class="msg blocked inter preview">
      <h1>${esc(t.off(short))}</h1>
      <p class="it">${esc(noOrphan(t.offText(t.words[categoryWord(link.safety_category)])))}</p>
      <p class="ig">${report}</p>
    </section>`;
  } else {
    const host = esc(shownHost(link.destination));
    const state =
      link.status === 'review' ? t.review : link.safety_checked_at ? t.checked(t.date(link.safety_checked_at)) : t.unchecked;
    body = `<section class="msg blocked inter preview">
      <h1>${esc(t.goes(short, '\u0000')).replace('\u0000', `<strong>${host}</strong>`)}</h1>
      <p class="it">${esc(state)}</p>
      <p class="ia"><a class="button primary" href="/${esc(link.code)}" rel="nofollow">${esc(t.open)}</a></p>
      <p class="ig">${report}</p>
    </section>`;
  }
  const response = await page(short, body, { url, request, env, lang: vi ? 'vi' : 'en', review: await reviewOn(request, env) });
  response.headers.set('X-Robots-Tag', 'noindex, nofollow');
  response.headers.set('Referrer-Policy', 'no-referrer');
  return response;
}

async function messagePage(request, env, status, title, text) {
  const url = new URL(request.url);
  const body = `<section class="msg"><p class="status">${status}</p><h1>${esc(title)}</h1><p class="muted">${esc(noOrphan(text))}</p><a class="button secondary" href="/">Go to the homepage</a></section>`;
  return page(title, body, { status, url, request, env, review: await reviewOn(request, env) });
}

function pngResponse(body) {
  return new Response(body, {
    headers: {
      'Content-Type': 'image/png',
      'Cache-Control': 'public, max-age=2592000',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function staticText(body, contentType) {
  return new Response(body, {
    headers: {
      'Content-Type': contentType,
      'Cache-Control': 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function gaHead(linkCreated, nonce, traffic) {
  // A data-center request never loads Analytics, so a cloud IP cannot send
  // link_created. An internal browser still loads it, tagged so GA4's Internal
  // Traffic filter can drop Kiet. Everyone else is unchanged.
  if (!GA_ID || traffic === 'datacenter') return '';
  const event = linkCreated ? "\n  gtag('event', 'link_created');" : '';
  const config =
    traffic === 'internal'
      ? `gtag('config', '${GA_ID}', { traffic_type: 'internal' });`
      : `gtag('config', '${GA_ID}');`;
  return `<script async nonce="${nonce}" src="https://www.googletagmanager.com/gtag/js?id=${GA_ID}"></script>
<script nonce="${nonce}">
  window.dataLayer = window.dataLayer || [];
  function gtag(){dataLayer.push(arguments);}
  gtag('js', new Date());
  ${config}${event}
</script>
`;
}

// Pages a search engine may index. A query string stays noindex (a short link
// that points at Linki lands on /?...) but still sends the share tags.
// og:url and canonical drop the query. Other HTML pages send share tags too,
// and stay noindex. Their description falls back to the home sentence so a
// card is never blank.
const SEO = {
  '/': {
    description: HOME_DESCRIPTION,
    hreflang: true,
    locale: 'en_US',
    imageAlt: EN_LINE,
  },
  '/vi': {
    description: VI_DESCRIPTION,
    hreflang: true,
    locale: 'vi_VN',
    lang: 'vi',
    imageAlt: VI_LINE,
  },
  '/faq': {
    description: FAQ_DESCRIPTION,
    locale: 'en_US',
  },
  '/vs/bitly': {
    description: `${EN_LINE}. How Linki compares with Bitly Free and Bitly Core.`,
    hreflang: ['/vs/bitly', '/vi/vs/bitly'],
    locale: 'en_US',
  },
  '/vi/vs/bitly': {
    description: `${VI_LINE}. So sánh Linki với Bitly Free và Bitly Core.`,
    hreflang: ['/vs/bitly', '/vi/vs/bitly'],
    locale: 'vi_VN',
    lang: 'vi',
  },
  '/vs/tinyurl': {
    description: `${EN_LINE}. How Linki compares with TinyURL Free and TinyURL Pro.`,
    hreflang: ['/vs/tinyurl', '/vi/vs/tinyurl'],
    locale: 'en_US',
  },
  '/vi/vs/tinyurl': {
    description: `${VI_LINE}. So sánh Linki với TinyURL Free và TinyURL Pro.`,
    hreflang: ['/vs/tinyurl', '/vi/vs/tinyurl'],
    locale: 'vi_VN',
    lang: 'vi',
  },
  '/how-to/shorten-link': {
    description: SHORTEN_HOWTO_EN.description,
    hreflang: ['/how-to/shorten-link', '/vi/how-to/rut-gon-link'],
    locale: 'en_US',
  },
  '/vi/how-to/rut-gon-link': {
    description: SHORTEN_HOWTO_VI.description,
    hreflang: ['/how-to/shorten-link', '/vi/how-to/rut-gon-link'],
    locale: 'vi_VN',
    lang: 'vi',
  },
  '/privacy': {
    description:
      'What Linki stores when you create or click a short link: no account, no email, no raw IP addresses.',
    locale: 'en_US',
  },
  '/terms': {
    description:
      'Terms for Linki: free and provided as is, no account, public short links, and what not to use it for.',
    locale: 'en_US',
  },
  '/support': {
    description:
      'How to get help with Linki: open a GitHub issue. There is no email support and no account to recover.',
    locale: 'en_US',
  },
  '/docs/mcp': {
    description:
      'Connect Linki to Claude, ChatGPT or Cursor to create short links and read click counts. No account needed.',
    locale: 'en_US',
  },
  '/safety': {
    description:
      "How Linki keeps short links safe: no gambling, adult, phishing or malware links, a re-check every week, and a report button that works.",
    hreflang: ['/safety', '/vi/safety'],
    locale: 'en_US',
  },
  '/vi/safety': {
    description:
      'Cách Linki giữ link rút gọn an toàn: không link cá cược, người lớn, lừa đảo hay mã độc, kiểm tra lại mỗi tuần, và nút báo cáo thật sự hoạt động.',
    hreflang: ['/safety', '/vi/safety'],
    locale: 'vi_VN',
    lang: 'vi',
  },
};

function hreflangTags(origin, [en, vi] = ['/', '/vi']) {
  return `<link rel="alternate" hreflang="en" href="${attr(origin)}${en}">
<link rel="alternate" hreflang="vi" href="${attr(origin)}${vi}">
<link rel="alternate" hreflang="x-default" href="${attr(origin)}${en}">`;
}

function seoHead(title, url, { index = false, jsonLd = '' } = {}) {
  const origin = url ? url.origin : 'https://linki.ing';
  const path = url ? url.pathname : '/';
  const seo = SEO[path];
  const image = `${origin}/og.png`;
  const pageUrl = path === '/' || !url ? `${origin}/` : `${origin}${path}`;
  const description = seo ? seo.description : SEO['/'].description;
  const robots = index ? '' : '<meta name="robots" content="noindex">\n';
  const own = seo
    ? `<meta name="description" content="${attr(description)}">\n<link rel="canonical" href="${attr(pageUrl)}">\n`
    : '';
  const alternates = seo && seo.hreflang ? `${hreflangTags(origin, Array.isArray(seo.hreflang) ? seo.hreflang : undefined)}\n` : '';
  const locale = seo ? seo.locale : 'en_US';
  const imageAlt = seo && seo.imageAlt ? seo.imageAlt : SHARE_IMAGE_ALT;
  return `${robots}${own}${alternates}<meta property="og:type" content="website">
<meta property="og:site_name" content="${attr(SITE_NAME)}">
<meta property="og:locale" content="${locale}">
<meta property="og:title" content="${attr(title)}">
<meta property="og:description" content="${attr(description)}">
<meta property="og:url" content="${attr(pageUrl)}">
<meta property="og:image" content="${attr(image)}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${attr(imageAlt)}">
<meta property="og:image:type" content="image/png">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${attr(title)}">
<meta name="twitter:description" content="${attr(description)}">
<meta name="twitter:image" content="${attr(image)}">
${jsonLd}`;
}

function contentSecurityPolicy(nonce, formAction = '') {
  // Chrome and Safari apply form-action to the redirect after a form POST.
  // Only the consent page adds the app's redirect origin. Every other
  // response stays form-action 'self'.
  const forms = formAction ? `'self' ${formAction}` : "'self'";
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' https://*.googletagmanager.com`,
    "style-src 'unsafe-inline' https://fonts.googleapis.com",
    'font-src https://fonts.gstatic.com',
    "img-src 'self' data: https://*.google-analytics.com https://*.googletagmanager.com",
    "connect-src 'self' https://*.google-analytics.com https://*.analytics.google.com https://*.googletagmanager.com",
    `form-action ${forms}`,
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

// Pages that exist in both languages: the footer links to the other one.
const LANG_PAIRS = {
  '/': '/vi',
  '/safety': '/vi/safety',
  '/report': '/vi/report',
  '/vs/bitly': '/vi/vs/bitly',
  '/vs/tinyurl': '/vi/vs/tinyurl',
  '/how-to/shorten-link': '/vi/how-to/rut-gon-link',
};
const LANG_PAIRS_VI = Object.fromEntries(Object.entries(LANG_PAIRS).map(([en, vi]) => [vi, en]));

function siteFooter(path, lang = 'en') {
  if (lang === 'vi') {
    let links =
      '<a href="/docs/mcp">Kết nối agent</a><a href="/privacy">Quyền riêng tư</a><a href="/terms">Terms</a><a href="/support">Hỗ trợ</a><a href="/vi/safety">An toàn</a><a href="/vi/report">Báo cáo link</a><a href="/vi/vs/bitly">So sánh với Bitly</a>';
    // Home stays unchanged. Comparison pages and nothing else get the TinyURL link.
    if (path === '/vi/vs/bitly' || path === '/vi/vs/tinyurl') {
      links += '<a href="/vi/vs/tinyurl">So sánh với TinyURL</a>';
    }
    if (LANG_PAIRS_VI[path]) links += `<a href="${LANG_PAIRS_VI[path]}">English</a>`;
    return `<footer class="sitefoot">${links}</footer>`;
  }
  let links =
    '<a href="/docs/mcp">Connect an agent</a><a href="/privacy">Privacy</a><a href="/terms">Terms</a><a href="/support">Support</a><a href="/safety">Safety</a><a href="/report">Report a link</a><a href="/vs/bitly">Linki vs Bitly</a>';
  // Home stays unchanged. /faq and the comparison pages get the TinyURL link.
  if (path === '/faq' || path === '/vs/bitly' || path === '/vs/tinyurl') {
    links += '<a href="/vs/tinyurl">Linki vs TinyURL</a>';
  }
  if (path === '/') links += '<a href="/faq">FAQ</a>';
  if (LANG_PAIRS[path]) links += `<a href="${LANG_PAIRS[path]}">Tiếng Việt</a>`;
  return `<footer class="sitefoot">${links}</footer>`;
}

// The tab, og:title and twitter:title never show "(linki.ing)". A title that
// is only the canonical line uses the home line. A title that still carries
// the domain (the FAQ line) keeps its words and drops the domain. Every other
// page ends with "Linki".
function tabTitle(title) {
  if (title === EN_LINE || title === HOME_TITLE) return HOME_TITLE;
  if (title === VI_LINE || title === VI_TITLE) return VI_TITLE;
  if (title === FAQ_LD_NAME || title === FAQ_TITLE) return FAQ_TITLE;
  const bare = title.includes(SITE_NAME) ? title.replaceAll(SITE_NAME, 'Linki') : title;
  return `${bare} — Linki`;
}

function page(title, body, { owner, url, status = 200, linkCreated = false, mcpToken, index = false, review = false, request, env, formAction = '', mainClass = 'panel', bodyClass = '', extraScript = '', jsonLd = null, lang: langOverride = '' } = {}) {
  const nonce = base64url(crypto.getRandomValues(new Uint8Array(16)));
  const traffic = request ? classifyTraffic(request, env || {}) : 'human';
  const path = url ? url.pathname : '';
  const lang = langOverride || (SEO[path] && SEO[path].lang) || 'en';
  // Listed pages are indexable when the response is the page itself. A query
  // or an error stays out. Every other page stays noindex unless a caller asks.
  const indexable = SEO[path] ? status === 200 && !url.search : index;
  const fullTitle = tabTitle(title);
  const bodyClasses = [review ? 'review-on' : '', bodyClass].filter(Boolean).join(' ');
  const linksNav = lang === 'vi' ? 'Link của bạn' : 'Your links';
  const html = `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${seoHead(fullTitle, url, { index: indexable, jsonLd: jsonLdScripts(jsonLd, nonce) })}
<title>${esc(fullTitle)}</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/icon-512.png" type="image/png" sizes="512x512">
<link rel="apple-touch-icon" href="/apple-touch-icon.png" sizes="180x180">
${gaHead(linkCreated, nonce, traffic)}<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,700;12..96,800&family=Inter:wght@400;500;600;700&family=Space+Mono:wght@400;700&display=swap">
<style>${CSS}${review ? REVIEW_CSS : ''}</style>
</head>
<body${bodyClasses ? ` class="${bodyClasses}"` : ''}>
<header><a class="brand" href="/">${LOGO_SVG.replace('<svg ', '<svg aria-hidden="true" ')}Linki</a><nav><a class="pill" href="/links"${url && url.pathname.startsWith('/links') ? ' aria-current="page"' : ''}>${linksNav}</a></nav></header>
<main class="${esc(mainClass)}">${body}</main>
${siteFooter(path, lang)}
${extraScript ? `<script nonce="${nonce}">${extraScript}</script>\n` : ''}<script nonce="${nonce}">${JS}</script>
${review ? `<script nonce="${nonce}">${REVIEW_JS}</script>\n` : ''}</body>
</html>`;
  const headers = new Headers({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': contentSecurityPolicy(nonce, formAction),
  });
  if (url && url.protocol === 'https:') {
    headers.set('Strict-Transport-Security', 'max-age=31536000');
  }
  // Returning owners get their cookie renewed. A first-time visitor gets one only
  // when they create a link (see createLink), so plain visits set no cookie.
  if (owner && !owner.isNew && url) setOwnerCookie(headers, owner, url);
  if (mcpToken && url) setMcpCookie(headers, mcpToken, url);
  return new Response(html, { status, headers });
}

// ---------- owner cookie ----------

function getOwner(request) {
  const cookie = request.headers.get('Cookie') || '';
  const match = cookie.match(/(?:^|;\s*)owner=([a-f0-9]{32})(?:;|$)/);
  if (match) return { id: match[1], isNew: false };
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const id = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return { id, isNew: true };
}

function setOwnerCookie(headers, owner, url) {
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  headers.append(
    'Set-Cookie',
    `owner=${owner.id}; Path=/; Max-Age=${OWNER_COOKIE_MAX_AGE}; HttpOnly; SameSite=Lax${secure}`
  );
}

function setMcpCookie(headers, token, url) {
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  headers.append(
    'Set-Cookie',
    `mcp=${token}; Path=/; Max-Age=${OWNER_COOKIE_MAX_AGE}; HttpOnly; SameSite=Lax${secure}`
  );
}

function cookieValue(request, name) {
  const cookie = request.headers.get('Cookie') || '';
  for (const part of cookie.split(';')) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq > 0 && trimmed.slice(0, eq) === name) return trimmed.slice(eq + 1);
  }
  return '';
}

// ---------- time zone ----------

// The page script stores the browser's UTC offset in minutes in a "tz" cookie.
// Returns that offset in seconds, or 0 (UTC) when it is missing or out of range.
function tzOffset(request) {
  const raw = cookieValue(request, 'tz');
  if (!/^-?\d{1,3}$/.test(raw)) return 0;
  const minutes = Number(raw);
  return minutes >= -720 && minutes <= 840 ? minutes * 60 : 0;
}

function localDay(unixSeconds, offset) {
  return Math.floor((unixSeconds + offset) / 86400);
}

function utcLabel(offset) {
  const minutes = Math.abs(offset) / 60;
  const rest = minutes % 60;
  return `UTC${offset < 0 ? '-' : '+'}${Math.floor(minutes / 60)}${rest ? `:${String(rest).padStart(2, '0')}` : ''}`;
}

// ---------- mcp ----------

// The owner wants one plain question, not a form of UTM fields. These sentences
// are the words the agent should say. They live in the initialize instructions.
// Tool descriptions stay neutral: what the tool does, what it returns, what
// each parameter means. They do not tell the model how to ask.
const TRACK_QUESTION = "Want to track clicks from this link? Where are you sharing it and what's it for?";
const SAVE_OFFER = "Want me to save this setup as a campaign so next time it's one line?";
const CAMPAIGN_OFFER = 'You have a saved campaign, spring-sale. Use that?';
const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];
const UTM_VALUE_MAX = 100;
const UTM_VALUE_RE = /^[a-z0-9][a-z0-9 ._~+-]*$/;
const CAMPAIGN_CAP = 50;
const CAMPAIGN_NAME_MAX = 40;
const CAMPAIGN_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PATTERN_MAX = 80;
const PATTERN_RE = /^(?:[a-z0-9_-]|\{[a-z][a-z0-9_]{0,20}\})+$/;
const NOTES_MAX = 400;
// Explicit argument, then the saved campaign, then a tag already on the URL.
const UTM_PRECEDENCE =
  'An explicit argument overrides a saved campaign value, which overrides a tag already in the URL.';

function utmArg(description) {
  return {
    type: 'string',
    description: `${description} Trimmed, lowercased and URL-encoded. ${UTM_PRECEDENCE}`,
  };
}

const MCP_TOOLS = [
  {
    name: 'list_links',
    title: 'List your links',
    description:
      "List this connector's short links: slug, short URL, destination, label, created date, total clicks, QR scans, and unique visitors. Clicks and unique visitors count people only: a click labeled human, and an older click with no label. Bot, data-center and internal clicks are left out. clicks includes QR scans; qr_scans is the people-only subset that came from /q/. Unique visitors are counted once per link per day. Referrers, countries and raw network addresses are not stored.",
    inputSchema: { type: 'object', properties: {} },
    outputSchema: {
      type: 'object',
      properties: {
        truncated: { type: 'boolean' },
        links: { type: 'array', items: { type: 'object' } },
      },
      required: ['links'],
    },
    annotations: { title: 'List your links', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'link_report',
    title: 'Link report',
    description:
      'Clicks and unique visitors per UTC day for one link. days defaults to 30 (max 365). Counts are people only: a click labeled human, and an older click with no label. clicks includes QR scans; qr_scans is the people-only subset that came from /q/. excluded shows how many clicks were left out as bot, datacenter or internal. include_all also returns a total for each label. Referrers, countries and raw network addresses are not stored.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Short link code, for example abc123.' },
        days: {
          type: 'integer',
          minimum: 1,
          maximum: 365,
          description: 'UTC days to include, ending today. Default 30.',
        },
        include_all: {
          type: 'boolean',
          description:
            'When true, also return by_traffic: click totals for human, unknown, bot, datacenter and internal. clicks stays people-only either way.',
        },
      },
      required: ['slug'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string' },
        short_url: { type: 'string' },
        destination: { type: 'string' },
        days: { type: 'integer' },
        clicks: { type: 'integer' },
        qr_scans: { type: 'integer' },
        unique_visitors: { type: 'integer' },
        daily: { type: 'array' },
        excluded: { type: 'object' },
      },
      required: ['slug', 'short_url', 'destination', 'clicks', 'unique_visitors', 'daily', 'excluded'],
    },
    annotations: { title: 'Link report', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'clicks_summary',
    title: 'Clicks summary',
    description:
      "Click and unique-visitor totals for all of this connector's links over a UTC range, plus a per-link breakdown. days defaults to 7 (max 365). Counts are people only: a click labeled human, and an older click with no label. clicks includes QR scans; qr_scans is the people-only subset that came from /q/. excluded shows how many clicks were left out as bot, datacenter or internal. include_all also returns a total for each label. Referrers, countries and raw network addresses are not stored.",
    inputSchema: {
      type: 'object',
      properties: {
        days: {
          type: 'integer',
          minimum: 1,
          maximum: 365,
          description: 'UTC days to include, ending today. Default 7.',
        },
        include_all: {
          type: 'boolean',
          description:
            'When true, also return by_traffic: click totals for human, unknown, bot, datacenter and internal. clicks stays people-only either way.',
        },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        days: { type: 'integer' },
        clicks: { type: 'integer' },
        qr_scans: { type: 'integer' },
        unique_visitors: { type: 'integer' },
        links: { type: 'array' },
        excluded: { type: 'object' },
      },
      required: ['days', 'clicks', 'unique_visitors', 'links', 'excluded'],
    },
    annotations: { title: 'Clicks summary', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'create_link',
    title: 'Create a short link',
    description: `Create a short link for a destination URL. The short link is public: anyone who has it can open it. name is optional. If that name is taken, a short ending is added and the result says so. This does not delete or change an existing link. The response includes QR image URLs (qr_png_url, qr_svg_url) and the scan URL they encode. A connector can create ${CREATE_LIMITS.mcp.hour} links an hour and ${CREATE_LIMITS.mcp.day} a day. Linki checks every destination before it makes the link: it refuses gambling and betting, adult, phishing, scam and malware sites, bare IP addresses, and other short-link services. To check, it looks the host up in bundled lists and may ask Cloudflare's family and security DNS resolvers about the host name. It never opens the destination page. A refused link is an error whose JSON has error "blocked_destination", a category (gambling, adult, phishing, malware, other, shortener, ip_address or lookalike), message in English and message_vi in Vietnamese. error "too_many_blocked" means this connector had too many refused links in 24 hours.`,
    inputSchema: {
      type: 'object',
      description: `${UTM_PRECEDENCE} Values are trimmed, lowercased and URL-encoded. The existing query and fragment stay, and a UTM key is not written twice. If utm_content is omitted while other UTM tags or a campaign are used, and the URL does not already have utm_content, it becomes the short link's slug.`,
      properties: {
        url: {
          type: 'string',
          description:
            'Where the short link goes. An http or https address, or an app link such as myapp://open. The home page of this site is allowed, and its query string and hash are kept. Any other path on this site is not.',
        },
        name: {
          type: 'string',
          maxLength: NAME_RAW_MAX,
          description: `Optional custom name: letters, numbers, hyphens, and underscores, ${NAME_MIN_LENGTH} to ${NAME_MAX_LENGTH} characters. Longer text is shortened to ${NAME_MAX_LENGTH}. Omitted, the short link gets a random code.`,
        },
        utm_source: utmArg('Where it is shared, for example threads or newsletter.'),
        utm_medium: utmArg('What kind of post, for example social, email or story.'),
        utm_campaign: utmArg('Which campaign, for example spring-sale.'),
        utm_content: utmArg(
          'How to tell versions apart, for example a1h1. Omitted, while other tags or a campaign are used, it becomes the slug unless the URL already has utm_content.'
        ),
        utm_term: utmArg('Optional extra detail, for example a keyword.'),
        campaign: {
          type: 'string',
          description:
            'Name of a saved campaign. Its utm_source, utm_medium and utm_campaign are applied unless this call passes those arguments. utm_content_pattern is not written onto the link.',
        },
      },
      required: ['url'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string' },
        short_url: { type: 'string' },
        destination: { type: 'string' },
        qr_png_url: { type: 'string' },
        qr_svg_url: { type: 'string' },
        scan_url: { type: 'string' },
        note: { type: 'string' },
        campaign: { type: 'string' },
        error: { type: 'string', description: 'Set only on a refusal: blocked_destination or too_many_blocked.' },
        category: { type: 'string' },
        message: { type: 'string' },
        message_vi: { type: 'string' },
        appeal_url: { type: 'string' },
      },
      // A created link, or a refusal (isError true) that agents can explain.
      anyOf: [{ required: ['slug', 'short_url', 'destination'] }, { required: ['error', 'category', 'message'] }],
    },
    // openWorldHint is true because the new short link is a public URL. Anyone
    // who has it can open it, and it redirects to the destination they chose.
    // The call writes this browser's row and may ask Cloudflare's DNS safety
    // resolvers about the destination's host name. It never fetches the
    // destination itself. destructiveHint is false: a taken name gets a new
    // ending, and nothing is deleted or overwritten.
    annotations: {
      title: 'Create a short link',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'get_qr_code',
    title: 'Get a QR code',
    description:
      'Return the QR code for a short link. The QR encodes https://<host>/q/<slug> and never expires. Anyone who has the slug can fetch the image; no owner check. SVG and PNG have no watermark. Scans of the /q/ URL are counted separately from ordinary clicks.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Short link code, for example abc123.' },
        format: {
          type: 'string',
          enum: ['svg', 'png'],
          description: 'File to include in the response. Default svg.',
        },
      },
      required: ['slug'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string' },
        scan_url: { type: 'string' },
        svg_url: { type: 'string' },
        png_url: { type: 'string' },
      },
      required: ['slug', 'scan_url', 'svg_url', 'png_url'],
    },
    // openWorldHint is true because the QR image for any public short link is public, with no owner check.
    annotations: {
      title: 'Get a QR code',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'save_campaign',
    title: 'Save a campaign',
    description: `Create or update a saved campaign for this connector, matched on name. Stores utm_source, utm_medium, utm_campaign, an optional utm_content_pattern, and optional notes. The pattern is naming guidance only, for example a{angle}h{hook}-{lang} (angle 1, hook 1, Vietnamese becomes a1h1-vn). It is stored and returned as text. This does not create links and does not delete a campaign. At most ${CAMPAIGN_CAP} per connector; updating an existing name is still allowed at the cap.`,
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Short name, letters, numbers and hyphens, like spring-sale. Trimmed and lowercased. 40 characters at most.',
        },
        utm_source: utmArg('Where links in this campaign are shared.'),
        utm_medium: utmArg('What kind of post this campaign is.'),
        utm_campaign: utmArg('Campaign tag written onto links that use this campaign.'),
        utm_content_pattern: {
          type: 'string',
          description:
            'Optional naming logic for the slug and utm_content. Example: a{angle}h{hook}-{lang}. Stored and returned as text. Omitted on update, the saved pattern stays. An empty string clears it.',
        },
        notes: {
          type: 'string',
          description: `Optional note, ${NOTES_MAX} characters at most. Omitted on update, the saved note stays. An empty string clears it.`,
        },
      },
      required: ['name', 'utm_source', 'utm_medium', 'utm_campaign'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        saved: { type: 'string' },
        name: { type: 'string' },
        utm_source: { type: 'string' },
        utm_medium: { type: 'string' },
        utm_campaign: { type: 'string' },
      },
      required: ['saved', 'name', 'utm_source', 'utm_medium', 'utm_campaign'],
    },
    annotations: {
      title: 'Save a campaign',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'list_campaigns',
    title: 'List campaigns',
    description: `List this connector's saved campaigns: name, utm_source, utm_medium, utm_campaign, utm_content_pattern and notes. At most ${CAMPAIGN_CAP}. Another connector's campaigns are not included.`,
    inputSchema: { type: 'object', properties: {} },
    outputSchema: {
      type: 'object',
      properties: { campaigns: { type: 'array' } },
      required: ['campaigns'],
    },
    annotations: { title: 'List campaigns', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'get_campaign',
    title: 'Get a campaign',
    description:
      'Fetch one saved campaign by name for this connector. Returns the saved fields, including utm_content_pattern when one was saved. Example pattern: a{angle}h{hook}-{lang}. Another connector\'s campaign is not returned.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Campaign name, for example spring-sale.' },
      },
      required: ['name'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        utm_source: { type: 'string' },
        utm_medium: { type: 'string' },
        utm_campaign: { type: 'string' },
      },
      required: ['name', 'utm_source', 'utm_medium', 'utm_campaign'],
    },
    annotations: { title: 'Get a campaign', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
];

// Returns { token, exists }. token is the raw connector token when this browser
// still holds it. A connector is issued on the first visit after the owner has
// a link, so a visit with no cookie or no links never writes to the database.
async function connectorForOwner(request, env, owner, hasLinks) {
  if (owner.isNew) return { token: null, exists: false };
  const presented = cookieValue(request, 'mcp');
  if (/^[A-Za-z0-9_-]{20,200}$/.test(presented)) {
    const row = await env.DB.prepare('SELECT owner_id FROM mcp_tokens WHERE token_hash = ?')
      .bind(await sha256(presented))
      .first();
    if (row && row.owner_id === owner.id) return { token: presented, exists: true };
  }
  const existing = await env.DB.prepare('SELECT 1 AS ok FROM mcp_tokens WHERE owner_id = ?')
    .bind(owner.id)
    .first();
  if (existing) return { token: null, exists: true };
  if (!hasLinks) return { token: null, exists: false };
  return { token: await issueMcpToken(env, owner.id), exists: true };
}

async function issueMcpToken(env, ownerId) {
  const token = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const now = Math.floor(Date.now() / 1000);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM mcp_tokens WHERE owner_id = ?').bind(ownerId),
    env.DB.prepare(
      'INSERT INTO mcp_tokens (token_hash, owner_id, created_at) VALUES (?, ?, ?)'
    ).bind(await sha256(token), ownerId, now),
  ]);
  return token;
}

async function resetMcp(request, env, url) {
  if (request.method !== 'POST') {
    return new Response(null, {
      status: 405,
      headers: { Allow: 'POST', 'Cache-Control': 'no-store' },
    });
  }
  const owner = getOwner(request);
  if (owner.isNew) {
    return await messagePage(
      request,
      env,
      401,
      'Reset unavailable',
      'Open Your links in this browser, then reset the connector.'
    );
  }
  const token = await issueMcpToken(env, owner.id);
  const headers = new Headers({ Location: '/links', 'Cache-Control': 'no-store' });
  setMcpCookie(headers, token, url);
  return new Response(null, { status: 303, headers });
}

async function mcpEndpoint(request, env, url) {
  const cors = mcpCors(request);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  let token = '';
  try {
    token = decodeURIComponent(url.pathname.slice('/mcp/'.length));
  } catch {
    return mcpJson({ error: 'Unauthorized' }, 401, cors);
  }
  try {
    const found = await ownerForMcpToken(env, token);
    if (!found) return mcpJson({ error: 'Unauthorized' }, 401, cors);
    if (request.method !== 'POST') {
      return mcpJson({ error: 'Method not allowed' }, 405, cors, { Allow: 'POST' });
    }
    return await mcpPost(request, env, url, found.ownerId, cors, found.readOnly);
  } catch (err) {
    console.error(err);
    return rpcError(null, -32603, 'Linki could not complete that request. Please try again in a moment.', cors, 500);
  }
}

async function ownerForMcpToken(env, token) {
  if (!/^[A-Za-z0-9_-]{20,200}$/.test(token)) return null;
  const row = await env.DB.prepare('SELECT owner_id, read_only FROM mcp_tokens WHERE token_hash = ?')
    .bind(await sha256(token))
    .first();
  if (!row) return null;
  return { ownerId: row.owner_id, readOnly: row.read_only === 1 };
}

// Shared /mcp endpoint. A bearer access token is the browser that approved the
// app. From there the tools, limits, and created_via are the legacy path's.
// A read-only mcp_tokens row is also accepted here, for a directory health
// check. A normal connector token is not: that token stays on /mcp/<token>.
async function mcpBearer(request, env, url) {
  const cors = mcpCors(request);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  const header = request.headers.get('Authorization') || '';
  const match = header.match(/^Bearer\s+(\S+)\s*$/i);
  if (!match) return mcpUnauthorized(url, cors, false);
  try {
    const ownerId = await ownerForAccessToken(env, match[1], url.origin);
    if (ownerId) {
      if (request.method !== 'POST') {
        return mcpJson({ error: 'Method not allowed' }, 405, cors, { Allow: 'POST' });
      }
      return await mcpPost(request, env, url, ownerId, cors, false);
    }
    const found = await ownerForMcpToken(env, match[1]);
    if (!found || !found.readOnly) return mcpUnauthorized(url, cors, true);
    if (request.method !== 'POST') {
      return mcpJson({ error: 'Method not allowed' }, 405, cors, { Allow: 'POST' });
    }
    return await mcpPost(request, env, url, found.ownerId, cors, true);
  } catch (err) {
    console.error(err);
    return rpcError(null, -32603, 'Linki could not complete that request. Please try again in a moment.', cors, 500);
  }
}

function mcpUnauthorized(url, cors, invalidToken) {
  const metadata = `${url.origin}/.well-known/oauth-protected-resource/mcp`;
  const description = invalidToken
    ? 'This access token is missing, expired, or revoked.'
    : 'Send a bearer access token. Approve Linki in your browser, or use the MCP link on Your links.';
  const challenge = invalidToken
    ? `Bearer error="invalid_token", error_description="${description}", resource_metadata="${metadata}", scope="${OAUTH_SCOPE}"`
    : `Bearer resource_metadata="${metadata}", scope="${OAUTH_SCOPE}"`;
  return mcpJson(
    { error: invalidToken ? 'invalid_token' : 'unauthorized', error_description: description },
    401,
    cors,
    { 'WWW-Authenticate': challenge }
  );
}

async function ownerForAccessToken(env, token, origin) {
  if (!/^[A-Za-z0-9_-]{20,200}$/.test(token)) return null;
  const row = await env.DB.prepare(
    `SELECT owner_id, resource, expires_at FROM oauth_tokens
     WHERE token_hash = ? AND kind = 'access' AND rotated_at IS NULL`
  )
    .bind(await sha256(token))
    .first();
  if (!row) return null;
  if (row.expires_at <= Math.floor(Date.now() / 1000)) return null;
  if (row.resource !== `${origin}/mcp`) return null;
  return row.owner_id;
}

async function readRpcRequest(request, cors) {
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > 65536) return { response: rpcError(null, -32700, 'Parse error', cors, 400) };
  const raw = await request.text();
  if (raw.length > 65536) return { response: rpcError(null, -32700, 'Parse error', cors, 400) };
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return { response: rpcError(null, -32700, 'Parse error', cors, 400) };
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return { response: rpcError(null, -32600, 'Invalid Request', cors, 400) };
  }
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
  const id = hasId ? msg.id : null;
  if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return { response: rpcError(id, -32600, 'Invalid Request', cors, 400) };
  }
  if (hasId && id !== null && typeof id !== 'string' && typeof id !== 'number') {
    return { response: rpcError(null, -32600, 'Invalid Request', cors, 400) };
  }
  if (!hasId) {
    if (msg.method.startsWith('notifications/')) {
      return { response: new Response(null, { status: 202, headers: cors }) };
    }
    return { response: rpcError(null, -32600, 'Invalid Request', cors, 400) };
  }
  return { msg, id };
}

// tools/list still returns every tool, so a directory can see the full set.
// tools/call on a read-only token may run only these three.
const MCP_READ_ONLY_TOOLS = new Set(['list_links', 'link_report', 'clicks_summary']);
const MCP_READ_ONLY_ERROR = 'This token is read-only and cannot modify links.';

async function mcpPost(request, env, url, ownerId, cors, readOnly = false) {
  const parsed = await readRpcRequest(request, cors);
  if (parsed.response) return parsed.response;
  const { msg, id } = parsed;
  if (msg.method === 'initialize') return rpcResult(id, initializeResult(msg.params, url.origin), cors);
  if (msg.method === 'ping') return rpcResult(id, {}, cors);
  if (msg.method === 'tools/list') return rpcResult(id, { tools: MCP_TOOLS }, cors);
  if (msg.method === 'tools/call') {
    if (readOnly) {
      const name =
        msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params) ? msg.params.name : undefined;
      if (!MCP_READ_ONLY_TOOLS.has(name)) {
        return rpcResult(id, toolError(MCP_READ_ONLY_ERROR), cors);
      }
    }
    const result = await callTool(request, env, url, ownerId, msg.params);
    if (result.rpcError) return rpcError(id, result.rpcError.code, result.rpcError.message, cors);
    return rpcResult(id, result, cors);
  }
  return rpcError(id, -32601, 'Method not found', cors);
}

const MCP_PROTOCOL_VERSIONS = ['2025-03-26', '2025-06-18', '2025-11-25', '2026-07-28'];
const MCP_PROTOCOL_VERSION = '2026-07-28';

function negotiateProtocol(params) {
  const requested = params && typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
  return MCP_PROTOCOL_VERSIONS.includes(requested) ? requested : MCP_PROTOCOL_VERSION;
}

// Claude and ChatGPT read these on initialize and show them in the connector list.
// /icon.png is the same 512 PNG as /icon-512.png, so it is not listed twice.
function serverIcons(origin) {
  return [
    { src: `${origin}/icon-512.png`, mimeType: 'image/png', sizes: ['512x512'] },
    { src: `${origin}/apple-touch-icon.png`, mimeType: 'image/png', sizes: ['180x180'] },
    { src: `${origin}/favicon.svg`, mimeType: 'image/svg+xml', sizes: ['any'] },
  ];
}

function initializeResult(params, origin) {
  return {
    protocolVersion: negotiateProtocol(params),
    capabilities: { tools: {} },
    serverInfo: {
      name: 'Linki',
      title: 'Linki',
      version: '0.4.1',
      description:
        'Linki is a free link shortener with no sign-up: create short links and campaigns, read people-only click and unique counts for the browser that approved this connection, and fetch QR codes for public short links.',
      websiteUrl: origin,
      icons: serverIcons(origin),
    },
    instructions: mcpInstructions(clientElicitation(params)),
  };
}

// The model reads this on every client. Elicitation is optional and only a
// different way to ask the same question: this Worker answers in one response
// and has no session to wait on, so it does not send elicitation/create itself.
// create_link always works from the arguments it is given.
function mcpInstructions(elicitation) {
  const ask = elicitation
    ? `This client advertises elicitation. You may ask that first question with elicitation/create, and the message must be exactly "${TRACK_QUESTION}". One plain text answer, not five fields. If elicitation is declined, cancelled, or unavailable, ask the same question in chat. create_link does not wait on elicitation and works in every client: call it with the arguments the user agreed to.`
    : 'This client did not advertise elicitation. Ask that question in the chat. create_link works from the arguments you send, in every client.';
  return [
    'Create short links and read click reports for the Linki links that belong to this connector. Unique visitors are counted once per link per day. Referrers and countries are not stored.',
    `Before you create a link, ask the user ONE short question, in these words: "${TRACK_QUESTION}"`,
    'If the user says no, create the link with create_link and only the url and the name. Ask nothing else.',
    'If the user says yes, and they have not already said where and what, ask for the details in plain words, briefly and conversationally: where it is shared, what kind of post it is, which campaign, and how to tell versions apart (for example a1h1 for angle 1 hook 1). Never a five-field form. Do not say the utm_ field names to the user. Map the answers onto utm_source, utm_medium, utm_campaign, utm_content and utm_term yourself.',
    `If this connector has a saved campaign that fits, offer it in one line, in this shape: "${CAMPAIGN_OFFER}" Use the real name in place of spring-sale. One line only. If they accept, pass that name as campaign.`,
    `After you create a link that has tracking, and it did not already come from a saved campaign, offer in one line: "${SAVE_OFFER}"`,
    `${UTM_PRECEDENCE} Linki trims the values, lowercases them, and URL-encodes them. The existing query and fragment stay. A UTM key is not written twice. If utm_content is omitted while other UTM tags or a campaign are used, and the URL does not already have utm_content, Linki sets it to the short link's slug.`,
    "A saved campaign's utm_content_pattern is the user's naming logic, stored and returned as text. Example: a{angle}h{hook}-{lang} means angle 1, hook 1, Vietnamese becomes a1h1-vn. Follow it when you pick the slug and utm_content. Do not create a batch of links.",
    `Campaigns belong to this connector only. save_campaign creates or updates. Nothing is deleted. At most ${CAMPAIGN_CAP} campaigns.`,
    'When a destination is refused, create_link returns an error with message in English and message_vi in Vietnamese. Tell the user why in their language. Do not retry with a different address for the same site.',
    ask,
  ].join('\n');
}

function clientElicitation(params) {
  const caps = params && params.capabilities;
  if (!caps || typeof caps !== 'object' || Array.isArray(caps)) return false;
  const elicitation = caps.elicitation;
  return !!elicitation && typeof elicitation === 'object' && !Array.isArray(elicitation);
}

function readToolCall(params) {
  if (!params || typeof params.name !== 'string') {
    return { rpcError: { code: -32602, message: 'Invalid params' } };
  }
  if (params.arguments !== undefined) {
    if (!params.arguments || typeof params.arguments !== 'object' || Array.isArray(params.arguments)) {
      return { rpcError: { code: -32602, message: 'Invalid params' } };
    }
  }
  return { name: params.name, args: params.arguments || {} };
}

async function callTool(request, env, url, ownerId, params) {
  const call = readToolCall(params);
  if (call.rpcError) return call;
  const origin = url.origin;
  const args = call.args;
  if (call.name === 'list_links') return toolText(await reportLinks(env, origin, ownerId));
  if (call.name === 'link_report') return reportLink(env, origin, ownerId, args);
  if (call.name === 'clicks_summary') return reportSummary(env, origin, ownerId, args);
  if (call.name === 'create_link') return createFromAgent(request, env, url, ownerId, args);
  if (call.name === 'get_qr_code') return getQrCode(env, origin, args);
  if (call.name === 'save_campaign') return saveCampaign(env, ownerId, args);
  if (call.name === 'list_campaigns') return listCampaigns(env, ownerId);
  if (call.name === 'get_campaign') return getCampaign(env, ownerId, args);
  return { rpcError: { code: -32602, message: 'Unknown tool' } };
}

// Agents reach Linki from their vendor's servers, so their limit is counted per
// connector, not per network address. With no UTM arguments and no campaign,
// the destination is stored exactly as it is for the website.
async function createFromAgent(request, env, url, ownerId, args) {
  if (typeof args.url !== 'string') return toolError('url is required.');
  if (args.name !== undefined && args.name !== null && typeof args.name !== 'string') {
    return toolError('name must be text.');
  }
  const tracking = await resolveTracking(env, ownerId, args, url.hostname);
  if (tracking.error) return tracking.safety ? safetyToolError(tracking, url.origin, args.url.trim()) : toolError(tracking.error);
  const limit = CREATE_LIMITS.mcp;
  const made = await makeLink(env, {
    ownerId,
    rawUrl: args.url.trim(),
    rawName: (args.name || '').trim(),
    ownHost: url.hostname,
    creatorHash: (await sha256(`${secret(env)}|mcp|${ownerId}`)).slice(0, 32),
    limit,
    decorate: tracking.decorate || undefined,
    via: 'mcp',
    traffic: classifyTraffic(request, env),
  });
  if (made.safety) return safetyToolError(made, url.origin, args.url.trim());
  if (made.error) {
    const rule = ` A connector can create ${limit.hour} links an hour and ${limit.day} a day.`;
    return toolError(made.status === 429 ? made.error + rule : made.error);
  }
  const body = {
    slug: made.code,
    short_url: `${url.origin}/${made.code}`,
    destination: made.destination,
    qr_png_url: `${url.origin}/qr/${made.code}.png`,
    qr_svg_url: `${url.origin}/qr/${made.code}.svg`,
    scan_url: `${url.origin}/q/${made.code}`,
  };
  if (made.taken) {
    body.note = `The name "${made.taken}" was already taken, so a short ending was added.`;
  }
  if (tracking.decorate) {
    body.utm = utmFromDestination(made.destination);
    if (tracking.campaign) {
      body.campaign = tracking.campaign.name;
      if (tracking.campaign.utm_content_pattern) {
        body.utm_content_pattern = tracking.campaign.utm_content_pattern;
      }
    }
  }
  return toolText(body);
}

// Public, like the QR image: any slug that is live, whoever owns it. format
// png also returns the image itself, so a chat client can show it. svg (the
// default) returns the URLs only.
async function getQrCode(env, origin, args) {
  const format = args.format === undefined || args.format === null ? 'svg' : args.format;
  if (format !== 'svg' && format !== 'png') return toolError('format must be svg or png.');
  const code = typeof args.slug === 'string' ? args.slug.trim().toLowerCase() : '';
  if (!CODE_RE.test(code)) return toolError('Link not found.');
  const link = await findPublicLink(env, code);
  if (!linkIsServable(link)) return toolError('Link not found.');
  const data = {
    slug: code,
    scan_url: `${origin}/q/${code}`,
    svg_url: `${origin}/qr/${code}.svg`,
    png_url: `${origin}/qr/${code}.png`,
  };
  const result = toolText(data);
  if (format === 'png') {
    const png = await renderQrPng(data.scan_url);
    let binary = '';
    for (let i = 0; i < png.length; i += 0x8000) binary += String.fromCharCode(...png.subarray(i, i + 0x8000));
    result.content.push({ type: 'image', data: btoa(binary), mimeType: 'image/png' });
  }
  return result;
}

// Returns { decorate, campaign } when this call adds tags, { decorate: null }
// when it does not, or { error }. A missing campaign does not create a link.
async function resolveTracking(env, ownerId, args, ownHost) {
  const asked = UTM_KEYS.filter((key) => args[key] !== undefined);
  const campaignArg = args.campaign !== undefined;
  if (!asked.length && !campaignArg) return { decorate: null };

  const explicit = {};
  for (const key of asked) {
    const parsed = checkUtmValue(args[key], key);
    if (parsed.error) return parsed;
    explicit[key] = parsed.value;
  }
  let campaignName = '';
  if (campaignArg) {
    const named = checkCampaignName(args.campaign, 'campaign');
    if (named.error) return named;
    campaignName = named.name;
  }

  // Same order as makeLink: a bad URL or name is reported before a campaign lookup.
  const checked = checkDestination(args.url.trim(), ownHost);
  if (checked.error) return checked;
  const nameCheck = checkName(typeof args.name === 'string' ? args.name.trim() : '');
  if (nameCheck.error) return nameCheck;

  let campaign = null;
  if (campaignName) {
    campaign = await campaignByName(env, ownerId, campaignName);
    if (!campaign) return { error: `No campaign named "${campaignName}".` };
  }

  // Campaign values first, then explicit arguments. A key left out of both
  // stays on the URL. utm_content falls back to the slug only when it is still empty.
  const tags = {};
  if (campaign) {
    tags.utm_source = campaign.utm_source;
    tags.utm_medium = campaign.utm_medium;
    tags.utm_campaign = campaign.utm_campaign;
  }
  for (const key of UTM_KEYS) {
    if (Object.prototype.hasOwnProperty.call(explicit, key)) tags[key] = explicit[key];
  }
  const contentSet =
    Object.prototype.hasOwnProperty.call(explicit, 'utm_content') || queryHasUtm(checked.destination, 'utm_content');
  if (!contentSet) delete tags.utm_content;

  return {
    campaign,
    decorate(code, base) {
      const applied = { ...tags };
      if (!contentSet) applied.utm_content = code;
      const destination = mergeUtm(base, applied);
      if (destination.length > MAX_URL_LENGTH) {
        return { error: 'That URL is too long once the tracking tags are added.' };
      }
      return { destination };
    },
  };
}

function checkUtmValue(raw, label) {
  if (typeof raw !== 'string') return { error: `${label} must be text.` };
  const value = raw.trim().toLowerCase();
  if (!value) return { error: `${label} is empty.` };
  if (value.length > UTM_VALUE_MAX) {
    return { error: `${label} is too long. ${UTM_VALUE_MAX} characters at most.` };
  }
  if (!UTM_VALUE_RE.test(value)) {
    return { error: `${label} can use letters, numbers, spaces, and - _ . ~ + only.` };
  }
  return { value };
}

function checkCampaignName(raw, label) {
  if (raw === undefined) return { error: `${label} is required.` };
  if (typeof raw !== 'string') return { error: `${label} must be text.` };
  const name = raw.trim().toLowerCase();
  if (!name) return { error: `${label} is empty.` };
  if (name.length > CAMPAIGN_NAME_MAX || !CAMPAIGN_NAME_RE.test(name)) {
    return {
      error: `${label} should be letters, numbers and hyphens, like spring-sale. ${CAMPAIGN_NAME_MAX} characters at most.`,
    };
  }
  return { name };
}

function checkPattern(raw) {
  if (raw === null || raw === '') return { value: null };
  if (typeof raw !== 'string') return { error: 'utm_content_pattern must be text.' };
  const value = raw.trim().toLowerCase();
  if (!value) return { value: null };
  if (value.length > PATTERN_MAX || !PATTERN_RE.test(value)) {
    return {
      error: 'utm_content_pattern can use letters, numbers, hyphens, underscores, and {placeholders} such as {angle}. 80 characters at most.',
    };
  }
  return { value };
}

function checkNotes(raw) {
  if (raw === null || raw === '') return { value: null };
  if (typeof raw !== 'string') return { error: 'notes must be text.' };
  const value = raw.trim();
  if (!value) return { value: null };
  if (value.length > NOTES_MAX) return { error: `notes is too long. ${NOTES_MAX} characters at most.` };
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) {
    return { error: 'notes cannot include control characters.' };
  }
  return { value };
}

// Rebuild the query so keys we set appear once, at the end, percent-encoded.
// Every other parameter and the fragment are copied through unchanged.
function mergeUtm(href, tags) {
  const url = new URL(href);
  const hash = url.hash;
  const query = url.search.startsWith('?') ? url.search.slice(1) : '';
  const drop = new Set(Object.keys(tags));
  const kept = [];
  if (query) {
    for (const part of query.split('&')) {
      if (!part) continue;
      const key = safeDecode(part.split('=')[0]).toLowerCase();
      if (drop.has(key)) continue;
      kept.push(part);
    }
  }
  for (const key of UTM_KEYS) {
    if (Object.prototype.hasOwnProperty.call(tags, key)) {
      kept.push(`${key}=${encodeURIComponent(tags[key])}`);
    }
  }
  const search = kept.length ? `?${kept.join('&')}` : '';
  // http(s) origins are real. An app scheme's origin is the string "null".
  const prefix = url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : `${url.protocol}//${url.host}`;
  return `${prefix}${url.pathname}${search}${hash}`;
}

function queryHasUtm(href, key) {
  const url = new URL(href);
  const query = url.search.startsWith('?') ? url.search.slice(1) : '';
  if (!query) return false;
  for (const part of query.split('&')) {
    if (!part) continue;
    if (safeDecode(part.split('=')[0]).toLowerCase() === key) return true;
  }
  return false;
}

function utmFromDestination(href) {
  const url = new URL(href);
  const out = {};
  for (const key of UTM_KEYS) {
    const values = url.searchParams.getAll(key);
    if (values.length) out[key] = values[values.length - 1];
  }
  return out;
}

function safeDecode(text) {
  try {
    return decodeURIComponent(String(text).replace(/\+/g, ' '));
  } catch {
    return String(text);
  }
}

const CAMPAIGN_SELECT =
  'name, utm_source, utm_medium, utm_campaign, utm_content_pattern, notes, created_at, updated_at';

function campaignByName(env, ownerId, name) {
  return env.DB.prepare(
    `SELECT ${CAMPAIGN_SELECT} FROM campaigns WHERE owner_id = ? AND name = ? LIMIT 1`
  )
    .bind(ownerId, name)
    .first();
}

function campaignJson(row) {
  return {
    name: row.name,
    utm_source: row.utm_source,
    utm_medium: row.utm_medium,
    utm_campaign: row.utm_campaign,
    utm_content_pattern: row.utm_content_pattern || null,
    notes: row.notes || null,
    created: isoFromUnix(row.created_at),
    updated: isoFromUnix(row.updated_at),
  };
}

async function saveCampaign(env, ownerId, args) {
  const named = checkCampaignName(args.name, 'name');
  if (named.error) return toolError(named.error);
  for (const key of ['utm_source', 'utm_medium', 'utm_campaign']) {
    if (args[key] === undefined) return toolError(`${key} is required.`);
    const parsed = checkUtmValue(args[key], key);
    if (parsed.error) return toolError(parsed.error);
    args[key] = parsed.value;
  }
  const existing = await campaignByName(env, ownerId, named.name);
  let pattern;
  if (args.utm_content_pattern === undefined) {
    pattern = existing ? existing.utm_content_pattern : null;
  } else {
    const parsed = checkPattern(args.utm_content_pattern);
    if (parsed.error) return toolError(parsed.error);
    pattern = parsed.value;
  }
  let notes;
  if (args.notes === undefined) {
    notes = existing ? existing.notes : null;
  } else {
    const parsed = checkNotes(args.notes);
    if (parsed.error) return toolError(parsed.error);
    notes = parsed.value;
  }
  const now = Math.floor(Date.now() / 1000);
  if (!existing) {
    const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM campaigns WHERE owner_id = ?')
      .bind(ownerId)
      .first();
    if (Number(count.n) >= CAMPAIGN_CAP) {
      return toolError(`You can save ${CAMPAIGN_CAP} campaigns. This connector already has ${CAMPAIGN_CAP}.`);
    }
    try {
      await env.DB.prepare(
        `INSERT INTO campaigns
           (owner_id, name, utm_source, utm_medium, utm_campaign, utm_content_pattern, notes, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(ownerId, named.name, args.utm_source, args.utm_medium, args.utm_campaign, pattern, notes, now, now)
        .run();
    } catch (err) {
      if (!/UNIQUE|constraint/i.test(String(err && err.message))) throw err;
      return toolError(`A campaign named "${named.name}" was just saved. Fetch it and update it if you need to.`);
    }
  } else {
    await env.DB.prepare(
      `UPDATE campaigns
       SET utm_source = ?, utm_medium = ?, utm_campaign = ?, utm_content_pattern = ?, notes = ?, updated_at = ?
       WHERE owner_id = ? AND name = ?`
    )
      .bind(args.utm_source, args.utm_medium, args.utm_campaign, pattern, notes, now, ownerId, named.name)
      .run();
  }
  return toolText({
    saved: existing ? 'updated' : 'created',
    ...campaignJson({
      name: named.name,
      utm_source: args.utm_source,
      utm_medium: args.utm_medium,
      utm_campaign: args.utm_campaign,
      utm_content_pattern: pattern,
      notes,
      created_at: existing ? existing.created_at : now,
      updated_at: now,
    }),
  });
}

async function listCampaigns(env, ownerId) {
  const { results } = await env.DB.prepare(
    `SELECT ${CAMPAIGN_SELECT} FROM campaigns
     WHERE owner_id = ?
     ORDER BY updated_at DESC, name ASC
     LIMIT ?`
  )
    .bind(ownerId, CAMPAIGN_CAP)
    .all();
  return toolText({ campaigns: results.map(campaignJson) });
}

async function getCampaign(env, ownerId, args) {
  const named = checkCampaignName(args.name, 'name');
  if (named.error) return toolError(named.error);
  const row = await campaignByName(env, ownerId, named.name);
  if (!row) return toolError(`No campaign named "${named.name}".`);
  return toolText(campaignJson(row));
}

async function reportLinks(env, origin, ownerId) {
  const { results } = await env.DB.prepare(
    `SELECT l.code, l.destination, l.label, l.created_at,
            COUNT(c.id) AS click_count,
            COUNT(DISTINCT c.visitor_hash) AS uniques,
            COALESCE(SUM(CASE WHEN c.src = 'qr' THEN 1 ELSE 0 END), 0) AS qr_scans
     FROM links l
     LEFT JOIN clicks c ON c.code = l.code AND ${humanClicks('c')}
     WHERE l.owner_id = ?
     GROUP BY l.code
     ORDER BY l.created_at DESC, l.rowid DESC
     LIMIT 201`
  )
    .bind(ownerId)
    .all();
  const truncated = results.length > 200;
  return {
    ...(truncated ? { truncated: true } : {}),
    links: (truncated ? results.slice(0, 200) : results).map((row) => linkSummary(row, origin, true)),
  };
}

const PEOPLE_NOTE =
  'Clicks count people only: human, plus older clicks with no label. excluded is how many clicks were left out as bot, datacenter or internal.';

async function reportLink(env, origin, ownerId, args) {
  const daysResult = readDays(args.days, 30);
  if (daysResult.error) return toolError(daysResult.error);
  const include = readIncludeAll(args.include_all);
  if (include.error) return toolError(include.error);
  const slug = typeof args.slug === 'string' ? args.slug.toLowerCase() : '';
  if (!CODE_RE.test(slug)) return toolError('Link not found.');
  const link = await env.DB.prepare(
    'SELECT code, destination, label FROM links WHERE code = ? AND owner_id = ?'
  )
    .bind(slug, ownerId)
    .first();
  if (!link) return toolError('Link not found.');
  const range = dayRange(daysResult.days);
  const { results } = await env.DB.prepare(
    `SELECT ts / 86400 AS day, COUNT(*) AS clicks, COUNT(DISTINCT visitor_hash) AS uniques
     FROM clicks WHERE code = ? AND ts >= ? AND ${humanClicks()} GROUP BY day`
  )
    .bind(slug, range.since)
    .all();
  const scans = await env.DB.prepare(
    `SELECT COUNT(*) AS clicks FROM clicks WHERE code = ? AND ts >= ? AND src = 'qr' AND ${humanClicks()}`
  )
    .bind(slug, range.since)
    .first();
  const byDay = new Map(results.map((row) => [Number(row.day), row]));
  const daily = [];
  for (let day = range.start; day <= range.today; day++) {
    const row = byDay.get(day);
    daily.push({
      date: isoFromDay(day),
      clicks: row ? Number(row.clicks) : 0,
      unique_visitors: row ? Number(row.uniques) : 0,
    });
  }
  const counts = await trafficCounts(
    env,
    `SELECT COALESCE(traffic, 'unknown') AS label, COUNT(*) AS clicks
     FROM clicks WHERE code = ? AND ts >= ? GROUP BY COALESCE(traffic, 'unknown')`,
    [slug, range.since]
  );
  return toolText({
    slug: link.code,
    short_url: `${origin}/${link.code}`,
    destination: link.destination,
    label: link.label || null,
    days: daysResult.days,
    from: isoFromDay(range.start),
    to: isoFromDay(range.today),
    clicks: daily.reduce((sum, day) => sum + day.clicks, 0),
    qr_scans: Number(scans.clicks),
    unique_visitors: daily.reduce((sum, day) => sum + day.unique_visitors, 0),
    daily,
    excluded: excludedClicks(counts),
    ...(include.includeAll ? { by_traffic: counts } : {}),
    note: `Unique visitors are counted once per day. ${PEOPLE_NOTE} Referrers and countries are not stored.`,
  });
}

async function reportSummary(env, origin, ownerId, args) {
  const daysResult = readDays(args.days, 7);
  if (daysResult.error) return toolError(daysResult.error);
  const include = readIncludeAll(args.include_all);
  if (include.error) return toolError(include.error);
  const range = dayRange(daysResult.days);
  const { results } = await env.DB.prepare(
    `SELECT l.code, l.destination, l.label, l.created_at,
            COUNT(c.id) AS clicks,
            COUNT(DISTINCT c.visitor_hash) AS uniques,
            COALESCE(SUM(CASE WHEN c.src = 'qr' THEN 1 ELSE 0 END), 0) AS qr_scans
     FROM links l
     LEFT JOIN clicks c ON c.code = l.code AND c.ts >= ? AND ${humanClicks('c')}
     WHERE l.owner_id = ?
     GROUP BY l.code
     ORDER BY clicks DESC, l.created_at DESC`
  )
    .bind(range.since, ownerId)
    .all();
  const links = results.map((row) => linkSummary(row, origin, false));
  const counts = await trafficCounts(
    env,
    `SELECT COALESCE(c.traffic, 'unknown') AS label, COUNT(*) AS clicks
     FROM clicks c
     JOIN links l ON l.code = c.code
     WHERE l.owner_id = ? AND c.ts >= ?
     GROUP BY COALESCE(c.traffic, 'unknown')`,
    [ownerId, range.since]
  );
  return toolText({
    days: daysResult.days,
    from: isoFromDay(range.start),
    to: isoFromDay(range.today),
    clicks: links.reduce((sum, link) => sum + link.clicks, 0),
    qr_scans: links.reduce((sum, link) => sum + link.qr_scans, 0),
    unique_visitors: links.reduce((sum, link) => sum + link.unique_visitors, 0),
    links,
    excluded: excludedClicks(counts),
    ...(include.includeAll ? { by_traffic: counts } : {}),
    note: `Unique visitors are counted once per link per day, so one person who opens two links counts twice. ${PEOPLE_NOTE} Referrers and countries are not stored.`,
  });
}

const TRAFFIC_KEYS = ['human', 'unknown', 'bot', 'datacenter', 'internal'];

async function trafficCounts(env, sql, binds) {
  const { results } = await env.DB.prepare(sql).bind(...binds).all();
  const counts = { human: 0, unknown: 0, bot: 0, datacenter: 0, internal: 0 };
  for (const row of results) {
    const key = TRAFFIC_KEYS.includes(row.label) ? row.label : 'unknown';
    counts[key] += Number(row.clicks);
  }
  return counts;
}

function excludedClicks(counts) {
  return { bot: counts.bot, datacenter: counts.datacenter, internal: counts.internal };
}

function readIncludeAll(value) {
  if (value === undefined || value === false) return { includeAll: false };
  if (value === true) return { includeAll: true };
  return { error: 'include_all must be true or false.' };
}

function linkSummary(row, origin, allTime) {
  return {
    slug: row.code,
    short_url: `${origin}/${row.code}`,
    destination: row.destination,
    label: row.label || null,
    ...(allTime ? { created: isoFromUnix(row.created_at) } : {}),
    clicks: Number(allTime ? row.click_count : row.clicks),
    qr_scans: Number(row.qr_scans || 0),
    unique_visitors: Number(row.uniques),
  };
}

function readDays(value, fallback) {
  if (value === undefined) return { days: fallback };
  const n =
    typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 365) {
    return { error: 'days must be an integer from 1 to 365.' };
  }
  return { days: n };
}

function dayRange(days) {
  const today = Math.floor(Date.now() / 86400000);
  const start = today - (days - 1);
  return { today, start, since: start * 86400 };
}

function isoFromDay(dayNumber) {
  return new Date(dayNumber * 86400000).toISOString().slice(0, 10);
}

function isoFromUnix(seconds) {
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

function toolText(data) {
  return {
    resultType: 'complete',
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

function toolError(text) {
  return { resultType: 'complete', content: [{ type: 'text', text }], isError: true };
}

function mcpCors(request) {
  const origin = request.headers.get('Origin');
  return {
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers':
      'Content-Type, Accept, Authorization, MCP-Protocol-Version, Mcp-Session-Id, Mcp-Method, Mcp-Name, Last-Event-ID',
    'Access-Control-Expose-Headers': 'WWW-Authenticate, Mcp-Session-Id',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function mcpJson(body, status, cors, extra) {
  const headers = new Headers(cors);
  headers.set('Content-Type', 'application/json');
  headers.set('Cache-Control', 'no-store');
  if (extra) {
    for (const [key, value] of Object.entries(extra)) headers.set(key, value);
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function rpcResult(id, result, cors) {
  return mcpJson({ jsonrpc: '2.0', id, result }, 200, cors);
}

function rpcError(id, code, message, cors, status = 200) {
  return mcpJson({ jsonrpc: '2.0', id, error: { code, message } }, status, cors);
}

function base64url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

// ---------- helpers ----------

let warnedAboutSecret = false;

function secret(env) {
  if (env.HASH_SECRET) return env.HASH_SECRET;
  if (!warnedAboutSecret) {
    warnedAboutSecret = true;
    console.error(
      'HASH_SECRET is not set, so visitor hashes use a public fallback. Set it with: wrangler secret put HASH_SECRET'
    );
  }
  return 'local-dev-secret';
}

async function sha256(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function esc(value) {
  return String(value).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );
}

// Body copy that must match a spec sentence. Apostrophes stay, so a quote of
// the raw HTML is the same string as the JSON-LD.
function markup(value) {
  return String(value).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
}

// Attribute text. A double-quoted attribute can keep an apostrophe.
function attr(value) {
  return String(value).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}

function faqDetails(items) {
  return `<details class="faq"><summary>Câu hỏi thường gặp</summary>${faqRows(items, 'h3', true)}</details>`;
}

function jsonLdScripts(blocks, nonce) {
  if (!blocks || !blocks.length) return '';
  return blocks
    .map((block) => {
      const json = JSON.stringify(block).replace(/</g, '\\u003c');
      return `<script type="application/ld+json" nonce="${nonce}">${json}</script>`;
    })
    .join('\n');
}

// One entity for the product and the organisation. / and /vi share those two
// objects; each page then adds its own WebPage. The description is the English
// line on both pages. featureList is the live English list.
const LINKI_FEATURES = [
  'No sign-up or email',
  'Free custom short link names',
  'Free daily clicks and daily unique visitors per link (bots and link previews not counted)',
  'Plain 302 redirect, no ad page',
  'Links do not expire',
  'Works with Claude, ChatGPT and Cursor via MCP',
];

function linkiGraph(origin, vi = false) {
  const id = `${origin}/#linki`;
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': ['Organization', 'SoftwareApplication'],
        '@id': id,
        name: 'Linki',
        alternateName: ['linki.ing', 'Linki link shortener'],
        url: `${origin}/`,
        logo: `${origin}/icon-512.png`,
        image: `${origin}/og.png`,
        sameAs: [REPO_URL],
        description: EN_LINE,
        disambiguatingDescription:
          'Not related to the Linki bookmark app, the Linki SEO tool, Linki Vietnam logistics, or Linkly.',
        applicationCategory: 'UtilitiesApplication',
        operatingSystem: 'Web',
        inLanguage: ['en', 'vi'],
        license: 'https://opensource.org/licenses/MIT',
        offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
        featureList: LINKI_FEATURES,
      },
      {
        '@type': 'WebSite',
        '@id': `${origin}/#website`,
        name: SITE_NAME,
        url: `${origin}/`,
        inLanguage: ['en', 'vi'],
        publisher: { '@id': id },
      },
      {
        '@type': 'WebPage',
        '@id': vi ? `${origin}/vi#page` : `${origin}/#page`,
        url: vi ? `${origin}/vi` : `${origin}/`,
        name: vi ? VI_TITLE : HOME_TITLE,
        inLanguage: vi ? 'vi' : 'en',
        dateModified: vi ? '2026-12-14' : '2026-12-07',
        about: { '@id': id },
        isPartOf: { '@id': `${origin}/#website` },
      },
    ],
  };
}

function faqLd(lang, items) {
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    inLanguage: lang,
    mainEntity: items.map(([name, text]) => ({
      '@type': 'Question',
      name,
      acceptedAnswer: { '@type': 'Answer', text },
    })),
  };
}

function faqWebPage(origin) {
  return {
    '@context': 'https://schema.org',
    '@type': 'WebPage',
    '@id': `${origin}/faq#page`,
    url: `${origin}/faq`,
    name: FAQ_LD_NAME,
    inLanguage: 'en',
    dateModified: HOWTO_DATE,
    about: { '@id': `${origin}/#linki` },
    isPartOf: { '@id': `${origin}/#website` },
  };
}

// The comparison table is the answer, so these pages get a WebPage only.
function vsBitlyWebPage(origin, vi) {
  const path = vi ? '/vi/vs/bitly' : '/vs/bitly';
  return {
    '@context': 'https://schema.org',
    '@type': 'WebPage',
    '@id': `${origin}${path}#page`,
    url: `${origin}${path}`,
    name: vi ? `Linki và Bitly — ${SITE_NAME}` : `Linki vs Bitly — ${SITE_NAME}`,
    inLanguage: vi ? 'vi' : 'en',
    dateModified: HOWTO_DATE,
    about: { '@id': `${origin}/#linki` },
    isPartOf: { '@id': `${origin}/#website` },
  };
}

function vsTinyurlWebPage(origin, vi) {
  const path = vi ? '/vi/vs/tinyurl' : '/vs/tinyurl';
  return {
    '@context': 'https://schema.org',
    '@type': 'WebPage',
    '@id': `${origin}${path}#page`,
    url: `${origin}${path}`,
    name: vi ? `Linki và TinyURL — ${SITE_NAME}` : `Linki vs TinyURL — ${SITE_NAME}`,
    inLanguage: vi ? 'vi' : 'en',
    dateModified: HOWTO_DATE,
    about: { '@id': `${origin}/#linki` },
    isPartOf: { '@id': `${origin}/#website` },
  };
}

// Keep the last two words together. text-wrap balances the lines in current
// browsers; this is the fallback for browsers that ignore it.
function noOrphan(text) {
  return String(text).replace(/ ([^ ]+)\s*$/, '\u00A0$1');
}

function truncate(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatDate(unixSeconds) {
  const d = new Date(unixSeconds * 1000);
  return `${d.getUTCDate()}\u00A0${MONTHS[d.getUTCMonth()]}\u00A0${d.getUTCFullYear()}`;
}

function formatDay(dayNumber) {
  const d = new Date(dayNumber * 86400000);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

// ---------- oauth 2.1 ----------

// One shared MCP address, https://<host>/mcp. The host comes from the request,
// so linki.ing, the workers.dev hostname, and staging all work.
// Codes last 10 minutes. Access tokens last an hour. Refresh tokens last 90
// days and rotate. Only SHA-256 hashes are stored, the same way mcp_tokens works.
const OAUTH_CODE_TTL = 600;
const OAUTH_ACCESS_TTL = 3600;
const OAUTH_REFRESH_TTL = 90 * 86400;
const OAUTH_CONSENT_TTL = 600;
const OAUTH_SCOPE = 'links';

function isOauthDiscovery(path) {
  return (
    path === '/.well-known/oauth-protected-resource' ||
    path === '/.well-known/oauth-protected-resource/mcp' ||
    path === '/.well-known/oauth-authorization-server'
  );
}

function oauthVerb(request) {
  return request.method === 'HEAD' ? 'GET' : request.method;
}

function oauthCors(cache) {
  return {
    'Content-Type': 'application/json',
    'Cache-Control': cache,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, Accept',
    'Access-Control-Max-Age': '86400',
    'X-Content-Type-Options': 'nosniff',
  };
}

function oauthJson(body, status, extra, cache = 'no-store') {
  const headers = new Headers(oauthCors(cache));
  if (extra) {
    for (const [key, value] of Object.entries(extra)) headers.set(key, value);
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function oauthEmpty(status, extra) {
  const headers = new Headers(oauthCors('no-store'));
  headers.delete('Content-Type');
  if (extra) {
    for (const [key, value] of Object.entries(extra)) headers.set(key, value);
  }
  return new Response(null, { status, headers });
}

function oauthError(status, error, description, extra) {
  return oauthJson({ error, error_description: description }, status, extra);
}

function oauthDiscovery(request, url, path) {
  if (request.method === 'OPTIONS') return oauthEmpty(204);
  if (oauthVerb(request) !== 'GET') {
    return oauthError(405, 'invalid_request', 'This address only answers GET.', { Allow: 'GET' });
  }
  const origin = url.origin;
  const resource = `${origin}/mcp`;
  if (path.startsWith('/.well-known/oauth-protected-resource')) {
    return oauthJson(
      {
        resource,
        authorization_servers: [origin],
        bearer_methods_supported: ['header'],
        scopes_supported: [OAUTH_SCOPE],
        resource_name: 'Linki',
      },
      200,
      null,
      'public, max-age=300'
    );
  }
  return oauthJson(
    {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      client_id_metadata_document_supported: true,
      scopes_supported: [OAUTH_SCOPE],
    },
    200,
    null,
    'public, max-age=300'
  );
}

function redirectAllowed(raw) {
  if (typeof raw !== 'string' || raw.length < 8 || raw.length > 500) return false;
  if (raw !== raw.trim() || /\s/.test(raw)) return false;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.hash || parsed.username || parsed.password) return false;
  if (parsed.protocol === 'https:') return true;
  if (parsed.protocol !== 'http:') return false;
  const host = parsed.hostname;
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}

function cleanClientName(raw) {
  const name = typeof raw === 'string' ? raw.replace(/[\u0000-\u001f\u007f]/g, '').trim() : '';
  return name ? name.slice(0, 80) : 'An app';
}

function grantsOk(value) {
  return Array.isArray(value) && value.length > 0 && value.every((item) => item === 'authorization_code' || item === 'refresh_token');
}

function responsesOk(value) {
  return Array.isArray(value) && value.length > 0 && value.every((item) => item === 'code');
}

async function oauthRegister(request, env) {
  if (request.method === 'OPTIONS') return oauthEmpty(204);
  if (request.method !== 'POST') {
    return oauthError(405, 'invalid_request', 'Send a POST with the app registration.', { Allow: 'POST' });
  }
  try {
    const declared = Number(request.headers.get('Content-Length') || 0);
    if (declared > 16384) return oauthError(400, 'invalid_client_metadata', 'That registration is too large.');
    const raw = await request.text();
    if (raw.length > 16384) return oauthError(400, 'invalid_client_metadata', 'That registration is too large.');
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return oauthError(400, 'invalid_client_metadata', 'Registration must be JSON.');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return oauthError(400, 'invalid_client_metadata', 'Registration must be a JSON object.');
    }
    if (body.client_secret) {
      return oauthError(400, 'invalid_client_metadata', 'Linki does not use client secrets. Register a public app.');
    }
    if (body.token_endpoint_auth_method !== undefined && body.token_endpoint_auth_method !== 'none') {
      return oauthError(400, 'invalid_client_metadata', 'Linki only registers public apps. token_endpoint_auth_method must be none.');
    }
    if (body.grant_types !== undefined && !grantsOk(body.grant_types)) {
      return oauthError(400, 'invalid_client_metadata', 'grant_types can only include authorization_code and refresh_token.');
    }
    if (body.response_types !== undefined && !responsesOk(body.response_types)) {
      return oauthError(400, 'invalid_client_metadata', 'response_types can only include code.');
    }
    if (!Array.isArray(body.redirect_uris) || body.redirect_uris.length < 1 || body.redirect_uris.length > 10) {
      return oauthError(400, 'invalid_redirect_uri', 'redirect_uris must list 1 to 10 https addresses, or http on localhost or 127.0.0.1.');
    }
    for (const uri of body.redirect_uris) {
      if (!redirectAllowed(uri)) {
        return oauthError(400, 'invalid_redirect_uri', 'Each redirect URI must be https, or http on localhost or 127.0.0.1. Fragments are not allowed.');
      }
    }
    const name = cleanClientName(body.client_name);
    const clientId = base64url(crypto.getRandomValues(new Uint8Array(16)));
    const now = Math.floor(Date.now() / 1000);
    await env.DB.prepare(
      'INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created_at) VALUES (?, ?, ?, ?)'
    )
      .bind(clientId, name, JSON.stringify(body.redirect_uris), now)
      .run();
    return oauthJson(
      {
        client_id: clientId,
        client_name: name,
        redirect_uris: body.redirect_uris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      },
      201
    );
  } catch (err) {
    console.error(err);
    return oauthError(500, 'server_error', 'Linki could not register that app. Please try again in a moment.');
  }
}

function metadataUrlAllowed(raw) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) return false;
  if (!parsed.pathname || parsed.pathname === '/') return false;
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    return false;
  }
  return !isBlockedAddress(host);
}

function isBlockedAddress(host) {
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (bare === '::1' || bare === '0.0.0.0') return true;
  const parts = bare.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return false;
  const nums = parts.map(Number);
  if (nums.some((part) => part > 255)) return true;
  const [a, b] = nums;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

async function readStoredClient(env, clientId) {
  const row = await env.DB.prepare(
    'SELECT client_id, client_name, redirect_uris FROM oauth_clients WHERE client_id = ?'
  )
    .bind(clientId)
    .first();
  if (!row) return null;
  let uris;
  try {
    uris = JSON.parse(row.redirect_uris);
  } catch {
    return null;
  }
  if (!Array.isArray(uris)) return null;
  return { client_id: row.client_id, client_name: row.client_name, redirect_uris: uris };
}

// client_id may be an https URL whose JSON lists redirect_uris (Client ID
// Metadata Documents). The document's client_id must equal that URL.
async function fetchClientMetadata(env, clientId) {
  if (!metadataUrlAllowed(clientId)) return null;
  let response;
  try {
    response = await fetch(clientId, {
      method: 'GET',
      redirect: 'manual',
      headers: { Accept: 'application/json', 'User-Agent': 'Linki' },
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    console.error('client metadata fetch failed');
    return null;
  }
  if (!response || response.status !== 200) return null;
  const type = (response.headers.get('Content-Type') || '').toLowerCase();
  if (!type.includes('application/json')) return null;
  const length = Number(response.headers.get('Content-Length') || 0);
  if (length > 65536) return null;
  const raw = await response.text();
  if (raw.length > 65536) return null;
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.client_id !== clientId) return null;
  if (!Array.isArray(doc.redirect_uris)) return null;
  const redirectUris = [];
  for (const uri of doc.redirect_uris) {
    if (redirectAllowed(uri) && !redirectUris.includes(uri)) redirectUris.push(uri);
    if (redirectUris.length >= 10) break;
  }
  if (!redirectUris.length) return null;
  const name = cleanClientName(doc.client_name);
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare(
    `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(client_id) DO UPDATE SET
       client_name = excluded.client_name,
       redirect_uris = excluded.redirect_uris,
       created_at = excluded.created_at`
  )
    .bind(clientId, name, JSON.stringify(redirectUris), now)
    .run();
  return { client_id: clientId, client_name: name, redirect_uris: redirectUris, logo_uri: publicLogo(doc.logo_uri) };
}

async function resolveClient(env, clientId) {
  if (typeof clientId !== 'string' || clientId.length < 8 || clientId.length > 512) return null;
  if (clientId.startsWith('https://')) return fetchClientMetadata(env, clientId);
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(clientId)) return null;
  return readStoredClient(env, clientId);
}

function readState(raw) {
  if (raw === null || raw === undefined || raw === '') return { state: null };
  if (typeof raw !== 'string' || raw.length > 1024 || /[\u0000-\u001f\u007f]/.test(raw)) return { error: true };
  return { state: raw };
}

function redirectWithParams(uri, params) {
  const target = new URL(uri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') target.searchParams.set(key, value);
  }
  return target.toString();
}

function oauthRedirectError(redirectUri, state, error, description) {
  const headers = new Headers({
    Location: redirectWithParams(redirectUri, { error, error_description: description, state: state || undefined }),
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
  });
  return new Response(null, { status: 302, headers });
}

function setOauthCsrf(headers, token, url) {
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  headers.append(
    'Set-Cookie',
    `oauth_csrf=${token}; Path=/oauth/authorize; Max-Age=${OAUTH_CONSENT_TTL}; HttpOnly; SameSite=Lax${secure}`
  );
}

function clearOauthCsrf(headers, url) {
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  headers.append(
    'Set-Cookie',
    `oauth_csrf=; Path=/oauth/authorize; Max-Age=0; HttpOnly; SameSite=Lax${secure}`
  );
}

async function startConsent(env, fields) {
  const token = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare(
    `INSERT INTO oauth_consents
       (token_hash, client_id, redirect_uri, code_challenge, state, resource, scope, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      await sha256(token),
      fields.client_id,
      fields.redirect_uri,
      fields.code_challenge,
      fields.state,
      fields.resource,
      fields.scope,
      now + OAUTH_CONSENT_TTL,
      now
    )
    .run();
  return token;
}

async function consumeConsent(env, tokenHash) {
  return env.DB.prepare(
    `DELETE FROM oauth_consents WHERE token_hash = ? AND expires_at > ?
     RETURNING client_id, redirect_uri, code_challenge, state, resource, scope`
  )
    .bind(tokenHash, Math.floor(Date.now() / 1000))
    .first();
}

// A CSP host-source can name a DNS name or an IPv4 address, including a port.
// It cannot name an IPv6 address. Those redirects use a normal page instead
// of a 302, so form-action never has to allow them.
function cspFormSource(redirectUri) {
  let parsed;
  try {
    parsed = new URL(redirectUri);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(parsed.hostname)) return '';
  if (parsed.hostname.includes('..')) return '';
  const origin = parsed.origin;
  if (!/^https?:\/\/[A-Za-z0-9.-]+(?::[0-9]+)?$/.test(origin)) return '';
  return origin;
}

function publicLogo(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\u0000-\u001f\u007f\s]/.test(trimmed)) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return '';
  }
  if (parsed.username || parsed.password || parsed.hash) return '';
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
  return parsed.href;
}

// Same hosts as img-src in contentSecurityPolicy. A client logo on any other
// host is left out, so the page does not need a wider img-src.
function imgSrcAllows(raw, pageUrl) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  if (parsed.origin === pageUrl.origin) return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  if (parsed.protocol !== 'https:' || parsed.port) return false;
  const host = parsed.hostname.toLowerCase();
  return host.endsWith('.google-analytics.com') || host.endsWith('.googletagmanager.com');
}

function consentMark(name, logoUrl) {
  if (logoUrl) return `<img src="${esc(logoUrl)}" alt="" width="56" height="56">`;
  const initial = Array.from(name)[0] || 'A';
  return `<span class="badge">${esc(initial.toUpperCase())}</span>`;
}

function linkiMark(id) {
  return LOGO_SVG.replace('id="lt"', `id="${id}"`).replace('url(#lt)', `url(#${id})`).replace('<svg ', '<svg aria-hidden="true" ');
}

async function renderConsent(request, env, url, client, token, owner, linkCount, redirectUri) {
  const name = client.client_name;
  const logo = client.logo_uri && imgSrcAllows(client.logo_uri, url) ? client.logo_uri : '';
  const empty = linkCount === 0 ? '<p class="none">No links in this browser yet. You can still connect.</p>' : '';
  const source = cspFormSource(redirectUri);
  const body = `<section class="approve">
      <div class="pair" aria-hidden="true">
        <span class="mark">${linkiMark('cm')}</span>
        <span class="join"></span>
        <span class="mark other">${consentMark(name, logo)}</span>
      </div>
      <h1>Connect ${esc(name)} to Linki</h1>
      <ul class="can">
        <li>See your links and their click counts</li>
        <li>Create new short links</li>
      </ul>
      <p class="scope">Only the links saved in this browser. Revoke anytime under <a href="/links">Your links</a>.</p>
      ${empty}
      <form method="post" action="/oauth/authorize">
        <input type="hidden" name="csrf" value="${esc(token)}">
        <button class="allow" type="submit" name="decision" value="allow">Allow</button>
        <button class="quiet" type="submit" name="decision" value="deny">Cancel</button>
      </form>
    </section>`;
  const response = page(`Connect ${name}`, body, {
    owner,
    url,
    request,
    env,
    review: await reviewOn(request, env),
    formAction: source && source !== url.origin ? source : '',
    mainClass: 'panel approve-wrap',
    bodyClass: 'consent',
  });
  setOauthCsrf(response.headers, token, url);
  return response;
}

async function approvalUsedPage(request, env, url) {
  const body = `<section class="approve">
      <h1>This approval link expired</h1>
      <p class="scope">It expired or was already used. Start the connection again from your app.</p>
      <a class="button allow" href="/">Back to Linki</a>
    </section>`;
  return page('Approval link expired', body, {
    url,
    request,
    env,
    review: await reviewOn(request, env),
    mainClass: 'panel approve-wrap',
    bodyClass: 'consent',
  });
}

async function consentHandoff(request, env, url, location) {
  const next = JSON.stringify(location).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  const body = `<section class="approve">
      <h1>Sending you back</h1>
      <p class="scope">Linki saved your choice. Continue to finish connecting.</p>
      <a class="button allow" href="${esc(location)}">Continue</a>
    </section>`;
  return page('Sending you back', body, {
    url,
    request,
    env,
    review: await reviewOn(request, env),
    mainClass: 'panel approve-wrap',
    bodyClass: 'consent',
    extraScript: `location.replace(${next});`,
  });
}

async function consentRedirect(request, env, url, location, owner, setOwner) {
  const headers = new Headers({
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
  });
  if (setOwner || (owner && !owner.isNew)) setOwnerCookie(headers, owner, url);
  clearOauthCsrf(headers, url);
  if (!cspFormSource(location)) {
    const response = await consentHandoff(request, env, url, location);
    for (const cookie of headers.getSetCookie()) response.headers.append('Set-Cookie', cookie);
    response.headers.set('Referrer-Policy', 'no-referrer');
    return response;
  }
  headers.set('Location', location);
  return new Response(null, { status: 302, headers });
}

async function oauthAuthorize(request, env, url) {
  try {
    if (oauthVerb(request) === 'GET') return oauthAuthorizeGet(request, env, url);
    if (request.method === 'POST') return oauthAuthorizePost(request, env, url);
    return new Response(null, { status: 405, headers: { Allow: 'GET, POST', 'Cache-Control': 'no-store' } });
  } catch (err) {
    console.error(err);
    return messagePage(request, env, 500, 'Something went wrong', 'Linki could not open the approval page. Please try again.');
  }
}

async function oauthAuthorizeGet(request, env, url) {
  const params = url.searchParams;
  const clientId = params.get('client_id');
  const redirectUri = params.get('redirect_uri');
  const client = await resolveClient(env, clientId);
  if (!client) {
    return messagePage(request, env, 400, 'Unknown app', 'Linki does not recognize this app. It needs to register, or its client address needs a metadata document.');
  }
  if (!redirectAllowed(redirectUri) || !client.redirect_uris.includes(redirectUri)) {
    return messagePage(request, env, 400, 'Redirect not allowed', 'This app asked to return to an address it did not register.');
  }
  const state = readState(params.get('state'));
  if (state.error) {
    return messagePage(request, env, 400, 'Connection incomplete', 'The state value on this approval link cannot be used. Start again from your app.');
  }
  const resourceParam = params.get('resource');
  const resource = `${url.origin}/mcp`;
  if (resourceParam && resourceParam !== resource) {
    return oauthRedirectError(redirectUri, state.state, 'invalid_target', 'The resource must be this site\'s /mcp address.');
  }
  if (params.get('response_type') !== 'code') {
    return oauthRedirectError(redirectUri, state.state, 'unsupported_response_type', 'Linki only supports response_type=code.');
  }
  const method = params.get('code_challenge_method');
  const challenge = params.get('code_challenge');
  if (method !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge || '')) {
    return oauthRedirectError(redirectUri, state.state, 'invalid_request', 'PKCE S256 is required. Send code_challenge and code_challenge_method=S256.');
  }
  const scope = params.get('scope');
  if (scope && (scope.length > 200 || /[\u0000-\u001f\u007f]/.test(scope))) {
    return oauthRedirectError(redirectUri, state.state, 'invalid_scope', 'That scope value cannot be used.');
  }
  const token = await startConsent(env, {
    client_id: client.client_id,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    state: state.state,
    resource,
    scope: OAUTH_SCOPE,
  });
  const owner = getOwner(request);
  const linkCount = owner.isNew ? 0 : await countOwnerLinks(env, owner.id);
  return renderConsent(request, env, url, client, token, owner, linkCount, redirectUri);
}

async function countOwnerLinks(env, ownerId) {
  const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM links WHERE owner_id = ?').bind(ownerId).first();
  return Number(row.n);
}

async function oauthAuthorizePost(request, env, url) {
  let form;
  try {
    form = await request.formData();
  } catch {
    return messagePage(request, env, 400, 'Request could not be read', 'Please start the connection again from your app.');
  }
  const field = String(form.get('csrf') || '');
  const cookie = cookieValue(request, 'oauth_csrf');
  if (!field || !cookie || field.length > 200 || !timingSafeEqual(field, cookie)) {
    return approvalUsedPage(request, env, url);
  }
  const tokenHash = await sha256(field);
  const decision = String(form.get('decision') || '');
  if (decision !== 'allow' && decision !== 'deny') {
    return messagePage(request, env, 400, 'Approval not confirmed', 'Start the connection again from your app.');
  }
  const consent = await consumeConsent(env, tokenHash);
  if (!consent) return approvalUsedPage(request, env, url);
  const owner = getOwner(request);
  if (decision === 'deny') {
    return consentRedirect(
      request,
      env,
      url,
      redirectWithParams(consent.redirect_uri, {
        error: 'access_denied',
        error_description: 'The approval was cancelled.',
        state: consent.state || undefined,
      }),
      owner,
      false
    );
  }
  const client = await readStoredClient(env, consent.client_id);
  if (!client || !client.redirect_uris.includes(consent.redirect_uri)) {
    return messagePage(request, env, 400, 'Unknown app', 'This app is no longer registered. Start the connection again.');
  }
  const code = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare(
    `INSERT INTO oauth_codes
       (code_hash, client_id, owner_id, redirect_uri, code_challenge, resource, scope, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      await sha256(code),
      consent.client_id,
      owner.id,
      consent.redirect_uri,
      consent.code_challenge,
      consent.resource,
      consent.scope,
      now + OAUTH_CODE_TTL,
      now
    )
    .run();
  // The owner id stays in the cookie and the database. It is never put on the URL.
  return consentRedirect(
    request,
    env,
    url,
    redirectWithParams(consent.redirect_uri, { code, state: consent.state || undefined }),
    owner,
    true
  );
}

async function oauthToken(request, env, url) {
  if (request.method === 'OPTIONS') return oauthEmpty(204);
  if (request.method !== 'POST') {
    return oauthError(405, 'invalid_request', 'Send the token request as a POST.', { Allow: 'POST' });
  }
  try {
    const parsed = await readOauthForm(request);
    if (parsed.error) return oauthError(400, 'invalid_request', parsed.error);
    const body = parsed.body;
    if (body.client_secret) return oauthError(401, 'invalid_client', 'Linki apps do not use a client secret.');
    if (body.grant_type === 'authorization_code') return exchangeCode(env, url, body);
    if (body.grant_type === 'refresh_token') return exchangeRefresh(env, body);
    if (!body.grant_type) return oauthError(400, 'invalid_request', 'grant_type is required.');
    return oauthError(400, 'unsupported_grant_type', 'Linki supports authorization_code and refresh_token.');
  } catch (err) {
    console.error(err);
    return oauthError(500, 'server_error', 'Linki could not issue a token. Please try again in a moment.');
  }
}

async function readOauthForm(request) {
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > 16384) return { error: 'That request is too large.' };
  const raw = await request.text();
  if (raw.length > 16384) return { error: 'That request is too large.' };
  const type = (request.headers.get('Content-Type') || '').toLowerCase();
  if (type.includes('application/json')) {
    try {
      const json = JSON.parse(raw);
      if (!json || typeof json !== 'object' || Array.isArray(json)) return { error: 'The token request must be a JSON object.' };
      return { body: json };
    } catch {
      return { error: 'The token request is not valid JSON.' };
    }
  }
  const params = new URLSearchParams(raw);
  const body = {};
  for (const [key, value] of params) body[key] = value;
  return { body };
}

async function exchangeCode(env, url, body) {
  const code = typeof body.code === 'string' ? body.code : '';
  const clientId = typeof body.client_id === 'string' ? body.client_id : '';
  const verifier = typeof body.code_verifier === 'string' ? body.code_verifier : '';
  const redirectUri = typeof body.redirect_uri === 'string' ? body.redirect_uri : '';
  if (!/^[A-Za-z0-9_-]{20,200}$/.test(code)) {
    return oauthError(400, 'invalid_grant', 'That authorization code is not valid.');
  }
  const row = await env.DB.prepare(
    `DELETE FROM oauth_codes WHERE code_hash = ?
     RETURNING client_id, owner_id, redirect_uri, code_challenge, resource, scope, expires_at`
  )
    .bind(await sha256(code))
    .first();
  if (!row) return oauthError(400, 'invalid_grant', 'That authorization code is not valid or was already used.');
  const now = Math.floor(Date.now() / 1000);
  if (row.expires_at <= now) return oauthError(400, 'invalid_grant', 'That authorization code has expired. Start the connection again.');
  if (!clientId || clientId !== row.client_id) {
    return oauthError(400, 'invalid_grant', 'client_id does not match the app that started this connection.');
  }
  if (!redirectUri || redirectUri !== row.redirect_uri) {
    return oauthError(400, 'invalid_grant', 'redirect_uri must match the address used in the approval request.');
  }
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !timingSafeEqual(await pkceS256(verifier), row.code_challenge)) {
    return oauthError(400, 'invalid_grant', 'The PKCE code verifier does not match the approval request.');
  }
  const resource = typeof body.resource === 'string' ? body.resource : '';
  if (resource && resource !== row.resource) {
    return oauthError(400, 'invalid_target', 'The resource does not match this connection.');
  }
  if (row.resource !== `${url.origin}/mcp`) {
    return oauthError(400, 'invalid_target', 'This code was issued for a different Linki host.');
  }
  return oauthJson(await issueTokenPair(env, { ...row, grant_id: base64url(crypto.getRandomValues(new Uint8Array(16))) }, now), 200);
}

async function exchangeRefresh(env, body) {
  const token = typeof body.refresh_token === 'string' ? body.refresh_token : '';
  const clientId = typeof body.client_id === 'string' ? body.client_id : '';
  if (!/^[A-Za-z0-9_-]{20,200}$/.test(token) || !clientId) {
    return oauthError(400, 'invalid_grant', 'That refresh token is not valid.');
  }
  const hash = await sha256(token);
  const now = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare(
    `SELECT client_id, owner_id, grant_id, resource, scope, expires_at, rotated_at
     FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'`
  )
    .bind(hash)
    .first();
  if (!row) return oauthError(400, 'invalid_grant', 'That refresh token is not valid.');
  if (row.client_id !== clientId) {
    return oauthError(400, 'invalid_grant', 'This refresh token was issued to a different app.');
  }
  if (row.rotated_at) {
    await env.DB.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?').bind(row.grant_id).run();
    return oauthError(400, 'invalid_grant', 'That refresh token was already used. Connect the app again.');
  }
  if (row.expires_at <= now) return oauthError(400, 'invalid_grant', 'That refresh token has expired. Connect the app again.');
  const resource = typeof body.resource === 'string' ? body.resource : '';
  if (resource && resource !== row.resource) {
    return oauthError(400, 'invalid_target', 'The resource does not match this token.');
  }
  const marked = await env.DB.prepare(
    `UPDATE oauth_tokens SET rotated_at = ?
     WHERE token_hash = ? AND kind = 'refresh' AND rotated_at IS NULL
     RETURNING grant_id`
  )
    .bind(now, hash)
    .first();
  if (!marked) {
    await env.DB.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?').bind(row.grant_id).run();
    return oauthError(400, 'invalid_grant', 'That refresh token was already used. Connect the app again.');
  }
  return oauthJson(await issueTokenPair(env, row, now), 200);
}

async function issueTokenPair(env, row, now) {
  const access = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const refresh = base64url(crypto.getRandomValues(new Uint8Array(32)));
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO oauth_tokens
         (token_hash, kind, client_id, owner_id, grant_id, resource, scope, expires_at, created_at, rotated_at)
       VALUES (?, 'access', ?, ?, ?, ?, ?, ?, ?, NULL)`
    ).bind(await sha256(access), row.client_id, row.owner_id, row.grant_id, row.resource, row.scope, now + OAUTH_ACCESS_TTL, now),
    env.DB.prepare(
      `INSERT INTO oauth_tokens
         (token_hash, kind, client_id, owner_id, grant_id, resource, scope, expires_at, created_at, rotated_at)
       VALUES (?, 'refresh', ?, ?, ?, ?, ?, ?, ?, NULL)`
    ).bind(await sha256(refresh), row.client_id, row.owner_id, row.grant_id, row.resource, row.scope, now + OAUTH_REFRESH_TTL, now),
  ]);
  return {
    access_token: access,
    token_type: 'Bearer',
    expires_in: OAUTH_ACCESS_TTL,
    refresh_token: refresh,
    scope: row.scope,
  };
}

async function pkceS256(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

async function oauthRevoke(request, env, url) {
  if (request.method !== 'POST') {
    return new Response(null, { status: 405, headers: { Allow: 'POST', 'Cache-Control': 'no-store' } });
  }
  const owner = getOwner(request);
  let form;
  try {
    form = await request.formData();
  } catch {
    return messagePage(request, env, 400, 'Request could not be read', 'Please try again.');
  }
  const clientId = String(form.get('client_id') || '');
  if (!owner.isNew && clientId && clientId.length <= 512) {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM oauth_tokens WHERE owner_id = ? AND client_id = ?').bind(owner.id, clientId),
      env.DB.prepare('DELETE FROM oauth_codes WHERE owner_id = ? AND client_id = ?').bind(owner.id, clientId),
    ]);
  }
  const headers = new Headers({
    Location: owner.isNew ? '/links' : '/links?revoked=1',
    'Cache-Control': 'no-store',
  });
  if (!owner.isNew) setOwnerCookie(headers, owner, url);
  return new Response(null, { status: 303, headers });
}

async function connectedApps(env, owner) {
  if (owner.isNew) return [];
  const { results } = await env.DB.prepare(
    `SELECT t.client_id AS client_id, MIN(t.created_at) AS connected_at,
            (SELECT c.client_name FROM oauth_clients c WHERE c.client_id = t.client_id) AS client_name
     FROM oauth_tokens t
     WHERE t.owner_id = ? AND t.kind = 'refresh' AND t.rotated_at IS NULL AND t.expires_at > ?
     GROUP BY t.client_id
     ORDER BY connected_at DESC
     LIMIT 20`
  )
    .bind(owner.id, Math.floor(Date.now() / 1000))
    .all();
  return results.map((row) => ({
    client_id: row.client_id,
    client_name: row.client_name || 'Connected app',
    connected_at: Number(row.connected_at),
  }));
}

async function pruneOauth(env) {
  const now = Math.floor(Date.now() / 1000);
  await env.DB.batch([
    env.DB.prepare(
      'DELETE FROM oauth_codes WHERE expires_at < ? AND code_hash IN (SELECT code_hash FROM oauth_codes WHERE expires_at < ? LIMIT ?)'
    ).bind(now, now, PRUNE_BATCH),
    env.DB.prepare(
      'DELETE FROM oauth_tokens WHERE expires_at < ? AND token_hash IN (SELECT token_hash FROM oauth_tokens WHERE expires_at < ? LIMIT ?)'
    ).bind(now, now, PRUNE_BATCH),
    env.DB.prepare(
      'DELETE FROM oauth_consents WHERE expires_at < ? AND token_hash IN (SELECT token_hash FROM oauth_consents WHERE expires_at < ? LIMIT ?)'
    ).bind(now, now, PRUNE_BATCH),
  ]);
}

async function privacyPage(request, env, url) {
  const body = `<section class="doc">
      <h1>Privacy</h1>
      <p>Linki is a short-link service at this site. There is no account, no email address, and no password. This page describes what the public site stores.</p>
      <h2>Links you create</h2>
      <p>When you create a short link, Linki stores the destination URL, the short name, the time, and whether you made it on the website or through a connected app. A traffic label for that create (human, datacenter, or internal) is stored too. Older links may also have a label. If you rename a link, the previous name is kept so it can forward to the new one. After a delete, the name is kept so it is not given to someone else.</p>
      <p>Each link also stores a hash used only to enforce how many new links one network, or one connector, can create. On the website that hash is of the network address. Through an app it is of the connector. The raw network address is not stored.</p>
      <h2>Safety checks</h2>
      <p>Before Linki makes a link, it checks the destination's host name against lists bundled with Linki and a few rules about how gambling and scam sites name themselves. For a host name it does not already know, it asks Cloudflare's family and security DNS resolvers (1.1.1.3 and 1.1.1.2) whether they filter that name. Only the host name is sent, never the full link, and Linki never opens the destination page. Links are checked again about once a week.</p>
      <p>When Linki refuses a link, it stores the host name, the reason, the time, and the same creation hash as above, so repeated attempts can be slowed down. It does not store the full link of a refused attempt. A link Linki turns off later keeps its row; it stops redirecting. A link under review shows a "check before you continue" page first.</p>
      <p>Once a day, Linki also asks the same resolvers about its own domain, so it notices if one of its links gets the whole site filtered.</p>
      <h2>Reports and appeals</h2>
      <p>The <a href="/report">report form</a> needs no account and no email. A report or appeal stores the short link (or, for an appeal of a refused link, only the host name), the reason, your note if you write one, the time, and a hash of your network address. The hash is used only to allow 5 reports an hour per network and to count how many different people reported a link. The raw address is not stored. There is no reply by email: the outcome shows on the link itself. See <a href="/safety">Safety</a> for how reports are handled.</p>
      <h2>This browser</h2>
      <p>The first time you create a link, or the first time you approve an app, Linki sets an HttpOnly cookie named owner. The value is a random id. It is how this browser finds its links. Clearing the cookie, or using another browser, hides the list. There is no sign-in that can bring it back.</p>
      <p>A second cookie, mcp, holds this browser's connector link so the page can show it again. The database stores only a SHA-256 hash of that token.</p>
      <h2>Clicks</h2>
      <p>When a person opens a short link, Linki stores the time, a traffic label (human, datacenter, or internal), and a hash that changes every day. The hash is built from a secret, the date, the link, the network address, and the browser. The raw network address is not stored, and the next day's hash is different. Bots and link previews are not stored. Referrers and countries are not stored.</p>
      <p>Raw click rows are deleted after 400 days. The totals kept on the link stay.</p>
      <h2>Connected apps</h2>
      <p>If you approve an app such as Claude or ChatGPT, Linki stores the app's name, its client id, and the redirect addresses it registered. The one-time approval code, the access token, and the refresh token are stored only as SHA-256 hashes. An access token lasts about an hour. A refresh token lasts about 90 days and is replaced each time it is used. Approving an app lets it see and create the links saved in this browser. It does not see another browser's links. You can revoke an app on Your links, which removes its tokens.</p>
      <p>The approval page keeps a short-lived form token so the Allow button cannot be submitted from another site. That token is stored as a hash and expires in about 10 minutes.</p>
      <h2>Campaigns</h2>
      <p>If an app saves a campaign, Linki stores the name, the tracking tags, an optional naming pattern, and an optional note. A saved campaign is not deleted by the app.</p>
      <h2>Analytics</h2>
      <p>Google Analytics 4 loads on Linki's own pages, including this one. It does not load when someone opens a short link. A request from a known data-center network does not load it either. A browser Linki marks as internal is tagged so it can be filtered out. Creating a link on the website can send one link_created event.</p>
      <h2>Staging notes</h2>
      <p>A private staging copy of this site can store review comments when its operator turns that on. The public site does not use that feature.</p>
      <h2>Contact</h2>
      <p>Questions and deletion requests go to <a href="${REPO_URL}/issues">GitHub issues</a>. See also <a href="/support">Support</a>.</p>
    </section>`;
  return page('Privacy', body, { url, request, env, owner: getOwner(request), review: await reviewOn(request, env) });
}

async function termsPage(request, env, url) {
  const body = `<section class="doc">
      <h1>Terms</h1>
      <p>Last updated 2026-12-08.</p>
      <p>Linki is free. It is provided as is, with no warranty and no promise of uptime.</p>
      <p>No account is needed. Links are tied to your browser by a cookie. Short links are public: anyone who has one can open it.</p>
      <p>Do not use Linki for phishing, malware, spam, illegal content, or to hide where a link goes.</p>
      <p>Linki may turn off or block links or domains that break these rules. Anyone can report a link at <a href="/report">/report</a>.</p>
      <p>Limits on creating links apply: ${CREATE_LIMITS.web.hour} an hour and ${CREATE_LIMITS.web.day} a day on the website, and ${CREATE_LIMITS.mcp.hour} an hour and ${CREATE_LIMITS.mcp.day} a day through a connected app.</p>
      <p>What Linki stores is on the <a href="/privacy">privacy page</a>. Questions go to <a href="/support">Support</a>, which is GitHub issues.</p>
    </section>`;
  return page('Terms', body, { url, request, env, owner: getOwner(request), review: await reviewOn(request, env) });
}

async function supportPage(request, env, url) {
  const body = `<section class="doc">
      <h1>Support</h1>
      <p>Linki is a small short-link site. For help, open a GitHub issue. There is no email support and no account to recover.</p>
      <p><a href="${REPO_URL}/issues">${esc(REPO_URL)}/issues</a></p>
      <h2>What to include</h2>
      <ul>
        <li>What you were trying to do.</li>
        <li>The page you were on, and the short name if there is one. Do not paste an MCP link, an access token, or a refresh token.</li>
        <li>What you expected, and what happened.</li>
      </ul>
      <h2>Lost links</h2>
      <p>Links are tied to a cookie in this browser. If that cookie is gone, Linki cannot tell that the links were yours. Creating a link starts a new list in that browser.</p>
      <h2>Connecting an agent</h2>
      <p><a href="/docs/mcp">How to connect Linki</a> in Claude or ChatGPT. To disconnect an app, open Your links and choose Revoke.</p>
    </section>`;
  return page('Support', body, { url, request, env, owner: getOwner(request), review: await reviewOn(request, env) });
}

async function mcpDocsPage(request, env, url) {
  const endpoint = `${url.origin}/mcp`;
  const body = `<section class="doc">
      <h1>Connect an agent</h1>
      <p>Linki can create short links and read click counts from Claude, ChatGPT, Cursor, and other MCP clients. The shared address is <code>${esc(endpoint)}</code>. There is no account. You approve the app in the browser that holds the links.</p>
      <h2>Claude</h2>
      <p>In Claude, open Settings, then Connectors, and add Linki from the directory, or add a custom connector with the address above. Claude opens this site. The page asks to connect the app to the links saved in this browser. Choose Allow. If this browser has no links yet, the page says so. Cancel sends the app away.</p>
      <h2>ChatGPT</h2>
      <p>In ChatGPT, add Linki from the apps directory, or add a custom app with the same address. Approve it in the browser that should own the links. The callback stays on ChatGPT. Linki only checks that the callback is an https address the app registered, or a localhost address for a local client.</p>
      <h2>An MCP link</h2>
      <p>Your links still shows an address of the form <code>${esc(url.origin)}/mcp/…</code>. Paste that into a client that cannot sign in with OAuth. Treat it like a password. Reset replaces it.</p>
      <h2>What the tools do</h2>
      <ul>
        <li><code>list_links</code> lists this browser's links with people-only click totals.</li>
        <li><code>link_report</code> is daily clicks for one link. The default is 30 days.</li>
        <li><code>clicks_summary</code> is totals across your links. The default is 7 days.</li>
        <li><code>list_links</code>, <code>link_report</code>, and <code>clicks_summary</code> include <code>qr_scans</code> (people-only). Clicks already include QR scans.</li>
        <li><code>create_link</code> makes a public short link. The agent should ask, in one question, whether you want click tracking before it adds tags. A connector can create ${CREATE_LIMITS.mcp.hour} links an hour and ${CREATE_LIMITS.mcp.day} a day. It also returns <code>qr_png_url</code> and <code>qr_svg_url</code>. Linki refuses gambling, adult, phishing, scam and malware destinations, bare IP addresses and other short-link services. A refusal comes back as <code>blocked_destination</code> with a category, the reason in English and Vietnamese, and an <code>appeal_url</code>, so the agent can tell you why and where to appeal. See <a href="/safety">Safety</a>.</li>
        <li><code>get_qr_code</code> returns the scan URL and QR image URLs for a public short link.</li>
        <li><code>save_campaign</code>, <code>list_campaigns</code>, and <code>get_campaign</code> store and read named tracking tags for this browser. Nothing is deleted.</li>
      </ul>
      <p>Reports count people: a human click, and an older click with no label. They do not include bot, data-center, or internal clicks, and they do not include referrers or countries. Disconnect an app under Connected apps on Your links.</p>
    </section>`;
  return page('Connect an agent', body, { url, request, env, owner: getOwner(request), review: await reviewOn(request, env) });
}

// ---------- review (staging only, REVIEW_KEY) ----------

function reviewEnabled(env) {
  return typeof env.REVIEW_KEY === 'string' && env.REVIEW_KEY.length > 0;
}

function isReviewPath(path) {
  return (
    path === '/review' ||
    path.startsWith('/review/') ||
    path === '/mcp-review' ||
    path.startsWith('/mcp-review/')
  );
}

function isReviewKeyRoute(path) {
  return (
    path.startsWith('/mcp-review/') ||
    /^\/review\/agent\/[^/]+\/comments\/\d+(?:\/reply)?$/.test(path)
  );
}

function isReviewBrowserRoute(path) {
  return (
    path === '/review/comments' ||
    path === '/review/link' ||
    /^\/review\/comments\/\d+(?:\/reply)?$/.test(path) ||
    /^\/review\/agent\/[^/]+$/.test(path)
  );
}

// Compare two strings without returning on the first difference.
function timingSafeEqual(a, b) {
  const left = String(a);
  const right = String(b);
  const length = Math.max(left.length, right.length);
  let diff = left.length ^ right.length;
  for (let i = 0; i < length; i++) {
    const lc = left.charCodeAt(i);
    const rc = right.charCodeAt(i);
    diff |= (Number.isNaN(lc) ? 0 : lc) ^ (Number.isNaN(rc) ? 0 : rc);
  }
  return diff === 0;
}

async function keysMatch(presented, expected) {
  const withinLimit = typeof presented === 'string' && presented.length > 0 && presented.length <= 500;
  const got = await sha256(withinLimit ? presented : 'nope');
  const want = await sha256(String(expected));
  const equal = timingSafeEqual(got, want);
  return withinLimit && equal;
}

async function reviewCookieValid(request, env) {
  if (!reviewEnabled(env)) return false;
  const presented = cookieValue(request, 'review');
  const expected = await sha256(env.REVIEW_KEY);
  const shapeOk = /^[a-f0-9]{64}$/.test(presented);
  const equal = timingSafeEqual(shapeOk ? presented : expected, expected);
  return shapeOk && equal;
}

function reviewOn(request, env) {
  return reviewCookieValid(request, env);
}

function setReviewCookie(headers, hash) {
  headers.append(
    'Set-Cookie',
    `review=${hash}; Path=/; Max-Age=${OWNER_COOKIE_MAX_AGE}; HttpOnly; SameSite=Lax; Secure`
  );
}

async function grantReview(env, url) {
  const presented = url.searchParams.get('review');
  if (presented == null || !(await keysMatch(presented, env.REVIEW_KEY))) return null;
  const params = new URLSearchParams(url.searchParams);
  params.delete('review');
  const search = params.toString();
  const headers = new Headers({
    Location: `${url.pathname}${search ? `?${search}` : ''}`,
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex, nofollow',
    'Referrer-Policy': 'no-referrer',
  });
  setReviewCookie(headers, await sha256(env.REVIEW_KEY));
  return new Response(null, { status: 302, headers });
}

function withReviewHeaders(response, extra) {
  response.headers.set('Cache-Control', 'no-store');
  response.headers.set('X-Robots-Tag', 'noindex, nofollow');
  response.headers.set('Referrer-Policy', 'no-referrer');
  if (extra) {
    for (const [key, value] of Object.entries(extra)) response.headers.set(key, value);
  }
  return response;
}

function reviewText(body, status, contentType, extra) {
  return withReviewHeaders(
    new Response(body, {
      status,
      headers: {
        'Content-Type': contentType,
        'X-Content-Type-Options': 'nosniff',
      },
    }),
    extra
  );
}

function reviewMarkdownResponse(body) {
  return withReviewHeaders(
    new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Disposition': 'inline',
      },
    })
  );
}

function methodNotAllowed(allow) {
  return withReviewHeaders(jsonResponse({ error: 'Method not allowed' }, 405), { Allow: allow });
}

async function reviewKeyRoute(request, env, url) {
  if (url.pathname.startsWith('/mcp-review/')) return reviewMcpEndpoint(request, env, url);
  return reviewAgentPost(request, env, url);
}

async function reviewBrowserRoute(request, env, url, method) {
  const agent = url.pathname.match(/^\/review\/agent\/([^/]+)$/);
  if (agent) return reviewAgentRead(request, env, url, agent[1], method);

  if (!(await reviewCookieValid(request, env))) {
    return withReviewHeaders(jsonResponse({ error: 'Unauthorized' }, 401));
  }
  if (url.pathname === '/review/link') {
    if (method !== 'GET') return methodNotAllowed('GET');
    return withReviewHeaders(jsonResponse(reviewLinkPayload(url, env)));
  }
  if (url.pathname === '/review/comments') {
    if (method === 'GET') return listReviewRequest(env, url);
    if (method === 'POST') return createReviewRequest(request, env, url);
    return methodNotAllowed('GET, POST');
  }
  const reply = url.pathname.match(/^\/review\/comments\/(\d+)\/reply$/);
  if (reply) {
    if (method !== 'POST') return methodNotAllowed('POST');
    const id = idFromParam(reply[1]);
    if (!id) return withReviewHeaders(jsonResponse({ error: 'Comment not found.' }, 404));
    return createReviewReplyRequest(request, env, id);
  }
  const one = url.pathname.match(/^\/review\/comments\/(\d+)$/);
  if (one) {
    if (method !== 'POST') return methodNotAllowed('POST');
    const id = idFromParam(one[1]);
    if (!id) return withReviewHeaders(jsonResponse({ error: 'Comment not found.' }, 404));
    return updateReviewFromBrowser(request, env, url, id);
  }
  return messagePage(request, env, 404, 'Page not found', 'There is nothing at this address.');
}

function reviewLinkPayload(url, env) {
  const agentUrl = `${url.origin}/review/agent/${env.REVIEW_KEY}`;
  return { url: agentUrl, text: `${agentUrl}\n${AGENT_INSTRUCTION}` };
}

async function reviewAgentRead(request, env, url, rawKey, method) {
  if (!(await keysMatch(decodeKey(rawKey), env.REVIEW_KEY))) {
    return reviewText('Unauthorized\n', 401, 'text/plain; charset=utf-8');
  }
  if (method !== 'GET') return reviewText('Method not allowed\n', 405, 'text/plain; charset=utf-8', { Allow: 'GET' });
  const filters = filtersFromSearch(url);
  if (filters.error) return reviewText(`${filters.error}\n`, 400, 'text/plain; charset=utf-8');
  const { comments, truncated } = await listReviewComments(env, url.origin, filters);
  const format = url.searchParams.get('format');
  if (format === 'json') {
    return withReviewHeaders(
      jsonResponse({
        about: REVIEW_ABOUT,
        repo: REPO_URL,
        workflow: REVIEW_WORKFLOW,
        filters: { status: filters.status, path: filters.path, mention: filters.mention },
        truncated,
        comments,
      })
    );
  }
  if (format) return reviewText('format must be json.\n', 400, 'text/plain; charset=utf-8');
  // Agents get text/markdown. A browser address bar sends Sec-Fetch-Dest: document
  // and would download that type, so the same bytes are shown as plain text.
  const markdown = reviewMarkdown(comments, truncated);
  if (request.headers.get('Sec-Fetch-Dest') === 'document') {
    return reviewText(markdown, 200, 'text/plain; charset=utf-8');
  }
  return reviewMarkdownResponse(markdown);
}

async function reviewAgentPost(request, env, url) {
  const match = url.pathname.match(/^\/review\/agent\/([^/]+)\/comments\/(\d+)(\/reply)?$/);
  if (!match) return reviewText('Not found\n', 404, 'text/plain; charset=utf-8');
  if (!(await keysMatch(decodeKey(match[1]), env.REVIEW_KEY))) {
    return withReviewHeaders(jsonResponse({ error: 'Unauthorized' }, 401));
  }
  if (request.method !== 'POST') return methodNotAllowed('POST');
  const id = idFromParam(match[2]);
  if (!id) return withReviewHeaders(jsonResponse({ error: 'Comment not found.' }, 404));
  if (match[3]) return createReviewReplyRequest(request, env, id);
  return updateReviewFromAgent(request, env, url, id);
}

function decodeKey(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return '';
  }
}

async function listReviewRequest(env, url) {
  const filters = filtersFromSearch(url);
  if (filters.error) return withReviewHeaders(jsonResponse({ error: filters.error }, 400));
  const { comments } = await listReviewComments(env, url.origin, filters);
  return withReviewHeaders(jsonResponse({ comments }));
}

async function createReviewRequest(request, env, url) {
  const body = await readJsonObject(request);
  if (body.error) return withReviewHeaders(jsonResponse({ error: body.error }, 400));
  const parsed = validateNewComment(body.data, request);
  if (parsed.error) return withReviewHeaders(jsonResponse({ error: parsed.error }, 400));
  const comment = await insertReviewComment(env, parsed.value, url.origin);
  return withReviewHeaders(jsonResponse(comment, 201));
}

async function updateReviewFromBrowser(request, env, url, id) {
  const body = await readJsonObject(request);
  if (body.error) return withReviewHeaders(jsonResponse({ error: body.error }, 400));
  // The browser can change status only. Agents set the pull request fields.
  const parsed = validateReviewUpdate({ status: body.data.status });
  if (parsed.error) return withReviewHeaders(jsonResponse({ error: parsed.error }, 400));
  const comment = await updateReviewComment(env, id, parsed.patch, url.origin);
  if (!comment) return withReviewHeaders(jsonResponse({ error: 'Comment not found.' }, 404));
  return withReviewHeaders(jsonResponse(comment));
}

async function updateReviewFromAgent(request, env, url, id) {
  const body = await readJsonObject(request);
  if (body.error) return withReviewHeaders(jsonResponse({ error: body.error }, 400));
  const parsed = validateReviewUpdate(body.data);
  if (parsed.error) return withReviewHeaders(jsonResponse({ error: parsed.error }, 400));
  const comment = await updateReviewComment(env, id, parsed.patch, url.origin);
  if (!comment) return withReviewHeaders(jsonResponse({ error: 'Comment not found.' }, 404));
  return withReviewHeaders(jsonResponse(comment));
}

async function createReviewReplyRequest(request, env, id) {
  const body = await readJsonObject(request);
  if (body.error) return withReviewHeaders(jsonResponse({ error: body.error }, 400));
  const parsed = validateReviewReply(body.data);
  if (parsed.error) return withReviewHeaders(jsonResponse({ error: parsed.error }, 400));
  const reply = await addReviewReply(env, id, parsed);
  if (!reply) return withReviewHeaders(jsonResponse({ error: 'Comment not found.' }, 404));
  return withReviewHeaders(jsonResponse(reply, 201));
}

async function readJsonObject(request) {
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (Number.isFinite(declared) && declared > 20000) return { error: 'That request is too large.' };
  let raw = '';
  try {
    raw = await request.text();
  } catch {
    return { error: 'That request could not be read.' };
  }
  if (raw.length > 20000) return { error: 'That request is too large.' };
  try {
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { error: 'Send a JSON object.' };
    return { data };
  } catch {
    return { error: 'That request could not be read.' };
  }
}

function filtersFromSearch(url) {
  return parseReviewFilters({
    status: url.searchParams.get('status') || undefined,
    path: url.searchParams.get('path') || undefined,
    mention: url.searchParams.get('mention') || undefined,
  });
}

function parseReviewFilters(input) {
  const source = input || {};
  let status = source.status;
  let path = source.path;
  let mention = source.mention;
  if (status === '' || status == null) status = undefined;
  if (path === '' || path == null) path = undefined;
  if (mention === '' || mention == null) mention = undefined;
  if (status !== undefined) {
    if (typeof status !== 'string' || !REVIEW_STATUSES.has(status)) {
      return { error: 'Status must be open, in_progress, or fixed.' };
    }
  }
  if (path !== undefined) {
    const cleaned = cleanPath(path);
    if (!cleaned) return { error: 'That page path is not valid.' };
    path = cleaned;
  }
  if (mention !== undefined) {
    if (typeof mention !== 'string') return { error: 'That mention is not valid.' };
    mention = mention.trim().replace(/^@/, '');
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,30}$/.test(mention)) return { error: 'That mention is not valid.' };
  }
  return { status: status || null, path: path || null, mention: mention || null };
}

function cleanPath(value) {
  if (typeof value !== 'string') return null;
  const path = value.trim();
  if (!path.startsWith('/') || path.length > 500) return null;
  if (/[\s?#\\]/.test(path) || path.includes('//')) return null;
  return path;
}

function cleanSelector(value) {
  if (typeof value !== 'string') return null;
  const selector = value.trim();
  if (!selector || selector.length > 500 || /[\r\n]/.test(selector)) return null;
  return selector;
}

function cleanLine(value, max) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\r\n]+/g, ' ').trim();
  if (!text || text.length > max) return null;
  return text;
}

function cleanPct(value) {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value)
        ? Number(value)
        : NaN;
  if (!Number.isFinite(n) || n < 0 || n > 100) return null;
  return Math.round(n * 10) / 10;
}

function cleanViewport(value) {
  const n =
    typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 8192) return null;
  return n;
}

function cleanMultiline(value, max, emptyError) {
  if (typeof value !== 'string') return { error: 'That text is not valid.' };
  const text = value.replace(/\r\n/g, '\n').trim();
  if (!text) return { error: emptyError };
  if (text.length > max) return { error: 'That text is too long.' };
  return { value: text };
}

function cleanAuthor(value) {
  if (value == null || value === '') return { value: 'Kiet' };
  if (typeof value !== 'string') return { error: 'That name is not valid.' };
  const author = value.replace(/\s+/g, ' ').trim();
  if (!author) return { value: 'Kiet' };
  if (author.length > 80) return { error: 'That name is too long.' };
  return { value: author };
}

function cleanNote(value) {
  if (value == null || value === '') return { value: null };
  if (typeof value !== 'string') return { error: 'That note is not valid.' };
  const note = value.replace(/\r\n/g, '\n').trim();
  if (note.length > 1000) return { error: 'That note is too long.' };
  return { value: note || null };
}

function cleanAssignee(value) {
  if (value == null || value === '') return { value: null };
  if (typeof value !== 'string') return { error: 'That assignee is not valid.' };
  const assignee = value.replace(/\s+/g, ' ').trim();
  if (!assignee) return { value: null };
  if (assignee.length > 80) return { error: 'That assignee is too long.' };
  return { value: assignee };
}

function cleanOptionalUrl(value) {
  if (value == null || value === '') return { value: null };
  if (typeof value !== 'string' || value.length > 500) return { error: 'That pull request URL is not valid.' };
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return { error: 'That pull request URL is not valid.' };
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
    return { error: 'That pull request URL is not valid.' };
  }
  return { value: parsed.href };
}

function cleanUserAgent(request) {
  return (request.headers.get('User-Agent') || '').replace(/[\r\n]+/g, ' ').slice(0, 300);
}

function mentionsField(text) {
  const names = [];
  const re = /(^|[^A-Za-z0-9_])@([A-Za-z][A-Za-z0-9_-]{0,30})/g;
  let match;
  while ((match = re.exec(text))) {
    if (!names.includes(match[2])) names.push(match[2]);
  }
  return names.length ? `,${names.join(',')},` : '';
}

function mentionsList(stored) {
  return String(stored || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

function validateNewComment(input, request) {
  const path = cleanPath(input.path);
  if (!path) return { error: 'That page path is not valid.' };
  const selector = cleanSelector(input.selector);
  if (!selector) return { error: 'That element selector is not valid.' };
  const element = cleanLine(input.element_desc, 200);
  if (!element) return { error: 'That element description is not valid.' };
  const x = cleanPct(input.x_pct);
  const y = cleanPct(input.y_pct);
  if (x == null || y == null) return { error: 'That click position is not valid.' };
  const viewport = cleanViewport(input.viewport_w);
  if (viewport == null) return { error: 'That viewport width is not valid.' };
  const body = cleanMultiline(input.body, REVIEW_BODY_MAX, 'Write a comment first.');
  if (body.error) return body;
  const author = cleanAuthor(input.author);
  if (author.error) return author;
  return {
    value: {
      path,
      selector,
      element_desc: element,
      x_pct: x,
      y_pct: y,
      viewport_w: viewport,
      user_agent: cleanUserAgent(request),
      author: author.value,
      body: body.value,
      mentions: mentionsField(body.value),
    },
  };
}

function validateReviewUpdate(input) {
  if (!input || typeof input !== 'object') return { error: 'Send a JSON object.' };
  if (!REVIEW_STATUSES.has(input.status)) return { error: 'Status must be open, in_progress, or fixed.' };
  const patch = { status: input.status };
  if ('note' in input) {
    const note = cleanNote(input.note);
    if (note.error) return note;
    patch.note = note.value;
  }
  if ('pr_url' in input) {
    const pr = cleanOptionalUrl(input.pr_url);
    if (pr.error) return pr;
    patch.pr_url = pr.value;
  }
  if ('assignee' in input) {
    const assignee = cleanAssignee(input.assignee);
    if (assignee.error) return assignee;
    patch.assignee = assignee.value;
  }
  return { patch };
}

function validateReviewReply(input) {
  if (!input || typeof input !== 'object') return { error: 'Send a JSON object.' };
  const body = cleanMultiline(input.body, REVIEW_BODY_MAX, 'Write a reply first.');
  if (body.error) return body;
  const author = cleanAuthor(input.author);
  if (author.error) return author;
  return { body: body.value, author: author.value };
}

function idFromParam(raw) {
  if (!/^[1-9]\d{0,15}$/.test(String(raw))) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

function idValue(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) return value;
  if (typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value)) {
    const n = Number(value);
    if (Number.isSafeInteger(n)) return n;
  }
  return null;
}

async function insertReviewComment(env, value, origin) {
  const now = Math.floor(Date.now() / 1000);
  const inserted = await env.DB.prepare(
    `INSERT INTO review_comments (
      created_at, updated_at, path, selector, element_desc, x_pct, y_pct, viewport_w,
      user_agent, author, body, mentions, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')`
  )
    .bind(
      now,
      now,
      value.path,
      value.selector,
      value.element_desc,
      value.x_pct,
      value.y_pct,
      value.viewport_w,
      value.user_agent,
      value.author,
      value.body,
      value.mentions
    )
    .run();
  return getReviewComment(env, inserted.meta.last_row_id, origin);
}

async function updateReviewComment(env, id, patch, origin) {
  const existing = await env.DB.prepare('SELECT id FROM review_comments WHERE id = ?').bind(id).first();
  if (!existing) return null;
  const sets = ['status = ?', 'updated_at = ?'];
  const binds = [patch.status, Math.floor(Date.now() / 1000)];
  if ('note' in patch) {
    sets.push('status_note = ?');
    binds.push(patch.note);
  }
  if ('pr_url' in patch) {
    sets.push('pr_url = ?');
    binds.push(patch.pr_url);
  }
  if ('assignee' in patch) {
    sets.push('assignee = ?');
    binds.push(patch.assignee);
  }
  binds.push(id);
  await env.DB.prepare(`UPDATE review_comments SET ${sets.join(', ')} WHERE id = ?`)
    .bind(...binds)
    .run();
  return getReviewComment(env, id, origin);
}

async function addReviewReply(env, id, { body, author }) {
  const existing = await env.DB.prepare('SELECT id FROM review_comments WHERE id = ?').bind(id).first();
  if (!existing) return null;
  const now = Math.floor(Date.now() / 1000);
  const inserted = await env.DB.prepare(
    'INSERT INTO review_replies (comment_id, created_at, author, body) VALUES (?, ?, ?, ?)'
  )
    .bind(id, now, author, body)
    .run();
  await env.DB.prepare('UPDATE review_comments SET updated_at = ? WHERE id = ?').bind(now, id).run();
  return { id: inserted.meta.last_row_id, comment_id: id, created_at: now, author, body };
}

async function queryReviewComments(env, filters) {
  const where = [];
  const binds = [];
  if (filters.status) {
    where.push('status = ?');
    binds.push(filters.status);
  }
  if (filters.path) {
    where.push('path = ?');
    binds.push(filters.path);
  }
  if (filters.mention) {
    where.push("mentions LIKE ? ESCAPE '\\'");
    binds.push(`%,${filters.mention.replace(/[\\%_]/g, (ch) => `\\${ch}`)},%`);
  }
  binds.push(REVIEW_LIST_LIMIT + 1);
  const { results } = await env.DB.prepare(
    `SELECT id, created_at, updated_at, path, selector, element_desc, x_pct, y_pct, viewport_w, user_agent, author, body, mentions, status, status_note, pr_url, assignee
     FROM review_comments
     ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY id DESC
     LIMIT ?`
  )
    .bind(...binds)
    .all();
  const truncated = results.length > REVIEW_LIST_LIMIT;
  return { rows: truncated ? results.slice(0, REVIEW_LIST_LIMIT) : results, truncated };
}

async function loadReplies(env, ids) {
  const map = new Map();
  if (!ids.length) return map;
  const placeholders = ids.map(() => '?').join(',');
  const { results } = await env.DB.prepare(
    `SELECT id, comment_id, created_at, author, body
     FROM review_replies WHERE comment_id IN (${placeholders}) ORDER BY id ASC LIMIT ?`
  )
    .bind(...ids, REVIEW_REPLY_CAP)
    .all();
  for (const reply of results) {
    const list = map.get(reply.comment_id) || [];
    if (list.length < 50) list.push(reply);
    map.set(reply.comment_id, list);
  }
  return map;
}

function commentJson(row, replies, origin) {
  return {
    id: row.id,
    created_at: row.created_at,
    updated_at: row.updated_at,
    status: row.status,
    path: row.path,
    page_url: `${origin}${row.path}`,
    element_desc: row.element_desc,
    selector: row.selector,
    x_pct: row.x_pct,
    y_pct: row.y_pct,
    viewport_w: row.viewport_w,
    user_agent: row.user_agent,
    author: row.author,
    body: row.body,
    mentions: mentionsList(row.mentions),
    status_note: row.status_note || null,
    pr_url: row.pr_url || null,
    assignee: row.assignee || null,
    replies: replies.map((reply) => ({
      id: reply.id,
      created_at: reply.created_at,
      author: reply.author,
      body: reply.body,
    })),
  };
}

async function listReviewComments(env, origin, filters) {
  const { rows, truncated } = await queryReviewComments(env, filters);
  const replies = await loadReplies(
    env,
    rows.map((row) => row.id)
  );
  return {
    truncated,
    comments: rows.map((row) => commentJson(row, replies.get(row.id) || [], origin)),
  };
}

async function getReviewComment(env, id, origin) {
  const row = await env.DB.prepare(
    `SELECT id, created_at, updated_at, path, selector, element_desc, x_pct, y_pct, viewport_w, user_agent, author, body, mentions, status, status_note, pr_url, assignee
     FROM review_comments WHERE id = ?`
  )
    .bind(id)
    .first();
  if (!row) return null;
  const replies = await loadReplies(env, [id]);
  return commentJson(row, replies.get(id) || [], origin);
}

function reviewMarkdown(comments, truncated) {
  const lines = [
    '# Linki review',
    '',
    REVIEW_ABOUT,
    '',
    `Repository: ${REPO_URL}`,
    '',
    'How to work:',
    ...REVIEW_WORKFLOW.map((step) => `- ${step}`),
    '',
    'Filters: ?status=open&mention=Claude&path=/links. Add ?format=json for JSON.',
    'MCP: POST /mcp-review/<REVIEW_KEY> with tools list_comments, get_comment, update_comment, and reply.',
    'Plain POST: /review/agent/<REVIEW_KEY>/comments/<id> with JSON {status, note, pr_url, assignee}, and /reply with {body, author}.',
    '',
  ];
  if (truncated) lines.push(`Showing the newest ${REVIEW_LIST_LIMIT} comments.`, '');
  if (!comments.length) {
    lines.push('No comments.');
    return `${lines.join('\n')}\n`;
  }
  for (const comment of comments) {
    lines.push(`## #${comment.id} · ${comment.status} · ${comment.path}`);
    lines.push(`- Page: ${comment.page_url}`);
    lines.push(`- Element: ${comment.element_desc}`);
    lines.push(`- Selector: \`${String(comment.selector).replace(/`/g, "'")}\``);
    lines.push(`- Viewport: ${comment.viewport_w}px`);
    lines.push(`- Author: ${comment.author}`);
    if (comment.mentions.length) lines.push(`- Mentions: ${comment.mentions.join(', ')}`);
    if (comment.assignee) lines.push(`- Assignee: ${comment.assignee}`);
    if (comment.status_note) lines.push(`- Note: ${comment.status_note}`);
    lines.push(`- PR: ${comment.pr_url || 'none'}`);
    lines.push(`- Created: ${new Date(comment.created_at * 1000).toISOString()}`);
    lines.push('');
    lines.push(comment.body);
    lines.push('');
    if (comment.replies.length) {
      lines.push('Replies:');
      for (const reply of comment.replies) lines.push(`- ${reply.author}: ${reply.body}`);
      lines.push('');
    }
  }
  return `${lines.join('\n')}\n`;
}

const REVIEW_MCP_TOOLS = [
  {
    name: 'list_comments',
    title: 'List comments',
    description:
      'List Linki review comments, newest first. Optional filters: status (open, in_progress, fixed), path (for example /links), mention (a name without @, for example Claude).',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['open', 'in_progress', 'fixed'] },
        path: { type: 'string', description: 'Page path, for example / or /links.' },
        mention: { type: 'string', description: 'Mention name without the @.' },
      },
    },
    annotations: { title: 'List comments', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'get_comment',
    title: 'Get a comment',
    description: 'Get one review comment by id, including its replies.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'integer', description: 'Comment id.' } },
      required: ['id'],
    },
    annotations: { title: 'Get a comment', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'update_comment',
    title: 'Update a comment',
    description:
      'Update a review comment. Set status to in_progress when you start, then fixed when the pull request is open, and set pr_url. Never push to main. Kiet approves merges.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'integer' },
        status: { type: 'string', enum: ['open', 'in_progress', 'fixed'] },
        note: { type: 'string' },
        pr_url: { type: 'string', description: 'Pull request URL.' },
        assignee: { type: 'string' },
      },
      required: ['id', 'status'],
    },
    annotations: { title: 'Update a comment', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'reply',
    title: 'Reply to a comment',
    description: 'Add a reply to a review comment. This does not change the comment status.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: 'Comment id.' },
        body: { type: 'string' },
        author: { type: 'string' },
      },
      required: ['id', 'body', 'author'],
    },
    annotations: { title: 'Reply to a comment', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
];

function reviewInitialize(params, origin) {
  return {
    protocolVersion: negotiateProtocol(params),
    capabilities: { tools: {} },
    serverInfo: {
      name: 'Linki Review',
      title: 'Linki Review',
      version: '0.1.0',
      websiteUrl: origin,
      icons: serverIcons(origin),
    },
    instructions: `${REVIEW_ABOUT} Repository: ${REPO_URL}. ${REVIEW_WORKFLOW.join(' ')}`,
  };
}

async function reviewMcpEndpoint(request, env, url) {
  const cors = mcpCors(request);
  if (!(await keysMatch(decodeKey(url.pathname.slice('/mcp-review/'.length)), env.REVIEW_KEY))) {
    return stampReviewMcp(mcpJson({ error: 'Unauthorized' }, 401, cors));
  }
  if (request.method === 'OPTIONS') {
    const headers = new Headers(cors);
    headers.set('Cache-Control', 'no-store');
    headers.set('X-Robots-Tag', 'noindex, nofollow');
    headers.set('Referrer-Policy', 'no-referrer');
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== 'POST') {
    return stampReviewMcp(mcpJson({ error: 'Method not allowed' }, 405, cors, { Allow: 'POST' }));
  }
  try {
    return stampReviewMcp(await reviewMcpPost(request, env, url, cors));
  } catch (err) {
    console.error(err);
    return stampReviewMcp(rpcError(null, -32603, 'Linki could not complete that request. Please try again in a moment.', cors, 500));
  }
}

function stampReviewMcp(response) {
  response.headers.set('Cache-Control', 'no-store');
  response.headers.set('X-Robots-Tag', 'noindex, nofollow');
  response.headers.set('Referrer-Policy', 'no-referrer');
  return response;
}

async function reviewMcpPost(request, env, url, cors) {
  const parsed = await readRpcRequest(request, cors);
  if (parsed.response) return parsed.response;
  const { msg, id } = parsed;
  if (msg.method === 'initialize') return rpcResult(id, reviewInitialize(msg.params, url.origin), cors);
  if (msg.method === 'ping') return rpcResult(id, {}, cors);
  if (msg.method === 'tools/list') return rpcResult(id, { tools: REVIEW_MCP_TOOLS }, cors);
  if (msg.method === 'tools/call') {
    const result = await callReviewTool(env, url.origin, msg.params);
    if (result.rpcError) return rpcError(id, result.rpcError.code, result.rpcError.message, cors);
    return rpcResult(id, result, cors);
  }
  return rpcError(id, -32601, 'Method not found', cors);
}

async function callReviewTool(env, origin, params) {
  const call = readToolCall(params);
  if (call.rpcError) return call;
  const args = call.args;
  if (call.name === 'list_comments') {
    const filters = parseReviewFilters(args);
    if (filters.error) return toolError(filters.error);
    return toolText(await listReviewComments(env, origin, filters));
  }
  if (call.name === 'get_comment') {
    const id = idValue(args.id);
    if (!id) return toolError('Comment not found.');
    const comment = await getReviewComment(env, id, origin);
    if (!comment) return toolError('Comment not found.');
    return toolText(comment);
  }
  if (call.name === 'update_comment') {
    const id = idValue(args.id);
    if (!id) return toolError('Comment not found.');
    const parsed = validateReviewUpdate(args);
    if (parsed.error) return toolError(parsed.error);
    const comment = await updateReviewComment(env, id, parsed.patch, origin);
    if (!comment) return toolError('Comment not found.');
    return toolText(comment);
  }
  if (call.name === 'reply') {
    const id = idValue(args.id);
    if (!id) return toolError('Comment not found.');
    const parsed = validateReviewReply(args);
    if (parsed.error) return toolError(parsed.error);
    const reply = await addReviewReply(env, id, parsed);
    if (!reply) return toolError('Comment not found.');
    return toolText(reply);
  }
  return { rpcError: { code: -32602, message: 'Unknown tool' } };
}


// ---------- admin MCP (spec 3.6) ----------

// POST /mcp-admin/<ADMIN_KEY>. ADMIN_KEY is a Worker secret. Unset, or a wrong
// key, and the route is a plain 404 like any unknown path. Never log the key.
// Nothing here deletes a row: blocking and allowing change a status, and
// every decision is written to safety_events.
const SAFETY_CATEGORIES = ['gambling', 'adult', 'phishing', 'malware', 'unsafe'];
const ADMIN_NOTE_MAX = 500;
const ADMIN_ABOUT =
  "Linki's safety desk: the queue of reports and appeals, one link's safety record, and the switches that turn a link or a whole domain off or back on. Nothing here deletes data. Blocking changes a status and is logged; unblocking reverses it. Clear-cut gambling, adult and phishing in the queue may be blocked within 24 hours; anything ambiguous goes to Kiet.";

function adminEnabled(env) {
  return typeof env.ADMIN_KEY === 'string' && env.ADMIN_KEY.length > 0;
}

const ADMIN_MCP_TOOLS = [
  {
    name: 'safety_queue',
    title: 'Safety queue',
    description: 'Reports and appeals, newest first, with the link, its host, its status and category, and how many reports it has. status defaults to open; use all for every row.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['open', 'blocked', 'dismissed', 'allowed', 'all'] },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
    annotations: { title: 'Safety queue', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'safety_link',
    title: 'Safety record of a link',
    description: "One short link's status, destination, host, category, source, last check, click total, reports and safety events.",
    inputSchema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
    annotations: { title: 'Safety record of a link', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'block_link',
    title: 'Turn a link off',
    description: "Turn one short link off: its visitors see the blocked page. Its open reports are marked blocked and its open appeals dismissed. Reversible with unblock_link. Nothing is deleted.",
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string' },
        category: { type: 'string', enum: SAFETY_CATEGORIES },
        note: { type: 'string', maxLength: ADMIN_NOTE_MAX },
      },
      required: ['code', 'category'],
    },
    annotations: { title: 'Turn a link off', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'unblock_link',
    title: 'Turn a link back on',
    description: 'Turn one short link back on (also clears "under review"), or keep an active link on and close its open reports. Open reports are dismissed and open appeals allowed. The daily re-check leaves it alone afterwards.',
    inputSchema: {
      type: 'object',
      properties: { code: { type: 'string' }, note: { type: 'string', maxLength: ADMIN_NOTE_MAX } },
      required: ['code'],
    },
    annotations: { title: 'Turn a link back on', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'block_domain',
    title: 'Block a domain',
    description: 'Refuse new links to a host and its subdomains, and turn off every existing link that goes there. Stored in safety_domains (updated, never deleted). Reverse with allow_domain.',
    inputSchema: {
      type: 'object',
      properties: {
        host: { type: 'string', description: 'For example example.com. Subdomains are included.' },
        category: { type: 'string', enum: SAFETY_CATEGORIES },
        note: { type: 'string', maxLength: ADMIN_NOTE_MAX },
      },
      required: ['host', 'category'],
    },
    annotations: { title: 'Block a domain', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'allow_domain',
    title: 'Allow a domain',
    description: 'Allow a host and its subdomains even if a bundled list or DNS flags it (fixes a false positive), and turn back on every link to it that was blocked or under review.',
    inputSchema: {
      type: 'object',
      properties: { host: { type: 'string' }, note: { type: 'string', maxLength: ADMIN_NOTE_MAX } },
      required: ['host'],
    },
    annotations: { title: 'Allow a domain', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'safety_stats',
    title: 'Safety stats',
    description: 'Totals for the last N days (default 30): refusals and blocks by category and source, reports and appeals by status, and the median time to resolve one. Test hosts (*.safetytest.example) are left out.',
    inputSchema: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: 400 } } },
    annotations: { title: 'Safety stats', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
];

async function adminMcpEndpoint(request, env, url) {
  if (!adminEnabled(env) || !(await keysMatch(decodeKey(url.pathname.slice('/mcp-admin/'.length)), env.ADMIN_KEY))) {
    return await messagePage(request, env, 404, 'Page not found', 'There is nothing at this address.');
  }
  const cors = mcpCors(request);
  if (request.method === 'OPTIONS') {
    const headers = new Headers(cors);
    return stampReviewMcp(new Response(null, { status: 204, headers }));
  }
  if (request.method !== 'POST') {
    return stampReviewMcp(mcpJson({ error: 'Method not allowed' }, 405, cors, { Allow: 'POST' }));
  }
  try {
    const parsed = await readRpcRequest(request, cors);
    if (parsed.response) return stampReviewMcp(parsed.response);
    const { msg, id } = parsed;
    if (msg.method === 'initialize') {
      return stampReviewMcp(
        rpcResult(id, {
          protocolVersion: negotiateProtocol(msg.params),
          capabilities: { tools: {} },
          serverInfo: { name: 'Linki Safety Admin', title: 'Linki Safety Admin', version: '0.1.0', websiteUrl: url.origin, icons: serverIcons(url.origin) },
          instructions: ADMIN_ABOUT,
        }, cors)
      );
    }
    if (msg.method === 'ping') return stampReviewMcp(rpcResult(id, {}, cors));
    if (msg.method === 'tools/list') return stampReviewMcp(rpcResult(id, { tools: ADMIN_MCP_TOOLS }, cors));
    if (msg.method === 'tools/call') {
      const result = await callAdminTool(env, url, msg.params);
      if (result.rpcError) return stampReviewMcp(rpcError(id, result.rpcError.code, result.rpcError.message, cors));
      return stampReviewMcp(rpcResult(id, result, cors));
    }
    return stampReviewMcp(rpcError(id, -32601, 'Method not found', cors));
  } catch (err) {
    console.error(err);
    return stampReviewMcp(rpcError(null, -32603, 'Linki could not complete that request. Please try again in a moment.', cors, 500));
  }
}

function isoTime(ts) {
  return ts ? new Date(ts * 1000).toISOString() : null;
}

function adminCode(value) {
  const code = typeof value === 'string' ? value.trim().toLowerCase().replace(/^https?:\/\/[^/]+\//, '').replace(/\+$/, '') : '';
  return new RegExp(`^${CODE}$`).test(code) ? code : '';
}

function adminHost(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 253) return '';
  try {
    const host = bareDestHost(new URL(`https://${value.trim().replace(/^https?:\/\//i, '').split('/')[0]}`).hostname);
    return host.includes('.') ? host : '';
  } catch {
    return '';
  }
}

function adminNote(value) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, ADMIN_NOTE_MAX) : null;
}

// dest_host is the host or one of its subdomains. No LIKE, so '_' in a host
// is not a wildcard.
const HOST_MATCH = "(dest_host = ? OR (length(dest_host) > length(?) AND substr(dest_host, -length(?) - 1) = '.' || ?))";
const hostBinds = (host) => [host, host, host, host];

async function callAdminTool(env, url, params) {
  const call = readToolCall(params);
  if (call.rpcError) return call;
  const args = call.args || {};
  const now = Math.floor(Date.now() / 1000);

  if (call.name === 'safety_queue') {
    const status = args.status === undefined ? 'open' : args.status;
    if (!['open', 'blocked', 'dismissed', 'allowed', 'all'].includes(status)) return toolError('status must be open, blocked, dismissed, allowed or all.');
    const limit = Number.isInteger(args.limit) ? Math.min(100, Math.max(1, args.limit)) : 20;
    const { results } = await env.DB.prepare(
      `SELECT r.id, r.created_at, r.kind, r.code, r.host, r.reason, r.note, r.status, r.resolved_at, r.resolution_note,
              l.status AS link_status, l.safety_category, l.safety_source,
              (SELECT COUNT(*) FROM abuse_reports x WHERE r.code IS NOT NULL AND x.code = r.code AND x.kind = 'report') AS reports_for_link
       FROM abuse_reports r LEFT JOIN links l ON l.code = r.code
       WHERE ? = 'all' OR r.status = ?
       ORDER BY r.created_at DESC, r.id DESC LIMIT ?`
    )
      .bind(status, status, limit)
      .all();
    return toolText({
      status,
      items: results.map((r) => ({
        id: r.id,
        created_at: isoTime(r.created_at),
        kind: r.kind,
        short_url: r.code ? `${url.origin}/${r.code}` : null,
        code: r.code,
        host: r.host,
        reason: r.reason,
        note: r.note,
        status: r.status,
        link_status: r.link_status || null,
        category: r.safety_category || null,
        source: r.safety_source || null,
        reports_for_link: r.reports_for_link,
        resolved_at: isoTime(r.resolved_at),
        resolution_note: r.resolution_note,
      })),
    });
  }

  if (call.name === 'safety_link') {
    const code = adminCode(args.code);
    const link = code && (await findPublicLink(env, code));
    if (!link) return toolError('Link not found.');
    const extra = await env.DB.prepare('SELECT click_count, created_at, created_via FROM links WHERE code = ?').bind(link.code).first();
    const [reports, events] = await env.DB.batch([
      env.DB.prepare('SELECT id, created_at, kind, reason, note, status FROM abuse_reports WHERE code = ? ORDER BY created_at DESC LIMIT 20').bind(link.code),
      env.DB.prepare('SELECT ts, event, via, host, category, source, detail FROM safety_events WHERE code = ? ORDER BY ts DESC, id DESC LIMIT 20').bind(link.code),
    ]);
    return toolText({
      code: link.code,
      short_url: `${url.origin}/${link.code}`,
      status: link.status,
      destination: link.destination,
      host: link.dest_host,
      category: link.safety_category || null,
      source: link.safety_source || null,
      checked_at: isoTime(link.safety_checked_at),
      click_count: extra.click_count,
      created_at: isoTime(extra.created_at),
      created_via: extra.created_via,
      reports: reports.results.map((r) => ({ ...r, created_at: isoTime(r.created_at) })),
      events: events.results.map((e) => ({ ...e, ts: isoTime(e.ts) })),
    });
  }

  if (call.name === 'block_link' || call.name === 'unblock_link') {
    const block = call.name === 'block_link';
    const code = adminCode(args.code);
    const link = code && (await findPublicLink(env, code));
    if (!link) return toolError('Link not found.');
    if (block && !SAFETY_CATEGORIES.includes(args.category)) return toolError(`category must be one of ${SAFETY_CATEGORIES.join(', ')}.`);
    const note = adminNote(args.note);
    await env.DB.batch([
      block
        ? env.DB.prepare("UPDATE links SET status = 'blocked', safety_category = ?, safety_source = 'admin', safety_checked_at = ? WHERE code = ?").bind(args.category, now, link.code)
        : env.DB.prepare("UPDATE links SET status = 'active', safety_category = NULL, safety_source = 'admin', safety_checked_at = ? WHERE code = ?").bind(now, link.code),
      env.DB.prepare(
        `UPDATE abuse_reports SET status = CASE WHEN kind = 'report' THEN ? ELSE ? END, resolved_at = ?, resolution_note = ?
         WHERE code = ? AND status = 'open'`
      ).bind(block ? 'blocked' : 'dismissed', block ? 'dismissed' : 'allowed', now, note, link.code),
      safetyEventStatement(env, {
        event: block ? 'admin_blocked' : 'admin_unblocked',
        via: 'admin',
        code: link.code,
        host: link.dest_host,
        category: block ? args.category : null,
        source: 'admin',
        detail: note,
        ts: now,
      }),
    ]);
    const after = await findPublicLink(env, link.code);
    return toolText({ code: link.code, status: after.status, category: after.safety_category || null, source: after.safety_source });
  }

  if (call.name === 'block_domain' || call.name === 'allow_domain') {
    const block = call.name === 'block_domain';
    const host = adminHost(args.host);
    if (!host) return toolError('host must be a domain name, for example example.com.');
    if (block && !SAFETY_CATEGORIES.includes(args.category)) return toolError(`category must be one of ${SAFETY_CATEGORIES.join(', ')}.`);
    const note = adminNote(args.note);
    const category = block ? args.category : null;
    const [, changed] = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO safety_domains (host, verdict, category, source, note, created_at, updated_at)
         VALUES (?, ?, ?, 'admin', ?, ?, ?)
         ON CONFLICT(host) DO UPDATE SET verdict = excluded.verdict, category = excluded.category,
           source = excluded.source, note = excluded.note, updated_at = excluded.updated_at`
      ).bind(host, block ? 'block' : 'allow', category, note, now, now),
      block
        ? env.DB.prepare(
            `UPDATE links SET status = 'blocked', safety_category = ?, safety_source = 'admin', safety_checked_at = ?
             WHERE ${HOST_MATCH} AND status != 'blocked'`
          ).bind(category, now, ...hostBinds(host))
        : env.DB.prepare(
            `UPDATE links SET status = 'active', safety_category = NULL, safety_source = 'admin', safety_checked_at = ?
             WHERE ${HOST_MATCH} AND status IN ('blocked', 'review')`
          ).bind(now, ...hostBinds(host)),
      env.DB.prepare(
        `UPDATE abuse_reports SET status = CASE WHEN kind = 'report' THEN ? ELSE ? END, resolved_at = ?, resolution_note = ?
         WHERE status = 'open' AND (${HOST_MATCH.replaceAll('dest_host', 'host')})`
      ).bind(block ? 'blocked' : 'dismissed', block ? 'dismissed' : 'allowed', now, note, ...hostBinds(host)),
      safetyEventStatement(env, {
        event: block ? 'domain_blocked' : 'domain_allowed',
        via: 'admin',
        host,
        category,
        source: 'admin',
        detail: note,
        ts: now,
      }),
    ]);
    return toolText({ host, verdict: block ? 'block' : 'allow', category, links_changed: changed.meta.changes });
  }

  if (call.name === 'safety_stats') {
    const days = Number.isInteger(args.days) ? Math.min(400, Math.max(1, args.days)) : 30;
    const since = now - days * 86400;
    const [events, reports, resolved, links] = await env.DB.batch([
      env.DB.prepare(
        `SELECT event, COALESCE(category, '') AS category, COALESCE(source, '') AS source, COUNT(*) AS n
         FROM safety_events WHERE ts > ? AND COALESCE(source, '') != 'sentinel'
         GROUP BY event, category, source ORDER BY n DESC`
      ).bind(since),
      env.DB.prepare('SELECT kind, status, COUNT(*) AS n FROM abuse_reports WHERE created_at > ? GROUP BY kind, status').bind(since),
      env.DB.prepare('SELECT resolved_at - created_at AS secs FROM abuse_reports WHERE resolved_at IS NOT NULL AND created_at > ? ORDER BY secs LIMIT 1000').bind(since),
      env.DB.prepare('SELECT status, COUNT(*) AS n FROM links GROUP BY status'),
    ]);
    const secs = resolved.results.map((r) => Number(r.secs));
    const median = secs.length ? (secs.length % 2 ? secs[(secs.length - 1) / 2] : (secs[secs.length / 2 - 1] + secs[secs.length / 2]) / 2) : null;
    return toolText({
      days,
      events: events.results,
      reports: reports.results,
      median_hours_to_resolve: median === null ? null : Math.round((median / 3600) * 10) / 10,
      links_by_status: links.results,
    });
  }

  return { rpcError: { code: -32602, message: 'Unknown tool' } };
}

const JS = `
// "Go back" on the check-before-you-continue page goes back when there is a page to go back to.
document.addEventListener('click', function (e) {
  var back = e.target.closest && e.target.closest('[data-back]');
  if (back && window.history.length > 1) { e.preventDefault(); window.history.back(); }
});
// Home hero motion. All of it is decorative and is skipped under prefers-reduced-motion.
(function () {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  // Counter: count up to the number in the markup, then tick +1 every few seconds.
  var num = document.querySelector('.pv .cnt');
  if (num) {
    var target = parseInt(num.textContent, 10) || 0;
    var value = target;
    var lastBar = document.querySelector('.pv .bars span:last-child');
    var began = null;
    var show = function (n) { num.textContent = n.toLocaleString('en-US'); };
    var pulse = function (el, frames) {
      if (el && el.animate) el.animate(frames, { duration: 520, easing: 'ease-out' });
    };
    var tick = function () {
      if (!document.hidden) {
        value += 1;
        show(value);
        pulse(lastBar, [{ transform: 'scaleY(1)' }, { transform: 'scaleY(1.14)' }, { transform: 'scaleY(1)' }]);
        pulse(num, [{ transform: 'translateY(0)' }, { transform: 'translateY(-3px)' }, { transform: 'translateY(0)' }]);
      }
      setTimeout(tick, 2600 + Math.random() * 2600);
    };
    var step = function (now) {
      if (began === null) began = now;
      var p = Math.min((now - began) / 1200, 1);
      show(Math.round(target * (1 - Math.pow(1 - p, 3))));
      if (p < 1) requestAnimationFrame(step);
      else setTimeout(tick, 2600);
    };
    show(0);
    requestAnimationFrame(step);
  }

  // Parallax: shapes shift a few px against the cursor. Mouse only, one write per frame.
  var layers = document.querySelectorAll('.rc');
  if (!layers.length || !window.matchMedia('(hover: hover) and (pointer: fine)').matches) return;
  var mx = 0, my = 0, queued = false;
  window.addEventListener('pointermove', function (e) {
    if (e.pointerType && e.pointerType !== 'mouse') return;
    mx = e.clientX / window.innerWidth - 0.5;
    my = e.clientY / window.innerHeight - 0.5;
    if (queued) return;
    queued = true;
    requestAnimationFrame(function () {
      queued = false;
      for (var i = 0; i < layers.length; i++) {
        layers[i].style.setProperty('--mx', mx.toFixed(3));
        layers[i].style.setProperty('--my', my.toFixed(3));
      }
    });
  }, { passive: true });
})();

// Home: the example card shows the custom name as it is typed (same steps as slugify).
(function () {
  var name = document.getElementById('name');
  var ex = document.querySelector('.pv .ex');
  if (!name || !ex) return;
  var show = function () {
    var slug = name.value.normalize('NFKD').replace(/[\\u0300-\\u036f]/g, '').replace(/[\\u0111\\u0110]/g, 'd')
      .toLowerCase().replace(/[^a-z0-9_]+/g, '-').replace(/^[-_]+|[-_]+$/g, '').slice(0, ${NAME_MAX_LENGTH}).replace(/^[-_]+|[-_]+$/g, '');
    ex.textContent = ex.getAttribute('data-pre') + (slug || 'hello');
  };
  name.addEventListener('input', show);
  show();
})();

document.addEventListener('click', async function (e) {
  var btn = e.target.closest('[data-copy]');
  if (!btn) return;
  var text = btn.getAttribute('data-copy');
  try {
    await navigator.clipboard.writeText(text);
  } catch (err) {
    var ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch (e2) {}
    ta.remove();
  }
  if (!btn._label) btn._label = btn.innerHTML; // some buttons have an icon
  clearTimeout(btn._copiedTimer);
  btn.textContent = btn.getAttribute('data-copied') || 'Copied';
  btn.classList.add('copied');
  btn._copiedTimer = setTimeout(function () {
    btn.innerHTML = btn._label;
    btn.classList.remove('copied');
  }, 1500);
});
// Rename. Clicking the box or the pen starts editing with the name selected.
// While editing, the name is highlighted and Save replaces the pen. Escape undoes.
document.querySelectorAll('form[data-rename]').forEach(function (form) {
  var input = form.querySelector('textarea[name=name]');
  var was = input.getAttribute('data-was');
  var note = form.parentNode.querySelector('.rnmsg');
  var fit = function () {
    input.style.height = 'auto';
    input.style.height = input.scrollHeight + 'px';
  };
  var sync = function () {
    form.classList.toggle('dirty', input.value.trim() !== was);
    fit();
    if (note) note.hidden = true;
  };
  input.addEventListener('input', sync);
  form.addEventListener('click', function (e) {
    if (e.target === input || e.target.closest('.sv')) return;
    input.focus();
    input.select();
  });
  input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (form.requestSubmit) form.requestSubmit();
      return;
    }
    if (e.key !== 'Escape') return;
    input.value = was;
    sync();
    input.blur();
  });
  fit();
});
document.querySelectorAll('input.short').forEach(function (el) {
  el.addEventListener('focus', function () { el.select(); });
});
document.addEventListener('submit', function (e) {
  var form = e.target;
  // Saving a name that was not changed just leaves the box.
  if (form.hasAttribute('data-rename') && !form.classList.contains('dirty')) {
    e.preventDefault();
    if (document.activeElement) document.activeElement.blur();
    return;
  }
  var msg = form.getAttribute('data-confirm');
  if (msg && !window.confirm(msg)) {
    e.preventDefault();
    return;
  }
  if (form.hasAttribute('data-rename')) {
    e.preventDefault();
    var note = form.parentNode.querySelector('.rnmsg');
    var save = form.querySelector('.sv');
    var renameFallback = form.getAttribute('data-rename-error') || 'Could not change the name.';
    save.disabled = true;
    fetch(form.action, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(new FormData(form)).toString()
    })
      .then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (res.ok && data.location) { location.href = data.location; return; }
          throw new Error(data.error || renameFallback);
        });
      })
      .catch(function (err) {
        save.disabled = false;
        var message = err && err.message ? err.message : '';
        if (!message || message === 'Failed to fetch') message = renameFallback;
        note.textContent = message;
        note.hidden = false;
        form.querySelector('textarea[name=name]').focus({ preventScroll: true });
      });
    return;
  }
  if (!form.hasAttribute('data-row-delete')) return;
  e.preventDefault();
  var btn = form.querySelector('button');
  var row = form.closest('li');
  if (btn) btn.disabled = true;
  fetch(form.action, { method: 'POST', headers: { Accept: 'application/json' } })
    .then(function (res) {
      if (res.ok) return;
      return res.json().catch(function () { return {}; }).then(function (data) {
        var fallback = res.status === 403 ? 'This delete was blocked.' : 'Could not delete this link.';
        var words = row && row.closest('[data-delete-error]');
        throw new Error(words ? words.getAttribute('data-delete-error') : (data && data.error) || fallback);
      });
    })
    .then(function () {
      var list = row.parentNode;
      row.remove();
      // The last row: the home page drops the whole Recent links block, the same
      // way the server omits it when there are no links. Your links shows the
      // empty state a reload shows.
      if (!list.children.length) {
        var recent = list.closest('.recent');
        if (recent) {
          recent.remove();
          return;
        }
        var stale = list.previousElementSibling;
        if (stale && stale.classList.contains('delnote')) stale.remove();
        var empty = document.createElement('div');
        empty.className = 'empty';
        var p = document.createElement('p');
        p.textContent = 'No links yet';
        var a = document.createElement('a');
        a.className = 'button primary';
        a.href = '/';
        a.textContent = 'Create your first link';
        empty.appendChild(p);
        empty.appendChild(a);
        list.replaceWith(empty);
        return;
      }
      var note = list.previousElementSibling;
      if (!note || !note.classList.contains('delnote')) {
        note = document.createElement('p');
        note.className = 'notice delnote';
        note.setAttribute('role', 'status');
        list.parentNode.insertBefore(note, list);
      }
      note.textContent = list.getAttribute('data-deleted') || 'Deleted';
    })
    .catch(function (err) {
      if (btn) btn.disabled = false;
      if (!row) return;
      var errEl = row.querySelector('.rowmsg');
      if (!errEl) {
        errEl = document.createElement('p');
        errEl.className = 'rowmsg';
        errEl.setAttribute('role', 'alert');
        row.appendChild(errEl);
      }
      var message = err && err.message ? err.message : '';
      if (!message || message === 'Failed to fetch') {
        var words = row.closest('[data-delete-error]');
        message = words ? words.getAttribute('data-delete-error') : 'Could not delete this link.';
      }
      errEl.textContent = message;
    });
});
// Tell the server this browser's UTC offset so "Today" and the chart use local days.
try {
  document.cookie = 'tz=' + (-new Date().getTimezoneOffset()) + '; Path=/; Max-Age=31536000; SameSite=Lax' +
    (location.protocol === 'https:' ? '; Secure' : '');
} catch (e) {}
`;

const REVIEW_JS = `
// Comment pins for staging review mode. Clicks here stay on the page.
(function () {
  var reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var AUTHOR_KEY = 'linki-review-author';
  var pageItems = [];
  var allItems = [];
  var tab = 'page';
  var picking = false;
  var picked = null;
  var hoverQueued = false;

  function authorName() {
    try {
      var saved = localStorage.getItem(AUTHOR_KEY);
      if (saved && saved.trim()) return saved.trim().slice(0, 80);
    } catch (err) {}
    return 'Kiet';
  }

  function rememberAuthor(value) {
    var clean = String(value || '').trim().slice(0, 80) || 'Kiet';
    try { localStorage.setItem(AUTHOR_KEY, clean); } catch (err) {}
    return clean;
  }

  function node(tag, className, text) {
    var el = document.createElement(tag);
    if (className) el.className = className;
    if (text != null) el.textContent = text;
    return el;
  }

  function statusLabel(status) {
    return status === 'in_progress' ? 'in progress' : (status || 'open');
  }

  function api(path, options) {
    var opts = options || {};
    var headers = opts.headers || {};
    headers.Accept = 'application/json';
    opts.headers = headers;
    opts.credentials = 'same-origin';
    return fetch(path, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) throw new Error((data && data.error) || 'Could not save.');
        return data;
      });
    });
  }

  var dock = node('div', 'review-dock');
  dock.setAttribute('data-review', '');
  var listBtn = node('button', 'secondary review-listbtn', 'List');
  listBtn.type = 'button';
  listBtn.setAttribute('aria-label', 'Open comments');
  var fab = node('button', 'review-fab', 'Comment');
  fab.type = 'button';
  fab.setAttribute('data-review-fab', '');
  fab.setAttribute('aria-pressed', 'false');
  dock.append(listBtn, fab);

  var hover = node('div', 'review-hover');
  hover.setAttribute('data-review', '');
  hover.hidden = true;

  var pop = node('div', 'review-pop');
  pop.setAttribute('data-review', '');
  pop.hidden = true;
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', 'New comment');
  var popLabel = node('p', 'review-pop-label', 'Comment');
  var area = node('textarea');
  area.setAttribute('aria-label', 'Comment');
  area.placeholder = 'Comment';
  area.maxLength = 4000;
  area.rows = 3;
  var nameInput = node('input');
  nameInput.type = 'text';
  nameInput.maxLength = 80;
  nameInput.placeholder = 'Name';
  nameInput.setAttribute('aria-label', 'Name');
  nameInput.value = authorName();
  var popErr = node('p', 'review-err');
  popErr.hidden = true;
  popErr.setAttribute('role', 'alert');
  var popActions = node('div', 'review-actions');
  var saveBtn = node('button', 'review-go', 'Save');
  saveBtn.type = 'button';
  var cancelBtn = node('button', 'secondary', 'Cancel');
  cancelBtn.type = 'button';
  popActions.append(saveBtn, cancelBtn);
  pop.append(popLabel, area, nameInput, popErr, popActions);

  var panel = node('aside', 'review-panel');
  panel.setAttribute('data-review', '');
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Comments');
  panel.hidden = true;
  var head = node('div', 'review-head');
  head.append(node('h2', null, 'Comments'));
  var headBtns = node('div', 'review-head-btns');
  var copyBtn = node('button', 'secondary', 'Copy agent link');
  copyBtn.type = 'button';
  var closeBtn = node('button', 'secondary', 'Close');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', 'Close comments');
  headBtns.append(copyBtn, closeBtn);
  head.append(headBtns);
  var who = node('label', 'review-who');
  who.append(document.createTextNode('Name'));
  var whoInput = node('input');
  whoInput.type = 'text';
  whoInput.maxLength = 80;
  whoInput.value = authorName();
  whoInput.setAttribute('aria-label', 'Your name');
  who.append(whoInput);
  var tabs = node('div', 'review-tabs');
  tabs.setAttribute('role', 'tablist');
  var tabPage = node('button', 'review-tab', 'This page');
  tabPage.type = 'button';
  tabPage.setAttribute('role', 'tab');
  var tabAll = node('button', 'review-tab', 'All pages');
  tabAll.type = 'button';
  tabAll.setAttribute('role', 'tab');
  tabs.append(tabPage, tabAll);
  var list = node('div', 'review-list');
  list.setAttribute('role', 'tabpanel');
  panel.append(head, who, tabs, list);

  var layer = node('div', 'review-pins');
  layer.setAttribute('data-review', '');
  document.body.append(layer, hover, pop, panel, dock);

  function syncName(from) {
    var author = rememberAuthor(from.value);
    if (nameInput.value !== author) nameInput.value = author;
    if (whoInput.value !== author) whoInput.value = author;
  }
  nameInput.addEventListener('change', function () { syncName(nameInput); });
  whoInput.addEventListener('change', function () { syncName(whoInput); });

  function closePop() {
    pop.hidden = true;
    popErr.hidden = true;
    picked = null;
    hover.hidden = true;
  }

  function setPicking(on) {
    picking = on;
    document.body.classList.toggle('review-picking', on);
    fab.setAttribute('aria-pressed', on ? 'true' : 'false');
    fab.textContent = on ? 'Cancel' : 'Comment';
    if (!on) closePop();
  }

  function openPanel() {
    setPicking(false);
    panel.hidden = false;
    document.body.classList.add('review-panel-open');
    if (reduce) panel.classList.add('open');
    else requestAnimationFrame(function () { panel.classList.add('open'); });
    if (tab === 'page') renderList(pageItems);
    else renderList(allItems);
  }

  function closePanel() {
    panel.classList.remove('open');
    document.body.classList.remove('review-panel-open');
    if (reduce) panel.hidden = true;
    else setTimeout(function () {
      if (!panel.classList.contains('open')) panel.hidden = true;
    }, 200);
  }

  function showPopErr(message) {
    popErr.hidden = false;
    popErr.textContent = message;
  }

  function showListError(message) {
    var err = node('p', 'review-err', message);
    err.setAttribute('role', 'alert');
    list.prepend(err);
  }

  function updateCount() {
    var n = pageItems.length;
    listBtn.textContent = n ? String(n) : 'List';
    listBtn.setAttribute('aria-label', n ? 'Open ' + n + ' comments' : 'Open comments');
  }

  function findEl(selector) {
    if (!selector) return null;
    try {
      var el = document.querySelector(selector);
      if (!el || (el.closest && el.closest('[data-review]'))) return null;
      return el;
    } catch (err) {
      return null;
    }
  }

  function placePins() {
    var seen = {};
    pageItems.forEach(function (item) {
      var el = findEl(item.selector);
      var rect = el ? el.getBoundingClientRect() : null;
      item._found = !!(rect && (rect.width || rect.height));
      var key = String(item.id);
      seen[key] = true;
      var pin = layer.querySelector('[data-pin="' + key + '"]');
      if (!item._found) {
        if (pin) pin.remove();
        return;
      }
      if (!pin) {
        pin = node('button', 'review-pin', key);
        pin.type = 'button';
        pin.setAttribute('data-pin', key);
        pin.addEventListener('click', function (e) {
          e.preventDefault();
          e.stopPropagation();
          focusComment(item.id);
        });
        layer.append(pin);
      }
      var kind = item.status === 'in_progress' ? 'progress' : (item.status || 'open');
      pin.className = 'review-pin is-' + kind;
      pin.textContent = key;
      pin.style.left = (rect.left + (rect.width * Number(item.x_pct)) / 100) + 'px';
      pin.style.top = (rect.top + (rect.height * Number(item.y_pct)) / 100) + 'px';
      pin.setAttribute('aria-label', 'Comment ' + key + ', ' + statusLabel(item.status));
      pin.title = String(item.body || '').slice(0, 140);
    });
    layer.querySelectorAll('[data-pin]').forEach(function (pin) {
      if (!seen[pin.getAttribute('data-pin')]) pin.remove();
    });
    if (tab === 'page' && !panel.hidden) {
      pageItems.forEach(function (item) {
        var note = list.querySelector('[data-missing="' + item.id + '"]');
        if (note) note.hidden = item._found !== false;
      });
    }
  }

  function placeDock() {
    dock.classList.remove('raised');
    var form = document.querySelector('form.create');
    if (!form) return;
    var fr = form.getBoundingClientRect();
    var dr = dock.getBoundingClientRect();
    var overlap = dr.left < fr.right && dr.right > fr.left && dr.top < fr.bottom && dr.bottom > fr.top;
    if (overlap) dock.classList.add('raised');
  }

  function renderList(items) {
    list.replaceChildren();
    tabPage.setAttribute('aria-selected', tab === 'page' ? 'true' : 'false');
    tabAll.setAttribute('aria-selected', tab === 'all' ? 'true' : 'false');
    tabPage.classList.toggle('on', tab === 'page');
    tabAll.classList.toggle('on', tab === 'all');
    if (!items.length) {
      list.append(node('p', 'review-empty', tab === 'page' ? 'No comments on this page.' : 'No comments yet.'));
      return;
    }
    items.forEach(function (item) { list.append(renderCard(item)); });
  }

  function renderCard(item) {
    var card = node('article', 'review-card');
    card.setAttribute('data-review-id', String(item.id));
    var top = node('div', 'review-card-top');
    top.append(node('span', 'review-id', '#' + item.id));
    var kind = item.status === 'in_progress' ? 'progress' : (item.status || 'open');
    top.append(node('span', 'review-status st-' + kind, statusLabel(item.status)));
    card.append(top);
    if (tab === 'all') {
      var pathLink = node('a', 'review-path', item.path);
      pathLink.href = item.path;
      card.append(pathLink);
    }
    card.append(node('p', 'review-el', item.element_desc || ''));
    var missing = node('p', 'review-missing', 'element not found');
    missing.setAttribute('data-missing', String(item.id));
    missing.hidden = item.path !== location.pathname || item._found !== false;
    card.append(missing);
    card.append(node('p', 'review-body', item.body || ''));
    var meta = item.author || 'Kiet';
    if (item.assignee) meta += ' · ' + item.assignee;
    card.append(node('p', 'review-meta', meta));
    if (item.pr_url) {
      var pr = node('a', 'review-pr', item.pr_url);
      pr.href = item.pr_url;
      pr.target = '_blank';
      pr.rel = 'noopener noreferrer';
      card.append(pr);
    }
    var resolve = node('button', 'secondary', item.status === 'fixed' ? 'Reopen' : 'Resolve');
    resolve.type = 'button';
    resolve.addEventListener('click', function () {
      resolve.disabled = true;
      api('/review/comments/' + item.id, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: item.status === 'fixed' ? 'open' : 'fixed' })
      }).then(refresh).catch(function (err) {
        resolve.disabled = false;
        showListError(err.message);
      });
    });
    card.append(resolve);
    var replies = node('div', 'review-replies');
    (item.replies || []).forEach(function (reply) {
      var line = node('p', 'review-reply');
      line.append(node('strong', null, reply.author || 'Kiet'));
      line.append(document.createTextNode(' ' + (reply.body || '')));
      replies.append(line);
    });
    card.append(replies);
    var replyBox = node('textarea');
    replyBox.rows = 2;
    replyBox.maxLength = 4000;
    replyBox.placeholder = 'Reply';
    replyBox.setAttribute('aria-label', 'Reply to comment ' + item.id);
    var replyBtn = node('button', 'secondary', 'Reply');
    replyBtn.type = 'button';
    replyBtn.addEventListener('click', function () {
      var text = replyBox.value.trim();
      if (!text) return;
      replyBtn.disabled = true;
      api('/review/comments/' + item.id + '/reply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: text, author: rememberAuthor(whoInput.value) })
      }).then(refresh).catch(function (err) {
        replyBtn.disabled = false;
        showListError(err.message);
      });
    });
    card.append(replyBox, replyBtn);
    return card;
  }

  function selectTab(next) {
    tab = next;
    if (next === 'page') renderList(pageItems);
    else refreshAll();
  }

  function focusComment(id) {
    tab = 'page';
    openPanel();
    var card = list.querySelector('[data-review-id="' + id + '"]');
    if (!card) return;
    list.querySelectorAll('.review-current').forEach(function (el) { el.classList.remove('review-current'); });
    card.classList.add('review-current');
    card.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
  }

  function refreshAll() {
    return api('/review/comments').then(function (data) {
      allItems = data.comments || [];
      if (tab === 'all') renderList(allItems);
    }).catch(function (err) {
      showListError(err.message || 'Could not load comments.');
    });
  }

  function refresh() {
    var qs = new URLSearchParams();
    qs.set('path', location.pathname);
    return api('/review/comments?' + qs.toString()).then(function (data) {
      pageItems = data.comments || [];
      placePins();
      updateCount();
      if (tab === 'page') renderList(pageItems);
      else return refreshAll();
    }).catch(function (err) {
      showListError(err.message || 'Could not load comments.');
    });
  }

  function pinTarget(target) {
    var el = target && target.nodeType === 1 ? target : target && target.parentElement;
    if (!el || (el.closest && el.closest('[data-review]'))) return null;
    var better = el.closest && el.closest('button, a, input, textarea, select, label, summary, h1, h2, h3, p, li');
    if (better && !(better.closest && better.closest('[data-review]'))) el = better;
    if (el === document.documentElement) return document.body;
    return el;
  }

  function cssPath(el) {
    if (!el || el === document.body || el === document.documentElement) return 'body';
    var parts = [];
    var node = el;
    while (node && node.nodeType === 1 && node !== document.body && node !== document.documentElement) {
      if (node.hasAttribute && node.hasAttribute('data-review')) return 'body';
      var id = node.getAttribute && node.getAttribute('id');
      if (id && /^[A-Za-z][\w-]*$/.test(id)) {
        parts.unshift('#' + id);
        break;
      }
      var part = node.tagName.toLowerCase();
      var parent = node.parentElement;
      if (parent) {
        var same = 0;
        var index = 0;
        var kids = parent.children;
        for (var i = 0; i < kids.length; i++) {
          if (kids[i].tagName === node.tagName) {
            same += 1;
            if (kids[i] === node) index = same;
          }
        }
        if (same > 1) part += ':nth-of-type(' + index + ')';
      }
      parts.unshift(part);
      node = parent;
    }
    return parts.join(' > ') || 'body';
  }

  function visibleLabel(el) {
    var text = '';
    try { text = (el.innerText || '').replace(/\s+/g, ' ').trim(); } catch (err) {}
    if (!text) text = (el.textContent || '').replace(/\s+/g, ' ').trim();
    var aria = (el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
    var label = text;
    if (!label || (aria && text.length > 40 && aria.length <= text.length)) label = aria;
    if (!label) label = text;
    if (label.length > 40) label = label.slice(0, 39) + '\u2026';
    return label;
  }

  function sectionHeading(el) {
    var node = el;
    while (node && node !== document.body) {
      var parent = node.parentElement;
      if (!parent) break;
      var sibs = parent.children;
      for (var i = 0; i < sibs.length; i++) {
        if (sibs[i] === node) break;
        var heading = null;
        if (sibs[i].matches && sibs[i].matches('h1, h2')) heading = sibs[i];
        else if (sibs[i].querySelector) heading = sibs[i].querySelector('h1, h2');
        if (heading && !(heading.closest && heading.closest('[data-review]'))) {
          var text = (heading.textContent || '').replace(/\s+/g, ' ').trim();
          if (text) return text.slice(0, 60);
        }
      }
      node = parent;
    }
    var h1 = document.querySelector('main h1');
    return h1 ? (h1.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60) : '';
  }

  function elementDesc(el) {
    var tag = el.tagName ? el.tagName.toLowerCase() : 'element';
    var label = visibleLabel(el);
    var desc = label ? tag + ' "' + label + '"' : tag;
    var row = el.closest ? el.closest('li') : null;
    if (row && row.parentElement) {
      var items = [];
      var children = row.parentElement.children;
      for (var i = 0; i < children.length; i++) if (children[i].tagName === 'LI') items.push(children[i]);
      var index = items.indexOf(row) + 1;
      var heading = sectionHeading(row);
      if (index > 0 && heading) desc += ' in row ' + index + ' of ' + heading;
    }
    if (desc.length > 180) desc = desc.slice(0, 179) + '\u2026';
    return desc;
  }

  function boxPercent(el, clientX, clientY) {
    var rect = el.getBoundingClientRect();
    var x = rect.width ? ((clientX - rect.left) / rect.width) * 100 : 50;
    var y = rect.height ? ((clientY - rect.top) / rect.height) * 100 : 50;
    x = Math.max(0, Math.min(100, x));
    y = Math.max(0, Math.min(100, y));
    return { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 };
  }

  function placePopover(x, y) {
    pop.classList.remove('sheet');
    if (window.innerWidth < 640) {
      pop.classList.add('sheet');
      pop.style.left = '';
      pop.style.top = '';
      return;
    }
    pop.style.left = Math.max(8, Math.min(x + 12, window.innerWidth - 308)) + 'px';
    pop.style.top = Math.max(8, Math.min(y + 12, window.innerHeight - 250)) + 'px';
  }

  function openComposer(e) {
    var el = pinTarget(e.target);
    if (!el) return;
    var pct = boxPercent(el, e.clientX, e.clientY);
    picked = { el: el, x: pct.x, y: pct.y };
    popLabel.textContent = elementDesc(el);
    popErr.hidden = true;
    area.value = '';
    placePopover(e.clientX, e.clientY);
    pop.hidden = false;
    hover.hidden = true;
    area.focus();
  }

  function saveComment() {
    if (!picked) return;
    var body = area.value.trim();
    if (!body) { showPopErr('Write a comment first.'); return; }
    var author = rememberAuthor(nameInput.value);
    whoInput.value = author;
    saveBtn.disabled = true;
    api('/review/comments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: location.pathname,
        selector: cssPath(picked.el),
        element_desc: elementDesc(picked.el),
        x_pct: picked.x,
        y_pct: picked.y,
        viewport_w: window.innerWidth,
        author: author,
        body: body
      })
    }).then(function () {
      closePop();
      setPicking(false);
      return refresh();
    }).catch(function (err) {
      showPopErr(err.message || 'Could not save the comment.');
    }).then(function () { saveBtn.disabled = false; });
  }

  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('data-review', '');
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (err) {}
    ta.remove();
  }

  fab.addEventListener('click', function () {
    if (!panel.hidden) closePanel();
    setPicking(!picking);
  });
  listBtn.addEventListener('click', function () {
    if (panel.hidden) openPanel();
    else closePanel();
  });
  closeBtn.addEventListener('click', closePanel);
  cancelBtn.addEventListener('click', function () { setPicking(false); });
  saveBtn.addEventListener('click', saveComment);
  tabPage.addEventListener('click', function () { selectTab('page'); });
  tabAll.addEventListener('click', function () { selectTab('all'); });
  copyBtn.addEventListener('click', function () {
    api('/review/link').then(function (data) {
      var text = data.text || '';
      if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text);
      fallbackCopy(text);
    }).then(function () {
      copyBtn.textContent = 'Copied';
      setTimeout(function () { copyBtn.textContent = 'Copy agent link'; }, 1500);
    }).catch(function () {
      copyBtn.textContent = 'Could not copy';
      setTimeout(function () { copyBtn.textContent = 'Copy agent link'; }, 1500);
    });
  });

  document.addEventListener('click', function (e) {
    if (!picking) return;
    if (e.target.closest && e.target.closest('[data-review]')) return;
    e.preventDefault();
    e.stopPropagation();
    openComposer(e);
  }, true);
  document.addEventListener('submit', function (e) {
    if (!picking) return;
    if (e.target.closest && e.target.closest('[data-review]')) return;
    e.preventDefault();
    e.stopPropagation();
  }, true);
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    if (!pop.hidden) { setPicking(false); return; }
    if (picking) { setPicking(false); return; }
    if (!panel.hidden) closePanel();
  });
  document.addEventListener('pointermove', function (e) {
    if (!picking || !pop.hidden) return;
    if (e.pointerType && e.pointerType !== 'mouse') return;
    var x = e.clientX;
    var y = e.clientY;
    if (hoverQueued) return;
    hoverQueued = true;
    requestAnimationFrame(function () {
      hoverQueued = false;
      if (!picking || !pop.hidden) { hover.hidden = true; return; }
      var under = document.elementFromPoint(x, y);
      var el = under ? pinTarget(under) : null;
      if (!el) { hover.hidden = true; return; }
      var rect = el.getBoundingClientRect();
      hover.hidden = false;
      hover.style.left = rect.left + 'px';
      hover.style.top = rect.top + 'px';
      hover.style.width = Math.max(rect.width, 2) + 'px';
      hover.style.height = Math.max(rect.height, 2) + 'px';
    });
  }, { passive: true });

  window.addEventListener('resize', function () { placePins(); placeDock(); });
  window.addEventListener('scroll', function () { placePins(); placeDock(); }, true);
  refresh().then(function () { placeDock(); });
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(function () { placePins(); placeDock(); });
  }
})();
`;

const CSS = `
:root{--paper:#F3F3F1;--surface:#FFFFFF;--pressed:#E3E3DF;--ink:#1E2330;--on-ink:#FFFFFF;--muted:#676B77;
  --line:#DCDCD8;--line-soft:#EFEFEC;--zero:#CFCFCA;--accent:#2665D6;--on-accent:#FFFFFF;--accent-text:#2665D6;
  --pink:#E9C0E9;--on-pink:#3B1036;--mustard:#D2A72A;--on-mustard:#2F2203;--maroon:#780016;--on-maroon:#FFFFFF;--danger:#C4281C;
  --display:"Bricolage Grotesque",system-ui,sans-serif;--ui:Inter,system-ui,sans-serif;--mono:"Space Mono",ui-monospace,Menlo,monospace;color-scheme:light}
@media (prefers-color-scheme:dark){:root{--paper:#111318;--surface:#1A1D24;--pressed:#2A2D36;--ink:#F2F2EE;--on-ink:#111318;--muted:#A3A7B2;
  --line:#2E323C;--line-soft:#242730;--zero:#3A3E48;--accent-text:#8AB0FF;--maroon:#9E1B32;--danger:#FF8A7A;color-scheme:dark}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;flex-direction:column;background:var(--paper);color:var(--ink);font:400 16px/1.5 var(--ui);-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:100%}
a{color:var(--ink);text-underline-offset:3px}
:focus-visible{outline:3px solid var(--ink);outline-offset:2px}
p{margin:0}
h1{margin:0;font:800 44px/.98 var(--display);letter-spacing:-.035em;overflow-wrap:anywhere}
h2{margin:0;font:700 24px/1.2 var(--display);letter-spacing:-.02em}
/* Even out headings and short lines. Body copy avoids a one-word last line.
   noOrphan() does the same for browsers that do not understand text-wrap. */
h1,h2,h3{text-wrap:balance}
p{text-wrap:pretty}
.lede,.usp p,.note,.hint,.mcpf p,.tk,.notice,.error,.rnz>p,.dz>p,.msg .muted{text-wrap:balance}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}

/* header, panel, footer */
header{display:flex;justify-content:space-between;align-items:center;gap:16px;width:100%;max-width:1080px;height:64px;margin:0 auto;padding:0 20px}
.brand{display:inline-flex;align-items:center;gap:8px;min-height:44px;font:700 22px/1.2 var(--display);letter-spacing:-.01em;text-decoration:none}
.brand svg{flex:none;width:28px;height:28px}
.pill{display:inline-flex;align-items:center;height:38px;padding:0 16px;border:1px solid var(--line);border-radius:999px;background:var(--surface);font-weight:600;font-size:14px;text-decoration:none}
.pill[aria-current]{background:var(--pressed)}
.panel{flex:1 0 auto;width:calc(100% - 40px);max-width:1040px;margin:0 auto 28px;padding:34px 36px;background:var(--surface);border-radius:26px}
.panel.home{flex-grow:0}
.sitefoot{display:flex;flex-wrap:wrap;gap:8px 18px;width:100%;max-width:1080px;margin:0 auto;padding:0 20px 28px;color:var(--muted);font-size:13px}
.sitefoot a{color:var(--muted)}
.doc{max-width:68ch}
.doc h1{font-size:36px}
.doc h2{margin-top:28px;font-size:22px}
.doc p,.doc li{margin-top:10px}
.doc ul,.doc ol{margin:0;padding-left:1.2em}
.doc .wide{overflow-x:auto;margin-top:16px}
.doc table{border-collapse:collapse;width:100%;font-size:14px}
.doc th,.doc td{padding:8px 12px 8px 0;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
.doc th{font-weight:600}
.doc code{font-family:var(--mono);font-size:.92em}
.faq{margin-top:36px;padding-top:22px;border-top:1px solid var(--line-soft)}
.faq summary{cursor:pointer;font:700 18px/1.3 var(--display)}
.faq h3{margin:16px 0 0;font:700 16px/1.3 var(--ui);letter-spacing:0}
.faq p{margin-top:4px;font-size:14px;color:var(--muted)}
body.consent main.approve-wrap{flex:1 0 auto;display:flex;align-items:center;align-items:safe center;justify-content:center;width:100%;max-width:none;margin:0;padding:24px 16px;background:transparent;border-radius:0}
.approve{width:min(440px,100%);padding:28px 24px 18px;background:var(--surface);border-radius:26px;text-align:center}
.approve .pair{display:flex;align-items:center;justify-content:center;margin:0 0 18px}
.approve .mark{display:grid;place-items:center;width:56px;height:56px}
.approve .mark svg{width:56px;height:56px}
.approve .mark img{width:56px;height:56px;object-fit:cover;border-radius:16px}
.approve .badge{display:grid;place-items:center;width:56px;height:56px;border-radius:16px;background:var(--ink);color:var(--on-ink);font:800 26px/1 var(--display)}
.approve .join{position:relative;width:44px;height:4px;margin:0 10px;border-radius:999px;background:var(--mustard)}
.approve .join::after{content:"";position:absolute;left:50%;top:50%;width:12px;height:12px;border-radius:3px;background:var(--pink);transform:translate(-50%,-50%) rotate(18deg)}
.approve h1{font-size:34px;letter-spacing:-.03em;overflow-wrap:break-word}
.approve .can{list-style:none;margin:16px 0 0;padding:0;text-align:left}
.approve .can li{position:relative;margin-top:8px;padding-left:22px;font-size:15px;font-weight:600}
.approve .can li::before{content:"";position:absolute;left:0;top:.42em;width:10px;height:10px;border-radius:3px;background:var(--accent)}
.approve .can li:nth-child(2)::before{background:var(--maroon);transform:rotate(8deg)}
.approve .scope{margin-top:12px;text-align:left;font-size:13px;line-height:1.45;color:var(--muted)}
.approve .scope a{color:var(--ink);font-weight:600}
.approve .none{margin-top:12px;text-align:left;font-size:14px;font-weight:700}
.approve form{display:flex;flex-direction:column;gap:4px;margin-top:18px}
.approve .allow{width:100%;height:52px;border:0;background:var(--accent);color:#fff;font:700 16px/1 var(--ui)}
.approve a.allow{margin-top:18px}
.approve .quiet{width:100%;height:44px;border:0;background:transparent;color:var(--muted);font:600 15px/1 var(--ui)}
.approve .quiet:hover{color:var(--ink)}
@media (max-width:520px){
  body.consent main.approve-wrap{padding:12px 10px 16px}
  .approve{padding:22px 16px 12px;border-radius:22px}
  .approve h1{font-size:28px}
}
.apps{margin-top:18px}
.apps h3{font:600 13px/1.3 var(--ui);letter-spacing:0}
.apps ul{list-style:none;margin:8px 0 0;padding:0}
.apps li{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:8px 0;border-top:1px dashed var(--line);font-size:14px}
.apps form{margin:0}
.apps .date{margin-left:8px;color:var(--muted);font-size:12px}

/* hero + form */
.hero{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,1fr);gap:28px}
.hero h1{font-size:48px;line-height:1.08;text-wrap:balance}
.hl{color:var(--accent-text)}
.lede{margin-top:14px;color:var(--muted)}
.create{display:grid;grid-template-columns:minmax(0,1fr) auto;grid-template-areas:"url url" "name go";gap:10px;margin-top:24px}
input[type=text]{display:block;width:100%;min-width:0;height:48px;padding:0 18px;font:400 14px var(--ui);color:var(--ink);background:var(--paper);border:0;border-radius:16px}
input::placeholder{color:var(--muted);opacity:1}
/* The create form is one system: every control is 56px tall with a 16px
   radius and a 2px border, and both fields use Inter at 16px (16px also keeps
   iOS from zooming in). The URL field is the hero: an ink border. The name is
   secondary: a quiet border and a fixed "linki.ing/" prefix. Focus is the same
   blue ring everywhere; a mistake turns the field's border red. Monospace is
   kept for short links that exist (result card, chips), not for typing. */
.create #url,.namef{height:56px;border:2px solid var(--line);border-radius:16px;background:var(--paper);transition:border-color 120ms ease-out,box-shadow 120ms ease-out}
.create #url{grid-area:url;padding:0 16px;font:500 16px/1 var(--ui);border-color:var(--ink)}
.namef{grid-area:name;display:flex;align-items:center;min-width:0;padding-left:16px;cursor:text}
.namef:hover{border-color:var(--zero)}
.namef .pre{flex:0 1 auto;min-width:0;max-width:55%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;direction:rtl;font:600 16px/1 var(--ui);color:var(--ink)}
.namef input[type=text]{flex:1 1 7em;width:0;min-width:7em;height:100%;padding:0 10px 0 0;border-radius:0;background:none;font:500 16px/1 var(--ui)}
.create #url:focus,.namef:focus-within{border-color:var(--accent);box-shadow:0 0 0 4px color-mix(in srgb,var(--accent) 22%,transparent);outline:0}
.namef input:focus,.namef input:focus-visible{outline:0}
.create input::placeholder{font-size:15px;letter-spacing:-.01em}
.create #url[aria-invalid=true],.namef:has(input[aria-invalid=true]){border-color:var(--danger)}
.create #url[aria-invalid=true]:focus,.namef:has(input[aria-invalid=true]):focus-within{box-shadow:0 0 0 4px color-mix(in srgb,var(--danger) 20%,transparent)}
.create .primary{grid-area:go;height:56px;padding:0 26px;border-radius:16px;font-size:16px}
.create .primary:focus-visible{outline:0;box-shadow:0 0 0 4px color-mix(in srgb,var(--accent) 35%,transparent)}
.error{margin-top:12px;font-size:14px;font-weight:500;color:var(--danger)}
.appeal{margin-top:6px;font-size:13px;color:var(--muted)}
.appeal a{color:inherit}

/* buttons */
button,.button{display:inline-flex;align-items:center;justify-content:center;gap:6px;font:600 15px/1 var(--ui);border-radius:999px;cursor:pointer;white-space:nowrap;text-decoration:none}
.primary{height:50px;padding:0 26px;border:0;background:var(--ink);color:var(--on-ink)}
.secondary{height:36px;padding:0 16px;border:1px solid var(--line);background:var(--surface);color:var(--ink);font-size:13px}
a.secondary{font-size:14px}
button.copied{background:var(--accent);color:var(--on-accent);border-color:var(--accent)}

/* result card */
.rc{position:relative;overflow:hidden;overflow:clip;display:flex;flex-direction:column;min-height:260px;padding:26px;border-radius:24px;background:var(--accent);color:var(--on-accent)}
.rc::after{content:"";position:absolute;right:-40px;bottom:-40px;width:170px;height:170px;border-radius:40px;background:var(--pink);transform:rotate(18deg)}
.rc::before{content:"";position:absolute;right:70px;bottom:-60px;width:110px;height:110px;border-radius:50%;background:var(--mustard)}
.rc>*{position:relative;z-index:1}
.rc:not(.pv)::after,.rc:not(.pv)::before{transition:bottom 320ms cubic-bezier(.2,.7,.2,1)}
.rc:has(.qrbox[open])::after{bottom:-260px}
.rc:has(.qrbox[open])::before{bottom:-200px}
/* On the preview card the mustard dot sat under "lượt click"; it sits lower now. */
.pv::before{bottom:-84px}
.rc :focus-visible{outline-color:var(--on-accent)}
.cap{font-size:13px;font-weight:600}
/* The domain never shrinks. A short name sits beside it; a long one wraps
   onto the next line, still in full, rather than cutting linki.ing/. */
.rn{display:flex;flex-wrap:wrap;align-items:center;min-width:0;max-width:100%;margin-top:14px;padding:6px 6px 6px 16px;border-radius:14px;background:#FFFFFF;color:#1E2330;font:700 22px/1.2 var(--mono);cursor:text}
.rn.long{font-size:15px}
.rn.xlong{font-size:13px}
.rn:focus-within{outline:3px solid var(--on-accent);outline-offset:2px}
.rn .pre{flex:none;white-space:nowrap;overflow:visible;text-overflow:clip;color:#676B77}
.rn textarea{flex:1 1 0;width:0;min-width:0;min-height:40px;margin:0;padding:8px 6px 8px 3px;border:0;border-radius:8px;background:none;color:inherit;font:inherit;line-height:1.2;resize:none;overflow:hidden;overflow-wrap:anywhere;field-sizing:content}
.rn.long textarea,.rn.xlong textarea{flex-basis:calc(100% - 48px);width:auto;min-width:calc(100% - 48px)}
.rn:hover textarea{box-shadow:inset 0 -2px 0 #C5D2EE}
.rn:focus-within textarea{background:#E8EFFF;box-shadow:inset 0 -2px 0 #2665D6}
.rn textarea:focus-visible{outline:0}
.rn .pen{flex:none;width:34px;height:34px;margin-left:6px;padding:0;border:0;background:none;color:#676B77}
.rn .pen svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.rn:hover .pen{background:#F3F3F1;color:#1E2330}
.rn .sv{display:none;flex:none;height:30px;margin-left:8px;padding:0 13px;border:0;background:#1E2330;color:#FFFFFF;font-size:12px}
.rn:focus-within .sv,.rn.dirty .sv{display:inline-flex}
.rn:focus-within .pen,.rn.dirty .pen{display:none}
.rn .sv:disabled{opacity:.6;cursor:default}
.rnmsg{margin-top:8px;font-size:13px;font-weight:600;color:var(--danger)}
.rc .rnmsg{align-self:flex-start;padding:8px 12px;border-radius:10px;background:var(--pink);color:var(--on-pink)}
.go{max-width:100%;margin-top:12px;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tk{max-width:100%;margin:10px 0 0;font-size:13px;font-weight:600}
.sp{flex:none;width:14px;height:14px;fill:none;stroke:var(--maroon);stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round}
.mcpf{display:flex;align-items:center;gap:12px;margin-top:8px;padding-top:14px;border-top:1px dashed var(--line);font-size:13px;line-height:1.4;color:var(--muted)}
.mcpf .ic{width:30px;height:30px;border-radius:9px;background:var(--paper)}
.mcpf .ic svg{width:15px;height:15px}
.mcpf p{flex:1 1 0;min-width:0}
.mcpf strong{color:var(--ink);font-weight:600}
/* Result card. One block: the short link, where it goes, then one action row
   (the copy button is the main one, the QR toggle its peer). Wide cards keep a slot on
   the right (--slot) for the open QR, so opening it moves nothing; when it is
   closed the pink and mustard shapes sit below that slot, never under text. */
.rc:not(.pv){--slot:140px;min-height:308px;padding-right:calc(26px + var(--slot) + 24px)}
:lang(vi) .rc:not(.pv){min-height:326px}
.rc:not(.pv) .rn{font-size:16px}
.rc:not(.pv) .rn.long{font-size:14px}
.rc:not(.pv) .rn.xlong{font-size:13px}
.rc .acts{position:static;display:flow-root;margin-top:20px}
.acts>.cl,.qrbox>summary{position:relative;z-index:1;height:48px;border-radius:14px;font:700 15px/1 var(--ui)}
.cl{float:left;margin-right:8px;padding:0 22px;border:0;background:#FFFFFF;color:#1E2330}
.rc .copied{background:var(--pink);color:var(--on-pink)}
.qrbox summary{display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:0 16px 0 18px;border:2px solid rgba(255,255,255,.55);color:#FFFFFF;cursor:pointer;list-style:none;white-space:nowrap;user-select:none}
.qrbox summary::-webkit-details-marker{display:none}
.qrbox summary::marker{content:""}
.qrbox summary::after{content:"";width:7px;height:7px;margin-top:-3px;border:solid currentColor;border-width:0 2px 2px 0;transform:rotate(45deg)}
.qrbox summary:hover{border-color:#FFFFFF}
.qrbox[open] summary{border-color:#FFFFFF;background:rgba(255,255,255,.16)}
.qrbox[open] summary::after{margin-top:3px;transform:rotate(-135deg)}
.qrbox summary:focus-visible{outline:3px solid #FFFFFF;outline-offset:2px}
.qrbox .qrprev{position:absolute;z-index:1;top:26px;right:26px;width:var(--slot);display:grid;gap:10px}
.qrbox svg{display:block;width:100%;height:auto;aspect-ratio:1;border-radius:14px;background:#FFFFFF}
/* The PNG and SVG links are one segmented control under the code. */
.qract{display:flex;height:44px;border-radius:12px;overflow:hidden}
.qract a{display:inline-flex;align-items:center;justify-content:center;font:700 13px/1 var(--ui);text-decoration:none}
.qr-dl{flex:1 1 auto;padding:0 12px;background:#FFFFFF;color:#1E2330}
.qr-svg{flex:none;width:48px;border-left:1px solid #D6DEF0;background:#FFFFFF;color:#2665D6}
.qract a:hover{background:#EEF3FF}
.qract a:focus-visible{outline-offset:-3px}
.qrcap{font-size:12px;line-height:1.4;opacity:.85;text-wrap:pretty}
.pv{min-width:0}
.pv .ex{align-self:flex-start;max-width:100%;min-width:0;margin-top:14px;padding:12px 16px;border-radius:999px;background:#fff;color:#1E2330;font:700 22px/1.2 var(--mono);overflow-wrap:anywhere}
.pv .foot{display:flex;flex-wrap:wrap;align-items:flex-end;gap:10px 16px;margin-top:auto;align-self:flex-start;max-width:100%;min-width:0}
.pv .bars{display:flex;align-items:flex-end;gap:5px;width:116px;max-width:100%;height:72px}
.pv .bars span{flex:1;min-width:0;border-radius:999px;background:#fff}
.pv .bars span:last-child{background:var(--mustard)}
.pv .n{font:800 28px/1 var(--display);letter-spacing:-.03em}
.pv .n small{margin-left:2px;font:600 13px/1 var(--ui);letter-spacing:0}
.pv .cnt{display:inline-block;font-variant-numeric:tabular-nums}

/* hero motion: parallax offsets and marquee. --mx/--my are set by the page script. */
.rc::after{translate:calc(var(--mx,0)*-16px) calc(var(--my,0)*-16px)}
.rc::before{translate:calc(var(--mx,0)*-9px) calc(var(--my,0)*-9px)}
.mq{overflow:hidden;margin-top:30px;padding:2px 0;-webkit-mask-image:linear-gradient(90deg,transparent,#000 9%,#000 91%,transparent);mask-image:linear-gradient(90deg,transparent,#000 9%,#000 91%,transparent)}
.mqt{display:flex;width:max-content}
.mqg{display:flex;gap:10px;padding-right:10px}
.mchip{display:inline-flex;align-items:center;gap:8px;padding:7px 8px 7px 14px;border-radius:999px;background:var(--paper);font:700 13px/1.4 var(--mono);white-space:nowrap}
.usp{margin-top:44px;padding-top:30px;border-top:1px solid var(--line-soft)}
.usp ul{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:24px}
.ic{display:grid;place-items:center;flex:none;width:40px;height:40px;border-radius:12px}
.ic svg{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.usp h3{margin:14px 0 4px;font:700 18px/1.2 var(--display);letter-spacing:-.01em}
.usp p{font-size:14px;line-height:1.45;color:var(--muted)}
.mchip small{padding:2px 8px;border-radius:999px;background:var(--surface);font:600 11px/1.5 var(--ui);color:var(--muted);font-variant-numeric:tabular-nums}

/* section heads + list */
.sectionhead{display:flex;justify-content:space-between;align-items:center;gap:16px;margin:38px 0 8px}
.sectionhead.top{margin:0 0 20px}
.sectionhead>a:not(.button){display:inline-flex;align-items:center;min-height:44px;font-size:14px;font-weight:600}
.links{list-style:none;margin:0 -12px;padding:0}
.links li{display:grid;grid-template-columns:minmax(0,1fr) 130px 90px auto;gap:16px;align-items:center;padding:12px;border-top:1px solid var(--line-soft);border-radius:16px}
.links li:first-child{border-top:0}
.links li:hover{background:var(--paper)}
.links li:hover+li{border-top-color:transparent}
.rowmain{display:grid;grid-template-columns:44px minmax(0,1fr);gap:16px;align-items:center;min-width:0;text-decoration:none}
.rowtext{min-width:0}
.title{display:block;font-weight:600;font-size:15px;line-height:1.3;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.rowmain:hover .title{text-decoration:underline}
.chip{display:inline-block;max-width:100%;margin-top:5px;padding:4px 10px;border-radius:999px;background:var(--paper);font:400 12.5px/1.4 var(--mono);overflow-wrap:anywhere;vertical-align:top}
.links li:hover .chip{background:var(--surface)}
.t{display:grid;place-items:center;width:44px;height:44px;border-radius:13px;font:800 18px/1 var(--display)}
.t1{background:var(--accent);color:var(--on-accent)}
.t2{background:var(--pink);color:var(--on-pink)}
.t3{background:var(--mustard);color:var(--on-mustard)}
.t4{background:var(--maroon);color:var(--on-maroon)}
.t5{background:var(--ink);color:var(--on-ink)}
.date{font-size:14px;color:var(--muted)}
.count{text-align:right}
.num{font-family:var(--display);font-weight:800;line-height:1;font-variant-numeric:tabular-nums}
.count .num{display:block;font-size:24px}
.cc{display:block;margin-top:3px;font-size:12px;font-weight:500;color:var(--muted)}
.links .secondary{justify-self:end}
.rowbtns{display:flex;gap:8px;justify-content:flex-end;align-items:center}
.rowbtns form{margin:0}
.rowbtns .secondary{flex:none}
.rowbtns .del:hover{color:var(--maroon);border-color:var(--maroon);background:color-mix(in srgb, var(--maroon) 10%, var(--surface))}
.rowbtns button:disabled{opacity:.6;cursor:default}
.rowmsg{grid-column:1/-1;margin:0;font-size:13px;font-weight:500;color:var(--danger)}
.empty{display:grid;justify-items:center;gap:20px;padding:48px;text-align:center;border:2px dashed var(--line);border-radius:22px}
.empty p{font:700 24px/1.2 var(--display)}

/* detail */
.back a{display:inline-flex;align-items:center;min-height:44px;font-size:14px;font-weight:600;text-decoration:none}
.dtop{display:flex;justify-content:space-between;align-items:flex-end;gap:24px;margin-top:4px}
.dtop>div:first-child{min-width:0;flex:1 1 0}
.meta{margin-top:10px;font-size:14px;color:var(--muted);overflow-wrap:anywhere}
.up{display:flex;align-items:center;gap:6px;flex:0 1 360px;min-width:0;padding:5px 5px 5px 18px;border-radius:999px;background:var(--paper)}
.up input.short{height:42px;padding:0;background:none;font:700 15px var(--mono);text-overflow:ellipsis}
.dtop .up{flex:0 1 auto;width:max-content;max-width:min(100%,440px);min-width:0}
.dtop .up p.short{flex:1 1 auto;min-width:0;margin:0;padding:8px 0;font:700 15px/1.35 var(--mono);overflow-wrap:anywhere}
.up .primary{flex:none;height:42px}
.stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px;margin-top:28px}
.stat{position:relative;overflow:hidden;display:flex;flex-direction:column;justify-content:space-between;gap:12px;min-width:0;min-height:150px;padding:22px;border-radius:22px}
.stat::after{content:"";position:absolute;right:-26px;top:-26px;width:90px;height:90px;border-radius:50%;background:rgba(255,255,255,.16)}
.stat .label{font-size:14px;font-weight:600}
.stat .num{font-size:58px;letter-spacing:-.03em}
.chartcard{margin-top:14px;padding:24px 24px 18px;border-radius:22px;background:var(--paper)}
.chh{display:flex;justify-content:space-between;align-items:center;gap:12px}
.chh h2{font-size:22px;letter-spacing:0}
.pk{padding:6px 12px;border-radius:999px;background:var(--surface);font-size:13px;font-weight:600;white-space:nowrap}
.chart{display:flex;align-items:flex-end;gap:6px;height:200px;margin-top:22px}
.bar{flex:1;min-width:0;height:100%;display:flex;align-items:flex-end}
.bar span{display:block;width:100%;min-height:8px;background:var(--ink);border-radius:999px}
.bar.zero span{background:var(--zero)}
.bar.today span{background:var(--accent);box-shadow:0 0 0 3px var(--paper),0 0 0 5px var(--accent)}
.axis{display:flex;justify-content:space-between;margin-top:12px;font-size:13px;font-weight:600;color:var(--muted)}
.note{margin-top:14px;font-size:13px;color:var(--muted)}
.stats.with-qr{grid-template-columns:repeat(4,minmax(0,1fr))}
.qrcard{display:flex;align-items:center;gap:24px;margin-top:14px;padding:22px;border-radius:22px;background:var(--paper)}
.qrcard .qrprev{flex:none}
.qrcard svg{display:block;width:128px;height:128px;border-radius:10px;background:#FFFFFF}
.qrcard h2{font-size:22px;letter-spacing:0}
.qrcard p{margin-top:6px;font-size:13px;color:var(--muted)}
.qrcard .qract{display:inline-flex;margin-top:14px}
.qrcard .qr-dl{padding:0 22px;background:var(--ink);color:var(--on-ink)}
.qrcard .qr-svg{border-left-color:color-mix(in srgb,var(--on-ink) 28%,transparent);background:var(--ink);color:var(--on-ink)}
.qrcard .qract a:hover{background:color-mix(in srgb,var(--ink) 86%,var(--surface))}
/* Four stats of 58px numbers need the width. Below it they sit 2 by 2. */
@media (max-width:820px){.stats.with-qr{grid-template-columns:repeat(2,minmax(0,1fr))}}

/* message pages */
.msg{display:grid;justify-items:center;padding:8vh 0 24px;text-align:center}
.status{padding:8px 28px;border-radius:24px;background:var(--accent);color:var(--on-accent);font:800 96px/1 var(--display);letter-spacing:-.03em}
.msg h1{margin-top:18px;font-size:26px;font-weight:700;line-height:1.15;letter-spacing:-.02em}
.msg .muted{margin-top:8px;color:var(--muted)}
.msg .button{margin-top:24px;height:44px;font-size:14px}
.blocked{max-width:560px;margin:0 auto}
.blocked .bl+.bl{margin-top:28px;padding-top:24px;border-top:1px solid var(--line-soft)}
.blocked h1,.blocked h2{margin-top:14px;font-size:24px;font-weight:700;line-height:1.2;letter-spacing:-.02em}
.blocked .bl+.bl h2{margin-top:0;font-size:19px}
.blocked .bl p{margin-top:8px;color:var(--muted)}
.blocked .bla{display:flex;flex-wrap:wrap;justify-content:center;gap:8px 20px;margin-top:14px;font-size:14px}
.blocked .bla a{color:var(--ink)}
.inter h1{margin-top:0;font-size:26px}
.inter .it{margin-top:10px;font-size:17px;color:var(--muted)}
.inter .it strong{color:var(--ink);overflow-wrap:anywhere}
.inter .ia{margin-top:22px}
.inter .ig{margin-top:18px;font-size:13px;color:var(--muted)}
.inter .ig a{color:var(--muted)}
.rform{display:grid;gap:6px;margin-top:18px;max-width:520px}
.rform label{margin-top:10px;font-size:14px;font-weight:600}
.rform input,.rform select,.rform textarea{width:100%;padding:12px 14px;border:2px solid var(--line);border-radius:14px;background:var(--surface);font:16px/1.4 var(--ui);color:var(--ink)}
.rform textarea{resize:vertical}
.rform [aria-invalid="true"]{border-color:var(--danger)}
.rform button{margin-top:14px;justify-self:start}
.hp{position:absolute;left:-10000px;width:1px;height:1px;overflow:hidden}
.sb{display:inline-block;margin-left:6px;padding:1px 8px;border-radius:999px;font:600 11px/1.6 var(--ui);white-space:nowrap;vertical-align:1px}
.sb.ok{color:var(--muted);background:var(--paper)}
.sb.rv{color:#7a5200;background:#fdf1d4}
.sb.off{color:#fff;background:var(--danger)}
.held{margin-top:10px;padding:10px 14px;border-radius:12px;font-size:14px}
.held.off{color:var(--danger);background:#fdecea}
.held.rv{color:#7a5200;background:#fdf1d4}
.held a{color:inherit}
.safety .lead{font-size:17px}
.safety ul{margin:8px 0 0 20px}
.safety li{margin-top:4px}
.safety .counts{list-style:none;margin-left:0}
.safety .counts li{display:grid;grid-template-columns:minmax(3ch,auto) 1fr;gap:10px;align-items:baseline}
.safety .counts strong{font:800 20px/1.2 var(--display);color:var(--ink)}
.safety .acts2{display:flex;flex-wrap:wrap;gap:10px}
.preview h1{overflow-wrap:anywhere}
.report .small{margin-top:18px;font-size:13px}

@media (prefers-reduced-motion:no-preference){
  button,.button{transition:transform 120ms ease-out}
  button:hover,.button:hover{transform:translateY(-1px)}
  button:active,.button:active{transform:translateY(0) scale(.98)}
  .links li{transition:background-color 120ms ease-out}
  .brand svg{transition:transform 180ms ease-out}
  .brand:hover svg{transform:rotate(-8deg) scale(1.08)}
  .rc{animation:pop 180ms ease-out}
  .bar span,.pv .bars span{transform-origin:bottom;animation:grow 400ms ease-out}
  @keyframes pop{from{opacity:0;transform:scale(.96)}to{opacity:1;transform:none}}
  @keyframes grow{from{transform:scaleY(0)}to{transform:none}}

  /* hero motion: slow floats (7-10s, offset), staggered bars, marquee loop */
  .pv .bars span{animation:grow 560ms cubic-bezier(.2,.8,.2,1) backwards}
  .pv .bars span:nth-child(1){animation-delay:120ms}
  .pv .bars span:nth-child(2){animation-delay:190ms}
  .pv .bars span:nth-child(3){animation-delay:260ms}
  .pv .bars span:nth-child(4){animation-delay:330ms}
  .pv .bars span:nth-child(5){animation-delay:400ms}
  .pv .bars span:nth-child(6){animation-delay:470ms}
  .pv .bars span:nth-child(7){animation-delay:540ms}
  .rc::after{animation:float-sq 9s ease-in-out infinite}
  .rc::before{animation:float-dot 7s ease-in-out -2s infinite}
  .rc::after,.rc::before{transition:translate 600ms cubic-bezier(.2,.7,.2,1)}
  .mqt{animation:marquee 38s linear infinite}
  .mq:hover .mqt{animation-play-state:paused}
  @keyframes float-sq{0%,100%{transform:rotate(18deg)}50%{transform:translate(-7px,-11px) rotate(24deg)}}
  @keyframes float-dot{0%,100%{transform:none}50%{transform:translate(9px,-9px)}}
  @keyframes marquee{from{transform:translateX(0)}to{transform:translateX(-50%)}}
}

@media (max-width:860px){
  .usp ul{grid-template-columns:repeat(2,minmax(0,1fr))}
  .pv::after{width:86px;height:86px;border-radius:22px;right:-26px;top:-26px;bottom:auto}
  .pv::before{display:none}
  .pv .ex{font-size:15px;padding:8px 12px}
  .pv .bars{width:100px;height:56px}
  .pv .n{font-size:22px}
}

/* A made link needs a wide card: side by side from 1060px, stacked below. */
@media (min-width:1060px){.hero.has{grid-template-columns:minmax(0,1fr) minmax(0,1.1fr)}}
@media (max-width:1059px){.hero.has{grid-template-columns:minmax(0,1fr)}}
/* Beside the preview card the form column is too narrow for name and button on one row. */
@media (max-width:899px){.hero:not(.has) .create{grid-template-columns:minmax(0,1fr);grid-template-areas:"url" "name" "go"}}
/* Phones: no slot. The copy button and QR toggle share the row; the QR opens below them. */
@media (max-width:599px){
  .rc:not(.pv),:lang(vi) .rc:not(.pv){min-height:0;padding-right:26px;justify-content:flex-start}
  .rc .acts{margin-top:18px}
  .acts>.cl{width:calc(100% - 128px)}
  .qrbox summary{width:120px;padding:0 12px}
  .qrbox .qrprev{position:static;width:auto;clear:left;grid-template-columns:132px minmax(0,1fr);align-content:start;gap:10px 14px;padding-top:14px}
  .qrbox svg{grid-row:span 2}
}

@media (max-width:640px){
  .links{margin:0 -8px}
  .links li{grid-template-columns:minmax(0,1fr) auto;grid-template-areas:"link count" "btns btns";gap:10px 12px;padding:12px 8px}
  .rowmain{grid-area:link;gap:12px}
  .date{display:none}
  .count{grid-area:count;align-self:center}
  .count .num{font-size:20px}
  .rowbtns{grid-area:btns;justify-content:flex-start}
  .rowbtns .secondary{height:44px;min-height:44px;padding:0 16px}
}

@media (max-width:520px){
  header{padding:0 10px}
  .pill{height:44px}
  .panel{width:calc(100% - 20px);padding:22px 18px;border-radius:22px}
  .hero,.hero.has{grid-template-columns:minmax(0,1fr);gap:18px}
  .pv .ex{font-size:18px;padding:10px 14px}
  .pv .bars{width:96px;height:48px}
  .pv .n{font-size:22px}
  .hero h1{font-size:38px}
  h1{font-size:30px}
  .lede{font-size:15px}
  .create{grid-template-columns:minmax(0,1fr);grid-template-areas:"url" "name" "go"}
  .rc,.rc:not(.pv){min-height:0;padding:20px}
  .namef{padding-left:14px}
  .namef input[type=text]{padding-right:8px}
  .rc::after{width:80px;height:80px;border-radius:20px;right:-34px;top:-44px;bottom:auto}
  .rc::before{display:none}
  .rc:not(.pv) .rn{font-size:15px}
  .rc:not(.pv) .rn.long,.rc:not(.pv) .rn.xlong{font-size:13px}
  .chip .host{display:none}
  .go,.tk,.qrcap{max-width:100%}
  .mcpf{flex-wrap:wrap}
  .mcpf .secondary{flex:1 1 100%}
  .secondary{height:44px}
  .sectionhead{margin-top:30px}
  .dtop{flex-direction:column;align-items:stretch;gap:16px}
  .up{flex:none}
  .up input.short{height:44px;font-size:13px}
  .dtop .up p.short{font-size:13px}
  .up .primary{height:44px;padding:0 18px}
  .stat{min-height:96px;padding:14px}
  .stat .label{font-size:12px}
  .stat .num{font-size:30px}
  .qrcard{flex-direction:column;align-items:flex-start;gap:16px;padding:18px}
  .chh h2{font-size:18px}
  .chart{height:140px;gap:3px}
  .status{font-size:72px}
  .mq{margin-top:22px}
  .usp{margin-top:32px;padding-top:24px}
  .usp ul{grid-template-columns:minmax(0,1fr);gap:18px}
  .usp li{display:grid;grid-template-columns:40px minmax(0,1fr);column-gap:14px}
  .usp .ic{grid-row:span 2}
  .usp h3{margin:0 0 2px}
  @media (prefers-reduced-motion:no-preference){
    @keyframes float-sq{0%,100%{transform:rotate(18deg)}50%{transform:translate(-3px,-5px) rotate(21deg)}}
  }
}
.agent{margin-top:44px;padding-top:22px;border-top:1px solid var(--line-soft)}
.agenthead{display:flex;justify-content:space-between;align-items:center;gap:12px}
.agenthead h2{display:flex;align-items:center;gap:10px;min-width:0;font:600 15px/1.3 var(--ui);letter-spacing:0}
.agenthead .ic{width:28px;height:28px;border-radius:9px;background:var(--paper)}
.agenthead .ic svg{width:15px;height:15px}
.agenthead form{margin:0;flex:none}
.tag{display:inline-block;margin-left:4px;vertical-align:1px;padding:2px 8px;border-radius:999px;background:var(--paper);font:700 11px/1.5 var(--mono);color:var(--muted)}
.agent .hint{margin-top:8px;max-width:72ch;font-size:13px;color:var(--muted)}
.agent .up{flex:none;max-width:600px;margin-top:12px;padding:4px 4px 4px 16px}
.agent .up input.short{min-width:0;height:36px;font:400 12.5px var(--mono);color:var(--muted)}
.agent .up .secondary{flex:none}
.notice{margin:-6px 0 18px;padding:12px 16px;border-radius:14px;background:var(--paper);font-size:14px;font-weight:500}
.delnote{margin:8px 0 12px}
.rnz{display:flex;justify-content:space-between;align-items:center;gap:16px;margin-top:28px;padding-top:20px;border-top:1px solid var(--line-soft);font-size:14px;color:var(--muted)}
.rnw{flex:0 1 420px;min-width:0}
.rnz .rn{margin-top:0;padding:5px 5px 5px 18px;border-radius:999px;background:var(--paper);color:var(--ink);font-size:15px}
.rnz .rn:focus-within{outline-color:var(--ink)}
.rnz .rn .pre,.rnz .rn .pen{color:var(--muted)}
.rnz .rn:hover .pen{background:var(--surface);color:var(--ink)}
.rnz .rn:hover textarea{box-shadow:inset 0 -2px 0 var(--line)}
.rnz .rn:focus-within textarea{background:var(--surface);box-shadow:inset 0 -2px 0 var(--accent-text)}
.rnz .rn .sv{background:var(--ink);color:var(--on-ink)}
.rnz+.dz{margin-top:20px}
.dz{display:flex;justify-content:space-between;align-items:center;gap:16px;margin-top:28px;padding-top:20px;border-top:1px solid var(--line-soft);font-size:14px;color:var(--muted)}
.danger{color:var(--danger);border-color:currentColor}
@media (max-width:520px){
  .rnz{flex-direction:column;align-items:stretch}
  .rnw{flex:none}
  .agent .up{flex-wrap:wrap;padding:8px 8px 8px 14px;border-radius:18px}
  .agent .up input.short{flex:1 1 100%;height:36px}
  .agent .up .secondary{flex:1 1 auto}
}
`;

const REVIEW_CSS = `
/* staging review pins. Injected only when the review cookie is valid. */
body.review-on{padding-bottom:84px}
.review-dock{position:fixed;right:16px;bottom:calc(16px + env(safe-area-inset-bottom));z-index:80;display:flex;gap:8px;align-items:center}
.review-dock.raised{top:76px;bottom:auto}
body.review-panel-open .review-dock{display:none}
.review-fab{height:40px;padding:0 14px;border:0;background:var(--accent);color:#fff;font-size:13px;font-weight:700;box-shadow:0 8px 24px rgba(30,35,48,.18)}
.review-listbtn{min-width:44px;height:40px;padding:0 12px;box-shadow:0 8px 24px rgba(30,35,48,.12)}
.review-pins{position:fixed;inset:0;z-index:60;pointer-events:none}
.review-pin{position:fixed;z-index:61;min-width:22px;height:22px;padding:0 5px;border:2px solid #fff;border-radius:999px;transform:translate(-50%,-50%);font:800 11px/18px var(--display);box-shadow:0 2px 8px rgba(30,35,48,.28);pointer-events:auto}
.review-pin.is-open{background:var(--accent);color:#fff}
.review-pin.is-progress{background:var(--mustard);color:var(--on-mustard)}
.review-pin.is-fixed{background:var(--pressed);color:var(--muted)}
.review-hover{position:fixed;z-index:55;box-sizing:border-box;pointer-events:none;border:2px solid var(--accent);border-radius:8px;background:color-mix(in srgb, var(--accent) 14%, transparent)}
body.review-picking,body.review-picking *{cursor:crosshair !important}
body.review-picking [data-review],body.review-picking [data-review] *{cursor:auto !important}
.review-pop{position:fixed;z-index:85;width:300px;padding:12px;background:var(--surface);color:var(--ink);border:1px solid var(--line);border-radius:16px;box-shadow:0 12px 40px rgba(30,35,48,.18)}
.review-pop.sheet{left:8px;right:8px;top:auto;bottom:calc(8px + env(safe-area-inset-bottom));width:auto}
.review-pop-label{font-size:13px;font-weight:600;color:var(--muted)}
.review-pop textarea,.review-card textarea{display:block;width:100%;min-height:64px;margin-top:8px;padding:10px 12px;border:1px solid var(--line);border-radius:12px;background:var(--paper);color:var(--ink);font:400 14px/1.4 var(--ui);resize:vertical}
.review-pop input[type=text],.review-who input[type=text]{height:40px;margin-top:8px;border:0}
.review-actions{display:flex;gap:8px;margin-top:10px}
.review-go{height:40px;padding:0 16px;border:0;background:var(--ink);color:var(--on-ink)}
.review-err{margin-top:8px;font-size:13px;font-weight:500;color:var(--danger)}
.review-panel{position:fixed;top:0;right:0;z-index:70;display:flex;flex-direction:column;width:min(400px,100%);height:100%;height:100dvh;background:var(--surface);color:var(--ink);border-left:1px solid var(--line);border-top:3px solid var(--accent);box-shadow:-16px 0 40px rgba(30,35,48,.12);transform:translateX(100%)}
.review-panel[hidden]{display:none}
.review-panel.open{transform:none}
.review-head{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:16px 16px 8px}
.review-head h2{font-size:22px}
.review-head-btns{display:flex;gap:8px;flex:none}
.review-who{display:grid;gap:0;padding:0 16px 8px;font-size:12px;font-weight:600;color:var(--muted)}
.review-tabs{display:flex;gap:8px;padding:0 16px 8px}
.review-tab{height:36px;padding:0 12px;border:1px solid var(--line);background:var(--surface);color:var(--ink);font-size:13px}
.review-tab.on{background:var(--pressed)}
.review-list{flex:1;overflow:auto;padding:4px 16px 28px}
.review-empty{padding:12px 0;color:var(--muted);font-size:14px}
.review-card{padding:12px 0;border-top:1px solid var(--line-soft)}
.review-card.review-current{background:color-mix(in srgb, var(--accent) 8%, transparent);margin:0 -8px;padding-left:8px;padding-right:8px;border-radius:12px}
.review-card-top{display:flex;justify-content:space-between;align-items:center;gap:8px}
.review-id{font:700 13px var(--mono)}
.review-status{padding:3px 8px;border-radius:999px;font-size:12px;font-weight:700}
.st-open{background:var(--accent);color:#fff}
.st-progress{background:var(--mustard);color:var(--on-mustard)}
.st-fixed{background:var(--pressed);color:var(--muted)}
.review-path,.review-pr{display:inline-block;margin-top:6px;font-size:13px;font-weight:600}
.review-el{margin-top:6px;font-size:13px;color:var(--muted)}
.review-missing{margin-top:4px;font-size:12px;font-weight:700;color:var(--maroon)}
.review-body{margin-top:8px;font-size:15px;white-space:pre-wrap;overflow-wrap:anywhere}
.review-meta{margin-top:6px;font-size:12px;font-weight:600;color:var(--muted)}
.review-replies{margin-top:8px}
.review-reply{margin-top:6px;font-size:14px}
.review-reply strong{font-weight:700}
.review-card .secondary,.review-card textarea{margin-top:8px}
@media (prefers-reduced-motion: no-preference){
  .review-panel{transition:transform 180ms ease-out}
}
@media (max-width:520px){
  .review-dock{right:12px}
  .review-fab,.review-listbtn{height:44px}
  .review-head{align-items:flex-start;flex-wrap:wrap}
  .review-head-btns{width:100%}
  .review-head-btns .secondary{flex:1}
}
`;
