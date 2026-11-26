const mocks = vi.hoisted(() => ({
  searxngSearch: vi.fn(),
  ddgSearch: vi.fn(),
}));

vi.mock("./searxng", () => ({ searxng_search: mocks.searxngSearch }));
vi.mock("./ddgsearch", () => ({ ddgSearch: mocks.ddgSearch }));

import { config } from "../../config";
import { UsOnlyUnavailableError } from "../../scraper/scrapeURL/error";
import type { SearchProvider } from "../../service";
import { createService, replaceService } from "../../service/service";
import { coreSearchProviders } from "../providers";
import { search } from "./index";

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as any;

const originalSearxngEndpoint = config.SEARXNG_ENDPOINT;

// The fork's searxng_search reports what the attempt did alongside the rows.
const sx = (
  results: Record<string, unknown> = {},
  over: Record<string, unknown> = {},
) => ({
  results,
  outcome: (Object.values(results).some(v => Array.isArray(v) && v.length > 0)
    ? "results"
    : "empty") as "results" | "empty",
  unresponsiveEngines: [],
  unknownEngines: [],
  unknownCategories: [],
  engineData: {},
  categories: { web: "general" },
  ...over,
});

function installSearchService(
  extensions: Array<{
    name: string;
    searchProviders?: readonly SearchProvider[];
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

describe("domain filters on the SearXNG and DuckDuckGo results", () => {
  const result = (url: string) => ({ url, title: url, description: "" });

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
    const first = vi.fn(async () => null);
    const second = vi.fn(async () => ({
      web: [{ url: "https://second.test", title: "Second", description: "" }],
    }));
    const third = vi.fn(async () => ({
      web: [{ url: "https://third.test", title: "Third", description: "" }],
    }));

    installSearchService([
      {
        name: "custom",
        searchProviders: [
          {
            name: "low-custom" as SearchProvider["name"],
            priority: 10,
            enabled: () => true,
            search: third,
          },
          {
            name: "high-custom" as SearchProvider["name"],
            priority: 200,
            enabled: () => true,
            search: first,
          },
          {
            name: "mid-custom" as SearchProvider["name"],
            priority: 150,
            enabled: () => true,
            search: second,
          },
        ],
      },
    ]);

    const res = await search({ query: "firecrawl", logger });

    expect(res.web).toEqual([
      { url: "https://second.test", title: "Second", description: "" },
    ]);
    expect(res.provenance!.provider).toBe("mid-custom");
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(third).not.toHaveBeenCalled();
    expect(mocks.ddgSearch).not.toHaveBeenCalled();
  });

  it("forwards teamPlanClass and query options to extension search providers", async () => {
    const providerSearch = vi.fn(async () => ({ web: [] }));

    installSearchService([
      {
        name: "custom",
        searchProviders: [
          {
            name: "primary" as SearchProvider["name"],
            priority: 100,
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
            name: "us-custom" as SearchProvider["name"],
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

  it("catches provider errors, logs them, and returns an empty response", async () => {
    const failure = new Error("upstream failed");
    installSearchService([
      {
        name: "custom",
        searchProviders: [
          {
            name: "broken" as SearchProvider["name"],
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
      provider: "broken",
      outcome: "error",
      detail: "upstream failed",
    });
    expect(logger.error).toHaveBeenCalledWith("Error in search function", {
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
