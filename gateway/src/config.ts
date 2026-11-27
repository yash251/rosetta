export interface Config {
  /** Flagsmith SDK API base, e.g. `http://flagsmith:8000/api/v1`. No trailing slash. */
  flagsmithApiUrl: string;
  /** Where experiment events go. Flagsmith's own API by default; an ingestion server otherwise. */
  flagsmithEventsUrl: string;
  port: number;
  /** `Access-Control-Allow-Origin` value, so browser OFREP providers can call the gateway. */
  corsOrigin: string;
  /** Record a `$flag_exposure` whenever a single-flag evaluation resolves to an experiment variant. */
  autoExposures: boolean;
  /** How often buffered experiment events are delivered to Flagsmith. */
  eventFlushIntervalMs: number;
  /** Evaluate identities without storing them or their traits in Flagsmith. */
  transientIdentities: boolean;
  upstreamTimeoutMs: number;
}

const bool = (value: string | undefined, fallback: boolean): boolean =>
  value === undefined || value === "" ? fallback : ["1", "true", "yes", "on"].includes(value.toLowerCase());

const positiveInt = (name: string, value: string | undefined, fallback: number): number => {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`${name} must be a positive integer`);
  return parsed;
};

const stripSlash = (url: string): string => url.replace(/\/+$/, "");

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const flagsmithApiUrl = stripSlash(env["FLAGSMITH_API_URL"] ?? "http://localhost:8000/api/v1");
  return {
    flagsmithApiUrl,
    flagsmithEventsUrl: stripSlash(env["FLAGSMITH_EVENTS_URL"] ?? `${flagsmithApiUrl}/events`),
    autoExposures: bool(env["ROSETTA_AUTO_EXPOSURES"], true),
    eventFlushIntervalMs: positiveInt("ROSETTA_EVENT_FLUSH_INTERVAL_MS", env["ROSETTA_EVENT_FLUSH_INTERVAL_MS"], 1000),
    port: positiveInt("PORT", env["PORT"], 8080),
    corsOrigin: env["ROSETTA_CORS_ORIGIN"] ?? "*",
    transientIdentities: bool(env["ROSETTA_TRANSIENT_IDENTITIES"], false),
    upstreamTimeoutMs: positiveInt("ROSETTA_UPSTREAM_TIMEOUT_MS", env["ROSETTA_UPSTREAM_TIMEOUT_MS"], 10_000),
  };
}
