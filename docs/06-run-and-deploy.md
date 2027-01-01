# 06 — Run, connect, deploy

## Run it locally

You need Node.js 24.

```bash
git submodule update --init   # voltaria/, brand/ and cabosolto/
npm ci
npm test
npm start                 # http://127.0.0.1:3002/mcp
```

Without `data/chargers.json` the server downloads the published dataset ([05](05-dataset.md)). On boot it also starts one download of the live NAP feed, which takes ~20 s; requests made during that time wait for it.

Call a tool from the terminal:

```bash
node scripts/call.mjs find_cheapest_charging '{"place":"Leiria","battery_kwh":58,"start_pct":20,"lang":"pt"}'
```

Progress messages go to stderr, the JSON result to stdout.

`GET /` is the landing page for people, in Portuguese, and `GET /en` the same page in English: what ohmigo is and how to add it to each assistant. `src/site.js` renders `site/index.html` once at boot, one copy per language with the text already in the HTML, so restart the server to see edits. The language comes from the URL, not from the browser, and an old `?lang=` link redirects to the right URL. The flag links go to the other URL; on `/` a browser that picked English before is sent to `/en` (the page's script, `localStorage`). The sentences live in the `#strings` block at the bottom, both languages with the same keys (`test/site.test.js` checks). The hero's topic buttons swap the card's question, answer and source with the `topic.<name>.*` strings. The tips and guide topics restate what the Voltaria skills say, so check them when a skill changes. The theme and vision buttons in the header save `ohmigo.theme` and `ohmigo.vision` in `localStorage`; a small script in `<head>` applies them before the first paint, and with nothing saved the page follows the system's light or dark setting. The privacy, support, terms and group pages get the same `<head>` script, so the choice holds there too. A browser that opens `/mcp` is sent to `/#instalar`, since people paste the address there by mistake; MCP clients never ask for HTML, so they're unaffected.

`GET /privacidade`, `GET /suporte` and `GET /termos` are the privacy, support and terms pages that the assistants' directories ask for, in Portuguese; `GET /privacy`, `GET /support` and `GET /terms` are their English copies. They work the same way: one source, `site/legal.html`, with the same two-language strings block and parity test, and `src/site.js` renders one copy per URL at boot (`LEGAL` lists each page's sections). Their only script is the landing page's theme script (`THEME_SCRIPT` in `src/site.js`), and their CSP allows that one by its hash: the language buttons are plain links, an old `?lang=` link redirects too, and the links home carry `?lang=` so the landing page's script saves the language being read. If the server starts keeping or sending anything new about the user, update the privacy page first.

`GET /grupo` and `GET /group` are the group page: the sites of the same community, in the order `brand/group.json` lists them, with ohmigo marked "you are here". It's built like the legal pages (its own source, `site/grupo.html`, the theme script as its only script, one copy per URL at boot). The mascots are served at `/grupo/<id>.svg` from `brand/grupo/`, so the page asks no other host for anything. The other sites have the same page in their own style: the page's title, lead and speech bubble are in `site/grupo.html`, and everything that reads the same on every site comes from the `brand/` submodule. Change that in the [Brand repo](https://github.com/CarregaErvilhas/Brand), release it, and merge Dependabot's bump here. A new site there also needs its `.m-<id>` colour in `site/grupo.html` (`test/site.test.js` checks).

`GET /.well-known/security.txt` is the RFC 9116 file with the contact for reporting a security problem. It's generated per request (`securityTxt` in `src/server.js`), so `Expires` is always ahead of today.

`GET /llms.txt` is a short plain-text summary for AI crawlers, in English only on purpose: edit `LLMS_TXT` in `src/site.js`.

`GET /healthz` shows how the server is doing: `status` is `ok`, or `degraded` with the reasons in `problems` (the last live feed refresh failed, ceme-v2 isn't answering, the dataset is older than 2 days, the last downloaded dataset was refused as broken: see [05](05-dataset.md), a CEME promotion names a network that `offers/networks.json` lacks, so it matches no charger). It answers 200 either way, so the platform doesn't restart a container over an outage elsewhere; point a monitor at `status`. Anyone can read that summary, plus `version`, `commit`, `source`, `dataAsOf` and `dataAgeHours`; `problems` names what's wrong, never the raw error. Send the `x-healthz-token` header with the value of `HEALTHZ_TOKEN` and the same answer adds the live feed (`publishedAt`, `fresh`, `failures`, `retryAt`, `bytesLast`, the last `error`), why the last dataset was refused (`datasetRefused`, when one was), the promotion network labels missing from `networks.json` (`promoNetworksUnknown`, when there are any), the ceme-v2 breaker, per-tool counters (`calls`, `errors`, `avgMs`, `maxMs`, `maxChars`) and memory:

```bash
curl -H "x-healthz-token: $HEALTHZ_TOKEN" http://127.0.0.1:3002/healthz
```

With `HEALTHZ_TOKEN` unset, nobody gets the detail. A wrong token isn't an error: you get the summary and a 200.

Every tool call logs one JSON line (`tool`, `ms`, `isError`, `code`, `chars`, the length of the result's text). Never the arguments: they carry the user's location, car and tariffs. Results carry `version`, to match a report with a deploy.

## Connect an AI assistant

The server speaks MCP over HTTP ("Streamable HTTP") at `/mcp`, with no auth.

- **Claude Code**: `claude mcp add --transport http ohmigo http://127.0.0.1:3002/mcp`
- **Claude (web/desktop)**: Settings → Connectors → Add custom connector → `https://ohmigo.ocarroeletrico.com/mcp`.
- **ChatGPT** (browser, desktop or mobile — not the mobile app): left sidebar → Plugins → Add (top right) → Custom → name it, paste `https://ohmigo.ocarroeletrico.com/mcp`, switch authentication to "No authentication", tick the trust box, and create.
- **MCP Inspector**, for poking at it: `npx @modelcontextprotocol/inspector`, then connect to the URL.

Chat apps need a public HTTPS URL, so they only work once it's deployed.

## Environment variables

| Variable | Default | What it does |
|---|---|---|
| `PORT` / `HOST` | `3002` / `127.0.0.1` | where to listen; Zerops needs `HOST=0.0.0.0` |
| `CEME_API_URL` | `https://ceme.ocarroeletrico.com` | ceme-v2 |
| `CEME_API_KEY` | none | ceme-v2 API key. Without it, the server borrows an anonymous web session, rate-limited to 60 requests/min per IP: fine for development, not for production. |
| `DATASET_PATH` | none | read the dataset from this file |
| `DATASET_URL` | `DEFAULT_URL` (`src/data.js`) | read the dataset from this URL |
| `DATASET_CHECK_HOURS` | `1` | how often to check for a new dataset |
| `LIVE_TTL_SECONDS` | `300` | how long a live feed copy counts as fresh (±10 %) |
| `SITE_USAGE_URL` | `data/sites/` next to the dataset | where the per-site usage files are (`src/usage.js`) |
| `SITE_USAGE_TTL_SECONDS` | `3600` | how long a usage file's summaries are kept |
| `SITE_USAGE_TIMEOUT_MS` | `4000` | how long `lookup_charger` waits for a usage file |
| `LIVE_WAIT_SECONDS` | `25` | how long a request with no usable copy waits for a live download |
| `LIVE_MAX_STALE_SECONDS` | `3600` | how old a live feed copy can be and still answer at once while it refreshes in the background, flagged stale; past it, a request waits. `0` always waits |
| `LIVE_WARMUP` | on | `0` skips the boot download |
| `HEALTHZ_TOKEN` | none | unlocks the detail on `/healthz`, sent in the `x-healthz-token` header. Without it the detail stays private. |
| `GIT_SHA` | none | the commit this build came from; `/healthz` shows it as `commit`, with `source` linking to that tree, so anyone can check what runs matches the public repo (AGPL section 13). Unset, the server reads `src/commit.txt`, which the Zerops build writes with `git rev-parse HEAD`; anything that isn't a 7-40 character hex SHA is ignored |
| `OPENAI_APPS_CHALLENGE` | none | the token OpenAI's plugin submission gives for domain verification, served as plain text at `/.well-known/openai-apps-challenge`; unset, that path is a 404 |
| `OHMIGO_QA` | off | `1` turns on QA mode: every result carries the quarter-hour `timeline` and a `debug` block, and the assistant is told to show them. Never in production |
| `INDEXNOW` | off | `on` (set in `zerops.yml`) sends the sitemap's URLs to IndexNow a minute after start, so Bing hears of new pages after every deploy (`src/indexnow.js`). A failure is only logged |
| `NAP_STATUS_URL` | MOBI.E's `evActualStatus` | the live feed |
| `ARCHIVE_STATUS_URL` | unset | AmpereArchive's `v1/PT/status.json.gz`: read first, the NAP stays the fallback ([03](03-live-status.md)) |
| `ARCHIVE_MAX_AGE_SECONDS` | `900` | an archive status published longer ago than this counts as stalled and the NAP is used |
| `OHMIGO_SESSION_SECRET` | none (random per boot in development) | **Required in production** (`NODE_ENV=production` is set in `zerops.yml`). Signs the `/api/v1/session` challenge and the anonymous session tokens (minimum length enforced in `src/api.js`). Without a valid secret in production, every `/api/v1/*` route answers `503` (the MCP server keeps working). Generate with `openssl rand -hex 32` |
| `API_POW_BITS` | see `src/api.js` | leading zero bits the micro-PoW asks for at `/api/v1/session/challenge`; values below the production floor are ignored when `NODE_ENV=production` |
| `API_QUOTE_RPM` | see `src/api.js` | `POST /api/v1/quote` budget per minute per anonymous `sid` (uncached `ceme-v2` simulation batches weigh more; in-memory maps are per container when `zerops-import.yaml` scales past one container) |
| `API_SESSION_RPM` | see `src/api.js` | `POST /api/v1/session` mints per minute per client IP (and the challenge route's multiplier in `src/api.js`), protecting the per-container in-memory maps against single-host floods while staying generous for mobile CGNAT |
| `OHMIGO_TRUST_PROXY` | see `src/api.js` / `zerops.yml` | trusted proxy hops ahead of Node (`X-Forwarded-For` from the right, validated as an IP, IPv6 grouped by `/64` with IPv4-mapped unwrapped; short/invalid chains fall back to the socket address) |
| `API_SESSION_TTL_SECONDS` | see `src/api.js` | lifetime of an anonymous session token |

A numeric variable that doesn't parse or is out of range is ignored with a warning, and the default applies (`src/env.js`).

Secrets (`CEME_API_KEY`, `HEALTHZ_TOKEN`, `OHMIGO_SESSION_SECRET`) go in the hosting platform's secret variables, never in the repo.

## Deploy (Zerops + Cloudflare)

```
assistant ──► Cloudflare (proxy, TLS) ──► Zerops L7 balancer ──► service `mcp` (Node.js)
```

Production is `https://ohmigo.ocarroeletrico.com/mcp`, Zerops project `ohmigo-mcp`, one service called `mcp`.

- **`zerops.yml`** is the build and runtime: `deployFiles` lists what ships (`src`, `ui`, `site`, `offers`, `voltaria/skills`, `voltaria/knowledge`, `brand/fonts`, `brand/grupo`, `brand/group.json`, `brand/vizinho.js`, `brand/vizinho.css`, `cabosolto`, `node_modules`, `package.json`). Anything the code reads at runtime must be in that list, or the process dies on boot and the deploy fails with "connection refused" on `/healthz`.
- **`zerops-import.yaml`** creates the service (`zcli project service-import`). It sets `HOST=0.0.0.0` and `PORT=3002`.
- `CEME_API_KEY`: the same value as ceme-v2's `CEME_API_KEY`. On ceme-v2, also set `CEME_API_KEY_RATE_LIMIT` (requests per minute for that key; see ceme-v2's `docs/04-api-auth.md`). A secret: set it on the service in the Zerops console.
- `HEALTHZ_TOKEN`: a long random value (`openssl rand -hex 32`), also a secret. A monitor only needs it to read `live`, `ceme`, `tools` or `memoryMb`.
- `OHMIGO_SESSION_SECRET`: a long random value (`openssl rand -hex 32`), a secret, **required before the first deploy that carries `/api/v1/*`**. Without it in production every `/api/v1/*` route answers `503 session API unavailable`; the `/mcp` routes are not affected. After setting it, check that `GET https://ohmigo.ocarroeletrico.com/api/v1/session/challenge` returns `200` with a `challenge`. Rotating it invalidates every anonymous session (clients simply mint a new one).

The readiness check is `/healthz`, which only needs the 200 of the summary. Boot loads the dataset (a few seconds) and answers before the live feed finishes downloading. If the dataset download fails, or the file is refused as broken (too big, under `MIN_SITES` sites; [05](05-dataset.md)), boot retries for a while, inside the readiness timeout (`loadDataset` in `src/server.js`; keep the two in step), then exits, so the previous version keeps serving. On `SIGTERM` (a deploy), the server stops taking connections and lets the requests in flight finish, with a cap.

### Shipping a new version

Open a pull request into `main` and merge it (direct pushes are blocked by the `main` ruleset, and the `test` check must pass). Zerops is connected to this repo (service `mcp` → Build, Deploy, Run Pipeline Settings: push to `main`, setup `mcp`) and builds and deploys on every merge, in about two minutes. No Zerops credential lives in GitHub. A deploy that fails its readiness check is dropped and the previous version keeps serving.

A release that reads only schema 1 can't start from a schema 2 dataset: it refuses it at boot. Rolling back across the schema 2 cutover therefore needs a schema 1 artifact at the old instance's `DATASET_PATH`/`DATASET_URL`, checked to load, not just the previous build. An already running instance keeps serving either way; the artifact is for a replacement that has to cold-start.

By hand, only as a last resort, from a clean copy of `main`:

```bash
git archive main | tar -x -C /some/empty/dir
cd /some/empty/dir && zcli push <service-id> -P <project-id> --setup mcp --no-git
```

### Domain and DNS

The procedure is the group's: [How a Zerops service is exposed](https://github.com/CarregaErvilhas/Architecture/blob/main/Docs/zerops-exposure.md) (Zerops routing first, one proxied `AAAA` record, the certificate, the Access Policy that only admits Cloudflare, and how to check it). ohmigo's values:

- Routing: `ohmigo.ocarroeletrico.com` → service `mcp`, port 3002, with SSL.
- Second domain, same routing, service and port: `ohmigo.renovaveis.net`, the landing page for energy at home. It is in another Cloudflare zone (`renovaveis.net`), so that zone needs the TLS settings in [cloudflare-zone.md](https://github.com/CarregaErvilhas/Architecture/blob/main/Docs/cloudflare-zone.md#tls-and-https) too. The MCP server isn't offered there: an MCP client that calls `/mcp` gets a 404 with the right address, and if you open `/mcp` in a browser you land on the install steps, as on the main domain. The legal, group and data pages redirect to the main domain.
- Path to check it with: `/healthz`. Direct requests to the origin must answer 403; through Cloudflare, 200.

The process runs as its own user without sudo (`zerops.yml`; [the pattern](https://github.com/CarregaErvilhas/Architecture/blob/main/Docs/zerops-exposure.md#non-root-process)).

## Rate limiting and load

The server has no per-client limit, on purpose. Calls from ChatGPT and Claude come from their servers, not from the user's device, so a per-IP limit would throttle all of a platform's users as one. What the server protects instead is the ceme-v2 key everyone shares, and its own process.

**The key.** The expensive part is the ceme-v2 call, so `src/ceme.js` keeps it from running away:

- *Cache.* Replies are kept for `TTL_MS`, capped by entries and by total bytes (`MAX_CACHE_*`); `detail` replies past `MAX_DETAIL_CACHE_BYTES` aren't kept. What counts as the same answer depends on the call. Without a slice profile (only `/dados` and empty sessions): the same kWh to 0.1 and the same quarter-hour. With one, which is every tool: exactly the same slices. So sockets of one charging speed share a call inside a ranking, but a session starting a minute later shares nothing with the last one. The cache mostly saves repeats and the work inside a ranking, not calls between different users.
- *Quota.* A 429 isn't an outage: it stays out of the breaker. No call goes out until `Retry-After` has passed (bounded, `RETRY_AFTER_*`). Meanwhile a call whose exact key was answered within `STALE_MS` gets that last good answer, and so does one the line refuses: a quote built on it says how old it is, and `/dados` is marked `partial` with `staleSince`. Any other call fails as unavailable, and the tools say this server held the call back, not that the pricing service didn't answer. Since a session starts at the current minute, a repeat of a "now" question has a new key after a minute, so the last good answer mostly helps questions with a fixed `at`, `/dados` and the tariff list.
- *Outages.* After a few 5xx or timeouts in a row the client stops calling for a while (`BREAKER_*`) and the tools answer without CEME prices.
- *Concurrency.* Every call goes through one line per process: `MAX_CONCURRENT` at once, `MAX_QUEUED` waiting, first come first served, for at most `MAX_WAIT_MS` (`src/limit.js`), so a slow but still responding ceme-v2 gets a quick honest answer. The line fits every call the running rankings can make, plus room for estimates. Past that a call fails as unavailable, which doesn't touch the breaker, with the same wording as above. With `month_kwh`, a tariff list that can't be had leaves the free kWh out of the total, and the result says so.
- *One ranking's share.* `max_minutes` and `available_only` apply first, since duration and status are known before any call. Then a ranking makes one call per distinct charging speed, nearest first, up to `MAX_SIMS_PER_CALL` calls that really go out; what the cache covers is free. Past the cap only the sockets needing a new call are left out: sites outside MOBI.E and speeds already fetched stay. `note.truncated` says how many were left out, and so does `socketsLeftOut` in the result. The first calls always go out, so the cap can't empty a ranking. While the breaker is open or the quota is spent, the cap is off: those calls are refused here and cost nothing, so the sockets stay listed on their other prices. The speeds past it aren't priced from the nearest one: that reply is for other kWh, so it would need math that belongs to ceme-v2.

**The process.** A ranking prices up to `MAX_RANKED_POINTS` sockets (`src/mcp.js`) on the event loop. The tool takes a place before it searches: `MAX_RANKINGS` run at once and `MAX_RANKINGS_QUEUED` wait, and past that it says to try again in a few seconds. `rank()` in `src/quote.js` first works out the sessions, then fires the calls together and waits for them, then prices in chunks of `RANK_CHUNK` with a turn for the event loop between them, so `/healthz` keeps answering. A request that's abandoned, in either tool, leaves the line and stops at the next chunk; its calls still waiting are dropped unless another request is waiting on the same one. All of these limits are per process and shared by everyone: a burst from one client still slows the others, and can get them refused.

**The edge.** None of this stops anyone from sending requests, or keeps one client from spending the shared quota. In front of the server, a Cloudflare rate limiting rule on `/mcp` is a flood guard, not a quota. It isn't in this repo and a deploy doesn't change it. It's the only one the zone's plan allows and it also matches other hosts: read [Rate limiting](https://github.com/CarregaErvilhas/Architecture/blob/main/Docs/cloudflare-zone.md#rate-limiting-the-only-rule) before touching it.

While the quota is spent, `/healthz` is `degraded` with `ceme-v2: rate limited` in `problems`. With the token, `ceme` shows `rateLimitedUntil` and the size of the cache.
