import { SearchV2Response, SearchResultType } from "../../lib/entities";
import { Logger } from "winston";
import { UsOnlyUnavailableError } from "../../scraper/scrapeURL/error";
import type { TeamPlanClass } from "../../service/search-providers";
import { service, type SearchQuery } from "../../service";
import { searchWithProvider } from "../../lib/search-metrics";
import { searxngSearchDetailed } from "../providers";
import type {
  SearchProvenance,
  SearchProviderAttempt,
  SearchProviderName,
} from "./provenance";

const hasAnyResult = (r: SearchV2Response | null): boolean =>
  Boolean(r?.web?.length || r?.news?.length || r?.images?.length);

export async function search({
  query,
  logger,
  requestId,
  advanced = false,
  num_results = 5,
  tbs = undefined,
  filter = undefined,
  lang = "en",
  country = "us",
  location = undefined,
  safe = undefined,
  proxy = undefined,
  sleep_interval = 0,
  timeout = 5000,
  type = undefined,
  enterprise = undefined,
  includeDomains = undefined,
  excludeDomains = undefined,
  searxngCategory = undefined,
  usOnly = false,
  teamPlanClass = undefined,
}: {
  query: string;
  logger: Logger;
  requestId?: string;
  advanced?: boolean;
  num_results?: number;
  tbs?: string;
  filter?: string;
  lang?: string;
  country?: string;
  location?: string;
  safe?: boolean;
  proxy?: string;
  sleep_interval?: number;
  timeout?: number;
  type?: SearchResultType | SearchResultType[];
  enterprise?: ("default" | "anon" | "zdr")[];
  includeDomains?: string[];
  excludeDomains?: string[];
  searxngCategory?: string;
  usOnly?: boolean;
  /** The team's plan class, when the caller knows it. Omitted, nothing is stated. */
  teamPlanClass?: TeamPlanClass;
}): Promise<SearchV2Response> {
  const enabledProviders = service.searchProviders.enabled();
  const providers = usOnly
    ? enabledProviders.filter(provider => provider.supportsUsOnly === true)
    : enabledProviders;

  if (usOnly && providers.length === 0) {
    throw new UsOnlyUnavailableError(
      "Search is not available for teams restricted to US-only processing on this deployment.",
    );
  }

  const searchQuery: SearchQuery = {
    query,
    logger,
    requestId,
    advanced,
    numResults: num_results,
    tbs,
    filter,
    lang,
    country,
    location,
    safe,
    proxy,
    sleepInterval: sleep_interval,
    timeout,
    type,
    enterprise,
    includeDomains,
    excludeDomains,
    usOnly,
    teamPlanClass,
  };

  // Each provider used to be tried silently, so an empty response could mean
  // "nothing matched", "the provider errored" or "a different provider
  // answered". Every attempt is recorded instead.
  const attempts: SearchProviderAttempt[] = [];
  let searxngCategories: SearchProvenance["searxngCategories"];
  // The provider whose call is in flight, so a throw is attributed to it
  // rather than to the chain as a whole.
  let inFlight: SearchProviderName | undefined;
  const provenance = (): SearchProvenance => {
    const answered = attempts.find(a => a.outcome === "results");
    return {
      ...(answered ? { provider: answered.provider } : {}),
      attempts,
      ...(searxngCategories ? { searxngCategories } : {}),
    };
  };

  // DuckDuckGo is a WEB fallback: its rows would be a wrong-category answer
  // for a news/images request, or for one pinned to a SearXNG category.
  const requested = type ? (Array.isArray(type) ? type : [type]) : ["web"];
  const ddgSkipReason = searxngCategory
    ? `cannot serve the requested SearXNG category "${searxngCategory}"`
    : requested.includes("web")
      ? undefined
      : "request has no web source";

  try {
    for (const provider of service.searchProviders.all()) {
      if (!providers.includes(provider)) {
        attempts.push({
          provider: provider.name,
          outcome: "skipped",
          detail: provider.enabled()
            ? "does not support US-only processing"
            : provider.name === "searxng"
              ? "SEARXNG_ENDPOINT is not set"
              : "not enabled on this deployment",
        });
      }
    }

    for (const provider of providers) {
      if (provider.name === "duckduckgo" && ddgSkipReason) {
        logger.info(`DuckDuckGo fallback skipped: ${ddgSkipReason}`);
        attempts.push({
          provider: provider.name,
          outcome: "skipped",
          detail: ddgSkipReason,
        });
        continue;
      }

      let attempt: SearchProviderAttempt | undefined;
      const tried: typeof provider =
        provider.name === "searxng"
          ? {
              ...provider,
              async search(q) {
                q.logger?.info("Using searxng search");
                const { response, detail } = await searxngSearchDetailed(
                  q,
                  searxngCategory,
                );
                searxngCategories = detail.categories;
                attempt = {
                  provider: provider.name,
                  outcome: response
                    ? "results"
                    : detail.outcome === "results"
                      ? "empty"
                      : detail.outcome,
                  ...(detail.detail ? { detail: detail.detail } : {}),
                  ...(detail.unresponsiveEngines.length
                    ? { unresponsiveEngines: detail.unresponsiveEngines }
                    : {}),
                  ...(detail.unknownEngines.length
                    ? { unknownEngines: detail.unknownEngines }
                    : {}),
                  ...(detail.unknownCategories.length
                    ? { unknownCategories: detail.unknownCategories }
                    : {}),
                  ...(Object.keys(detail.engineData).length
                    ? { engineData: detail.engineData }
                    : {}),
                };
                return response;
              },
            }
          : provider;

      inFlight = provider.name;
      const result = await searchWithProvider(tried, searchQuery);
      inFlight = undefined;
      attempts.push(
        attempt ?? {
          provider: provider.name,
          outcome: hasAnyResult(result) ? "results" : "empty",
        },
      );
      if (result != null) {
        return { ...result, provenance: provenance() };
      }
    }

    // Every provider's outcome is in the provenance, so an empty response is
    // no longer indistinguishable from a failure.
    return { provenance: provenance() };
  } catch (error) {
    logger.error(`Error in search function`, { error });
    if (inFlight) {
      attempts.push({
        provider: inFlight,
        outcome: "error",
        detail: (error as Error)?.message ?? String(error),
      });
    }
    return { provenance: provenance() };
  }
}
