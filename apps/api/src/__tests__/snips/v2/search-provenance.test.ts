import { z } from "zod";
import { describeIf, HAS_SEARCH, TEST_SELF_HOST } from "../lib";
import type { Identity } from "./lib";
import { searchRaw, searchWithFailure, idmux } from "./lib";

const provenanceSchema = z.object({
  provider: z.string().optional(),
  attempts: z.array(
    z.object({
      provider: z.string(),
      outcome: z.enum(["results", "empty", "error", "skipped"]),
      detail: z.string().optional(),
    }),
  ),
  searxngCategories: z.record(z.string(), z.string()).optional(),
});

function provenanceOf(raw: Awaited<ReturnType<typeof searchRaw>>) {
  const provenance: unknown = raw.body.provenance;
  return provenanceSchema.parse(provenance);
}

let identity: Identity;

beforeAll(async () => {
  identity = await idmux({
    name: "search-provenance",
    concurrency: 10,
    credits: 1_000_000,
  });
}, 10_000);

describeIf(HAS_SEARCH)("search provenance", () => {
  it("reports which provider answered and which were skipped", async () => {
    const raw = await searchRaw({ query: "firecrawl", limit: 3 }, identity);
    expect(raw.statusCode).toBe(200);
    const provenance = provenanceOf(raw);
    expect(provenance).toBeDefined();
    expect(Array.isArray(provenance.attempts)).toBe(true);
    expect(provenance.attempts.length).toBeGreaterThan(0);
    for (const attempt of provenance.attempts) {
      expect(["searxng", "duckduckgo"]).toContain(attempt.provider);
      expect(["results", "empty", "error", "skipped"]).toContain(
        attempt.outcome,
      );
    }
    // Whatever answered must be one of the attempts that reported results.
    if (provenance.provider) {
      expect(
        provenance.attempts.find(a => a.provider === provenance.provider)
          ?.outcome,
      ).toBe("results");
    }
  }, 60_000);

  it("reports a provenance even when a query returns nothing", async () => {
    const raw = await searchRaw(
      {
        query: `zzq${Date.now()}xnotathing nonexistentterm${Date.now()}`,
        limit: 3,
      },
      identity,
    );
    expect(raw.statusCode).toBe(200);
    expect(raw.body.success).toBe(true);
    // An empty data is no longer indistinguishable from a failed chain.
    expect(provenanceOf(raw).attempts.length).toBeGreaterThan(0);
  }, 60_000);
});

describeIf(TEST_SELF_HOST && HAS_SEARCH)("per-request SearXNG category", () => {
  it("reports the category each source was searched under", async () => {
    const raw = await searchRaw({ query: "firecrawl", limit: 3 }, identity);
    expect(raw.statusCode).toBe(200);
    expect(provenanceOf(raw).searxngCategories).toMatchObject({
      web: expect.any(String),
    });
  }, 60_000);

  it("searches the category the request asked for", async () => {
    const raw = await searchRaw(
      { query: "nasdaq", limit: 3, searxngCategory: "finance" },
      identity,
    );
    expect(raw.statusCode).toBe(200);
    const provenance = provenanceOf(raw);
    expect(provenance.searxngCategories?.web).toBe("finance");
    // DuckDuckGo cannot serve a category, so it must never be the provider
    // that answered. When SearXNG has results the chain returns before
    // DuckDuckGo is reached at all, so the attempt may be absent; when it is
    // present it has to be the skip (index.test.ts pins that branch exactly).
    expect(provenance.provider).not.toBe("duckduckgo");
    const ddg = provenance.attempts.find(a => a.provider === "duckduckgo");
    if (ddg) {
      expect(ddg.outcome).toBe("skipped");
      expect(ddg.detail).toContain("finance");
    }
  }, 60_000);

  it("rejects a category name that cannot be a SearXNG category", async () => {
    const body = await searchWithFailure(
      { query: "firecrawl", searxngCategory: "Finance; DROP" },
      identity,
    );
    expect(body.success).toBe(false);
  }, 60_000);
});
