const mocks = vi.hoisted(() => ({
  searxngSearch: vi.fn(),
  ddgSearch: vi.fn(),
  baseLoggerWarn: vi.fn(),
}));

vi.mock("../../lib/logger", () => ({
  logger: {
    info: vi.fn(),
    warn: mocks.baseLoggerWarn,
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn().mockReturnThis(),
  },
}));

vi.mock("./searxng", () => ({ searxng_search: mocks.searxngSearch }));
vi.mock("./ddgsearch", () => ({ ddgSearch: mocks.ddgSearch }));

import { createLogger } from "winston";
import { config } from "../../config";
import type { SearchV2Response } from "../../lib/entities";
import {
  SearchModeUnavailableError,
  UsOnlyUnavailableError,
} from "../../scraper/scrapeURL/error";
import type { SearchProvider } from "../../service";
import type { SearchProviderName } from "../../service/search-providers";
import { createService, replaceService } from "../../service/service";
import { coreSearchProviders } from "../providers";
import { search } from "./index";
import type { SearxngSearchResult } from "./searxng";
import type { SearchProviderOutcome } from "./provenance";

const logger = createLogger({ silent: true });
const loggerErrorSpy = vi.spyOn(logger, "error");

const result = (url: string) => ({ url, title: url, description: "" });
const originalSearxngEndpoint = config.SEARXNG_ENDPOINT;

// The fork's searxng_search reports what the attempt did alongside the rows.
const sx = (
  results: SearchV2Response = {},
  over: Partial<SearxngSearchResult> = {},
): SearxngSearchResult => {
  const outcome: SearchProviderOutcome = Object.values(results).some(
    v => Array.isArray(v) && v.length > 0,
  )
    ? "results"
    : "empty";
  return {
    results,
    outcome,
    unresponsiveEngines: [],
    unknownEngines: [],
    unknownCategories: [],
    engineData: {},
    categories: { web: "general" },
    ...over,
  };
};

function installSearchService(
  extensions: Array<{
    name: string;
    searchProviders?: ReadonlyArray<SearchProvider>;
  }> = [],
) {
  replaceService(
    createService(
      { modules: {}, extensions },
      {
        core: { name: "core", searchProviders: coreSearchProviders },
        logger: { error: vi.fn() },
      },
    ),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  config.SEARXNG_ENDPOINT = undefined;
  mocks.ddgSearch.mockResolvedValue({});
  installSearchService();
});

afterEach(() => {
  replaceService(undefined);
  config.SEARXNG_ENDPOINT = originalSearxngEndpoint;
});

function provider(
  name: SearchProviderName,
  flags: Partial<
    Pick<SearchProvider, "supportsUsOnly" | "supportsZdr" | "supportsAnon">
  >,
  search = vi.fn<SearchProvider["search"]>(async () => ({
    web: [{ url: `https://${name}.test`, title: name, description: "" }],
  })),
) {
  return {
    provider: { name, priority: 200, ...flags, enabled: () => true, search },
    search,
  };
}

describe("domain filters on the SearXNG and DuckDuckGo results", () => {
  beforeEach(() => {
    config.SEARXNG_ENDPOINT = "http://searxng.test";
  });

  it("keeps only results on an included domain or its subdomains", async () => {
    mocks.searxngSearch.mockResolvedValue(
      sx({
        web: [
          result("https://www.firecrawl.dev/pricing"),
          result("http:///go/v1/AbC123"),
          result("https://firecrawl.dev/"),
          result("https://notfirecrawl.dev/"),
          result("https://example.com/firecrawl.dev"),
        ],
      }),
    );

    const res = await search({
      query: "firecrawl site:firecrawl.dev",
      logger,
      includeDomains: ["firecrawl.dev"],
    });

    expect(res.web?.map(r => r.url)).toEqual([
      "https://www.firecrawl.dev/pricing",
      "https://firecrawl.dev/",
    ]);
    expect(mocks.ddgSearch).not.toHaveBeenCalled();
  });

  it("drops results on an excluded domain or its subdomains", async () => {
    mocks.searxngSearch.mockResolvedValue(
      sx({
        web: [
          result("https://docs.example.com/a"),
          result("https://firecrawl.dev/"),
          result("https://example.com/b"),
        ],
      }),
    );

    const res = await search({
      query: "firecrawl -site:example.com",
      logger,
      excludeDomains: ["example.com"],
    });

    expect(res.web?.map(r => r.url)).toEqual(["https://firecrawl.dev/"]);
  });

  it("falls back to DuckDuckGo when no SearXNG result is on an included domain", async () => {
    mocks.searxngSearch.mockResolvedValue(
      sx({
        web: [result("https://example.com/")],
      }),
    );
    mocks.ddgSearch.mockResolvedValue({
      web: [result("https://example.org/"), result("https://firecrawl.dev/")],
    });

    const res = await search({
      query: "firecrawl site:firecrawl.dev",
      logger,
      includeDomains: ["firecrawl.dev"],
    });

    expect(res.web?.map(r => r.url)).toEqual(["https://firecrawl.dev/"]);
  });

  it("passes every result through when no domain filter is set", async () => {
    const web = [
      result("https://example.com/"),
      result("https://firecrawl.dev/"),
    ];
    mocks.searxngSearch.mockResolvedValue(sx({ web }));

    const res = await search({ query: "firecrawl", logger });

    expect(res.web).toEqual(web);
  });
});

describe("service.searchProviders dispatch in v2 search", () => {
  it("tries enabled providers in priority order and stops on the first non-null response", async () => {
    const high = vi.fn(async () => null);
    const low = vi.fn(async () => ({
      web: [{ url: "https://low.test", title: "Low", description: "" }],
    }));

    installSearchService([
      {
        name: "custom",
        searchProviders: [
          {
            name: "searxng",
            priority: 10,
            enabled: () => true,
            search: low,
          },
          {
            name: "duckduckgo",
            priority: 200,
            enabled: () => true,
            search: high,
          },
        ],
      },
    ]);

    const res = await search({ query: "firecrawl", logger });

    expect(res.web).toEqual([
      { url: "https://low.test", title: "Low", description: "" },
    ]);
    expect(res.provenance!.provider).toBe("searxng");
    expect(high).toHaveBeenCalledTimes(1);
    expect(low).toHaveBeenCalledTimes(1);
    expect(mocks.ddgSearch).not.toHaveBeenCalled();
  });

  it("forwards teamPlanClass and query options to extension search providers", async () => {
    const providerSearch = vi.fn(async () => ({ web: [] }));

    installSearchService([
      {
        name: "custom",
        searchProviders: [
          {
            name: "searxng",
            priority: 100,
            supportsZdr: true,
            enabled: () => true,
            search: providerSearch,
          },
        ],
      },
    ]);

    await search({
      query: "retries",
      logger,
      requestId: "req-1",
      num_results: 8,
      safe: true,
      type: ["web", "news"],
      enterprise: ["zdr"],
      includeDomains: ["firecrawl.dev"],
      excludeDomains: ["example.com"],
      teamPlanClass: "contract",
    });

    expect(providerSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        query: "retries",
        requestId: "req-1",
        numResults: 8,
        safe: true,
        type: ["web", "news"],
        enterprise: ["zdr"],
        includeDomains: ["firecrawl.dev"],
        excludeDomains: ["example.com"],
        teamPlanClass: "contract",
      }),
    );

    providerSearch.mockClear();
    await search({ query: "retries", logger });

    expect(providerSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        query: "retries",
        teamPlanClass: undefined,
      }),
    );
    expect(mocks.ddgSearch).not.toHaveBeenCalled();
  });

  it("forwards the request context to extension search providers", async () => {
    const providerSearch = vi.fn(async () => ({ web: [] }));

    installSearchService([
      {
        name: "custom",
        searchProviders: [
          {
            name: "searxng",
            priority: 100,
            enabled: () => true,
            search: providerSearch,
          },
        ],
      },
    ]);

    const ctx = { teamId: "team-1", zeroDataRetention: false };
    await search({ query: "retries", logger, ctx });

    expect(providerSearch).toHaveBeenCalledWith(
      expect.objectContaining({ query: "retries", ctx }),
    );

    providerSearch.mockClear();
    await search({ query: "retries", logger });

    expect(providerSearch).toHaveBeenCalledWith(
      expect.objectContaining({ query: "retries", ctx: undefined }),
    );
  });

  it("refuses US-only search when no enabled provider supports US-only", async () => {
    config.SEARXNG_ENDPOINT = "http://searxng.test";

    await expect(
      search({ query: "firecrawl", logger, usOnly: true }),
    ).rejects.toThrow(UsOnlyUnavailableError);
    expect(mocks.searxngSearch).not.toHaveBeenCalled();
    expect(mocks.ddgSearch).not.toHaveBeenCalled();
  });

  it("routes US-only search only to providers that support US-only without falling back", async () => {
    const usProvider = vi.fn(async () => null);
    installSearchService([
      {
        name: "custom",
        searchProviders: [
          {
            name: "searxng",
            priority: 200,
            supportsUsOnly: true,
            enabled: () => true,
            search: usProvider,
          },
        ],
      },
    ]);

    const res = await search({ query: "firecrawl", logger, usOnly: true });

    expect(res.web).toBeUndefined();
    expect(res.provenance!.provider).toBeUndefined();
    expect(usProvider).toHaveBeenCalledTimes(1);
    expect(mocks.ddgSearch).not.toHaveBeenCalled();
  });

  describe("enterprise modes", () => {
    it.each([["zdr"], ["anon"]] as const)(
      "refuses %s search when no enabled provider supports it",
      async mode => {
        config.SEARXNG_ENDPOINT = "http://searxng.test";
        const other = provider("duckduckgo", { supportsUsOnly: true });
        installSearchService([
          { name: "custom", searchProviders: [other.provider] },
        ]);

        await expect(
          search({
            query: "firecrawl",
            logger,
            requestId: "req-1",
            enterprise: [mode],
          }),
        ).rejects.toThrow(SearchModeUnavailableError);
        expect(mocks.baseLoggerWarn).toHaveBeenCalledTimes(1);
        const [, meta] = mocks.baseLoggerWarn.mock.calls[0];
        expect(meta).toEqual({
          module: "search",
          method: "search",
          requestId: "req-1",
          modes: [mode],
          usOnly: false,
          enabledProviders: expect.any(Array),
        });
        expect(JSON.stringify(mocks.baseLoggerWarn.mock.calls)).not.toContain(
          "firecrawl",
        );
        expect(other.search).not.toHaveBeenCalled();
        expect(mocks.searxngSearch).not.toHaveBeenCalled();
        expect(mocks.ddgSearch).not.toHaveBeenCalled();
      },
    );

    it("routes zdr search only to providers that support it", async () => {
      const capable = provider("searxng", { supportsZdr: true });
      const other = provider("duckduckgo", { supportsAnon: true });
      installSearchService([
        {
          name: "custom",
          searchProviders: [
            other.provider,
            { ...capable.provider, priority: 100 },
          ],
        },
      ]);

      const res = await search({
        query: "firecrawl",
        logger,
        enterprise: ["zdr"],
      });

      expect(res.web?.[0]?.url).toBe("https://searxng.test");
      expect(other.search).not.toHaveBeenCalled();
      expect(mocks.ddgSearch).not.toHaveBeenCalled();
    });

    it("does not move on to a non-capable provider when the capable one returns null", async () => {
      const capable = provider(
        "searxng",
        { supportsZdr: true, supportsAnon: true },
        vi.fn(async () => null),
      );
      const other = provider("duckduckgo", { supportsZdr: true });
      installSearchService([
        {
          name: "custom",
          searchProviders: [
            capable.provider,
            { ...other.provider, priority: 100 },
          ],
        },
      ]);

      const res = await search({
        query: "firecrawl",
        logger,
        enterprise: ["anon"],
      });

      expect(res.web).toBeUndefined();
      expect(res.provenance!.provider).toBeUndefined();
      expect(res.provenance!.attempts).toEqual([
        {
          provider: "duckduckgo",
          outcome: "skipped",
          detail: "does not support the requested processing modes",
        },
        { provider: "searxng", outcome: "empty" },
      ]);
      expect(capable.search).toHaveBeenCalledTimes(1);
      expect(other.search).not.toHaveBeenCalled();
      expect(mocks.ddgSearch).not.toHaveBeenCalled();
    });

    it("requires every requested mode on the same provider", async () => {
      const zdrOnly = provider("searxng", { supportsZdr: true });
      const anonOnly = provider("duckduckgo", { supportsAnon: true });
      installSearchService([
        {
          name: "custom",
          searchProviders: [zdrOnly.provider, anonOnly.provider],
        },
      ]);

      await expect(
        search({ query: "firecrawl", logger, enterprise: ["zdr", "anon"] }),
      ).rejects.toThrow(SearchModeUnavailableError);
      expect(zdrOnly.search).not.toHaveBeenCalled();
      expect(anonOnly.search).not.toHaveBeenCalled();
    });

    it("requires US-only support alongside zdr support", async () => {
      const zdrOnly = provider("searxng", { supportsZdr: true });
      const usOnly = provider("duckduckgo", { supportsUsOnly: true });
      installSearchService([
        {
          name: "custom",
          searchProviders: [zdrOnly.provider, usOnly.provider],
        },
      ]);

      await expect(
        search({
          query: "firecrawl",
          logger,
          enterprise: ["zdr"],
          usOnly: true,
        }),
      ).rejects.toThrow(SearchModeUnavailableError);
      expect(zdrOnly.search).not.toHaveBeenCalled();
      expect(usOnly.search).not.toHaveBeenCalled();
    });

    it("keeps the default mode on every enabled provider", async () => {
      const plain = provider(
        "searxng",
        {},
        vi.fn(async () => null),
      );
      installSearchService([
        { name: "custom", searchProviders: [plain.provider] },
      ]);

      await search({ query: "firecrawl", logger, enterprise: ["default"] });

      expect(plain.search).toHaveBeenCalledTimes(1);
      expect(mocks.ddgSearch).toHaveBeenCalledTimes(1);
    });
  });

  it("catches provider errors, logs them, and returns an empty response", async () => {
    const failure = new Error("upstream failed");
    installSearchService([
      {
        name: "custom",
        searchProviders: [
          {
            name: "searxng",
            priority: 200,
            enabled: () => true,
            search: async () => {
              throw failure;
            },
          },
        ],
      },
    ]);

    const res = await search({ query: "firecrawl", logger });

    expect(res.web).toBeUndefined();
    expect(res.provenance!.attempts.at(-1)).toEqual({
      provider: "searxng",
      outcome: "error",
      detail: "upstream failed",
    });
    expect(loggerErrorSpy).toHaveBeenCalledWith("Error in search function", {
      error: failure,
    });
  });
});
describe("search provider chain provenance", () => {
  const webRow = { url: "https://w/1", title: "W1", description: "d" };
  const searxng = mocks.searxngSearch;
  const ddg = mocks.ddgSearch;

  beforeEach(() => {
    config.SEARXNG_ENDPOINT = "http://sx:3003";
  });

  it("names the provider that answered", async () => {
    searxng.mockResolvedValue(sx({ web: [webRow] }));
    const r = await search({ query: "q", logger });
    expect(r.web).toEqual([webRow]);
    expect(r.provenance!.provider).toBe("searxng");
    expect(r.provenance!.attempts).toEqual([
      { provider: "searxng", outcome: "results" },
    ]);
    expect(r.provenance!.searxngCategories).toEqual({ web: "general" });
  });

  it("makes the fallthrough to DuckDuckGo visible", async () => {
    searxng.mockResolvedValue(sx());
    ddg.mockResolvedValue({ web: [webRow] });
    const r = await search({ query: "q", logger });
    expect(r.provenance!.provider).toBe("duckduckgo");
    expect(r.provenance!.attempts.map(a => [a.provider, a.outcome])).toEqual([
      ["searxng", "empty"],
      ["duckduckgo", "results"],
    ]);
  });

  it("distinguishes a failed SearXNG from an empty one", async () => {
    searxng.mockResolvedValue(
      sx({}, { outcome: "error", detail: "connect ECONNREFUSED" }),
    );
    const r = await search({ query: "q", logger });
    const attempt = r.provenance!.attempts.find(a => a.provider === "searxng")!;
    expect(attempt.outcome).toBe("error");
    expect(attempt.detail).toBe("connect ECONNREFUSED");
  });

  it("carries the unresponsive engines of an empty result", async () => {
    searxng.mockResolvedValue(
      sx(
        {},
        { unresponsiveEngines: [{ engine: "google", reason: "timeout" }] },
      ),
    );
    const r = await search({ query: "q", logger });
    const attempt = r.provenance!.attempts.find(a => a.provider === "searxng")!;
    expect(attempt.unresponsiveEngines).toEqual([
      { engine: "google", reason: "timeout" },
    ]);
    expect(r.web).toBeUndefined();
    expect(r.provenance!.provider).toBeUndefined();
  });

  it("reports engine pins the instance ignored", async () => {
    searxng.mockResolvedValue(
      sx({ web: [webRow] }, { unknownEngines: ["no such engine"] }),
    );
    const r = await search({ query: "q", logger });
    expect(
      r.provenance!.attempts.find(a => a.provider === "searxng")!
        .unknownEngines,
    ).toEqual(["no such engine"]);
  });

  it("passes a per-request SearXNG category through", async () => {
    searxng.mockResolvedValue(sx({ web: [webRow] }));
    await search({ query: "q", logger, searxngCategory: "finance" });
    expect(searxng.mock.calls[0][1]).toMatchObject({
      searxngCategory: "finance",
    });
  });

  it("does not substitute DuckDuckGo web rows for a pinned category", async () => {
    searxng.mockResolvedValue(sx());
    const r = await search({ query: "q", logger, searxngCategory: "finance" });
    expect(ddg).not.toHaveBeenCalled();
    const attempt = r.provenance!.attempts.find(
      a => a.provider === "duckduckgo",
    )!;
    expect(attempt.outcome).toBe("skipped");
    expect(attempt.detail).toContain("finance");
  });

  it("skips DuckDuckGo for a news-only request", async () => {
    searxng.mockResolvedValue(sx());
    const r = await search({ query: "q", logger, type: "news" });
    expect(ddg).not.toHaveBeenCalled();
    expect(
      r.provenance!.attempts.find(a => a.provider === "duckduckgo")!.detail,
    ).toBe("request has no web source");
  });

  it("returns SearXNG news rows for a news request", async () => {
    const newsRow = { url: "https://n/1", title: "N1", snippet: "s" };
    searxng.mockResolvedValue(sx({ news: [newsRow] }));
    const r = await search({ query: "q", logger, type: "news" });
    expect(r.news).toEqual([newsRow]);
    expect(r.provenance!.provider).toBe("searxng");
  });

  it("records SearXNG as skipped when no endpoint is configured", async () => {
    config.SEARXNG_ENDPOINT = undefined;
    ddg.mockResolvedValue({ web: [webRow] });
    const r = await search({ query: "q", logger });
    expect(searxng).not.toHaveBeenCalled();
    expect(
      r.provenance!.attempts.find(a => a.provider === "searxng")!.detail,
    ).toBe("SEARXNG_ENDPOINT is not set");
  });

  it("attributes a throw to the provider that was in flight", async () => {
    searxng.mockRejectedValue(new Error("boom"));
    const r = await search({ query: "q", logger });
    expect(r.provenance!.attempts.at(-1)).toEqual({
      provider: "searxng",
      outcome: "error",
      detail: "boom",
    });
    expect(r.web).toBeUndefined();
  });

  it("carries unknownCategories and engineData onto the searxng attempt", async () => {
    searxng.mockResolvedValue(
      sx(
        { web: [webRow] },
        {
          unknownCategories: ["finance-polnd"],
          engineData: { sii: { dropped_rows: "7", site_rows: "10" } },
        },
      ),
    );
    const r = await search({ query: "q", logger });
    const attempt = r.provenance!.attempts.find(a => a.provider === "searxng")!;
    expect(attempt.unknownCategories).toEqual(["finance-polnd"]);
    expect(attempt.engineData).toEqual({
      sii: { dropped_rows: "7", site_rows: "10" },
    });
  });

  it("leaves both fields off when the instance reports neither", async () => {
    searxng.mockResolvedValue(sx({ web: [webRow] }));
    const r = await search({ query: "q", logger });
    const attempt = r.provenance!.attempts.find(a => a.provider === "searxng")!;
    expect(attempt).not.toHaveProperty("unknownCategories");
    expect(attempt).not.toHaveProperty("engineData");
  });
});
