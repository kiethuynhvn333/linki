// Linki safety terms. Reviewed by a person before every change: a word here
// can refuse an honest link. Bump TERMS_VERSION when the lists change.
//
// Matching rules (see src/safety.js):
// - Hosts are lowercased, punycode is decoded, diacritics are stripped
//   (NFKD, đ → d), then split into labels at dots. Each label is matched as
//   it is, with its hyphens removed (nha-cai-uy-tin is nhacaiuytin), and part
//   by part between hyphens.
// - A token matches a whole label or part, or the start of one. Short tokens
//   need a boundary after them. Raw substrings never match, which is why
//   essex.ac.uk, sussex.ac.uk, alphabet.com and betterhelp.com are safe.

export const TERMS_VERSION = '2026-12-04';

// Strong tokens: a match refuses the link. [token, category].
// Brand and mirror names for betting sites seen in Vietnamese spam, plus a
// small adult set. Lists and DNS catch the rest.
export const STRONG_TOKENS = [
  ['nhacai', 'gambling'], ['nha-cai', 'gambling'], ['cacuoc', 'gambling'], ['cado', 'gambling'],
  ['taixiu', 'gambling'], ['tai-xiu', 'gambling'], ['nohu', 'gambling'], ['no-hu', 'gambling'],
  ['xocdia', 'gambling'], ['sbobet', 'gambling'], ['fun88', 'gambling'], ['fb88', 'gambling'],
  ['w88', 'gambling'], ['bong88', 'gambling'], ['m88', 'gambling'], ['vn88', 'gambling'],
  ['188bet', 'gambling'], ['789bet', 'gambling'], ['jun88', 'gambling'], ['hello88', 'gambling'],
  ['kubet', 'gambling'], ['8xbet', 'gambling'], ['v9bet', 'gambling'], ['12bet', 'gambling'],
  ['bet365', 'gambling'], ['casino', 'gambling'], ['baccarat', 'gambling'], ['sicbo', 'gambling'],
  ['jackpot', 'gambling'],
  ['porn', 'adult'], ['xxx', 'adult'], ['hentai', 'adult'], ['xvideos', 'adult'], ['xnxx', 'adult'],
  ['xhamster', 'adult'], ['phimsex', 'adult'], ['phimheo', 'adult'], ['sexviet', 'adult'],
];

// These short tokens must be the whole part, or be followed by a digit or one
// of SHORT_TOKEN_TAILS: "cado" alone would match cadogan.com and "nohu" would
// match nohup, while cado88, nohuvip and xxx-videos still match. Every other
// strong token matches the start of a part; one of six letters or more also
// matches the end (top1nhacai, onlinecasino).
export const BOUNDED_TOKENS = new Set(['cado', 'nohu', 'xxx']);
export const SHORT_TOKEN_TAILS = ['vn', 'vip', 'club', 'online', 'uytin', 'bet', 'win', 'game', 'tv', 'live', 'top', 'pro', 'net', 'onl'];

// Top-level domains that are about gambling or adult content by definition.
export const RISKY_TLDS = {
  bet: 'gambling', casino: 'gambling', poker: 'gambling', bingo: 'gambling',
  xxx: 'adult', porn: 'adult', sex: 'adult', adult: 'adult', sexy: 'adult',
};

// Weak tokens: a signal, never a refusal on their own. They must be a whole
// part, or be followed by a digit (bet88, vip79, slot777). Shadow mode logs them.
export const WEAK_TOKENS = ['bet', 'slot', 'bola', 'uytin', 'linkvao', 'trangchu', 'vip'];

// Cheap top-level domains that spam uses heavily. One more weak signal each.
export const WEAK_TLDS = ['vip', 'top', 'xyz', 'win', 'club', 'fun', 'cc'];

// Deliberately allowed: football news (bongda.com.vn, bongdaplus.vn) and the
// legal state lottery (vietlott.vn, xoso, xskt). Betting sites are caught by
// brand and mirror tokens instead. Tests keep these passing.
export const ALLOWED_WORDS = ['bongda', 'xoso', 'xskt', 'vietlott'];

// Other short-link services. Matched on the exact host (www. ignored), so
// maps.app.goo.gl and photos.app.goo.gl, which open Google's own apps, still work.
export const SHORTENERS = new Set([
  'bit.ly', 'bitly.com', 'j.mp', 'tinyurl.com', 't.co', 'is.gd', 'v.gd', 'cutt.ly', 'cutt.us',
  'rb.gy', 's.id', 'shorturl.at', 'shorturl.asia', 'rebrand.ly', 'lnkd.in', 'ow.ly', 'buff.ly',
  'goo.gl', 'tiny.cc', 'tiny.one', 'bit.do', 't.ly', 'short.io', 'bl.ink', 'soo.gd', 'x.co',
  'adf.ly', 'shorte.st', 'ouo.io', 'bc.vc', 'clck.ru', 'u.to', 'qrco.de', 'rotf.lol', 'shrtco.de',
  'tr.im', 'po.st', 'mcaf.ee', 'hyperurl.co', 'urlz.fr', 'gg.gg', 'sl.ink',
]);

// Multi-label public suffixes: a parent-domain walk stops here, so a list
// entry or an admin row can never match a whole suffix such as com.vn.
// Includes hosting platforms where every subdomain is someone else's site.
export const PUBLIC_SUFFIXES = new Set([
  'com.vn', 'net.vn', 'org.vn', 'edu.vn', 'gov.vn', 'info.vn', 'biz.vn', 'name.vn', 'pro.vn', 'health.vn', 'int.vn', 'ac.vn',
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'co.kr', 'or.kr', 'com.cn', 'net.cn', 'org.cn', 'com.tw', 'com.hk',
  'com.sg', 'edu.sg', 'gov.sg', 'com.my', 'com.ph', 'co.th', 'in.th', 'co.id', 'or.id', 'ac.id', 'co.in', 'net.in',
  'com.br', 'com.ar', 'com.mx', 'co.nz', 'co.za', 'com.tr', 'com.ua', 'com.kh', 'com.la', 'com.mm',
  'github.io', 'githubusercontent.com', 'gitlab.io', 'blogspot.com', 'wordpress.com', 'wixsite.com',
  'weebly.com', 'vercel.app', 'netlify.app', 'pages.dev', 'workers.dev', 'web.app', 'firebaseapp.com',
  'herokuapp.com', 'glitch.me', 'notion.site', 'webflow.io', 'carrd.co', 'appspot.com', 'azurewebsites.net',
  'cloudfront.net', 'sharepoint.com', '000webhostapp.com', 'replit.app', 'repl.co', 'surge.sh',
  'framer.website', 'myshopify.com', 'wix.com', 'squarespace.com', 'typeform.com', 'quora.com',
  'netlify.com', 'zaloapp.com', 'box.com', 'hf.space', 'canva.site', 'atlassian.net', 'zendesk.com', 'freshdesk.com', 'tumblr.com', 'substack.com', 'medium.com', 'r2.dev',
]);

// Hand-curated, well-known sites. A host that is one of these, or a subdomain
// of one, skips the lists, heuristics and DNS check. Platforms where strangers
// publish under their own subdomain are not here (see PUBLIC_SUFFIXES).
export const ALLOW_DOMAINS = new Set([
  // Global
  'google.com', 'google.com.vn', 'youtube.com', 'youtu.be', 'facebook.com', 'fb.com', 'fb.me', 'messenger.com',
  'instagram.com', 'threads.net', 'threads.com', 'whatsapp.com', 'wa.me', 'tiktok.com', 'x.com', 'twitter.com',
  'linkedin.com', 'reddit.com', 'pinterest.com', 'snapchat.com', 'telegram.org', 't.me', 'discord.com',
  'discord.gg', 'microsoft.com', 'office.com', 'live.com', 'outlook.com', 'bing.com', 'apple.com',
  'icloud.com', 'amazon.com', 'wikipedia.org', 'wikimedia.org', 'wiktionary.org',
  'github.com', 'gitlab.com', 'stackoverflow.com', 'stackexchange.com', 'npmjs.com', 'pypi.org',
  'mozilla.org', 'cloudflare.com', 'netflix.com', 'spotify.com', 'soundcloud.com',
  'vimeo.com', 'twitch.tv', 'zoom.us', 'slack.com', 'dropbox.com', 'canva.com', 'figma.com',
  'notion.so', 'trello.com', 'atlassian.com', 'airtable.com', 'calendly.com',
  'eventbrite.com', 'meetup.com', 'paypal.com', 'stripe.com', 'shopify.com', 'etsy.com', 'ebay.com',
  'aliexpress.com', 'alibaba.com', 'booking.com', 'airbnb.com', 'agoda.com', 'traveloka.com', 'tripadvisor.com',
  'expedia.com', 'grab.com', 'uber.com', 'bbc.com', 'bbc.co.uk', 'cnn.com', 'nytimes.com', 'reuters.com',
  'apnews.com', 'theguardian.com', 'bloomberg.com', 'forbes.com', 'wsj.com', 'ft.com', 'economist.com',
  'techcrunch.com', 'theverge.com', 'wired.com', 'imdb.com',
  'coursera.org', 'edx.org', 'udemy.com', 'khanacademy.org', 'duolingo.com', 'ted.com', 
  'w3.org', 'who.int', 'un.org', 'unicef.org', 'worldbank.org', 'openai.com', 'chatgpt.com', 'anthropic.com',
  'claude.ai', 'adobe.com', 'samsung.com', 'xiaomi.com', 'oppo.com', 'vivo.com',
  'huawei.com', 'sony.com', 'lg.com', 'dell.com', 'hp.com', 'lenovo.com', 'asus.com', 'intel.com', 'nvidia.com',
  'oracle.com', 'ibm.com', 'salesforce.com', 'hubspot.com', 'mailchimp.com', 
  'wordpress.org', 'behance.net', 'dribbble.com', 'unsplash.com', 'pexels.com', 'imgur.com', 'giphy.com',
  'goodreads.com', 'nature.com', 'sciencedirect.com', 'springer.com', 'arxiv.org', 'researchgate.net',
  'nih.gov', 'cdc.gov', 'usa.gov', 'europa.eu', 'harvard.edu', 'mit.edu', 'stanford.edu',
  'ox.ac.uk', 'cam.ac.uk', 'nus.edu.sg', 'vercel.com', 'heroku.com', 'docker.com',
  'kaggle.com', 'huggingface.co', 'producthunt.com', 'ycombinator.com', 'indeed.com', 'glassdoor.com',
  'upwork.com', 'fiverr.com', 'linktr.ee', 'patreon.com', 'kickstarter.com', 'gofundme.com', 'change.org',
  'msn.com', 'yahoo.com', 'duckduckgo.com', 'gmail.com', 'forms.gle', 'g.co',
  // Vietnam
  'zalo.me', 'shopee.vn', 'shopee.com', 'lazada.vn', 'tiki.vn', 'sendo.vn',
  'thegioididong.com', 'dienmayxanh.com', 'fptshop.com.vn', 'cellphones.com.vn', 'bachhoaxanh.com',
  'vnexpress.net', 'tuoitre.vn', 'thanhnien.vn', 'dantri.com.vn', 'znews.vn', 'zingnews.vn', 'vietnamnet.vn',
  'vtv.vn', 'vov.vn', 'nhandan.vn', 'qdnd.vn', 'laodong.vn', 'nld.com.vn', 'tienphong.vn', 'vietnamplus.vn',
  'cafef.vn', 'cafebiz.vn', 'genk.vn', 'kenh14.vn', 'vtc.vn', 'baomoi.com', 'soha.vn', '24h.com.vn',
  'vneconomy.vn', 'thesaigontimes.vn', 'tuoitrenews.vn', 'vietnamnews.vn',
  'bongda.com.vn', 'bongdaplus.vn', 'thethao247.vn', 'vietlott.vn', 'xoso.com.vn',
  'chinhphu.vn', 'dichvucong.gov.vn', 'moh.gov.vn', 'moet.gov.vn', 'mic.gov.vn',
  'vietcombank.com.vn', 'vietinbank.vn', 'bidv.com.vn', 'agribank.com.vn', 'techcombank.com',
  'techcombank.com.vn', 'mbbank.com.vn', 'vpbank.com.vn', 'acb.com.vn', 'tpb.vn', 'sacombank.com.vn',
  'hdbank.com.vn', 'vib.com.vn', 'shb.com.vn', 'ocb.com.vn', 'momo.vn', 'zalopay.vn', 'vnpay.vn',
  'viettelpay.vn', 'viettel.vn', 'viettel.com.vn', 'vinaphone.com.vn', 'mobifone.vn', 'fpt.com',
  'fpt.vn', 'fpt.com.vn', 'vng.com.vn', 'vnpt.vn', 'vinmec.com', 'vingroup.net', 'vinfastauto.com',
  'vietjetair.com', 'vietnamairlines.com', 'bambooairways.com', 'grab.com.vn', 'be.com.vn', 'xanhsm.com',
  'gojek.com', 'baemin.vn', 'shopeefood.vn', 'foody.vn', 'chotot.com', 'nhatot.com', 'batdongsan.com.vn',
  'topcv.vn', 'vietnamworks.com', 'careerviet.vn', 'itviec.com', 'hocmai.vn', 'vuihoc.vn', 'hust.edu.vn',
  'vnu.edu.vn', 'hcmus.edu.vn', 'ueh.edu.vn', 'ftu.edu.vn', 'rmit.edu.vn', 'fpt.edu.vn', 'tinhte.vn',
  'voz.vn', 'spiderum.com', 'viblo.asia', 'nhaccuatui.com', 'zingmp3.vn', 'fptplay.vn', 'vieon.vn',
  'galaxyplay.vn', 'tv360.vn', 'ghn.vn', 'ghtk.vn', 'vnpost.vn', 'viettelpost.com.vn', 'jtexpress.vn',
  'pharmacity.vn', 'longchau.vn', 'guardian.com.vn', 'coopmart.vn', 'winmart.vn', 'highlandscoffee.com.vn',
  'linki.ing', 'thecoffeehouse.com', 'phuclong.com.vn', 'kfcvietnam.com.vn', 'lotteria.vn', 'cgv.vn', 'lottecinemavn.com',
]);
