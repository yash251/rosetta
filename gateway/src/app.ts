import { createHash } from "node:crypto";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import type { Config } from "./config.ts";
import { FlagsmithClient, UpstreamError } from "./flagsmith.ts";
import {
  ENABLED_SUFFIX,
  InvalidContextError,
  contextToIdentity,
  mapEnabledSwitch,
  mapFlag,
  type FlagsmithFlag,
  type FlagsmithIdentity,
  type OfrepSuccess,
} from "./mapping.ts";

export const VERSION = "0.1.0";

export interface AppDependencies {
  config: Config;
  flagsmith: FlagsmithClient;
}

/** A request the gateway refuses, carrying the OFREP error body to answer with. */
type RequestErrorCode = "PARSE_ERROR" | "INVALID_CONTEXT";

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

/** Quoted or weak ETags compare equal to the bare value the spec's examples use. */
const normaliseEtag = (etag: string): string => etag.trim().replace(/^W\//, "").replace(/^"|"$/g, "");

export function createApp({ config, flagsmith }: AppDependencies): Hono {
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
  const resolve = (flags: FlagsmithFlag[], flagKey: string): OfrepSuccess | undefined => {
    const exact = flags.find((flag) => flag.feature.name === flagKey);
    if (exact) return mapFlag(exact);
    if (flagKey.endsWith(ENABLED_SUFFIX)) {
      const base = flags.find((flag) => flag.feature.name === flagKey.slice(0, -ENABLED_SUFFIX.length));
      if (base) return mapEnabledSwitch(base);
    }
    return undefined;
  };

  // --- OFREP core -----------------------------------------------------------

  app.post("/ofrep/v1/evaluate/flags/:key", async (c) => {
    const flagKey = c.req.param("key");
    const { flags } = await evaluate(c);

    const result = resolve(flags, flagKey);
    if (!result) {
      return c.json(
        { key: flagKey, errorCode: "FLAG_NOT_FOUND", errorDetails: `Flag '${flagKey}' was not found` },
        404,
      );
    }
    return c.json(result, 200);
  });

  app.post("/ofrep/v1/evaluate/flags", async (c) => {
    const { flags } = await evaluate(c);

    const body = JSON.stringify({ flags: flags.map(mapFlag), metadata: { gateway: `rosetta/${VERSION}` } });
    const etag = createHash("sha256").update(body).digest("hex").slice(0, 32);
    const ifNoneMatch = c.req.header("If-None-Match");
    if (ifNoneMatch && ifNoneMatch.split(",").some((candidate) => normaliseEtag(candidate) === etag)) {
      return c.body(null, 304, { ETag: `"${etag}"` });
    }
    return c.body(body, 200, { "Content-Type": "application/json", ETag: `"${etag}"` });
  });

  // --- Operations -----------------------------------------------------------

  app.get("/health", (c) => c.json({ status: "ok", version: VERSION }));

  app.get("/", (c) =>
    c.json({
      name: "Rosetta: OFREP gateway for Flagsmith",
      version: VERSION,
      ofrep: ["POST /ofrep/v1/evaluate/flags/{key}", "POST /ofrep/v1/evaluate/flags"],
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
