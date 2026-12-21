# Read-only MCP token (21 Dec 2026)

A directory health check can call `https://linki.ing/mcp` with `Authorization: Bearer <token>` using a read-only `mcp_tokens` row. `initialize`, `tools/list`, `list_links`, `link_report`, and `clicks_summary` work. Any other tool call is refused and writes nothing. A normal connector token is still 401 as Bearer on `/mcp`. The same read-only flag is enforced on `/mcp/<token>`.

Database: `migrations/0010_mcp_read_only.sql` adds `mcp_tokens.read_only INTEGER NOT NULL DEFAULT 0`. Existing rows stay 0. Apply it before deploying this Worker. Mint or rotate the token with `node scripts/mint-readonly-token.mjs --out <path>`.

# Underscores in custom link names (13 Dec 2026)

A custom link name can include underscores as well as letters, numbers and hyphens. The length is unchanged: 3 to 120 characters, still starting and ending with a letter or number.

- `github_kstack_v1`, `my_link-2026` and `a_b` are kept. `My_Repo_Name` becomes `my_repo_name`. Spaces, punctuation and accents still become hyphens (`Khuyến mãi Tết` is still `khuyen-mai-tet`). Repeated underscores stay.
- Leading and trailing hyphens and underscores are removed. `___`, `_ab` and `ab_` are refused, with the same message as a name that is too short.
- The home form and its live preview, rename, the short link, the `+` preview, the link page, delete, QR scans and QR images, and the MCP `create_link` tool all use this rule. Campaign short names (`save_campaign`) stay letters, numbers and hyphens.

No database change. `links.code` is already `TEXT`.

# Longer custom names (13 Dec 2026)

A custom link name can be up to 120 characters. The minimum stays 3: lowercase letters, numbers, hyphens, and underscores, never starting or ending with a hyphen or an underscore. `github-kstack-growth-visualization-gemini-vn` (44 characters) fits, and so does a 120-character name.

- The home form, the rename box, the live preview, the result card, Your links, the link page, preview (`+`), redirect, delete, QR images and the MCP `create_link` tool all use the new limit. Campaign names (`save_campaign`) stay at 40 characters.
- Text longer than 120 is shortened after it is turned into a name. More than 300 characters of raw text is refused.
- A 120-character name still gets a QR code, including on the long staging hostname. The encoder goes up to version 12.
- Long names wrap on the result card, in Your links and on the link page.

No database change. `links.code` is already `TEXT`.

# Safety: reports, admin, Safety page, preview, badges (4 Dec 2026)

People can now see, report and appeal what the safety gate does, and an admin can act on it without touching the database.

- **Under review.** A link can be made but held: the review test host, an admin "review" row, or (once `SAFETY_WEAK=review`) two weak signals. Its visitors see "Check before you continue" with the host as text, Go back as the main button and a small Continue link. No automatic redirect, no click counted, `noindex`, `no-referrer`. `/q/<code>` behaves the same. No QR code.
- **Report a link** at `/report` and `/vi/report`: the short link, a reason, an optional note. No account or email. A hidden honeypot field and 5 reports an hour per network. One report never turns a link off. Reports from three different networks in 24 hours put it under review. Only an admin, a list or DNS blocks a link.
- **Appeals** use the same form (reason "Blocked by mistake"). An appeal of a refused link stores only its host. The refusal on the home form, the MCP error (`appeal_url`), the blocked page and the interstitial now point at these forms instead of GitHub issues.
- **Admin MCP** at `/mcp-admin/<ADMIN_KEY>` (a Worker secret; without it the route is a 404). Tools: `safety_queue`, `safety_link`, `block_link`, `unblock_link`, `block_domain`, `allow_domain`, `safety_stats`. None of them deletes anything. Every decision is a status change, logged in `safety_events`.
- **`/safety` and `/vi/safety`**: what Linki refuses, how it checks, what it stores, how to report or appeal, live counts for the last 30 days (test hosts left out), and the list sources. In the sitemap, robots.txt and llms.txt.
- **Preview**: add `+` to a short link (`linki.ing/abc123+`) to see where it goes and when it was last checked. A turned-off link does not show its host. Never counted as a click.
- **Badges** in Your links: Checked, Under review, Turned off (with the reason). A held link's page shows its destination as text, not a link.
- **Canary**: the daily job asks Cloudflare's DNS filters about linki.ing itself and opens one queue entry if it is ever filtered.
- The footer links Safety and Report a link. On Vietnamese pages the whole footer is in Vietnamese.

No database change beyond `migrations/0009_safety.sql`.

# Safety gate (4 Dec 2026)

Linki refuses short links to gambling, adult, phishing and scam sites, and can turn off a link that turns bad later.

- **At creation.** The home form, `/create` and the MCP `create_link` tool check the destination host (and a URL inside a query value) before saving: look-alike letters, IP addresses and other link shorteners are refused; then an admin decision, an allow list of well-known sites, the bundled Blocklist Project lists (gambling, phishing, scam, fraud, as Bloom filters), a short list of gambling and adult words, and finally Cloudflare's family DNS (1.1.1.3, then 1.1.1.2) with a 700 ms limit. If DNS is slow or down, the link is made.
- **The refusal** says why in one line, in English on `/` and Vietnamese on `/vi`, with a "Think this is a mistake?" link. MCP clients get a structured error (`blocked_destination`, the category, the message in both languages, an appeal link).
- **Strikes.** Three refused links from one network in 24 hours pause link creation from it for the rest of the day (429). The test hosts under `.safetytest.example` do not count.
- **Turned-off links.** A blocked link shows a 403 page in Vietnamese and English and never redirects. Its QR code and `/q/` address stay closed. The click is not counted.
- **Daily check.** The 03:17 UTC job re-checks active links not checked in the last 7 days (busiest first, 2000 a day, at most 30 DNS lookups, so the whole job stays under the free plan's 50 subrequests) and turns off the ones that now match. It never turns a link back on.
- **Shadow mode.** Weaker signals (words like "bet" or "vip", domains like .top or .xyz) are only logged for now (`SAFETY_WEAK=log`). `SAFETY_MODE` (`enforce`, `log` or `off`) can switch the whole gate to logging only, without a code change.
- Nothing is deleted: blocking changes a status. A test fails if a new DELETE appears.
- `node scripts/safety-check.mjs <host>` explains what the gate says about a host, offline. `node scripts/build-safety-lists.mjs` rebuilds `src/safety-lists.bin` from a pinned upstream commit.

Database: `migrations/0009_safety.sql` (new columns on `links`, three new tables). Apply it with `wrangler d1 execute --file` before deploying.

# Empty recent links, full short link, /vi leftovers (4 Dec 2026)

- Deleting the last link on the home page removes the whole Recent links block: the heading, See all, the list, the "Deleted" line and the MCP row. While other rows are still there, "Deleted" stays. Your links, after the last row goes, shows the same empty state a reload shows ("No links yet", "Create your first link").
- The result card keeps the whole short link. `linki.ing/` is not cut off; a long name wraps onto the next line. A long name stays readable at a wide window and on a phone.
- On `/vi`, form errors and the result card's rename box are Vietnamese (the question, Save, and the rename errors). `/` is unchanged.
- The home-polish screenshots are not in the repo.

No database change.

# Home polish (4 Dec 2026)

The result card and the create form look like one product. Nothing was added to the page and no text changed.

- **Result card.** The short link, where it goes, then one row: Copy link (white, the main button) and QR code (an outlined peer with a chevron, no longer an underlined link). The empty band between "Goes to" and Copy is gone.
- **QR code.** On cards 600px and wider the code opens in a slot kept free on the card's right, beside the link, with Download and SVG as one control under it and the "Each scan is counted" line small and quiet. The card is the same height open and closed, so nothing below it moves. On phones the code opens under the buttons; the buttons stay where they were. Still `<details>`, no script.
- **Shapes.** The pink and mustard shapes sit under the empty slot when the QR is closed and slide off the card's edge when it opens. On phones the pink corner is smaller so it no longer sits behind the link box. On the preview card the mustard dot no longer sits under "lượt click".
- **Width.** With a link made, the card column is a little wider from 1060px; below that the form and card stack, so the link is never cut.
- **Create form.** The URL field, the name field and Create link are 56px tall with a 16px radius and a 2px border. Both fields use Inter at 16px (no iOS zoom); monospace stays for short links that exist. The URL field keeps the ink border; the name field has a quiet border and an ink `linki.ing/` prefix. Create link sits beside the name on wide screens and full width on phones. Focus is one blue ring; a refused form turns the field the mistake is in red (`aria-invalid`, pointing at the message).
- **Link page.** The QR card's Download and SVG are the same segmented control, in ink.

No database change.

# QR follow-ups (4 Dec 2026)

- A turned-off link no longer shows a QR code on its page or on the result card. Its image and `/q/` address were already closed.
- Renaming a link from the `/vi` result card comes back to `/vi?new=…`. The rename form on `/vi` sends `lang=vi`, the same way the `/vi` create form does. English renames still land on `/?new=…`, and a rename from the link page still opens the link page.
- On `/vi`, the recent links list and the MCP line under it are in Vietnamese: "Hôm nay", dates like "4 thg 11", "lượt click", "Sao chép", "Xóa", the delete question, and the words the page shows after a click ("Đã sao chép", "Đã xóa", "Không xóa được link này."). `/` and Your links are unchanged.

No database change.

# QR codes (3 Dec 2026)

Every Linki short link, old and new, has a QR code. No sign-up, no watermark, no ads, no interstitial, no expiry and no scan limit.

- The QR code encodes `https://<host>/q/<code>`, never the destination. `/q/<code>` redirects exactly like `/<code>` (302, `no-store`, no cookie) and records the click with `src = 'qr'`. Bots, link previews, HEAD requests and prefetches are left out the same way they are for short links. A renamed name still forwards, and the scan counts on the current name.
- `/qr/<code>.svg` and `/qr/<code>.png` are the images: plain `#111111` on white, a 4-module quiet zone, no logo. The PNG is 1-bit and at least 1024 px. Both are public, cached for a day, and never counted. `?dl=1` downloads them. A missing or turned-off link gets a 404 and no image. `linkIsServable` is where a future unsafe-link check plugs in.
- The encoder is `src/qr.js`, written for Linki with no library: byte mode, versions 1 to 10, error correction Q. Tests decode every code with a separate strict decoder and compare it with python-qrcode.
- The home page is unchanged until a link has just been made. Then the result card has one collapsed "QR code" control under Copy, with the code, Download (PNG) and an SVG link. The link page has a QR section under the chart and, once a scan has been counted, a fourth stat, "From QR scans". Clicks still include scans.
- A link made from `/vi` now comes back to `/vi?new=…`, and the result card is in Vietnamese. A mistake on `/vi` shows the Vietnamese form again. `/` is unchanged.
- The FAQ no longer says Linki has no QR codes, and has four new questions in English and Vietnamese (13 in all). `/llms.txt` says every link has a QR code.
- The connector has `get_qr_code` (scan URL and image URLs for any live link, public like the image; `format: png` also returns the image). `create_link` also returns `qr_png_url`, `qr_svg_url` and `scan_url`. `list_links`, `link_report` and `clicks_summary` return `qr_scans`, people only.
- Not in this change: changing a link's destination, colours or logos, per-placement QR tags, printable posters, a `/qr` landing page, and other QR types.

One database change: `migrations/0008_qr_src.sql` adds `clicks.src` (nullable `TEXT`). Old rows stay `NULL` and count as ordinary clicks. `schema.sql` matches. Release order: show the SQL, back up D1, then run `wrangler d1 execute linki --remote --file migrations/0008_qr_src.sql`, and the same for `linki-staging` with `--env staging` after checking its schema. Deploy the Worker only after the column exists; the old code ignores it. Do not use `wrangler d1 migrations apply` or `npm run release` on a remote database.

# Definition paragraph removed (30 Nov 2026)

The paragraph under the tagline is gone on `/` and `/vi`. The tagline is followed by the form again. The meta description, share tags, structured data, language alternates, FAQ and Tiếng Việt footer links, and `/faq` stay. On `/vi` the header button says "Link của bạn" and still opens `/links`.

The home panel was growing to fill the window, which left a blank white block under the four feature cards on a tall window. `/` and `/vi` now stay as tall as their content, so the space under the cards is the panel's own padding. Other pages still grow, and a short page still keeps its footer at the bottom of the window.

No database change.

# Answer pages (30 Nov 2026)

Search and answer engines can quote Linki. The home page stays the same page it was, plus one short paragraph.

- The home page, under the tagline, says what Linki is. The footer on that page links to FAQ and Tiếng Việt. Nothing else was added to the home page.
- `/faq` is the English questions page (nine questions, in the HTML). `/vi` is the same home page in Vietnamese, with the questions collapsed at the bottom. Both send FAQ structured data that uses the same sentences.
- The home page and `/vi` also send organization and app structured data, language alternates, and their own titles and descriptions. Privacy, Support, and Connect an agent now have a description and a canonical URL too.
- `/llms.txt` and `/sitemap.xml` list the public pages. `robots.txt` allows those pages, including for the named AI crawlers, and points at the sitemap. Short links stay closed. The link-preview group is unchanged.
- `vi`, `en`, `vs`, `faq`, `pricing`, `compare`, `llms.txt`, `sitemap.xml`, and `robots.txt` are reserved names. A page address is served before a short link. A dot is not a name character, so `llms.txt` cannot be created as a short name.
- Comparison pages (`/vs/bitly`) are not in this change.

No database change.

# Connector icons (29 Nov 2026)

Claude and ChatGPT show a logo in the connector list when `initialize` returns `serverInfo.icons`.

- The Linki server, and Linki Review, send `icons` and `websiteUrl`. The icons are absolute URLs on the request origin: `/icon-512.png` (512×512 PNG), `/apple-touch-icon.png` (180×180 PNG), and `/favicon.svg`.
- `/favicon.ico` returns that 512 PNG with `Content-Type: image/png`. `/favicon.svg` is still the SVG. `robots.txt` still allows `/favicon.ico`.

No database change.

# Consent page (26 Nov 2026)

Allow on the approval page was dying in Chrome. The page sent `form-action 'self'`, and Chrome (and Safari) apply that rule to the redirect after the form POST, so the jump to ChatGPT or Claude never happened. A second click then found the one-time approval already used and showed a 403.

- The approval response now adds that one redirect origin to `form-action`. Other pages stay `'self'`. An IPv6 loopback address cannot be written as a CSP host, so that case returns a page with a link instead of a 302.
- A missing approval cookie, or an approval that was already used or has expired, shows a plain page with a way back to Linki. The check itself is unchanged.
- The page is a compact card: both marks, two short points, Allow in blue, Cancel underneath. It no longer includes a create-link form.

No database change.

# OAuth for the connector directory (25 Nov 2026)

Claude and ChatGPT can connect to one address, `/mcp`, instead of a per-browser `/mcp/<token>` link. The old link still works.

- A request to `/mcp` with no bearer token answers 401 and points at `/.well-known/oauth-protected-resource/mcp`. The resource is `<origin>/mcp`. The authorization server is the same origin, with metadata, dynamic registration, and PKCE S256.
- The approval page uses the owner cookie. Allow creates that cookie when the browser does not have one. The owner id is never put in a URL. Cancel returns `access_denied`. Connected apps are listed on Your links, with Revoke.
- Codes, access tokens, and refresh tokens are stored as SHA-256 hashes. Access tokens last an hour. Refresh tokens last 90 days and rotate. A reused refresh token drops that grant.
- `create_link` is marked open-world because the short link is public. The other tools only read or write this browser's rows.
- `/privacy`, `/support`, and `/docs/mcp` are linked from the footer. The square icon is `/icon.svg` and `/icon-512.png`.
- Migration `0007_oauth.sql` adds four tables. It does not change existing tables or rows. Apply it before deploying. The daily cron also deletes expired rows from those tables.

# People-only counts (22 Nov 2026)

GA4 was mixing Ashburn data-center traffic and Kiet's own testing with real visitors. Each request is now labeled, and the reports count people.

- A request is `internal` when its owner cookie is listed in `UNLIMITED_OWNERS`, then `bot` (the existing user-agent rules, HEAD, prefetch, or a verified-bot flag when Bot Management is present), then `datacenter` (a cloud ASN or organization name), then `human`. The free plan does not send Bot Management. The label does not require it.
- New links store `created_via` (`web` or `mcp`) and `traffic`. New clicks store `traffic`. Bots and link previews are still not stored. Migration `0006_traffic.sql` adds the three columns. Existing rows stay NULL, and reports count those clicks with people.
- `link_report` and `clicks_summary` count human clicks plus unlabeled older clicks. `excluded` shows how many clicks were left out as bot, datacenter or internal. `include_all: true` adds `by_traffic`. `list_links` and Your links use the same people-only counts.
- An internal browser loads Google Analytics with `traffic_type: 'internal'`. A data-center request does not load Analytics, so it cannot send `link_created`. The event is unchanged for everyone else.

# Preview crawlers (21 Nov 2026)

`robots.txt` disallowed short links, and `Allow: /$` does not match a homepage with a query. Twitterbot, facebookexternalhit and the other preview crawlers that obey the file never fetched the share tags or `/og.png`, so Threads and X showed a bare card.

- `User-agent: *` still blocks short links. `Allow: /?` opens the homepage with any query. The share images stay allowed.
- Preview crawlers have their own group and may fetch short links and the homepage. `/links`, `/mcp`, `/mcp-review`, `/create` and `/review` stay closed. Training crawlers (GPTBot, meta-externalagent, CCBot, and the rest) are not in that group, so they keep the `*` rules.
- A fetch by those crawlers is still not a click, and the answer is still a 302. `meta-externalfetcher/1.1` and `Iframely/1.3.1` did not match the old filter; they do now.
- No database change.

# Share cards (21 Nov 2026)

A short link that points at Linki lands on the homepage with a query string. That page used to send `noindex` and nothing else, so Threads, X, Facebook and the rest drew a blank card titled "linki.ing".

- The homepage sends the full share tags with or without a query. A query still sets `noindex`. `og:url` and the canonical URL are the homepage with the query removed.
- Other HTML pages (Your links, a missing page) send `og:site_name`, `og:title` and `og:image` as well, so they are not blank cards either. They stay `noindex`.
- `/og.png` is a 1200×630 PNG (variant C in `assets/og-c.svg`: the blue hero field, a paper card, the cursor logo and the wordmark). X does not accept SVG. It is cached for 30 days, answers GET and HEAD, and is not a click. `assets/og-a.svg` and `assets/og-b.svg` are the other studies. `./scripts/render-og.sh` rebuilds the PNGs. The wordmark is Bricolage Grotesque ExtraBold, subsetted under the SIL OFL (`assets/font/`).
- `/apple-touch-icon.png` and `/icon-512.png` are the logo, linked from every page.
- `robots.txt` allows those images. A crawler that honours robots.txt will not fetch a picture the file disallows, and the card would stay blank.
- The PNGs are imported as binary modules (`[[rules]]` type `Data` in `wrangler.toml`). No build step. `img-src 'self'` already covers them, so the content security policy is unchanged.
- No database change.

# Unlimited owners (21 Nov 2026)

`UNLIMITED_OWNERS` is an optional Worker secret: a comma-separated list of owner IDs. Those owners skip the hourly and daily create limits on the website and through `create_link`, because both go through `makeLink`. Destination checks, name rules, retired names, and uniqueness are unchanged. Everyone else keeps `CREATE_LIMITS`. An unset or empty secret leaves behaviour unchanged. The list is not a `[vars]` entry, and it is not shown on a page, in an MCP reply, or in a log. No database change.

Set it with `npx wrangler secret put UNLIMITED_OWNERS`.

# Retired names (14 Nov 2026)

A short name is never given to someone else after it has been used.

- **Rename.** The old address keeps working. It answers with the same 302 as any short link and forwards to the current destination. The click is counted on the current name, with the same bot, preview and `HEAD` exclusions. Renaming again points every older name straight at the newest name, not at the name in between. The owner can rename a link back to one of that link's own old names. Anyone else who asks for a retired name is treated as if it were taken: create adds the usual short ending, and rename shows the "already taken" message. `create_link` does the same.
- **Delete.** The name is retired with nowhere to forward. Every older name that pointed at it is retired the same way. Those addresses show the not-found page, and they cannot be claimed again, including by the owner who deleted the link.
- A link with more than 1,000 clicks still cannot be renamed (`RENAME_MAX_CLICKS`). A link that already has clicks still asks before the name changes. The question, and the line above the box, now say the old address keeps working and forwards to the new one.
- Migration `0004_retired_names.sql` adds `retired_names` only. It does not change existing tables or rows. Apply it before deploying this Worker.

# Staging review comments (14 Nov 2026)

A Figma-style comment layer for the staging Worker only. It turns on when `REVIEW_KEY` is set, which is a staging secret. With no secret, `/review` routes are the normal 404 page and pages do not gain a comment button, so production is unchanged.

- `GET /?review=<key>` sets an HttpOnly cookie (the SHA-256 of the key) and redirects back without the query. A wrong key sets nothing.
- With the cookie, each page has a Comment button and a slide-out list. A pin stores the path, a CSS selector, a short description of the element, the click as a percentage of that element, the viewport width, and the note. @mentions are copied into a `mentions` field.
- The shared inbox is `GET /review/agent/<key>` (markdown, or `?format=json`). Filters: `status`, `mention`, `path`.
- Agents can update comments at `POST /mcp-review/<key>` (`list_comments`, `get_comment`, `update_comment`, `reply`) or with plain JSON at `POST /review/agent/<key>/comments/<id>` and `.../reply`.
- Migration `0003_review.sql` adds `review_comments` and `review_replies`. Apply it with `--env staging`. It is additive, so it is harmless if it also runs on production, and the feature still stays off there.

Release on staging only: `npx wrangler d1 migrations apply linki-staging --env staging --remote`, then `npx wrangler secret put REVIEW_KEY --env staging`, then `npx wrangler deploy --env staging`. Do not set `REVIEW_KEY` on production.

# Free custom names and links from agents (14 Nov 2026)

From Kiet's review comments #1, #2 and #3 on staging.

- **Custom names (free).** The label box on the home form is replaced by a name box that starts with `linki.ing/`. What you type becomes the short link: `linki.ing/your-name`. Names are letters, numbers, hyphens, and underscores, 3 to 120 characters. Spaces, capitals and accents are converted, and short links ignore capitals. The preview card shows the name as you type.
- **A taken name is not an error.** A link address can only lead to one place, so two people cannot both own `linki.ing/hello`. The second person gets the name plus a short ending (`hello-k7`), and the result card says so and points to the name box. Linki's own paths (`links`, `mcp`, and others in `RESERVED`) are handled the same way.
- **Rename.** The name in the result card can be edited in place: click it, type, Save (`POST /links/:code/rename`). A link's page has the same box above Delete. A taken name gives a message and the owner picks another; no ending is added. The old address keeps working and forwards to the new one (see Retired names above). Click rows move to the new name in one transaction, so a link with more than 1,000 clicks keeps its name (`RENAME_MAX_CLICKS`): a rename rewrites every click row, and the free plan allows 100,000 row writes a day. A visitor who clicked before the rename counts as a new unique visitor for the rest of that day.
- **Labels.** New links have no label. Links that already have one keep it.
- **Selling points.** Paste and go, Free custom links, No sign-up, MCP-ready. "See every click" is removed.
- **MCP entry point.** The hero has no MCP element. On the home page, one line under Recent links copies the MCP link (`mcpLine`). On Your links, the section is renamed "Use Linki from your AI agent (MCP)", sits below the list, and is smaller and quieter than the links.
- **Agents can create links.** The connector has a new `create_link` tool (`url`, optional `name`). It is no longer read-only.
- **Limits** (`CREATE_LIMITS`): the website allows 20 new links an hour and 50 a day per network address (it was 20 an hour with no daily cap, so up to 480 a day). A connector allows 10 an hour and 25 a day. Agents call from their vendor's servers, so the connector limit is counted per connector, not per address.
- No database change. A custom name is stored in `links.code`.

# Home page refresh (14 Nov 2026)

- **Headline:** "a very good alternative to bitly".
- **Logo:** a white cursor on a cobalt tile with the pink and mustard shapes of the hero card. The header and the favicon use the same SVG (`LOGO_SVG`), so they cannot drift apart.
- **Hero motion:** the click count ticks up, the bars grow in, the shapes inside the blue card float and follow the mouse, and example chips scroll under the hero. Nothing moves under `prefers-reduced-motion`.
- **Selling points:** four short points under the hero (`USPS`): Paste and go, No sign-up, See every click, Agent-ready. They replace the footer statement, which is removed from every page. Google Analytics is still documented in the README.

# Back-end hardening (13 Nov 2026)

Fixes from a code audit. Each one has a test in `test/app.test.js`.

## Fixed
- **Database writes on plain visits.** Opening Your links without a cookie created a connector row every time. A connector is now created only for an owner who has a link.
- **Owner cookie expiry.** The cookie was set once and expired after a year. It is now renewed on every visit. First-time visitors get it when they create a link, not on page load.
- **HTTPS.** `http://` and `www.` requests get a 301 to the `https://` bare domain. Pages send `Strict-Transport-Security`, a `Content-Security-Policy` (scripts need a per-response nonce), and `X-Frame-Options: DENY`.
- **Missing `HASH_SECRET`.** The fallback is no longer silent: the Worker logs an error. Logs are kept (`[observability]` in `wrangler.toml`).
- **Stats cost.** All-time unique clicks are stored on the link (`links.unique_count`), so pages no longer re-count every click. Raw click rows older than 400 days are deleted by a daily cron.
- `HEAD` requests get the same status as `GET` (the homepage used to answer 404).
- A request body that is not a form gets a 400 instead of a 500.
- Destinations with a username or password (`https://bank.com@evil.example`) are refused.
- Form posts from another site are refused (Origin check).
- The bot filter also catches common HTTP libraries and more crawlers.

## Added
- **Delete link** on the link's page (`POST /links/:code/delete`). It removes the link and its clicks.
- **Local days.** The page script stores the browser's UTC offset in a `tz` cookie. "Today" and the chart use it. Connector (MCP) reports stay in UTC.
- **Search engines.** The homepage is indexable, with a description, canonical URL and Open Graph tags. `robots.txt` allows only `/`.
- `www.linki.ing` as a second custom domain. It redirects to `linki.ing`.
- Database migrations in `migrations/` (replaces `schema.sql`), tests, and a CI workflow.

## Releasing this change
Run `npm run release`, or by hand: `npx wrangler d1 migrations apply linki --remote`, then `npx wrangler deploy`. The migration adds `links.unique_count` and fills it from existing clicks. The old code keeps working after the migration, so apply it first.

# Custom domain and favicon (12 Nov 2026)

## Custom domain
`wrangler.toml` serves the Worker at `linki.ing`:

```
workers_dev = true
routes = [
  { pattern = "linki.ing", custom_domain = true }
]
```

`workers_dev` stays on, so the workers.dev hostname remains a fallback. The public URL is https://linki.ing.

## Favicon
`src/index.js` serves an SVG of the header cursor (blue `#2665D6`, pink `#E9C0E9`, mustard `#D2A72A`) at `/favicon.svg` and `/favicon.ico`. Every HTML page links `/favicon.svg`.

# v3: style 5 "Playful blocks" (12 Nov 2026)

Implements ../SPEC-style5-playful-blocks.md. Built from v2. Only the presentation layer of src/index.js changed: CSS, and the HTML strings in homePage, linksPage, detailPage, linkList, messagePage and page. JS is unchanged from v2. Routes, field names, redirect, bot filtering, validation, cookie, SQL and schema are untouched. Evidence is in ../evidence-v3/function-check.txt (every logic function and constant is identical to original/) and in index-vs-original.diff.

## What changed
- New tokens for light and dark: paper, surface, pressed, ink, on-ink, muted, line, line-soft, zero, accent, accent-text, pink, mustard, maroon and danger.
- Fonts: Bricolage Grotesque (display), Inter (UI) and Space Mono (links), in one Google Fonts request.
- Header: brand dot plus the "Link tracker" wordmark, and a "Your links" pill. The pill gets aria-current and the pressed fill on /links and /links/:code.
- Content sits in one white rounded panel (26px radius) on the grey page.
- Home:
  - Two-column hero (form, then the cobalt result card) when a link was just created. Otherwise one column, max 640px.
  - Cobalt result card with a white short-URL field, a "Copy link" button and the pink and mustard shapes. On mobile the mustard shape is hidden and the pink one moves to the corner.
- List:
  - A coloured letter tile on each row (accent, pink, mustard, maroon, ink), with the first letter escaped through esc().
  - Title, mono chip, "Today" or "11 Nov" date, count with a "click"/"clicks" caption, and a secondary Copy button.
  - Empty state: dashed box with "Create your first link".
- Detail:
  - Title row with a short-URL pill and the primary Copy button.
  - Three colour stat tiles (cobalt, pink, mustard) that stay three across on mobile.
  - Pill-bar chart: 8px stubs on zero days, and today's bar in accent with a ring. Peak pill and "Today · N" axis.
- Message pages: the status number on a cobalt block, title, one sentence, and a "Go to the homepage" button.
- Motion is all inside prefers-reduced-motion: no-preference. Buttons lift 1px, the result card pops in, bars grow.
- CSS is 164 lines.

## Deviations from the spec (and why)
1. **The readonly short-URL fields drop "https://"** (for example `localhost:8788/c2j3fd`). data-copy and the clipboard still hold the full URL. Without this, the 24px mono field on the result card cut off the code, which is the part that matters.
2. **The result-card short URL is 22px on desktop and 18px on mobile, instead of 24px and 19px.** At 24px the URL still didn't fit next to the shapes.
3. **On mobile the list chip shows only "/code".** The host is hidden with `.chip .host{display:none}`, because at 360px the chip otherwise cut off right before the code.
4. **On mobile the detail URL pill uses 13px text**, and its input and Copy button are 44px tall (Copy padding 0 18px). That's so "localhost:8788/j9agvf" fits beside the button and every tap target is 44px.
5. **Counts use thousands separators** (1,184) via toLocaleString('en-US'), to match the mockup.
6. **Inter 700 is added to the font request**, because the spec's "Copy link" button is weight 700.
7. **List rows get 12px horizontal padding with a -12px margin** (8px on mobile), so the --paper hover background doesn't touch the text.
8. **The only control under 44px at 360 is the "Goes to <url>" link on the detail page.** It's an inline text link inside a sentence, which WCAG 2.5.8 exempts.
