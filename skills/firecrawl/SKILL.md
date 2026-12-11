---
name: firecrawl
description: Scrape, search, map, crawl and LLM-extract web pages through the host's self-hosted Firecrawl API over curl — keyless, local LLM. Pages to markdown, web/news search via SearXNG, site URL discovery, local file parsing.
disable-model-invocation: true
metadata:
  hermes:
    requires_tools: [__manual_command_only__]
---

# Firecrawl (local)

Firecrawl runs from `/opt/playground/firecrawl` (Docker Compose) on `192.168.1.100:3002`.
LLM formats go to llama-swap (`192.168.1.100:8081`); search goes to SearXNG (`192.168.1.100:8888`).

- Endpoint: `FC=${FIRECRAWL_ENDPOINT:-${FIRECRAWL_API_URL:-http://192.168.1.100:3002}}` — prefer
  `FIRECRAWL_ENDPOINT`: `FIRECRAWL_API_URL` is in Hermes' provider blocklist, so Hermes strips it
  from a terminal, `execute_code` or cron child and the fallback address is used silently. `fc`
  prints which of the three it used in `--help`, and says so when a call cannot reach the host.
- No API key, no auth header. No credits are enforced.
- Health: `curl -s $FC/health/liveness` → `{"status":"ok"}` (it moved off `/v0/` when v0 was
  removed; `/v0/health/liveness` is a 404).
- `maxConcurrency` is 2 and the GPU is shared: **run requests sequentially**.

Every command below was re-run against this instance on 2026-11-14 (build at upstream merge
`97332ad00`). The 2026-11-26 merge (`4e44b78db`, upstream `cb8e1c091`) **removed v0, v1,
`/v2/extract`, several v2 search inputs and the Jev safe-search filter** — see the route, category
and `safe` notes below — and re-checked on the rebuilt container: health, scrape,
`droppedFormats`, search (SearXNG answering, `.provenance` intact, category pinning and the
unknown-category refusal). Crawl, batch and parse carry over from the 2026-10-11 pass.

The 2026-11-28 source merge (upstream tip `73aea360c`) adds native panic protection, fail-closed
fetches, partial DuckDuckGo results on later-page rate limits, and bearer-only admin routes by
default. The 2026-12-01 merge (upstream tip `bdb4b8769`) adds: `onlyMainContent` strips
`.modal-container` and hidden dialogs; oversized-file refusals return HTTP 422 naming the byte
limit; Wikipedia engine data-policy routing moved to the hosted overlay. Native types/telemetry
and SDK video `maxResolution` typing do not change this instance's API. Rebuild the API before
relying on any of it; the live checks above describe the previous container.

The 2026-12-11 merge (upstream tip `618cd4d5b`) refines `onlyMainContent` (misfire fallback
generalized to non-paragraph layouts, heading permalink anchors and leading boilerplate stripped,
headers inside main/article preserved, inert template elements dropped), makes `/v2/map`
exact-host-first with normalized fragments and path scope, and preserves seed URLs on subpath
crawls. Vendor policy checks are log-only and the zero-data-retention plumbing never fires on this
stack (no ZDR context); the new `ONLY_MAIN_CONTENT_MISFIRE_FALLBACK` (default `shadow`) and OTEL
log-export keys are optional, so `.env` is unchanged. Health, scrape, map and search (SearXNG
answering, `.provenance` intact) re-verified on the rebuilt container 2026-12-11.

## `fc` (preferred)

```bash
~/.agents/skills/firecrawl/scripts/fc <command> [options]
```

```bash
fc scrape https://example.com                         # markdown
fc scrape https://example.com -f links,html           # several formats → JSON
fc scrape https://example.com -f summary              # local LLM
fc scrape https://example.com --prompt "title and purpose" \
   --schema '{"type":"object","properties":{"title":{"type":"string"}}}'
fc search "AI regulation" -n 5 --sources web,news --tbs qdr:w [--safe] [--scrape]
fc search "kghm" -n 5 --searxng-category 'finance poland'   # a SearXNG category of this instance
fc map https://docs.firecrawl.dev | grep api-reference
fc crawl https://docs.firecrawl.dev -n 10 --include '^/api-reference/.*'
fc batch https://example.com https://example.org
fc parse document.pdf
```

- `crawl` and `batch` poll until done and follow `next` pages. Progress goes to stderr.
- A dropped format or `.data.warning` is printed to stderr as `!!`. Do not suppress it:
  `droppedFormats` is the server naming what it could not produce (the LLM lock drops `json` and
  `summary` that way, and the scrape still reports success).
- `search` prints what the chain actually did to stderr, `--json` included: an engine SearXNG could
  not reach, a pin or a **category name the instance does not have**, and `sii`'s count of the rows
  its relevance filter removed. Silence there means the answer is what you asked for. On an unknown
  category it says which way it went: every name unknown means the search was refused and you have
  no rows, some unknown means the known half ran and the rows are real.
- `--searxng-category` is the instance's own category (`finance poland`, `science`, comma-separated
  for several). Not Firecrawl's own `categories` request field, which upstream has narrowed to
  `pdf` alone — `github`, `research`, `developer` and `gov` are all HTTP 400 now, so narrow a
  search with `includeDomains` instead.
- Other options: `--wait MS`, `--all-content` (keep nav and footer), `--max-age MS` (scrape: accept
  a cached copy that fresh), `--json` (raw response,
  goes before the command), `--timeout S` (a scrape's own limit, sent to the API, and the wait for
  async jobs), and `FIRECRAWL_ENDPOINT` to override the endpoint
  (`FIRECRAWL_API_URL` still works, where it survives the scrub).

## Raw API

Use curl for anything `fc` does not expose.

### Scrape a URL

```bash
curl -s $FC/v2/scrape -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com","formats":["markdown","links"],"onlyMainContent":true}' \
  | jq -r .data.markdown
```

Formats: `markdown` (default), `html`, `rawHtml`, `links`. Options: `onlyMainContent`,
`waitFor` (ms, for JS pages; Liferay Learn search needs `6000`), `timeout` (ms). PDF URLs work and
add `numPages`.
**The API stops a scrape at 60 s unless the request names `"timeout"`.** A page that takes longer
comes back as a timeout error, not markdown. Fetching is rarely the slow part: turning a large page
into markdown is, and on a busy machine (a local LLM holding the CPU, the worker logging "Can't
accept connection due to RAM/CPU load") two 150k-character biznesradar.pl pages took 80 s, 2 s of
it the fetch (2026-11-06). Send `"timeout":150000` or more for large pages; `fc scrape` sends its
`--timeout` (default 300 s). The `firecrawl` npm CLI has no such option, so a script that must not
lose a slow page calls the API.
TLS certificates are verified by default (upstream, 2026-11): a self-signed or untrusted HTTPS
site now fails as an SSL error unless the request sets `"skipTlsVerification":true`.
`onlyMainContent` also drops captcha widgets and embedded player documents, and after a 2026-12-01
rebuild `.modal-container` and hidden dialogs as well.

### Structured data and summaries (local LLM, 5–10 s)

```bash
curl -s $FC/v2/scrape -H 'Content-Type: application/json' -d '{"url":"https://example.com",
  "formats":[{"type":"json","prompt":"Page title and purpose",
    "schema":{"type":"object","properties":{"title":{"type":"string"},"purpose":{"type":"string"}},"required":["title"]}}]}' \
  | jq .data.json

curl -s $FC/v2/scrape -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com","formats":["summary"]}' | jq -r .data.summary
```

v2 takes the json format as an object in `formats`; the old sibling `jsonOptions` field is rejected.
**`/v0`, `/v1` and `/v2/extract` are gone — every one answers 404, not the 410 the earlier sunset
table promised for 2026-12-10.** Upstream deleted the routers ahead of that date rather than
serving the deprecation headers, so there is nothing to migrate off any more: use `/v2/scrape` with
a `json` format. `/v2/*` is otherwise unaffected, but the health probe moved to `/health/liveness`
(see above). Verified live 2026-11-26.

### Search

```bash
curl -s $FC/v2/search -H 'Content-Type: application/json' \
  -d '{"query":"firecrawl self hosted","limit":5,"sources":["web","news"],"tbs":"qdr:w"}' \
  | jq '.data.web[] | {title, url, description}'
```

- `sources`: `web`, `news`, `images` → `.data.web`, `.data.news`, `.data.images`. This is the default
  SearXNG category selector: `news` → `SEARXNG_NEWS_CATEGORIES`, `images` → `images`, web →
  `SEARXNG_CATEGORIES` (`general`). Firecrawl's own `categories` field is **not** a SearXNG
  category, and upstream has narrowed it to `pdf` alone — `github`, `research`, `developer` and
  `gov` are HTTP 400 (verified live 2026-11-26).
- `"searxngCategory":"finance"` picks a SearXNG category per request — any name the instance knows
  (`finance`, `finance poland`, `science`, `q&a`, comma-separated for several). It overrides the
  category every requested source maps to, and suppresses the DuckDuckGo fallback, which cannot
  serve a category. The categories a request actually used come back in
  `.provenance.searxngCategories`.
- `tbs`: `qdr:d`, `qdr:w`, `qdr:m`, `qdr:y` map to SearXNG `time_range`; `qdr:h` is dropped. A news-only
  request never falls back to DuckDuckGo web rows. On this instance a ranged news query can be empty
  (no reliable range-capable news engine), so omit `tbs` for the portfolio-style news sweeps.
- `"safe":true` now sends SearXNG `safesearch=2` and nothing else. The 2026-11-26 merge deleted
  the Jev/TypeSafe filter that used to score each result (`src/search/safe-search.ts`,
  `src/lib/typesafe.ts`, `TYPESAFE_*` and the `@typesafe-ai/sdk` dependency are all gone), so
  filtering is the instance's own and costs no extra time, and there is no external quota to spend.
- `"scrapeOptions":{"formats":["markdown"]}` adds page markdown to each hit (slower).
- Results come from SearXNG. An empty result usually means SearXNG engines failed, not that
  nothing exists — read `.provenance` to tell the two apart: `.provenance.provider` is whichever
  provider answered, `.provenance.attempts[]` carries each provider's `outcome`
  (`results`/`empty`/`error`/`skipped`), SearXNG's own failed engines in `unresponsiveEngines` and
  ignored engine pins in `unknownEngines`, ignored category names in
  `unknownCategories` (when EVERY name in a pinned `searxngCategory` is one the instance does not
  have, the search fails with `outcome: "error"` rather than answering with the default search's
  rows; a partly-known pin still answers, since the known half ran), and an
  engine's own report — `sii`'s `dropped_rows` / `site_rows` — in `engineData`. `jq '.provenance'` first, `/searxng` only if the engines
  are the problem.

### Map a site (URL discovery)

```bash
curl -s $FC/v2/map -H 'Content-Type: application/json' \
  -d '{"url":"https://docs.firecrawl.dev","limit":200}' | jq -r '.links[].url' | grep api-reference
```

The `search` parameter is accepted but barely changes the result, so filter with grep instead.

### Crawl and batch scrape (async: POST, then poll)

```bash
ID=$(curl -s $FC/v2/crawl -H 'Content-Type: application/json' \
  -d '{"url":"https://docs.firecrawl.dev","limit":10,"includePaths":["^/api-reference/.*"],
       "scrapeOptions":{"formats":["markdown"]}}' | jq -r .id)
curl -s $FC/v2/crawl/$ID | jq '{status, completed, total, next}'

ID=$(curl -s $FC/v2/batch/scrape -H 'Content-Type: application/json' \
  -d '{"urls":["https://example.com","https://example.org"],"formats":["markdown"]}' | jq -r .id)
curl -s $FC/v2/batch/scrape/$ID | jq '.data[] | {url: .metadata.sourceURL, markdown}'
```

- Wait for `status == "completed"`. Crawl and batch can show `completed == total` while still `scraping`.
- When `next` is non-null, follow it for the rest of the pages.
- `DELETE /v2/crawl/$ID` cancels a crawl.

### Parse a local file

```bash
curl -s $FC/v2/parse -F file=@document.pdf | jq -r .data.markdown
```

HTML and PDF verified. After a 2026-12-01 rebuild an oversized file is refused with HTTP 422
naming the byte limit instead of a generic error.

## Gotchas

- **`success:true` does not mean the format came back.** A format that could not be produced is
  dropped rather than failing the scrape. `.data.droppedFormats` lists them (absent when nothing was
  dropped) and `.data.warning` names them in prose — branch on `droppedFormats`.
- **LLM kill switch:** while `/opt/llm/lock/llm.lock` exists, `json` and `summary` fail. Plain
  scrape, search, map and crawl still work.
- The first LLM call after llama-swap has unloaded the model is slower.
- `mobile` and `location` each work with a "may be partial" warning. Combining them fails with 500.

## Test suite (operator)

- Unit layer: `bin/tests.sh` from the repo root (it calls the pinned vitest, starts a throwaway
  redis, and removes it on exit). Current run (2026-12-06, upstream tip `60e708c95`): 117 files
  pass, 5 skip, 0 fail — 1493 tests pass, 45 skip.
- Snips: `cd apps/api && corepack pnpm harness pnpm test:snips` with
  `TEST_SUITE_SELF_HOSTED=true`, `TEST_SUITE_WEBSITE=http://127.0.0.1:4321` and
  `ALLOW_LOCAL_WEBHOOKS=true`. The harness owns the API/workers; do not run the snips against the
  Compose API directly, because its host `127.0.0.1` fixtures and the TLS test server live in the
  test process. With the local llama-swap model, serialise AI tests
  (`--no-file-parallelism --maxConcurrency=1`); `scrapeTimeout` is 600s and
  deep-research gets 20 minutes.
- A Compose API that must scrape the LAN test site or a local TLS fixture needs
  `ALLOW_LOCAL_WEBHOOKS=true`; without it `safeFetch` rejects private targets. `docker-compose.yaml`
  now forwards the variable, defaulting to `false`.
- Postman: `./postman/run.sh` covers the SearXNG provider directly and through `/v2/search`
  (provenance, category pinning, unknown-category refusal), plus a direct key check for
  `OPENAI_API_KEY` (chat straight to llama-swap) and `BULL_AUTH_KEY` (Bull Board at
  `/admin/ops/queues` with `Authorization: Bearer`) so a wrong key fails the run. The old
  `/admin/<key>/...` routes are off unless `BULL_AUTH_KEY_PATH_ROUTES=true`. The Jev folder and
  its `TYPESAFE_API_KEY` check went with the safe-search removal.

## Not available here

Two different failure shapes, and the 2026-11-26 merge moved several inputs from the first to the
second — so a request that used to come back empty now comes back 400.

**Accepted, then dropped** (needs fire-engine or browser sessions, so it silently produces nothing
and is named in `.data.droppedFormats`): `screenshot`, `actions`, browser/interact, and team
credit-usage.

**Rejected outright** — HTTP 400 `Invalid request body`, or 404 for a route (all verified live
2026-11-26): the `changeTracking` format; `sources: ["alexandria","skills"]`; the `github`,
`research`, `developer` and `gov` categories; and the `/v2/agent` and `/v2/alexandria` routes.
Upstream removed these from the v2 schema rather than gating them on `FIRE_EXCHANGE_URL`,
`RESEARCH_PROXY_URL` or `GOV_ROUTING_ENABLED`, so setting those variables would not bring them
back here.

Stay on `sources: web/news/images`, and narrow with `includeDomains` rather than `categories`
(only `pdf` survives).
