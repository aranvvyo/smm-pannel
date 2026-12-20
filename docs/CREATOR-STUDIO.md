# Creator Studio — data provider, setup and limits

Creator Studio lets a customer connect a public Instagram, TikTok or YouTube
profile, see real posts and thumbnails, pick content and boost it through the
normal InstaSMM catalog, wallet, order and tracking flow.

## 1. Provider comparison (checked December 2026)

| Provider | Platforms | Free allowance | Paid price | Free plan has profile + list + thumbnails? | Notes |
|---|---|---|---|---|---|
| **ScrapeCreators** (chosen) | Instagram, TikTok, YouTube (+30 more) | 100 credits at signup, no card; up to 1,200 bonus credits | $47 / 25,000 credits ($1.88 per 1,000); $497 / 500,000 ($0.99 per 1,000); credits do not expire | Yes: `/v1/instagram/profile`, `/v2/instagram/user/posts`, `/v1/tiktok/profile`, `/v3/tiktok/profile/videos`, `/v1/youtube/channel`, `/v1/youtube/channel-videos` | Most calls cost 1 credit. Cache hits cost 0. No account-level rate cap; vendor asks for fewer than 500 concurrent requests. REST + JSON, cursor pagination. |
| HikerAPI | Instagram only | 100 requests trial | $20 / 1,000; $100 / 100,000 | Yes, Instagram only | 1 request/second on trial. Not enough on its own. |
| EnsembleData | Instagram, TikTok, YouTube | 50 units/day (resets daily) | $100/mo for 1,500 units/day | Basic endpoints yes | Daily cap is small for a public panel; per-endpoint unit costs are higher (Instagram basic stats 4 units). |
| Apify | Per-actor | $5 usage/month | $19+ per month plus usage; ~$1.50 per 1,000 results | Depends on the actor | Async jobs; field names differ per actor. Good for bulk, slower for a page load. |
| Bright Data | Instagram, TikTok, YouTube | 5,000 records/month | $1.50 per 1,000 records PAYG | Yes | Enterprise-oriented; sync calls can wait up to 60 s. |
| ScrapingDog | Instagram, TikTok, YouTube | 100 credits once | $40/mo for 200,000 credits | Yes, but 15 credits per Instagram call | Free 100 credits is about 6 Instagram calls. |
| TikAPI | TikTok only | 5-day trial | $29/mo for 300 requests/day | Yes, TikTok only | Extra provider for one platform. |
| YouTube Data API v3 (official) | YouTube | 10,000 quota units/day | No fee per call | Yes | Free and official, best option for YouTube when a key exists. |
| Instagram Graph API (official) | Instagram | No fee | No fee per call | Only for accounts you manage, or business discovery of public Business/Creator accounts | Needs Advanced Access, App Review and Business Verification to serve other accounts. |

Sources: <https://scrapecreators.com/pricing>, <https://docs.scrapecreators.com>,
<https://docs.scrapecreators.com/caching>, <https://scrapecreators.com/no-rate-limits>,
<https://hikerapi.com/docs/guides/rate-limits/>, <https://ensembledata.com/pricing>,
<https://www.apify.com/pricing>, <https://docs.brightdata.com/general/account/billing-and-pricing/free-tier>,
<https://www.scrapingdog.com/pricing>, <https://tikapi.io/>,
<https://developers.google.com/youtube/data/determine_quota_cost>,
<https://developers.facebook.com/docs/instagram-platform/overview>.

### Why ScrapeCreators

- One key and one response style for all three platforms.
- The free 100 credits are real requests, not a marketing tier, and no card is
  needed. Most endpoints cost 1 credit, so one profile sync is 2 credits.
- Published, documented profile and post/video endpoints for all three platforms,
  with thumbnails and engagement counts in the response.
- Cursor pagination on every list endpoint, so the panel loads one page at a time.
- Purchased credits do not expire and the price per 1,000 requests is the lowest
  of the multi-platform providers that publish a price.

YouTube stays on the official YouTube Data API v3 when `YOUTUBE_API_KEY` is set
and no provider key exists, because that is free and compliant. Instagram keeps
its Graph API path as an official fallback.

## 2. Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `SCRAPECREATORS_API_KEY` | No, when the key is saved in the admin panel | Fallback key. Server-side only. |
| `BACKUP_ENCRYPTION_KEY` | Yes, to save a key from the admin panel | At least 32 characters. Encrypts the saved key at rest (AES-256-GCM). Never stored in the database. |
| `YOUTUBE_API_KEY` | No | Official YouTube fallback when the provider key is unset. |
| `INSTAGRAM_ACCESS_TOKEN` | No | Official Instagram Graph API fallback (business discovery). |
| `INSTAGRAM_BUSINESS_ACCOUNT_ID` | No | Same, the Instagram business account that performs discovery. |

No key is ever sent to the browser. The provider key is read inside
`server/lib/studioScrapeCreators.js` and sent only in the `x-api-key` request
header.

## 2a. Admin panel key management

Admin -> Integrations -> ScrapeCreators API (`/admin/integrations/scrapecreators`).

- Save or replace the key. The new key is tested against
  `GET /v1/account/credit-balance` first. An invalid key is rejected and the
  previous key stays active. Saving needs no restart and no deploy.
- The key is encrypted (AES-256-GCM, `BACKUP_ENCRYPTION_KEY`) before it is
  written to the `settings` table. The panel shows only a masked value
  (`********` + last four characters). No API response contains the key or the
  ciphertext.
- Integration on/off switch. When it is off, Creator Studio uses the official
  fallbacks only.
- Credit balance from `GET /v1/account/credit-balance` (free of credits),
  cached for 10 minutes. Daily usage from `GET /v1/account/get-daily-usage-count`,
  cached for 1 hour.
- Configurable low-credit and critical-credit thresholds. A zero balance and an
  HTTP 402 response both show a payment-required warning.
- Last API check, last successful check, last provider request (since the server
  started) and the last error are shown.
- Every change writes a `security_logs` audit row with the admin, the action and
  the masked key only. The secret is never logged.

A replacement key must have its own credits. Replacing a key does not add
credits to the ScrapeCreators account.

Settings keys used: `sc_api_key_enc`, `sc_api_enabled`,
`sc_low_credit_threshold`, `sc_critical_credit_threshold`, `sc_balance_json`,
`sc_usage_json`, `sc_last_check_at`, `sc_last_check_ok_at`,
`sc_last_check_status`, `sc_last_error`.

## 3. Render setup

1. Create a ScrapeCreators account at <https://app.scrapecreators.com> and copy
   the API key from the dashboard.
2. Render Dashboard → your service → **Environment** → **Add Environment
   Variable**: key `SCRAPECREATORS_API_KEY`, value = the key. Save.
3. Optional: add `YOUTUBE_API_KEY` from Google Cloud Console (enable
   "YouTube Data API v3", create an API key).
4. Redeploy (or let the next deploy pick it up). No build step changes.
5. Check `GET /api/studio/accounts`: each platform entry now reports
   `profile_access: true` and `source: "scrapecreators"`.
6. Staging test: open Creator Studio, connect `@instagram`, `@tiktok` and a
   YouTube handle, then refresh, paginate and place one small order with a real
   wallet balance.

With `render.yaml`, the same variables are declared with `sync: false`, so
Render asks for the values when the blueprint is applied.

## 4. What runs where

| File | Role |
|---|---|
| `server/lib/studioScrapeCreators.js` | Provider adapter: request build, response parsing, cursors. |
| `server/lib/studioHttp.js` | Shared timeout, retry and backoff HTTP helper. |
| `server/lib/studioProvider.js` | Runtime key state the adapters read (no database import). |
| `server/lib/studioProviderAdmin.js` | Encrypted key storage, validation, credit balance, usage, limits. |
| `server/routes/admin.integrations.js` | Admin-only endpoints for the panel. |
| `client/src/pages/admin/ScrapeCreatorsIntegration.jsx` | Admin panel screen. |
| `server/lib/creatorStudio.js` | Connect, sync, cache, stale fallback, pagination, rate limits, URL rules, official API fallbacks. |
| `server/routes/client.creatorStudio.js` | `/api/studio/accounts`, `.../refresh`, `.../more`, `.../suggestions`. |
| `client/src/pages/client/CreatorStudio.jsx` | Gallery, selection, quantity split, quote preview, confirm and checkout. |
| `client/src/styles/creatorStudio.css` | Studio and dashboard styles in the InstaSMM theme. |
| `scripts/test-creator-studio.mjs` | Parser, pagination, URL and limiter tests. |

## 5. Caching, limits and failure behavior

- Server cache: 15 minutes per connection. A fresh cache read never calls the provider.
- Forced refresh within 15 seconds of the last sync returns the cache, so a
  double click cannot spend two provider calls.
- Request deduplication: one in-flight sync per customer and platform.
- Per customer: 12 provider fetches per 10 minutes (connect, refresh, load more).
- Provider side: `cache_max_age=1d` is sent, so a provider cache hit costs 0 credits.
- Timeouts: 9 s per attempt, at most 2 retries, exponential backoff, `Retry-After` honored.
- A failed refresh keeps the old snapshot and marks the account `stale`.
- Content is capped at 120 items per connection; the gallery renders 12 at a
  time and images use `loading="lazy"`.
- Empty, private and deleted content: private profiles return a clear notice;
  deleted posts are dropped from the selection before checkout and the order API
  re-checks the link.
- A failed connect never replaces a working profile: the previous handle,
  snapshot and content stay in place, and no empty row is left behind.

### Failure paths (checked against the live provider, December 2026)

| Case | Provider answer | Code | `POST /api/studio/accounts` |
|---|---|---|---|
| Instagram, unknown handle | HTTP 404, `error: not_found`, "Profile is unavailable on Instagram" | `NOT_FOUND` | 404 |
| Instagram, private profile | HTTP 200, `is_private: true`, "Profile is private" | `PRIVATE` | 400 |
| TikTok, unknown handle | HTTP 200, `account_deactivated: true`, "Account doesn't exist" | `NOT_FOUND` | 404 |
| TikTok, private profile | HTTP 200, `privateAccount: true`, no videos | `PRIVATE` | 400 |
| YouTube, unknown handle | HTTP 404, `accountDoesNotExist: true`, "Account doesn't exist" | `NOT_FOUND` | 404 |
| Any platform, bad key | HTTP 401 | `AUTH` | 502 |

YouTube has no private channels. An unavailable (deleted or terminated) channel
answers with the same 404 as an unknown handle.

## 6. Credentials or permissions still needed

- Real Instagram and TikTok data needs `SCRAPECREATORS_API_KEY`. Without it the
  connection is saved as `limited` and the UI says so; it does not invent values.
- Real YouTube data works with either `SCRAPECREATORS_API_KEY` or the free
  `YOUTUBE_API_KEY`.
- An Instagram Graph API connection for your own account needs App Review and
  Business Verification; the provider route avoids that for public profiles.
- TikTok and Instagram media URLs are signed and expire. A cached snapshot older
  than the URL lifetime shows the "No preview" fallback until the next refresh.

## 7. Tests

`node scripts/test-creator-studio.mjs` covers handle/URL normalization, all three
parsers, real-shaped provider fixtures, cursor pagination, missing metrics as
`null`, platform URL ownership and the per-customer limiter. It uses a stubbed
`fetch`, so it proves the parsing and request building, not the live provider.
A live check needs the key from section 2.

`node scripts/live-studio-failures.mjs` runs the real failure paths: unknown
handle, private profile and a bad key on all three platforms.
