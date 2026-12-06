import type { SearchV2Response, SearchResultType } from "../../lib/entities";
import type { Logger } from "winston";
import {
  SearchModeUnavailableError,
  UsOnlyUnavailableError,
} from "../../scraper/scrapeURL/error";
import { logger as baseLogger } from "../../lib/logger";
import { coreSearchProviderSpecs } from "../../service/search-providers";
import type { TeamPlanClass } from "../../service/search-providers";
import type { RequestContext } from "../../service/request-context";
import { service } from "../../service";
import type { SearchQuery } from "../../service";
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
  ctx = undefined,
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
  type?: SearchResultType | Array<SearchResultType>;
  enterprise?: Array<"default" | "anon" | "zdr">;
  includeDomains?: Array<string>;
  excludeDomains?: Array<string>;
  searxngCategory?: string;
  usOnly?: boolean;
  /** The team's plan class, when the caller knows it. Omitted, nothing is stated. */
  teamPlanClass?: TeamPlanClass;
  /** The context the request runs under, when the caller has one. */
  ctx?: RequestContext;
}): Promise<SearchV2Response> {
  const enabledProviders = service.searchProviders.enabled();
  const usProviders = usOnly
    ? enabledProviders.filter(provider => provider.supportsUsOnly === true)
    : enabledProviders;

  if (usOnly && usProviders.length === 0) {
    throw new UsOnlyUnavailableError(
      "Search is not available for teams restricted to US-only processing on this deployment.",
    );
  }

  const needsZdr = enterprise?.includes("zdr") === true;
  const needsAnon = enterprise?.includes("anon") === true;
  const providers = usProviders.filter(
    provider =>
      (!needsZdr || provider.supportsZdr === true) &&
      (!needsAnon || provider.supportsAnon === true),
  );

  if ((needsZdr || needsAnon) && providers.length === 0) {
    baseLogger.warn(
      "Search refused: no enabled provider supports the requested modes",
      {
        module: "search",
        method: "search",
        requestId,
        modes: [needsZdr && "zdr", needsAnon && "anon"].filter(Boolean),
        usOnly,
        enabledProviders: enabledProviders.map(provider => provider.name),
      },
    );
    throw new SearchModeUnavailableError();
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
    ctx,
  };

  // Each provider used to be tried silently, so an empty response could mean
  // "nothing matched", "the provider errored" or "a different provider
  // answered". Every attempt is recorded instead.
  const attempts: Array<SearchProviderAttempt> = [];
  let searxngCategories: SearchProvenance["searxngCategories"];
  // The provider whose call is in flight, so a throw is attributed to it
  // rather than to the chain as a whole.
  let inFlight: SearchProviderName | undefined;
  const provenance = (): SearchProvenance => {
    const answered = attempts.find(a => a.outcome === "results");
    const result: SearchProvenance = { attempts };
    if (answered) {
      result.provider = answered.provider;
    }
    if (searxngCategories) {
      result.searxngCategories = searxngCategories;
    }
    return result;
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
            ? usOnly
              ? "does not support US-only processing"
              : "does not support the requested processing modes"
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
      const searxngPriority = coreSearchProviderSpecs.find(
        spec => spec.name === "searxng",
      )?.priority;
      const tried: typeof provider =
        provider.name === "searxng" && provider.priority === searxngPriority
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
                };
                if (detail.detail) {
                  attempt.detail = detail.detail;
                }
                if (detail.unresponsiveEngines.length) {
                  attempt.unresponsiveEngines = detail.unresponsiveEngines;
                }
                if (detail.unknownEngines.length) {
                  attempt.unknownEngines = detail.unknownEngines;
                }
                if (detail.unknownCategories.length) {
                  attempt.unknownCategories = detail.unknownCategories;
                }
                if (Object.keys(detail.engineData).length) {
                  attempt.engineData = detail.engineData;
                }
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
      if (result !== null) {
        return { ...result, provenance: provenance() };
      }
    }

    // Every provider's outcome is in the provenance, so an empty response is
    // no longer indistinguishable from a failure.
    return { provenance: provenance() };
  } catch (error: unknown) {
    logger.error(`Error in search function`, { error });
    if (inFlight) {
      attempts.push({
        provider: inFlight,
        outcome: "error",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    return { provenance: provenance() };
  }
}
