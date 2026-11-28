import type { SearchResultType } from "../../lib/entities";

// The registered search provider names (searxng, duckduckgo, or an
// extension's own), so any provider can appear in an attempt.
export type SearchProviderName = string;

export type SearchProviderOutcome =
  /** The provider answered with at least one result. */
  | "results"
  /** The provider answered, with nothing for this query. */
  | "empty"
  /** The provider could not be reached, or refused the request. */
  | "error"
  /** The provider was not tried. */
  | "skipped";

/** An upstream engine SearXNG itself reports as having failed the query. */
export interface UnresponsiveEngine {
  engine: string;
  reason?: string;
}

export interface SearchProviderAttempt {
  provider: SearchProviderName;
  outcome: SearchProviderOutcome;
  /** Why a provider was skipped, or how it failed. */
  detail?: string;
  /** Only SearXNG reports these, and only for the attempts it made. */
  unresponsiveEngines?: Array<UnresponsiveEngine>;
  /**
   * Engine pins SearXNG did not recognise and silently ignored, from its
   * `unknown_engines` field. An ignored pin means the query ran against the
   * category's whole engine set instead, which is otherwise invisible.
   */
  unknownEngines?: Array<string>;
  /**
   * Category names SearXNG did not recognise, from its `unknown_categories`
   * field. Worse than an ignored pin: an unknown category selects no engine at
   * all, so the instance runs its DEFAULT search and the rows come from
   * engines the caller never asked for.
   */
  unknownCategories?: Array<string>;
  /**
   * SearXNG's `engine_data`: whatever an engine chose to report about its own
   * response, as `engine -> { key: value }`. The instance's `sii` publishes
   * `dropped_rows` / `site_rows` there, which is how a caller tells "the
   * source has nothing" from "the engine's filter removed everything".
   */
  engineData?: Record<string, Record<string, string>>;
}

type EngineData = NonNullable<SearchProviderAttempt["engineData"]>;

export interface SearchProvenance {
  /** The provider whose results were returned, absent when none had any. */
  provider?: SearchProviderName;
  /** Every provider in chain order, so a silent fallthrough is visible. */
  attempts: Array<SearchProviderAttempt>;
  /** The SearXNG category actually used, per requested source. */
  searxngCategories?: Partial<Record<SearchResultType, string>>;
}

/**
 * SearXNG's `unresponsive_engines` is documented as a list of
 * `[engine, reason]` pairs, but the shape has changed between releases and a
 * fork may add fields, so every element is read defensively rather than cast.
 * Anything unreadable is dropped instead of failing the search.
 */
export function normalizeUnresponsiveEngines(
  raw: unknown,
): Array<UnresponsiveEngine> {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: Array<UnresponsiveEngine> = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      if (entry) {
        out.push({ engine: entry });
      }
      continue;
    }
    if (Array.isArray(entry)) {
      const engine: unknown = entry[0];
      const reason: unknown = entry[1];
      if (typeof engine === "string" && engine) {
        const normalized: UnresponsiveEngine = { engine };
        if (typeof reason === "string" && reason) {
          normalized.reason = reason;
        }
        out.push(normalized);
      }
      continue;
    }
    const objectEntry: unknown = entry;
    if (objectEntry && typeof objectEntry === "object") {
      const engine = [
        "engine" in objectEntry ? objectEntry.engine : undefined,
        "name" in objectEntry ? objectEntry.name : undefined,
      ].find((v): v is string => typeof v === "string" && v.length > 0);
      if (!engine) {
        continue;
      }
      const reason = [
        "reason" in objectEntry ? objectEntry.reason : undefined,
        "error" in objectEntry ? objectEntry.error : undefined,
        "message" in objectEntry ? objectEntry.message : undefined,
      ].find((v): v is string => typeof v === "string" && v.length > 0);
      const normalized: UnresponsiveEngine = { engine };
      if (reason) {
        normalized.reason = reason;
      }
      out.push(normalized);
    }
  }
  return dedupeUnresponsiveEngines(out);
}

/** The same engine can fail on several pages or several categories. */
export function dedupeUnresponsiveEngines(
  engines: Array<UnresponsiveEngine>,
): Array<UnresponsiveEngine> {
  const byKey = new Map<string, UnresponsiveEngine>();
  for (const engine of engines) {
    const key = `${engine.engine}\u0000${engine.reason ?? ""}`;
    if (!byKey.has(key)) {
      byKey.set(key, engine);
    }
  }
  return [...byKey.values()];
}

/**
 * SearXNG's `unknown_engines` is a list of the engine names it did not
 * recognise. Read with the same tolerance as the unresponsive list: this fork
 * of the instance added the field, so an older or different instance simply
 * omits it.
 */
function normalizeStringList(raw: unknown): Array<string> {
  if (!Array.isArray(raw)) {
    return [];
  }
  return [
    ...new Set(
      raw.filter((v): v is string => typeof v === "string" && v.length > 0),
    ),
  ];
}

/** `unknown_engines` and `unknown_categories` have the same shape. */
export const normalizeUnknownEngines = normalizeStringList;
export const normalizeUnknownCategories = normalizeStringList;

/**
 * SearXNG's `engine_data` is `engine -> { key: value }`, with the values
 * serialised as strings. Read defensively: an instance without the fork's
 * `get_json_response` change omits the field entirely, and an engine is free
 * to put anything in its own bucket.
 */
export function normalizeEngineData(raw: unknown): EngineData {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const out: EngineData = {};
  for (const entry of Object.entries(raw)) {
    const engine = entry[0];
    const bucket: unknown = entry[1];
    if (
      !engine ||
      !bucket ||
      typeof bucket !== "object" ||
      Array.isArray(bucket)
    ) {
      continue;
    }
    const kv: Record<string, string> = {};
    for (const bucketEntry of Object.entries(bucket)) {
      const key = bucketEntry[0];
      const value: unknown = bucketEntry[1];
      if (!key) {
        continue;
      }
      if (typeof value === "string") {
        kv[key] = value;
      } else if (typeof value === "number" || typeof value === "boolean") {
        kv[key] = String(value);
      }
    }
    if (Object.keys(kv).length > 0) {
      out[engine] = kv;
    }
  }
  return out;
}
