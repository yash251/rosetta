import type { Config } from "./config.ts";
import type { FlagsmithFlag, FlagsmithIdentity } from "./mapping.ts";

export type UpstreamStatus = 400 | 401 | 429 | 500;

/** Something went wrong talking to Flagsmith; `status` is what the gateway should answer with. */
export class UpstreamError extends Error {
  readonly status: UpstreamStatus;
  readonly retryAfter: string | undefined;

  constructor(status: UpstreamStatus, message: string, retryAfter?: string) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export type Fetch = typeof fetch;

const MAX_SEND_ATTEMPTS = 2;

export type FlagsmithClientConfig = Pick<Config, "flagsmithApiUrl" | "upstreamTimeoutMs" | "transientIdentities">;

/** Thin client for the two Flagsmith SDK endpoints the gateway evaluates against. */
export class FlagsmithClient {
  private readonly config: FlagsmithClientConfig;
  private readonly fetch: Fetch;

  constructor(config: FlagsmithClientConfig, fetchImpl: Fetch = fetch) {
    this.config = config;
    this.fetch = fetchImpl;
  }

  /** Environment default state: used when the context has no targeting key. */
  async getEnvironmentFlags(environmentKey: string): Promise<FlagsmithFlag[]> {
    return (await this.request(environmentKey, "/flags/", { method: "GET" })) as FlagsmithFlag[];
  }

  /** Flags for one identity, with segments, overrides and percentage splits applied. */
  async getIdentityFlags(environmentKey: string, identity: FlagsmithIdentity): Promise<FlagsmithFlag[]> {
    const body = await this.request(environmentKey, "/identities/", {
      method: "POST",
      body: JSON.stringify({
        identifier: identity.identifier,
        traits: identity.traits,
        ...(this.config.transientIdentities ? { transient: true } : {}),
      }),
    });
    return (body as { flags: FlagsmithFlag[] }).flags;
  }

  /**
   * Sends one request, once more if the connection drops. Flagsmith closes idle
   * keep-alive connections after a couple of seconds, and a request written to
   * one at that moment fails without ever being read. Both evaluation calls are
   * safe to repeat. A timeout is not retried: Flagsmith did get that request.
   */
  private async send(environmentKey: string, path: string, init: RequestInit): Promise<Response> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.fetch(`${this.config.flagsmithApiUrl}${path}`, {
          ...init,
          headers: {
            "X-Environment-Key": environmentKey,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          signal: AbortSignal.timeout(this.config.upstreamTimeoutMs),
        });
      } catch (cause) {
        const error = cause as Error & { cause?: { code?: string } };
        const timedOut = error.name === "TimeoutError" || error.name === "AbortError";
        if (timedOut || attempt === MAX_SEND_ATTEMPTS) {
          const detail = error.cause?.code ? `${error.message} (${error.cause.code})` : error.message;
          throw new UpstreamError(500, `Could not reach Flagsmith: ${detail}`);
        }
      }
    }
  }

  private async request(environmentKey: string, path: string, init: RequestInit): Promise<unknown> {
    const response = await this.send(environmentKey, path, init);

    // Flagsmith answers an unknown environment key with 403; to an OFREP client that is a bad credential.
    if (response.status === 401 || response.status === 403) {
      throw new UpstreamError(401, "Flagsmith rejected the environment key");
    }
    if (response.status === 429) {
      throw new UpstreamError(429, "Flagsmith rate limit exceeded", response.headers.get("Retry-After") ?? undefined);
    }
    // Flagsmith validates identities and traits itself; what it refuses is the caller's context.
    if (response.status === 400) {
      const detail = (await response.text().catch(() => "")).slice(0, 300);
      throw new UpstreamError(400, `Flagsmith refused the evaluation context: ${detail}`);
    }
    if (!response.ok) {
      throw new UpstreamError(500, `Flagsmith answered ${response.status}`);
    }
    try {
      return await response.json();
    } catch {
      throw new UpstreamError(500, "Flagsmith returned a response that is not JSON");
    }
  }
}
