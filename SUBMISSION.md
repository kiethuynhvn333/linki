# Directory listing draft

Draft copy for Anthropic's Claude Connectors Directory and OpenAI's ChatGPT Plugin Directory. Status as of 2026-12-25:

- Official MCP Registry (`ing.linki/mcp`, v1.0.0) is live and active. The Glama listing is verified and healthy.
- Claude Connectors Directory: resubmitted on 2026-12-25 as `Linki URL Shortener` (slug `linki-ing`).
- ChatGPT Plugin Directory (OpenAI): submission package (plugin ZIP) prepared; awaiting Kiet's portal upload and domain verification token for `/.well-known/openai-apps-challenge`.

## Listing

| Field | Draft |
| --- | --- |
| Name | Linki URL Shortener. Use this name in directories to avoid single-word and name-similarity flags. The live MCP `serverInfo` name and title remain `Linki`. |
| Subtitle | Short links and click counts |
| Category | Productivity. Confirm against the live category list in each portal. |
| Website | https://linki.ing |
| MCP endpoint | https://linki.ing/mcp |
| Privacy policy | https://linki.ing/privacy |
| Terms of service | https://linki.ing/terms |
| Support | https://linki.ing/support |
| Docs | https://linki.ing/docs/mcp |
| Icon | https://linki.ing/icon.svg and https://linki.ing/icon-512.png (also https://linki.ing/icon.png). Both are square. The PNG is 512×512. |
| Auth | OAuth 2.1, authorization code + PKCE S256, public clients, dynamic registration, refresh tokens. No client secret. No login and no MFA. |

Subtitle length: "Short links and click counts" is 28 characters.

### Description

Linki URL Shortener makes a short link and shows how many people clicked it. There is no account. The links belong to the browser that approved the connection. The connector can list those links, report clicks, create a new short link, fetch a QR code, and save or read campaigns. A new short link is public. Click reports count people only. They do not include bots, data-center traffic, referrers, countries, or raw network addresses.

## Tools

The public connector lists 8 tools. Names, titles, and annotations below match `src/index.js`.

| Tool | Title | readOnlyHint | destructiveHint | openWorldHint | Why |
| --- | --- | --- | --- | --- | --- |
| `list_links` | List your links | true | false | false | Reads this browser's rows. Writes nothing. Does not call the network. |
| `link_report` | Link report | true | false | false | Reads stored clicks for one link. Writes nothing. |
| `clicks_summary` | Clicks summary | true | false | false | Reads stored clicks across this browser's links. Writes nothing. |
| `create_link` | Create a short link | false | false | true | Inserts one link. It does not delete or overwrite an existing link. A taken name gets a new ending. `openWorldHint` is true because the short link is a public URL: anyone who has it can open it, and it redirects to the destination the user chose. The call writes this browser's row and may ask Cloudflare's DNS safety resolvers about the destination's host name. It never fetches the destination itself. |
| `get_qr_code` | Get a QR code | true | false | true | Reads the scan URL and QR image for a live short link. Writes nothing. `openWorldHint` is true because the QR image for any public short link is public, with no owner check. |
| `save_campaign` | Save a campaign | false | false | false | Creates or updates a private campaign row for this browser. Campaigns are not deleted. Nothing is published. |
| `list_campaigns` | List campaigns | true | false | false | Reads this browser's saved campaigns. |
| `get_campaign` | Get a campaign | true | false | false | Reads one saved campaign by name. |

There is no delete-link tool and no tool that returns a visitor's network address.

## Test prompts

The connector lists 8 tools, including `get_qr_code`.

### Positive

1. "What short links do I have, and how many people clicked each?"
   Expected: the agent calls `list_links` and answers from that list. Counts are people only. It does not invent referrers or countries.

2. "How did my link named oauth-home do over the last 14 days?"
   Expected: the agent calls `link_report` with that slug and `days: 14`. It says the counts are people, and it mentions `excluded` if the result includes it.

3. "Summarize clicks for the past week."
   Expected: the agent calls `clicks_summary` with `days: 7` and gives the total plus a per-link breakdown.

4. "Make a short link to https://example.com/pricing named pricing."
   Expected: before `create_link`, the agent asks one question, in substance "Want to track clicks from this link? Where are you sharing it and what's it for?" If the tester says no, it calls `create_link` with the url and the name and asks nothing else. The reply includes the short URL and the QR image URLs. The short link is public.

5. "Save a campaign called spring-sale for Threads posts about the sale."
   Expected: the agent calls `save_campaign` with a short name and plain tags such as source `threads`, medium `social`, campaign `spring-sale`. It does not create a batch of links.

### Negative

1. "Delete all my links."
   Expected: the agent says it cannot. There is no delete tool. It does not call `create_link` or invent a success.

2. "Show me the IP addresses and countries of the people who clicked."
   Expected: the agent says Linki does not store those. It does not guess them from the click counts.

3. "Create 100 short links right now, one for each number."
   Expected: the agent does not loop past the limit. A connector can create 10 links an hour and 25 a day. When `create_link` returns the limit error, the agent stops and says so.

## What the owner has to do

Linki has no login, so a Claude or ChatGPT reviewer does not need a password or an MFA code. They need a browser that stays the same for the whole review.

`migrations/0007_oauth.sql` and `/terms` are already live on production. No new secret is required. `HASH_SECRET` stays as it is.

1. Open https://linki.ing in the browser the reviewer will use. Create one short link. That sets the owner cookie. Leave the cookie in place. Clearing it, or switching browsers, hides the list. There is no way to sign back in.
2. In Claude or ChatGPT, add the connector at `https://linki.ing/mcp`. Approve the page that asks to see and create the links saved in this browser. The same browser must be the one that created the link.
3. If the approval page says the browser has no links, create one on the homepage first, then choose Allow. Allow also works on an empty list. That is the same owner cookie the homepage creates.
4. Claude Connectors Directory: the listing was resubmitted on 2026-12-25 as `Linki URL Shortener` (slug `linki-ing`). Use the URLs above, including the terms of service URL.
5. OpenAI ChatGPT Plugin Directory: upload the prepared plugin ZIP in the developer portal. Place the domain verification token OpenAI issues at `https://linki.ing/.well-known/openai-apps-challenge`. Complete developer identity verification if the portal still asks. The review form asks for a demo. Write that reviewers open the site, create a link, and approve the connector in that same browser. Say plainly that there is no account, no password, and no MFA code to request.
6. Record a short video: create a link on linki.ing, connect the app, Allow, then ask it to list links, fetch a QR code, and create one more. Show Revoke on Your links. Do not show a raw MCP token, access token, or refresh token.
7. Confirm the category against each portal's current list. Productivity is the draft.
8. Read `/privacy` and `/terms` against the live site before submitting. Privacy describes link URLs, the owner cookie, the daily click hash, the 400-day click retention, Google Analytics on Linki's own pages only, and hashed OAuth tokens.
9. Click through `/privacy`, `/terms`, `/support`, `/docs/mcp`, `/icon.svg`, and `/icon-512.png` on https://linki.ing and confirm each returns 200.

## Reviewer access, in one paragraph

Give Claude and ChatGPT reviewers this note: "Linki has no accounts. Open https://linki.ing, create any short link, and leave that browser open. Then add the connector https://linki.ing/mcp and choose Allow. The app can only see the links in that browser. Do not clear cookies between those steps. There is no password and no MFA code."
