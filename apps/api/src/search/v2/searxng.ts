import axios from "axios";
import { config } from "../../config";
import type { SearchResultType, SearchV2Response } from "../../lib/entities";
import { logger } from "../../lib/logger";
import type { SearchProviderOutcome, UnresponsiveEngine } from "./provenance";
import {
  dedupeUnresponsiveEngines,
  normalizeEngineData,
  normalizeUnknownCategories,
  normalizeUnknownEngines,
  normalizeUnresponsiveEngines,
} from "./provenance";

interface SearchOptions {
  tbs?: string;
  filter?: string;
  lang?: string;
  country?: string;
  location?: string;
  safe?: boolean;
  num_results: number;
  page?: number;
  type?: SearchResultType | Array<SearchResultType>;
  /**
   * A SearXNG category chosen per request (`finance`, `science`, ...). It
   * overrides the category every requested source would otherwise map to, and
   * clears the SEARXNG_ENGINES pin for the same reason categoryOf does.
   */
  searxngCategory?: string;
}

/**
 * What the SearXNG attempt actually did, so the caller can tell an empty
 * instance from an unreachable one. `unresponsiveEngines` is SearXNG's own
 * report of upstream engines that failed this query.
 */
export interface SearxngSearchResult {
  results: SearchV2Response;
  outcome: SearchProviderOutcome;
  detail?: string;
  unresponsiveEngines: Array<UnresponsiveEngine>;
  /** Engine pins the instance did not recognise and ignored. */
  unknownEngines: Array<string>;
  /** Category names the instance did not recognise and ignored. */
  unknownCategories: Array<string>;
  /** Per-engine self-reports from SearXNG's `engine_data`. */
  engineData: Record<string, Record<string, string>>;
  categories: Partial<Record<SearchResultType, string>>;
}

interface SearxngApiResult {
  url: string;
  title: string;
  content: string;
  publishedDate?: string;
  img_src?: string;
}

interface SearxngApiResponse {
  results?: Array<SearxngApiResult>;
  unresponsive_engines?: unknown;
  unknown_engines?: unknown;
  unknown_categories?: unknown;
  engine_data?: unknown;
}

interface SearxngParams {
  q: string;
  language: string | undefined;
  engines: string;
  categories: string;
  pageno: number;
  format: string;
  time_range?: string;
  safesearch?: number;
}

// SEARXNG_ENGINES/SEARXNG_CATEGORIES pin the web search only: an engine pin like
// "yahoo,mwmbl" would leave the news and images categories with no engine to run.
const categoryOf = (
  type: SearchResultType,
  override?: string,
): string | undefined =>
  override ||
  (type === "news"
    ? config.SEARXNG_NEWS_CATEGORIES || "news"
    : type === "images"
      ? "images"
      : undefined);

/**
 * The names from a request's `searxngCategory` that the instance reported as
 * unknown, and only when EVERY pinned name is one of them.
 *
 * SearXNG runs its default search when the category list ends up empty, so
 * `finance,finance-polnd` still runs the `finance` engines and those rows are
 * the caller's own: refusing them would throw away a real answer over a typo
 * in a second name. Only a pin where nothing survived produces rows from
 * engines nobody asked for. A name that came from `SEARXNG_CATEGORIES` or the
 * news default is an operator misconfiguration, reported in provenance but
 * never a reason to fail a search.
 */
export function ignoredPinnedCategories(
  requested: string | undefined,
  unknown: Array<string>,
): Array<string> {
  if (!requested || unknown.length === 0) {
    return [];
  }
  const reported = new Set(unknown);
  const pinned = [
    ...new Set(
      requested
        .split(",")
        .map(c => c.trim())
        .filter(c => c.length > 0),
    ),
  ];
  if (pinned.length === 0) {
    return [];
  }
  return pinned.every(c => reported.has(c)) ? pinned : [];
}

// SearXNG's time_range has no hour bucket; qdr:h is deliberately dropped rather
// than sent as an unsupported value.
function timeRange(tbs: string | undefined): string | undefined {
  switch (tbs) {
    case "qdr:d":
      return "day";
    case "qdr:w":
      return "week";
    case "qdr:m":
      return "month";
    case "qdr:y":
      return "year";
    default:
      return undefined;
  }
}

export async function searxng_search(
  q: string,
  options: SearchOptions,
): Promise<SearxngSearchResult> {
  const resultsPerPage = 20;
  const requestedResults = Math.max(options.num_results, 0);
  const startPage = options.page ?? 1;

  const url = config.SEARXNG_ENDPOINT;
  if (!url) {
    return {
      results: {},
      outcome: "skipped",
      detail: "SEARXNG_ENDPOINT is not set",
      unresponsiveEngines: [],
      unknownEngines: [],
      unknownCategories: [],
      engineData: {},
      categories: {},
    };
  }
  const cleanedUrl = url.endsWith("/") ? url.slice(0, -1) : url;
  const finalUrl = cleanedUrl + "/search";

  const unresponsiveEngines: Array<UnresponsiveEngine> = [];
  const unknownEngines: Array<string> = [];
  const unknownCategories: Array<string> = [];
  const engineData: Record<string, Record<string, string>> = {};
  const categories: Partial<Record<SearchResultType, string>> = {};

  const fetchPage = async (
    type: SearchResultType,
    page: number,
  ): Promise<Array<SearxngApiResult>> => {
    const category = categoryOf(type, options.searxngCategory);
    const params: SearxngParams = {
      q,
      language: options.lang,
      // gl: options.country, //not possible with SearXNG
      // location: options.location, //not possible with SearXNG
      // num: options.num_results, //not possible with SearXNG
      engines: category ? "" : (config.SEARXNG_ENGINES ?? ""),
      categories: category ?? config.SEARXNG_CATEGORIES ?? "",
      pageno: page,
      format: "json",
    };
    const range = timeRange(options.tbs);
    if (range) {
      params.time_range = range;
    }
    // 2 = strict; omitted otherwise so the instance default applies
    if (options.safe) {
      params.safesearch = 2;
    }
    categories[type] = params.categories;

    const response = await axios.get<SearxngApiResponse>(finalUrl, {
      headers: {
        "Content-Type": "application/json",
      },
      params,
    });

    const data = response.data;

    // Reported per page: an engine that fails only on page 2 still failed.
    unresponsiveEngines.push(
      ...normalizeUnresponsiveEngines(data?.unresponsive_engines),
    );
    unknownEngines.push(...normalizeUnknownEngines(data?.unknown_engines));
    unknownCategories.push(
      ...normalizeUnknownCategories(data?.unknown_categories),
    );
    // Last page wins per engine: a later page's cursor or count supersedes an
    // earlier one, and the keys are the engine's own.
    Object.assign(engineData, normalizeEngineData(data?.engine_data));

    if (data && Array.isArray(data.results)) {
      return data.results;
    }

    return [];
  };

  const empty = (
    outcome: SearchProviderOutcome,
    detail?: string,
  ): SearxngSearchResult => {
    const result: SearxngSearchResult = {
      results: {},
      outcome,
      unresponsiveEngines: dedupeUnresponsiveEngines(unresponsiveEngines),
      unknownEngines: [...new Set(unknownEngines)],
      unknownCategories: [...new Set(unknownCategories)],
      engineData,
      categories,
    };
    if (detail) {
      result.detail = detail;
    }
    return result;
  };

  try {
    if (requestedResults === 0) {
      return empty("skipped", "limit resolved to 0 results");
    }

    const pagesToFetch = Math.max(
      1,
      Math.ceil(requestedResults / resultsPerPage),
    );
    const types = options.type
      ? Array.isArray(options.type)
        ? options.type
        : [options.type]
      : (["web"] as Array<SearchResultType>);
    const response: SearchV2Response = {};

    for (const type of types) {
      let results: Array<SearxngApiResult> = [];
      for (let pageOffset = 0; pageOffset < pagesToFetch; pageOffset += 1) {
        const pageResults = await fetchPage(type, startPage + pageOffset);
        if (pageResults.length === 0) {
          break;
        }
        results = results.concat(pageResults);
        if (results.length >= requestedResults) {
          break;
        }
      }
      const limited = results.slice(0, requestedResults);
      if (limited.length === 0) {
        continue;
      }
      switch (type) {
        case "web":
          response.web = limited.map(a => ({
            url: a.url,
            title: a.title,
            description: a.content,
          }));
          break;
        case "news":
          response.news = limited.map(a => {
            const item: NonNullable<SearchV2Response["news"]>[number] = {
              url: a.url,
              title: a.title,
              snippet: a.content,
            };
            if (a.publishedDate) {
              item.date = a.publishedDate;
            }
            return item;
          });
          break;
        case "images":
          response.images = limited.map(a => ({
            url: a.url,
            title: a.title,
            imageUrl: a.img_src,
          }));
          break;
      }
    }

    // A pin where NO name survived selects no engine, so SearXNG ran its
    // DEFAULT search and these rows belong to engines the caller never asked
    // for. Returning them as the pinned category's results is the same
    // wrong-category answer the DuckDuckGo fallback already refuses to give,
    // so refuse here too rather than pass substituted rows off as the answer.
    const refused = ignoredPinnedCategories(
      options.searxngCategory,
      unknownCategories,
    );
    if (refused.length > 0) {
      return empty(
        "error",
        `SearXNG has no category ${refused.map(c => `"${c}"`).join(", ")}; ` +
          "it ran its default search instead",
      );
    }

    const found = types.some(type => (response[type]?.length ?? 0) > 0);
    return {
      results: response,
      outcome: found ? "results" : "empty",
      unresponsiveEngines: dedupeUnresponsiveEngines(unresponsiveEngines),
      unknownEngines: [...new Set(unknownEngines)],
      unknownCategories: [...new Set(unknownCategories)],
      engineData,
      categories,
    };
  } catch (error: unknown) {
    logger.error(`There was an error searching for content`, { error });
    // An error used to be indistinguishable from an empty instance; it is now
    // reported as its own outcome so the caller can tell them apart.
    return empty(
      "error",
      error instanceof Error ? error.message : String(error),
    );
  }
}
