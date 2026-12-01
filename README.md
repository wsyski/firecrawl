# Firecrawl

![Firecrawl logo](https://raw.githubusercontent.com/firecrawl/firecrawl/main/img/firecrawl_logo.png)

[![License](https://img.shields.io/github/license/firecrawl/firecrawl)](https://github.com/firecrawl/firecrawl/blob/main/LICENSE)
[![Downloads](https://static.pepy.tech/badge/firecrawl-py)](https://pepy.tech/project/firecrawl-py)
[![GitHub Contributors](https://img.shields.io/github/contributors/firecrawl/firecrawl.svg)](https://GitHub.com/firecrawl/firecrawl/graphs/contributors)
[![Visit firecrawl.dev](https://img.shields.io/badge/Visit-firecrawl.dev-orange)](https://firecrawl.dev)

[Follow on X](https://twitter.com/firecrawl) • [Follow on LinkedIn](https://www.linkedin.com/company/104100957) • [Join our Discord](https://discord.gg/firecrawl)

---

## This fork: local LLM via llama-swap / llama.cpp

> `wsyski/firecrawl` — upstream Firecrawl, self-hosted with Docker Compose, with the LLM features
> (JSON extraction, summaries) served by a local [llama.cpp](https://github.com/ggml-org/llama.cpp)
> `llama-server` behind [llama-swap](https://github.com/mostlygeek/llama-swap) instead of a cloud API.
> The deployment-specific behavior below is fork-only; the rest of this README is upstream's.

### Non-standard features

| Feature | Setting | Where |
|---|---|---|
| Chat Completions for any custom `OPENAI_BASE_URL` (llama-server has no Responses API) | automatic | `apps/api/src/lib/generic-ai.ts` |
| Use whatever model llama-swap is running; load a model only when none is | `MODEL_NAME=current` + llama-swap `warm` selector | llama-swap `config.yaml` |
| Cloud `OPENAI_BASE_URL`: send `MODEL_NAME` as-is, no llama.cpp fields | automatic | `generic-ai.ts`, `local-model.ts` |
| Disable reasoning on chat requests | `LLM_DISABLE_THINKING=true` | `local-model.ts` |
| Pin every chat request to one llama-server slot | `LLM_SLOT_ID=<n>` | `local-model.ts` |
| Manual kill switch for all LLM calls | `LLM_LOCK_FILE=<path>` | `local-model.ts`, `docker-compose.yaml` |
| `restart: unless-stopped` on all long-running services | automatic | `docker-compose.yaml` |
| Allow local/private targets in API fetches for local testing | `ALLOW_LOCAL_WEBHOOKS=true` | `docker-compose.yaml`, `.env` |
| Search via a local SearXNG instead of rate-limited DuckDuckGo | `SEARXNG_ENDPOINT=http://192.168.1.100:8888` | `.env`; SearXNG itself: `/opt/playground/searxng` |
| Pick a SearXNG category per request (`finance poland`, …) | `"searxngCategory"` in the `/v2/search` body | `apps/api/src/search/v2/searxng.ts` |
| Say which provider answered and what it ignored | automatic (`provenance` beside `data`) | `apps/api/src/search/v2/provenance.ts` |
| Name a requested format the scrape could not produce | automatic (`data.droppedFormats`) | `apps/api/src/lib/dropped-formats.ts` |
| `safe: true` maps to SearXNG `safesearch=2` | `"safe": true` in the `/v2/search` body | `apps/api/src/search/v2/searxng.ts` |

All LLM-side behaviour lives in `localModelFetch` (`apps/api/src/lib/local-model.ts`), installed as the
`fetch` of the OpenAI provider whenever `OPENAI_BASE_URL` is local: loopback, a private or Tailscale IP
(`10/8`, `172.16/12`, `192.168/16`, `100.64/10`), a single-label host (docker service name) or
`*.local` / `*.lan` / `*.internal` (incl. `host.docker.internal`). It adds fields to chat bodies and never
changes a field the caller already set, including `model`. Unit tests: `apps/api/src/lib/local-model.test.ts`,
or the whole unit layer in one command with `bin/tests.sh` ([DESIGN.md](DESIGN.md#running-the-unit-layer)).

**Cloud model.** Any other `OPENAI_BASE_URL` (e.g. `https://openrouter.ai/api/v1`) is a cloud API: requests go
out exactly as the SDK builds them, with `MODEL_NAME` as the model and none of `LLM_DISABLE_THINKING`,
`LLM_SLOT_ID`, `LLM_LOCK_FILE`.

**Resident model.** llama-swap keeps one model loaded and swapping costs a full reload, so Firecrawl does not
pick the model at all: `MODEL_NAME=current` names a llama-swap selector with the `warm` strategy (llama-swap
v241+), declared in llama-swap's `config.yaml`:

```yaml
selectors:
  current:                  # what Firecrawl, Hermes and OpenCode background requests ask for
    strategy: warm
    targets:
      - qwen38-flash-next   # loaded when nothing is running
      - qwen38-27b
      - deepseek41-flash-coder
```

Per request llama-swap serves a `ready` target, else a `starting` one, else loads `targets[0]`. A running
model that is not listed in `targets` is swapped out for `targets[0]`, so add every model Firecrawl may share
to the list. Other clients can use `current` too. Do not use llama-swap's own `default` selector instead:
that one is `strategy: pin`, so it forces the boot model on every request rather than following what is
loaded. Switching models is unchanged: any client that names a
concrete model makes llama-swap swap (after the current model's in-flight requests finish), and Firecrawl's
next request follows.

**`LLM_DISABLE_THINKING=true`** adds `chat_template_kwargs.enable_thinking: false` to chat bodies, so a
reasoning model does not spend the whole budget on `reasoning_content` and return empty `content`.

**`LLM_SLOT_ID=<n>`** adds llama.cpp's `id_slot` to every chat body. Extraction prompts share only a short
instruction prefix, so unpinned, each page would take the least-recently-used slot and evict another
client's cached conversation (e.g. an agent session). Pinned, Firecrawl uses at most one slot; a busy slot
queues the request, so concurrent Firecrawl jobs run one at a time on the model.

- **`id_slot` wraps modulo the slot count** (`get_slot_by_id` in llama-server): with `--parallel 2`,
  `LLM_SLOT_ID=2` silently means slot 0. Keep it below `--parallel`.
- The request that takes over the slot saves the previous occupant to llama-server's RAM prompt cache
  (`--cache-ram`), so an evicted session is restored in seconds instead of re-prefilled — as long as the
  cache is large enough to hold it.

**`LLM_LOCK_FILE=<path>`** — while that file exists, every request `localModelFetch` would send fails exactly
like an unreachable server (`TypeError: fetch failed`, cause `ECONNREFUSED (local LLM locked: <path>)`). No new
failure path: the AI SDK retries it as a network error (3 attempts, ~6 s) and the scrape still succeeds, just
without the LLM formats. The check runs per request, so no restart is needed. The file lives on the host:
`docker-compose.yaml` bind-mounts the host **directory** `/opt/llm/lock` read-only at `/llm-lock` (a
single-file bind mount would not follow the file being created and deleted).

### Setup

`.env` at the repo root is tracked shared config; `.env.prod` holds the credentials and wins:

```bash
# .env (tracked, no credentials)
OPENAI_BASE_URL=http://192.168.1.100:8081/v1   # host LAN IP; host.docker.internal is not reachable on this host
MODEL_NAME=current                              # llama-swap `warm` selector (see Resident model)
LLM_DISABLE_THINKING=false                      # enable only if reasoning crowds out content
LLM_SLOT_ID=1
LLM_LOCK_FILE=/llm-lock/llm.lock
LOGGING_LEVEL=info                             # the default "debug" dumps every extraction

# .env.prod (gitignored credentials)
OPENAI_API_KEY=<llama-swap apiKeys key>       # sent on chat calls
```

The model server must listen on all interfaces, not only localhost, or the containers cannot reach it.

Redeploying after a code change: `bin/deploy-docker.sh` (no flag) prints what would be
rebuilt and what is running; `--apply` rebuilds `api`, `playwright-service` and
`nuq-postgres` from this working tree and recreates the containers. A running container
keeps the image it started with, so `docker compose up -d` alone would leave the old code
in place without saying so.

#### Search (SearXNG)

`/v2/search` tries SearXNG (priority 50) → DuckDuckGo (`apps/api/src/search/providers.ts`). SearXNG
is the primary provider here; DuckDuckGo is the fallback for **web** searches and rate-limits hard
enough to be unusable on its own. Measured over 8 repeats per query against this stack:

| Query | DuckDuckGo only | with SearXNG |
|---|---|---|
| `react documentation` | 2/8 | 8/8 |
| `open source web scraping tools` | 0/8 | 8/8 |

SearXNG runs as its own Compose project, `/opt/playground/searxng` (a fork of upstream SearXNG;
deployment in `container/`, settings in `container/core-config/settings.yml`). It publishes on the
LAN address, and Firecrawl reaches it there:

```bash
SEARXNG_ENDPOINT=http://192.168.1.100:8888   # in .env
```

Bare calls against the instance — `/config`, a direct `/search`, the category knobs — are **not**
in this collection. They belong with the instance, in that repo's
`searxng-integration-test` collection, which also carries the fork's `liferay forum` engine test.
This collection holds only what Firecrawl does with SearXNG, plus the browser-dependent sources
below.

SearXNG has no authentication, so the LAN address makes it an open search proxy for that network.
Its `settings.yml` must keep `formats: [html, json]` under `search:`. Firecrawl calls
`/search?format=json`, and a default instance answers `200` with **no `results` array** — which looks
like "search is broken" rather than a misconfiguration.

##### What the empty knobs mean

Three variables steer what SearXNG is asked for, and **an empty value means "no narrowing", not
"nothing"**. The instance then uses its own defaults:

```bash
SEARXNG_ENGINES=            # empty -> every enabled engine in the chosen category
SEARXNG_CATEGORIES=         # empty -> the `general` category
SEARXNG_NEWS_CATEGORIES=news  # non-empty -> replaces the news category
```

The chain is: **the instance decides which engines exist, these decide which subset to ask for.**
`/opt/playground/searxng/container/core-config/settings.yml` holds the first, `.env` here holds the
second. Empty in both places means "every enabled `general` engine" — which is why the two files do
not have to agree on anything to work.

This is deliberate: SearXNG reads an empty `categories=` as *unspecified* and falls back to `general`
(`searx/webadapter.py`, `get_selected_categories`). A non-empty value is a filter applied on top.

##### What the response says about its own answer

`/v2/search` returns a `provenance` object beside `data` (2026-10-30). It names the provider that
answered, every attempt in chain order with its outcome, and what SearXNG reported about itself:
`unresponsiveEngines`, `unknownEngines` (a pin this instance does not have), `unknownCategories`
(a category it does not have — that selects no engine, so the instance runs its DEFAULT search and
the rows come from engines nobody asked for) and `engineData` (`sii` publishes `dropped_rows` /
`site_rows`, the difference between an empty source and an emptied filter). When every name in a
caller's own `searxngCategory` was dropped, the search now fails with `outcome: "error"` instead of
passing those substituted rows off as the answer. A scrape has the matching field, `droppedFormats`,
naming a requested format the server could not produce. `DESIGN.md` has the full shape.

Two consequences worth knowing:

- A category with no enabled engines returns `200` with zero results and an **empty
  `unresponsive_engines`** — no error anywhere. `currency` is currently exactly that. If a category
  suddenly returns nothing, check `/config` before suspecting the query.
- Results are deduplicated by URL. An enabled engine can be running and contribute nothing visible
  because another engine already returned the same URLs. Read `/config`, not the result tally, to see
  what is actually enabled. DuckDuckGo is only a **web** fallback here: a news/images-only request
  that SearXNG cannot fill returns empty rather than DDG web rows under the wrong source.

##### Choosing categories

`SEARXNG_CATEGORIES` is a comma-separated list, so several can be grouped into one request. Measured
against the live instance, results per single-category query:

| `categories=` | Engines that answered |
|---|---|
| *(empty → `general`)* | mwmbl, duckduckgo web, yahoo, wikipedia |
| `news` | duckduckgo news, qwant news, wikinews, bing news (ranged queries: bing news only) |
| `finance` | sii, dna rynkow, ksiazak, stooq |
| `finance poland` | the same four — Polish subset of `finance` |
| `it` | stackoverflow, askubuntu, superuser, mdn, github, npm, lib.rs, hoogle, docker hub |
| `packages` | npm, crates.io, packagist, pub.dev, hex, lib.rs, hoogle, docker hub |
| `repos` | github, gitlab, codeberg, gitea, huggingface, sourcehut |
| `apps` | google play apps, apple app store, fdroid, apk mirror |
| `software wikis` | gentoo, nixos wiki, minecraft wiki |
| `science` | arxiv, pubmed, europepmc, google scholar, semantic scholar, pdbe |
| `currency` | *(none enabled — returns empty)* |

The developer categories are genuinely additive rather than a subset of `general`: `it`, `packages`
and `repos` answer with github, npm, lib.rs and friends, none of which appear in a `general` search.

For reference, the full category list is 35 entries — `/config` returns it as `categories`, which is
more reliable than reading `settings.yml` in the SearXNG repo, since the running instance merges the
defaults bundled in its pinned image rather than that working tree.

##### Adding one now

Nothing above needs a SearXNG change; it is `.env` plus an api recreate:

```bash
# .env — group the categories this deployment wants
SEARXNG_CATEGORIES=news,it,packages,repos

docker compose up -d --no-deps api    # recreate the api to pick up .env
```

Note the grouping is **per request, not per source**: `--sources web` sends `SEARXNG_CATEGORIES`,
`--sources news` sends `SEARXNG_NEWS_CATEGORIES`, and `--sources images` always sends `images`
(`apps/api/src/search/v2/searxng.ts`, `categoryOf`). `SEARXNG_ENGINES` is deliberately dropped for
news and images — an engine pin like `yahoo,mwmbl` would leave those categories with nothing to run.

`finance` and `finance poland` exist in this deployment (the four fork engines: `sii`,
`dna rynkow`, `ksiazak`, `stooq`). They are opt-in: the engines are in no other category, so a
default `general`/`news` query does not run them. `currency` is still empty — SearXNG ships no
currency engine here.

`sources` maps to a category per request: `news` → `SEARXNG_NEWS_CATEGORIES`, `images` → `images`,
and web → `SEARXNG_CATEGORIES` (empty means the instance default). **`searxngCategory` overrides all
three per request** (2026-10-30): a comma-separated list of the instance's own category names, which
also clears the `SEARXNG_ENGINES` pin and suppresses the DuckDuckGo fallback, since DDG cannot serve
a category. `--categories` remains Firecrawl's own pdf-only filter and has nothing to do
with it.

```bash
curl -s $FC/v2/search -H 'Content-Type: application/json' \
  -d '{"query":"kghm","limit":5,"searxngCategory":"finance poland"}' | jq '.data.web[].url'
```

The field is API-only: the separate `firecrawl-cli` has no `--searxng-category`, so a CLI caller
either posts the body itself or uses the skill's `fc --searxng-category`.

**Time filters.** `tbs` is forwarded as SearXNG `time_range` for `qdr:d/w/m/y` (`qdr:h` is dropped).
The news path is currently empty when a range is set: the only range-capable news engine here is
`bing news`, and it returns no day/week rows while the others are dropped. The portfolio therefore
does not send `tbs` on its news sweeps.

##### External sources scraped through Firecrawl

Sites that render client-side cannot be SearXNG engines — no quote page below is reachable over
plain HTTP — so they are Firecrawl scrapes, asserted in
`postman/firecrawl-integration-test.postman_collection.json` under
`SearXNG (local search provider)` → `External sources (Firecrawl scrape)`. That collection is the
receipt: a source without a request in it has not been verified. Each carries its robots verdict, so
the next agent does not re-probe a source that is prohibited.

| Source | URL shape | Yields |
|---|---|---|
| money.pl | `/gielda/spolki-gpw/{isin}.html` | OHLC + `Wskaźniki`: C/Z, C/WK, kapitalizacja, liczba akcji, free float. ISIN-keyed, so stable across ticker changes |
| biznesradar.pl | `/notowania/{SYMBOL}` | Kurs, Otwarcie, Min, Max, Wolumen, Obrót, Transakcje, Kapitalizacja. The only clean symbol URL |
| parkiet.com | `/firmy/{id}-{slug}` | Share count, free float, dividend, returns over 1M/3M/6M/1R/5L, ISIN. **No symbol URL** — `/notowania/pepco` 404s |
| bankier.pl | `…/quote.html?symbol=` | OHLC, volume, market cap, plus related news links |
| biznes.pap.pl | front page | Polish Press Agency business wire; 306 article links. robots.txt disallows `/search/`, so it is front-page only |

They **cross-check**, which is the reason to trust the set: money.pl and bankier independently
report `Wolumen 858 575` for PCO, and all four agree on ~43.82 price and ~25.3bn market cap for the
same session.

**Two properties to expect.** parkiet.com and money.pl each serve two page variants — the OHLC
block appears on one and not the other (13768 vs 17903 bytes for money.pl, on consecutive scrapes
of the same URL). A parser asserting `Otwarcie` passes or fails by luck, so the assertions target
the fields common to both. And money.pl reports free float 28.03% where parkiet reports 0.00%, so
parkiet's looks like a data gap rather than a real value.

**Excluded after testing**, with the reason recorded so they are not re-probed:

| Source | Why not |
|---|---|
| stooq.pl | `robots.txt` is `User-agent: *` / `Disallow: /`, allow-listed to Googlebot and Bingbot only. Also behind a JS proof-of-work wall |
| Google Finance | robots permits `/finance` and the scrape returns 200, but it renders page chrome and **no quote data** at any wait — both symbol orders and a 12 s wait tried |
| Bloomberg | `AAPL:US` (control) returns 500 `SCRAPE_ALL_ENGINES_FAILED`, `PEPCO:WA` 404s, and `/search` is disallowed so the right symbol cannot be looked up. Subscription-gated besides |
| gpw.pl | robots permits it; DNS resolves and the connection fails from this host |
| massive.com | robots permissive, but `api.polygon.io` and `api.massive.com` return `401 "API Key was not provided"`; US-focused, so GPW names are likely out of coverage |
| investing.com | the scrape works (50 KB, Prev. Close/Volume/Market Cap/PLN/Warsaw/WSE) but `robots.txt` returns **403 from Cloudflare** — bot management, not a published policy. Unlike every source above it publishes none. Deferred, not rejected; four adopted sources already cross-check |

Note the distinction that matters for the deferred one: parkiet and biznesradar also block AI
*training* crawlers by name while allowing `User-agent: *`. investing.com serves no robots policy at
all and is actively resisting automated access, which is a different posture.

#### Safe search

`safe: true` on `/v2/search` is sent to SearXNG as `safesearch=2` (strict,
`apps/api/src/search/v2/searxng.ts`); there is no Firecrawl-side result filter.

```bash
mkdir -p /opt/llm/lock                  # host directory for the lock file (mounted into the api container)
docker compose up -d --build            # build and start
docker compose up -d --build api        # rebuild and redeploy only the api after a code or .env change
docker compose ps
docker compose logs api --tail=200
curl -s -o /dev/null -w '%{http_code}\n' http://localhost:3002/health/liveness   # expect 200
```

### Examples

JSON extraction through the local model (`/v2/scrape`):

```bash
curl -s -X POST http://localhost:3002/v2/scrape -H 'Content-Type: application/json' -d '{
  "url": "https://example.com",
  "formats": [{"type": "json", "prompt": "Extract the page title",
               "schema": {"type": "object", "properties": {"title": {"type": "string"}}}}]
}'
# -> {"success":true,"data":{"json":{"title":"Example Domain"}, ...}}
```

Switch the LLM off and on, e.g. while two agent sessions need both llama-server slots:

```bash
touch /opt/llm/lock/llm.lock   # lock: scrapes still work, LLM formats fail as if the server were down
rm /opt/llm/lock/llm.lock      # unlock
```

The same scrape while locked:

```
{"success":true,"data":{"json":null, ...,
 "warning":"JSON extraction failed: Failed after 3 attempts. Last error: Cannot connect to API:
            connect ECONNREFUSED (local LLM locked: /llm-lock/llm.lock)"}}
```

Check the settings inside the container, and that Firecrawl hits its pinned slot (on the llama-swap host):

```bash
docker compose exec -T api printenv LLM_SLOT_ID LLM_LOCK_FILE
journalctl -u llama-swap -o cat | grep 'selected slot'
# -> slot get_availabl: id  1 | task -1 | selected slot by id (1)
```

Run the fork's unit layer with `bin/tests.sh` from the repo root; it calls the pinned vitest, starts a
throwaway redis, and removes it on exit. On this host `pnpm exec`/`pnpm test` first try to reinstall
dependencies and fail building the native `foundationdb` module without its client headers.

```bash
cd /opt/playground/firecrawl
bin/tests.sh
```

The live snips are separate: `cd apps/api && corepack pnpm harness pnpm test:snips` owns the API,
workers and Redis. For the local test site and TLS fixtures set `TEST_SUITE_SELF_HOSTED=true`,
`TEST_SUITE_WEBSITE=http://127.0.0.1:4321` and `ALLOW_LOCAL_WEBHOOKS=true`; the Compose API also
needs `ALLOW_LOCAL_WEBHOOKS=true` when it has to reach a private/LAN target. On the local llama-swap
model, run AI snips serially (`--no-file-parallelism --maxConcurrency=1`); `scrapeTimeout` is 600s.

### The `/firecrawl` skill

`skills/firecrawl/` is the one skill this fork authors. It documents only what this
instance does — the local model, the unsupported cloud features — so it lives next to
the deployment and is mirrored into the user hub every harness loads from
(`~/.agents/skills/firecrawl`) by `bin/deploy-skills.sh`:

    bin/deploy-skills.sh            # preview: the plan and the drift, nothing written
    bin/deploy-skills.sh --apply    # back up the hub copy, then mirror
    bin/deploy-skills.sh --check    # drift gate: exit 1 when the hub copy differs

Run one after editing the skill; a stale hub copy keeps answering `/firecrawl` with
the old text. `--check` skips cleanly when there is no hub, so CI is unaffected.

### Keeping up with upstream

`git fetch upstream && git merge upstream/main`, then run the unit tests above (`bin/tests.sh`), rebuild the
`api` image (`bin/deploy-docker.sh --apply`) and repeat the JSON extraction example. Conflicts, if any, are in
`local-model.ts`, `generic-ai.ts`, `search/execute.ts`, `search/providers.ts`, `search/v2/*`, `config.ts`,
`controllers/v2/{search,types}.ts`, `lib/entities.ts`, `__tests__/snips/lib.ts`, `docker-compose.yaml` and this
section of the README. The API uses oxfmt/oxlint; run `corepack pnpm format` and `corepack pnpm lint` from
`apps/api/` after resolving them.

The 2026-11-28 merge (upstream tip `73aea360c`) carries several fixes worth knowing: admin routes no
longer accept the key in the URL unless `BULL_AUTH_KEY_PATH_ROUTES=true` (Postman now uses
`Authorization: Bearer` on `/admin/ops/queues`), fetches fail closed when the connected socket cannot be
verified, DuckDuckGo keeps page-one results if a later page is rate-limited, empty LLM-cleaned content no
longer produces a validation
warning, and malformed OMCE/`srcset` input can no longer panic the native HTML transformer. The API runtime
image also excludes `native/target` and verifies the native binding loads.

---

# **🔥 Firecrawl**

**Knowledge infrastructure to make your agents smarter.**

Firecrawl connects your agents to the web, and to [Alexandria](#alexandria), our library of everything else. On the web, your agent can search, read any page and act on it. In Alexandria, it calls data providers for company filings, court records, research papers and more, and gets the answer from the source. It's one key, and it works in the tools your agents already use.

You can use Firecrawl three ways. This repo holds the code for Firecrawl Local and the self-hosted server, along with SDKs that work with all three.

- **[Firecrawl Local](#firecrawl-local).** One binary on your own machine. Clean Markdown, an MCP server for your agent, and the Firecrawl API on localhost.
- **[Firecrawl Cloud](#firecrawl-cloud).** Everything Local does, at scale, with nothing to run. Cloud adds search and [Alexandria](https://alexandria.firecrawl.dev).
- **[Self-hosting](#self-hosting).** Deploy the full Firecrawl server from `apps/api` on your own infrastructure.

Try it now, with no signup or API key:

```bash
npx -y firecrawl-cli@latest scrape https://firecrawl.dev
```

_Pst. Hey, you, join our stargazers :)_

<a href="https://github.com/firecrawl/firecrawl">
  <img src="https://img.shields.io/github/stars/firecrawl/firecrawl.svg?style=social&label=Star&maxAge=2592000" alt="GitHub stars">
</a>

---

## Firecrawl Cloud

Firecrawl Cloud runs everything Firecrawl Local does at scale, with no browser or machine of your own to look after. It also adds search, [Alexandria](#alexandria), Interact and Agent, all through a single API.

- **Works on the real web.** Handles JavaScript-heavy pages and dynamic apps.
- **Fast.** Built for real-time AI agents.
- **From the source.** With [Alexandria](#alexandria), your agent calls data providers for company filings, court records, research papers and more.
- **Clean Markdown or structured data.** Plus screenshots and more, so your AI agents spend fewer tokens.

[Firecrawl Keyless](https://www.firecrawl.dev/blog/firecrawl-keyless-launch) gives you 1,000 free credits a month with no API key or signup across MCP, the CLI and the API. For an API key, sign up at [firecrawl.dev](https://firecrawl.dev) and try it in the [playground](https://firecrawl.dev/playground).

### Search

Search the web and get full content from results.

```python
from firecrawl import Firecrawl

app = Firecrawl(api_key="fc-YOUR_API_KEY")

search_result = app.search("firecrawl", limit=5)
```

#### Node.js / cURL / CLI

**Node.js**
```javascript
import { Firecrawl } from 'firecrawl';

const app = new Firecrawl({apiKey: "fc-YOUR_API_KEY"});

app.search("firecrawl", { limit: 5 })
```

**cURL**
```bash
curl -X POST 'https://api.firecrawl.dev/v2/search' \
-H 'Authorization: Bearer fc-YOUR_API_KEY' \
-H 'Content-Type: application/json' \
-d '{
  "query": "firecrawl",
  "limit": 5
}'
```

**CLI**
```bash
firecrawl search "firecrawl" --limit 5
```
</details>

```json
[
  {
    "url": "https://firecrawl.dev",
    "title": "Firecrawl",
    "markdown": "Turn websites into..."
  },
  {
    "url": "https://docs.firecrawl.dev",
    "title": "Firecrawl Docs",
    "markdown": "# Getting Started..."
  }
]
```

### Scrape

Get clean Markdown, structured JSON, screenshots and more from any page.

```python
from firecrawl import Firecrawl

app = Firecrawl(api_key="fc-YOUR_API_KEY")

result = app.scrape('firecrawl.dev')
```

#### Node.js / cURL / CLI

**Node.js**
```javascript
import { Firecrawl } from 'firecrawl';

const app = new Firecrawl({ apiKey: "fc-YOUR_API_KEY" });

app.scrape('firecrawl.dev')
```

**cURL**
```bash
curl -X POST 'https://api.firecrawl.dev/v2/scrape' \
-H 'Authorization: Bearer fc-YOUR_API_KEY' \
-H 'Content-Type: application/json' \
-d '{
  "url": "firecrawl.dev"
}'
```

**CLI**
```bash
firecrawl scrape https://firecrawl.dev
firecrawl https://firecrawl.dev --only-main-content
```
</details>

```
# Firecrawl

Firecrawl helps AI agents search, scrape, and interact with the web.

## Features
- Search: Find information across the web
- Scrape: Clean data from any page
- Interact: Click, navigate, and operate pages
- Agent: Autonomous data gathering
```

### Interact

Scrape a page, then interact with it using AI prompts or code.

```python
from firecrawl import Firecrawl

app = Firecrawl(api_key="fc-YOUR_API_KEY")

result = app.scrape("https://amazon.com")
scrape_id = result.metadata.scrape_id

app.interact(scrape_id, prompt="Search for 'mechanical keyboard'")
app.interact(scrape_id, prompt="Click the first result")
```

#### Node.js / cURL / CLI

**Node.js**
```javascript
import { Firecrawl } from 'firecrawl';

const app = new Firecrawl({apiKey: "fc-YOUR_API_KEY"});

const result = await app.scrape("https://amazon.com");

await app.interact(result.metadata.scrapeId, {
  prompt: "Search for 'mechanical keyboard'"
});
await app.interact(result.metadata.scrapeId, {
  prompt: "Click the first result"
});
```

**cURL**
```bash
# 1. Scrape the page
curl -X POST 'https://api.firecrawl.dev/v2/scrape' \
-H 'Authorization: Bearer fc-YOUR_API_KEY' \
-H 'Content-Type: application/json' \
-d '{"url": "https://amazon.com"}'

# 2. Interact with the page (use scrapeId from step 1)
curl -X POST 'https://api.firecrawl.dev/v2/scrape/SCRAPE_ID/interact' \
-H 'Authorization: Bearer fc-YOUR_API_KEY' \
-H 'Content-Type: application/json' \
-d '{"prompt": "Search for mechanical keyboard"}'
```

**CLI**
```bash
firecrawl scrape https://amazon.com
firecrawl interact exec --prompt "Search for 'mechanical keyboard'"
firecrawl interact exec --prompt "Click the first result"
```

```json
{
  "success": true,
  "output": "Keyboard available at $100",
  "liveViewUrl": "https://liveview.firecrawl.dev/..."
}
```

### Agent

Describe what you need, and our AI agent searches, navigates and retrieves it with no URLs required.

```bash
curl -X POST 'https://api.firecrawl.dev/v2/agent' \
  -H 'Authorization: Bearer fc-YOUR_API_KEY' \
  -H 'Content-Type: application/json' \
  -d '{
    "prompt": "Find the pricing plans for Notion"
  }'
```

```json
{
  "success": true,
  "data": {
    "result": "Notion offers the following pricing plans:\n\n1. Free - $0/month...\n2. Plus - $10/seat/month...\n3. Business - $18/seat/month...",
    "sources": ["https://www.notion.so/pricing"]
  }
}
```

Pass a schema to get structured data back.

```python
from firecrawl import Firecrawl
from pydantic import BaseModel, Field
from typing import List, Optional

app = Firecrawl(api_key="fc-YOUR_API_KEY")

class Founder(BaseModel):
    name: str = Field(description="Full name of the founder")
    role: Optional[str] = Field(None, description="Role or position")

class FoundersSchema(BaseModel):
    founders: List[Founder] = Field(description="List of founders")

result = app.agent(
    prompt="Find the founders of Firecrawl",
    schema=FoundersSchema
)

print(result.data)
```

The [Agent documentation](https://docs.firecrawl.dev/features/agent) covers starting URLs, effort levels and the `spark-2` model.

### Crawl

Crawl an entire website and get content from all pages.

```bash
curl -X POST 'https://api.firecrawl.dev/v2/crawl' \
  -H 'Authorization: Bearer fc-YOUR_API_KEY' \
  -H 'Content-Type: application/json' \
  -d '{
    "url": "https://docs.firecrawl.dev",
    "limit": 100,
    "scrapeOptions": {
      "formats": ["markdown"]
    }
  }'
```

It returns a job ID, and the [SDKs](#sdks) poll it for you until the crawl finishes.

```json
{
  "success": true,
  "id": "123-456-789",
  "url": "https://api.firecrawl.dev/v2/crawl/123-456-789"
}
```

### Map

Discover all URLs on a website instantly.

```python
from firecrawl import Firecrawl

app = Firecrawl(api_key="fc-YOUR_API_KEY")

result = app.map("https://firecrawl.dev", search="pricing")
# Returns URLs ordered by relevance to "pricing"
```

### Batch Scrape

Scrape many URLs at once.

```python
from firecrawl import Firecrawl

app = Firecrawl(api_key="fc-YOUR_API_KEY")

job = app.batch_scrape([
    "https://firecrawl.dev",
    "https://docs.firecrawl.dev",
    "https://firecrawl.dev/pricing"
], formats=["markdown"])

for doc in job.data:
    print(doc.metadata.source_url)
```

### Alexandria

[Firecrawl Alexandria](https://alexandria.firecrawl.dev) is a library of data providers your agents can call. Available on Firecrawl Cloud. The best answer usually lives at the source, like a company's filings, a court's opinion, a research paper or a flight's live status. So your agent goes to the source instead of a page about it, and every answer shows where it came from. Data providers get paid when agents use their data. It all runs on the Firecrawl account, key and credits you already have. Already using the Firecrawl plugin or MCP? You already have Alexandria.

Your agent discovers a data tool, checks its inputs and price, then runs it. Discovery is free, and running a tool uses the credits listed on it. Install it in your AI agent from [alexandria.firecrawl.dev](https://alexandria.firecrawl.dev), or see the [Alexandria documentation](https://docs.firecrawl.dev/features/alexandria) for CLI, MCP, SDK and API usage. Firecrawl Local can use it once you sign in with `firecrawl-local login`.

### Connect your AI agent

The Firecrawl CLI gives your AI agent every Cloud tool with one command. It works with [Claude Code](https://claude.ai/code), [Antigravity](https://antigravity.google), [OpenCode](https://opencode.ai) and more, so restart your agent after installing.

```bash
npx -y firecrawl-cli@latest init --all --browser
```

Any MCP client can connect with this config.

```json
{
  "mcpServers": {
    "firecrawl-mcp": {
      "command": "npx",
      "args": ["-y", "firecrawl-mcp"],
      "env": {
        "FIRECRAWL_API_KEY": "fc-YOUR_API_KEY"
      }
    }
  }
}
```

An AI agent can sign up its user and get an API key by fetching the onboarding skill.

```bash
curl -s https://firecrawl.dev/agent-onboarding/SKILL.md
```

See the [Skill and CLI documentation](https://docs.firecrawl.dev/sdks/cli) for every command, and [firecrawl-mcp-server](https://github.com/firecrawl/firecrawl-mcp-server) for MCP.

### SDKs

The SDKs cover every Firecrawl feature and poll async jobs for you. They work with Firecrawl Cloud, and with Firecrawl Local once you set the API URL to `http://localhost:3002`.

#### Python

```bash
pip install firecrawl
```

```python
from firecrawl import Firecrawl

app = Firecrawl(api_key="fc-YOUR_API_KEY")

# Scrape a single URL
doc = app.scrape("https://firecrawl.dev", formats=["markdown"])
print(doc.markdown)

# Use the Agent for autonomous data gathering
result = app.agent(prompt="Find the founders of Stripe")
print(result.data)

# Crawl a website (automatically waits for completion)
docs = app.crawl("https://docs.firecrawl.dev", limit=50)
for doc in docs.data:
    print(doc.metadata.source_url, doc.markdown[:100])

# Search the web
results = app.search("best AI data tools 2024", limit=10)
print(results)
```

#### Node.js

```bash
npm install firecrawl
```

```javascript
import { Firecrawl } from 'firecrawl';

const app = new Firecrawl({ apiKey: 'fc-YOUR_API_KEY' });

// Scrape a single URL
const doc = await app.scrape('https://firecrawl.dev', { formats: ['markdown'] });
console.log(doc.markdown);

// Use the Agent for autonomous data gathering
const result = await app.agent({ prompt: 'Find the founders of Stripe' });
console.log(result.data);

// Crawl a website (automatically waits for completion)
const docs = await app.crawl('https://docs.firecrawl.dev', { limit: 50 });
docs.data.forEach(doc => {
    console.log(doc.metadata.sourceURL, doc.markdown.substring(0, 100));
});

// Search the web
const results = await app.search('best AI data tools 2024', { limit: 10 });
results.data.web.forEach(result => {
    console.log(`${result.title}: ${result.url}`);
});
```

#### More languages

| Language | Install | Guide |
|----------|---------|-------|
| Go | `go get github.com/firecrawl/firecrawl/apps/go-sdk` | [Go SDK](https://docs.firecrawl.dev/sdks/go) |
| Java | `com.firecrawl:firecrawl-java` from Maven Central | [Java SDK](https://docs.firecrawl.dev/sdks/java) |
| Rust | `cargo add firecrawl` | [Rust SDK](https://docs.firecrawl.dev/sdks/rust) |
| Ruby | `gem install firecrawl-sdk` | [Ruby SDK](https://docs.firecrawl.dev/sdks/ruby) |
| .NET | `dotnet add package firecrawl-sdk` | [.NET SDK](https://docs.firecrawl.dev/sdks/dotnet) |
| PHP | `composer require firecrawl/firecrawl-sdk` | [PHP SDK](https://docs.firecrawl.dev/sdks/php) |
| Elixir | `{:firecrawl, "~> 1.0"}` in `mix.exs` | [Elixir SDK](https://docs.firecrawl.dev/sdks/elixir) |

### Integrations

**AI agents and tools**
- [Firecrawl Skills Catalog](https://github.com/firecrawl/skills), installed with `npx skills add firecrawl/skills`
- [Firecrawl CLI](https://docs.firecrawl.dev/sdks/cli)
- [Firecrawl MCP](https://github.com/firecrawl/firecrawl-mcp-server)

The build skills for integrating Firecrawl into product code live in this repo under [`skills/`](./skills), and CI mirrors them into the catalog. To contribute a skill, send CLI skills (including the research and developer index skills) to [`firecrawl/cli`](https://github.com/firecrawl/cli), build and SDK skills to this repo's `skills/` folder, and workflow skills to [`firecrawl/firecrawl-workflows`](https://github.com/firecrawl/firecrawl-workflows). The catalog at [`firecrawl/skills`](https://github.com/firecrawl/skills) is read-only, so never open a PR against it directly.

**Platforms**
- [Lovable](https://docs.lovable.dev/integrations/firecrawl)
- [Zapier](https://zapier.com/apps/firecrawl/integrations)
- [n8n](https://n8n.io/integrations/firecrawl/)

[View all integrations →](https://www.firecrawl.dev/integrations)

**Missing your favorite tool?** [Open an issue](https://github.com/firecrawl/firecrawl/issues) and let us know!

### Resources

- [Documentation](https://docs.firecrawl.dev)
- [API Reference](https://docs.firecrawl.dev/api-reference/introduction)
- [Playground](https://firecrawl.dev/playground)
- [Changelog](https://firecrawl.dev/changelog)

---

## Firecrawl Local

[Firecrawl Local](apps/local) scrapes, crawls and maps from your own machine without a database, queue or container, and it reaches Firecrawl Cloud when your AI agents need search or Alexandria. It installs from crates.io. You need Rust and a C compiler, which on macOS means `xcode-select --install` and on Debian or Ubuntu means `build-essential`.

```bash
cargo install firecrawl-local
```

If you don't have Rust, [Firecrawl Cloud](#firecrawl-cloud) runs the same scrape with nothing to build and no signup.

```bash
npx -y firecrawl-cli@latest scrape https://firecrawl.dev
```

Scrape a page and print its markdown.

```bash
firecrawl-local scrape https://firecrawl.dev --markdown
```

Crawl a site and save one markdown file per page.

```bash
firecrawl-local crawl https://docs.firecrawl.dev --limit 50 --out ./pages
```

List every URL on a site.

```bash
firecrawl-local map https://firecrawl.dev
```

Pages that need JavaScript render in the Chrome or Chromium already on your machine, and PDFs and Office documents are parsed locally too. Without a browser, static pages still work and a page that needed one comes back with a warning.

### Add it to your AI agent

`init` finds Claude Code, Claude Desktop, Cursor, Windsurf, Gemini CLI and Codex on your machine and adds Firecrawl Local to each one as an MCP server. It backs up every config file first, and the MCP server itself needs Node.js 22 or newer.

```bash
firecrawl-local init
```

Restart your AI tool afterwards. Its scrape, crawl, map and batch scrape tools run on your machine, and the other Firecrawl tools go to Firecrawl Cloud.

### Run the Firecrawl API on localhost

`serve` answers the Firecrawl v2 API on port 3002, so code written for Firecrawl runs against it unchanged and local routes need no API key.

```bash
firecrawl-local serve
```

Point any Firecrawl SDK at it by setting the API URL.

```python
from firecrawl import Firecrawl

app = Firecrawl(api_url="http://localhost:3002")
print(app.scrape("https://firecrawl.dev").markdown)
```

The [Firecrawl Local README](apps/local) covers every command and option, the security defaults for `serve` and running it in Docker. Move to [Firecrawl Cloud](#firecrawl-cloud) when you need structured JSON, Interact, the Agent or scale beyond one machine.

---

## What runs where

| Feature | Firecrawl Local | Firecrawl Cloud |
|---------|-----------------|-----------------|
| [Scrape](#scrape) | Markdown, HTML, raw HTML and links | Adds structured JSON, summaries, screenshots and browser actions |
| [Crawl](#crawl), [Map](#map) and [Batch Scrape](#batch-scrape) | ✅ | ✅ |
| PDFs and Office documents | ✅ | ✅, plus [Parse](https://docs.firecrawl.dev/features/parse) for uploaded files |
| [Search](#search) | Through Firecrawl Cloud, no account needed | ✅ |
| [Alexandria](#alexandria) | Through Firecrawl Cloud after `firecrawl-local login` | ✅ |
| [Interact](#interact), [Agent](#agent) and [Monitor](https://docs.firecrawl.dev/features/monitoring) | | ✅ |

Scraping, crawling and mapping run on your machine. By default a single-page scrape that won't load there is fetched by Firecrawl Cloud instead and marked `"source": "firecrawl-cloud"` in the result. Those Cloud calls work without an account at a limited rate, and `firecrawl-local login` puts them on your Firecrawl account. Set `FIRECRAWL_CLOUD=off` to keep everything on your machine.

---

## Self-hosting

![Open Source vs Cloud](https://raw.githubusercontent.com/firecrawl/firecrawl/main/img/open-source-cloud.png)

[Firecrawl Local](#firecrawl-local) is the easiest way to run Firecrawl yourself. If you really want the full Firecrawl server with its own queues, workers and databases, all of it still lives in this repo and you can run it on your own infrastructure. If you'd rather not run anything yourself, [Firecrawl Cloud](#firecrawl-cloud) gives you every feature with no setup.

The server runs with Docker Compose alongside Redis, PostgreSQL and a browser service, and the [self-hosting guide](https://docs.firecrawl.dev/contributing/self-host) takes you from checkout to your first scrape.

[SELF_HOST.md](SELF_HOST.md) lists the services and settings for the revision you checked out, and larger deployments can start from the [Kubernetes manifests](examples/kubernetes/cluster-install) or the [Helm chart](examples/kubernetes/firecrawl-helm). Alexandria runs on Firecrawl Cloud, so the self-hosted server does not include it.

---

## Contributing

Firecrawl is open source because the infrastructure agents depend on should be open. Issues and pull requests are welcome. Please read the [Contributing Guide](https://github.com/firecrawl/firecrawl/blob/main/CONTRIBUTING.md) before you open one.

### Contributors

<a href="https://github.com/firecrawl/firecrawl/graphs/contributors">
  <img alt="contributors" src="https://contrib.rocks/image?repo=firecrawl/firecrawl"/>
</a>

---

## License

This project is primarily licensed under the GNU Affero General Public License v3.0 (AGPL-3.0). The SDKs and some UI components are licensed under the MIT License. See the LICENSE files in specific directories for details.

---

**It is the sole responsibility of end users to respect websites' policies when scraping.** Users are advised to adhere to applicable privacy policies and terms of use. By default, Firecrawl respects robots.txt directives. By using Firecrawl, you agree to comply with these conditions.

[↑ Back to Top ↑](#firecrawl)
