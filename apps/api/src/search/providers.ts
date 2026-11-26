import { config } from "../config";
import type { SearchV2Response, WebSearchResult } from "../lib/entities";
import {
  coreSearchProviderSpecs,
  type SearchProvider,
  type SearchProviderName,
  type SearchQuery,
} from "../service/search-providers";
import { matchesDomains } from "./operators";
import { searxng_search as searxng_search_legacy } from "./searxng";
import { ddgSearch } from "./v2/ddgsearch";
import {
  searxng_search as searxng_search_v2,
  type SearxngSearchResult,
} from "./v2/searxng";

// SearXNG with what the attempt actually did, for the provenance the v2 search
// chain reports. The registered provider below discards the detail.
export async function searxngSearchDetailed(
  query: SearchQuery,
  searxngCategory?: string,
): Promise<{ response: SearchV2Response | null; detail: SearxngSearchResult }> {
  const detail = await searxng_search_v2(query.query, {
    num_results: query.numResults,
    tbs: query.tbs,
    filter: query.filter,
    lang: query.lang,
    country: query.country,
    location: query.location,
    safe: query.safe,
    type: query.type,
    searxngCategory,
    ...(query.page !== undefined ? { page: query.page } : {}),
  });
  // SearXNG receives domain constraints only as site: operators in the
  // query, which it may not strictly enforce, so filter results here.
  const results: SearchV2Response = { ...detail.results };
  if (results.web) results.web = filterWebByDomains(results, query);
  const hasAny = Boolean(
    results.web?.length || results.news?.length || results.images?.length,
  );
  return { response: hasAny ? results : null, detail };
}

function filterWebByDomains(
  results: SearchV2Response,
  query: SearchQuery,
): WebSearchResult[] {
  return (results.web ?? []).filter(result =>
    matchesDomains(result.url, query.includeDomains, query.excludeDomains),
  );
}

const providerImplementations: Record<
  SearchProviderName,
  Pick<SearchProvider, "enabled" | "search">
> = {
  searxng: {
    enabled: () => Boolean(config.SEARXNG_ENDPOINT),
    async search(query) {
      query.logger?.info("Using searxng search");
      if (query.legacy) {
        const results = await searxng_search_legacy(query.query, {
          num_results: query.numResults,
          tbs: query.tbs,
          filter: query.filter,
          lang: query.lang,
          country: query.country,
          location: query.location,
          ...(query.page !== undefined ? { page: query.page } : {}),
        });
        return results.length > 0 ? { web: results } : null;
      }

      return (await searxngSearchDetailed(query)).response;
    },
  },
  duckduckgo: {
    enabled: () => true,
    async search(query) {
      query.logger?.info("Using DuckDuckGo search");
      const raw = await ddgSearch(query.query, query.numResults, {
        tbs: query.tbs,
        lang: query.lang,
        country: query.country,
        proxy: query.proxy,
        timeout: query.timeout,
      });
      if (query.legacy) {
        return raw.web && raw.web.length > 0 ? { web: raw.web } : null;
      }
      const web = filterWebByDomains(raw, query);
      return web.length > 0 ? { web } : null;
    },
  },
};

/** Built-in search providers registered by `coreParts()`. */
export const coreSearchProviders: readonly SearchProvider[] = Object.freeze(
  coreSearchProviderSpecs.map(spec => {
    const impl = providerImplementations[spec.name];
    return Object.freeze({
      name: spec.name,
      priority: spec.priority,
      ...(spec.supportsUsOnly ? { supportsUsOnly: true } : {}),
      enabled: impl.enabled,
      search: impl.search,
    });
  }),
);
