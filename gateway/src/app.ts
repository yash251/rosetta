import { createHash } from "node:crypto";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import type { Config } from "./config.ts";
import { EventSink } from "./events.ts";
import { FlagsmithClient, UpstreamError } from "./flagsmith.ts";
import {
  ENABLED_SUFFIX,
  InvalidContextError,
  contextToIdentity,
  mapEnabledSwitch,
  mapFlag,
  IDENTIFIER_MAX_LENGTH,
  type FlagsmithFlag,
  type FlagsmithIdentity,
  type OfrepSuccess,
} from "./mapping.ts";

import { VERSION } from "./version.ts";

/** Flagsmith refuses an event whose serialised value is larger than this. */
const MAX_EVENT_VALUE_BYTES = 128 * 1024;

export interface AppDependencies {
  config: Config;
  flagsmith: FlagsmithClient;
  events: EventSink;
}

/** A request the gateway refuses, carrying the OFREP error body to answer with. */
type RequestErrorCode = "PARSE_ERROR" | "INVALID_CONTEXT" | "TARGETING_KEY_MISSING";

class RequestError extends Error {
  readonly status: 400 | 401;
  readonly errorCode: RequestErrorCode | undefined;

  constructor(status: 400 | 401, message: string, errorCode?: RequestErrorCode) {
    super(message);
    this.status = status;
    this.errorCode = errorCode;
  }
}

/**
 * OFREP clients send the Flagsmith environment key as their API key, in either
 * of the two places the spec allows. The gateway holds no keys of its own, so
 * one instance serves every environment of a Flagsmith installation.
 */
function environmentKey(c: Context): string {
  const apiKey = c.req.header("X-API-Key")?.trim();
  if (apiKey) return apiKey;
  const bearer = c.req.header("Authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  if (bearer) return bearer;
  throw new RequestError(401, "Send the Flagsmith environment key as 'X-API-Key' or 'Authorization: Bearer'");
}

async function readContext(c: Context): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new RequestError(400, "Request body is not valid JSON", "PARSE_ERROR");
  }
  const context = (body as { context?: unknown } | null)?.context;
  if (!context || typeof context !== "object" || Array.isArray(context)) {
    throw new RequestError(400, "Request body must contain a 'context' object", "INVALID_CONTEXT");
  }
  return context as Record<string, unknown>;
}

/** One authenticated evaluation: who asked, for which identity, and what Flagsmith answered. */
interface Evaluation {
  environmentKey: string;
  identity: FlagsmithIdentity | null;
  flags: FlagsmithFlag[];
}

/** An OFREP evaluation together with the Flagsmith flag it was made from. */
interface Resolved {
  flag: FlagsmithFlag;
  evaluation: OfrepSuccess;
}

const flagNotFound = (c: Context, flagKey: string) =>
  c.json({ key: flagKey, errorCode: "FLAG_NOT_FOUND", errorDetails: `Flag '${flagKey}' was not found` }, 404);

/** Quoted or weak ETags compare equal to the bare value the spec's examples use. */
const normaliseEtag = (etag: string): string => etag.trim().replace(/^W\//, "").replace(/^"|"$/g, "");

export function createApp({ config, flagsmith, events }: AppDependencies): Hono {
  const app = new Hono();

  app.use(
    "*",
    cors({
      origin: config.corsOrigin,
      allowHeaders: ["Content-Type", "Authorization", "X-API-Key", "If-None-Match"],
      exposeHeaders: ["ETag", "Retry-After"],
      allowMethods: ["GET", "POST", "OPTIONS"],
    }),
  );

  const evaluate = async (c: Context): Promise<Evaluation> => {
    const key = environmentKey(c);
    const identity = contextToIdentity(await readContext(c));
    const flags = identity ? await flagsmith.getIdentityFlags(key, identity) : await flagsmith.getEnvironmentFlags(key);
    return { environmentKey: key, identity, flags };
  };

  /** Resolves one flag key, including the virtual `<flag>.enabled` switch. */
  const resolve = (flags: FlagsmithFlag[], flagKey: string): Resolved | undefined => {
    const exact = flags.find((flag) => flag.feature.name === flagKey);
    if (exact) return { flag: exact, evaluation: mapFlag(exact) };
    if (flagKey.endsWith(ENABLED_SUFFIX)) {
      const base = flags.find((flag) => flag.feature.name === flagKey.slice(0, -ENABLED_SUFFIX.length));
      if (base) return { flag: base, evaluation: mapEnabledSwitch(base) };
    }
    return undefined;
  };

  // --- OFREP core -----------------------------------------------------------

  app.post("/ofrep/v1/evaluate/flags/:key", async (c) => {
    const flagKey = c.req.param("key");
    const { environmentKey: envKey, identity, flags } = await evaluate(c);

    const resolved = resolve(flags, flagKey);
    if (!resolved) return flagNotFound(c, flagKey);

    // A single-flag evaluation is the application reading the flag, which is
    // exactly when an experiment exposure happens.
    const { flag, evaluation } = resolved;
    if (config.autoExposures && identity && flag.variant) {
      events.trackExposure({
        environmentKey: envKey,
        featureName: flag.feature.name,
        identifier: identity.identifier,
        variant: flag.variant,
      });
    }
    return c.json(evaluation, 200);
  });

  app.post("/ofrep/v1/evaluate/flags", async (c) => {
    const { flags } = await evaluate(c);

    // Bulk evaluation fetches every flag up front, whether or not the user ever
    // sees it, so it records no exposures: see POST /rosetta/v1/exposures.
    const body = JSON.stringify({ flags: flags.map(mapFlag), metadata: { gateway: `rosetta/${VERSION}` } });
    const etag = createHash("sha256").update(body).digest("hex").slice(0, 32);
    const ifNoneMatch = c.req.header("If-None-Match");
    if (ifNoneMatch && ifNoneMatch.split(",").some((candidate) => normaliseEtag(candidate) === etag)) {
      return c.body(null, 304, { ETag: `"${etag}"` });
    }
    return c.body(body, 200, { "Content-Type": "application/json", ETag: `"${etag}"` });
  });

  // --- Experiment bridge ----------------------------------------------------

  /**
   * Records that an identity was shown a flag. For clients that evaluate in
   * bulk (browsers, mobile) and so must say when a flag is actually displayed.
   */
  app.post("/rosetta/v1/exposures", async (c) => {
    const { environmentKey: envKey, identity, flags } = await evaluate(c);
    const { flagKey } = (await c.req.json()) as { flagKey?: unknown };
    if (typeof flagKey !== "string" || !flagKey) {
      throw new RequestError(400, "Request body must contain a 'flagKey' string", "PARSE_ERROR");
    }
    if (!identity) throw new RequestError(400, "An exposure needs a 'targetingKey'", "TARGETING_KEY_MISSING");

    const flag = resolve(flags, flagKey)?.flag;
    if (!flag) return flagNotFound(c, flagKey);

    const recorded = flag.variant
      ? events.trackExposure({
          environmentKey: envKey,
          featureName: flag.feature.name,
          identifier: identity.identifier,
          variant: flag.variant,
        })
      : false;
    return c.json({ recorded, variant: flag.variant ?? null }, 202);
  });

  /** Records a conversion event, the other half of an experiment. Mirrors OpenFeature's `track()`. */
  app.post("/rosetta/v1/track", async (c) => {
    const envKey = environmentKey(c);
    const body = (await c.req.json().catch(() => null)) as {
      event?: unknown;
      context?: { targetingKey?: unknown };
      value?: unknown;
      metadata?: unknown;
    } | null;
    if (!body || typeof body.event !== "string" || !body.event.trim()) {
      throw new RequestError(400, "Request body must contain an 'event' name", "PARSE_ERROR");
    }
    if (body.event.startsWith("$")) {
      throw new RequestError(400, "Event names starting with '$' are reserved", "PARSE_ERROR");
    }
    const targetingKey = body.context?.targetingKey;
    if (typeof targetingKey !== "string" || !targetingKey) {
      throw new RequestError(400, "A conversion needs 'context.targetingKey' to be joined to an exposure", "TARGETING_KEY_MISSING");
    }
    // One event Flagsmith refuses for its size would take its whole batch down with it.
    if (targetingKey.length > IDENTIFIER_MAX_LENGTH) {
      throw new RequestError(400, `'context.targetingKey' must be at most ${IDENTIFIER_MAX_LENGTH} characters`, "INVALID_CONTEXT");
    }
    if (Buffer.byteLength(JSON.stringify({ value: body.value, metadata: body.metadata })) > MAX_EVENT_VALUE_BYTES) {
      throw new RequestError(400, "'value' and 'metadata' together must be under 128 KiB", "PARSE_ERROR");
    }
    events.track(envKey, {
      event: body.event,
      identifier: targetingKey,
      timestamp: Date.now(),
      ...(body.value !== undefined ? { value: body.value } : {}),
      ...(body.metadata !== undefined ? { metadata: body.metadata } : {}),
    });
    return c.json({ accepted: true }, 202);
  });

  /**
   * Delivers buffered events now, for every environment. Scripts call this
   * before they read experiment results; `pending` above zero means Flagsmith
   * did not take everything.
   */
  app.post("/rosetta/v1/flush", async (c) => {
    environmentKey(c);
    await events.flush({ force: true });
    return c.json({ ...events.stats, pending: events.pending }, 200);
  });

  // --- Operations -----------------------------------------------------------

  app.get("/health", (c) => c.json({ status: "ok", version: VERSION, events: { ...events.stats, pending: events.pending } }));

  app.get("/", (c) =>
    c.json({
      name: "Rosetta: OFREP gateway for Flagsmith",
      version: VERSION,
      ofrep: ["POST /ofrep/v1/evaluate/flags/{key}", "POST /ofrep/v1/evaluate/flags"],
      experiments: ["POST /rosetta/v1/exposures", "POST /rosetta/v1/track", "POST /rosetta/v1/flush"],
    }),
  );

  // The spec defines no body for 401 and 429; `errorDetails` is sent anyway so
  // that someone debugging with curl sees why. Providers ignore it.
  app.onError((error, c) => {
    const flagKey = c.req.param("key");
    const invalid = (errorCode: RequestErrorCode | undefined, errorDetails: string) =>
      c.json({ ...(flagKey ? { key: flagKey } : {}), errorCode, errorDetails }, 400);

    if (error instanceof InvalidContextError) return invalid("INVALID_CONTEXT", error.message);
    if (error instanceof RequestError) {
      if (error.status === 401) return c.json({ errorDetails: error.message }, 401);
      return invalid(error.errorCode, error.message);
    }
    if (error instanceof UpstreamError) {
      if (error.status === 400) return invalid("INVALID_CONTEXT", error.message);
      if (error.status === 429) {
        return c.json({ errorDetails: error.message }, 429, error.retryAfter ? { "Retry-After": error.retryAfter } : {});
      }
      return c.json({ errorDetails: error.message }, error.status);
    }
    console.error(error);
    return c.json({ errorDetails: "An internal server error occurred while processing the request" }, 500);
  });

  return app;
}
