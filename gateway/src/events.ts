import type { Fetch } from "./flagsmith.ts";
import { VERSION } from "./version.ts";

export const EXPOSURE_EVENT = "$flag_exposure";

/** One event in the shape Flagsmith's `/v1/events` endpoint accepts. */
export interface ExperimentEvent {
  event: string;
  timestamp: number;
  identifier?: string;
  feature_name?: string;
  value?: unknown;
  metadata?: unknown;
}

/** "This identity saw this variant of this feature." */
export interface Exposure {
  environmentKey: string;
  featureName: string;
  identifier: string;
  variant: string;
}

export interface EventSinkOptions {
  eventsUrl: string;
  flushIntervalMs: number;
  /** How long one delivery request may take. */
  timeoutMs?: number;
  /** Batches larger than this are split. Flagsmith rejects bodies over 2 MiB. */
  maxBatchSize?: number;
  /** Events held across all environments while Flagsmith is unreachable. Beyond it the oldest are dropped. */
  maxBufferedEvents?: number;
  /** How many distinct exposures to remember for de-duplication. */
  maxRememberedExposures?: number;
  /** Longest wait between delivery attempts to an environment that keeps failing. */
  maxBackoffMs?: number;
  now?: () => number;
  log?: (message: string) => void;
}

interface Backoff {
  failures: number;
  retryAt: number;
}

type Outcome = { kind: "delivered"; rejected: number } | { kind: "retry"; retryAfterMs?: number } | { kind: "drop" };

const exposureKey = ({ environmentKey, featureName, identifier, variant }: Exposure): string =>
  [environmentKey, featureName, identifier, variant].join("\u0000");

/**
 * Buffers experiment events per environment and delivers them to Flagsmith in batches.
 *
 * Seeing a variant a thousand times adds nothing to an experiment, so equal
 * exposures are sent once: without that, a busy server would write one event
 * per flag evaluation.
 *
 * While Flagsmith is failing, events stay buffered, in order, and delivery is
 * retried with a growing delay. Nothing is given up on because of time; only a
 * full buffer drops events, oldest first, so memory stays bounded.
 */
export class EventSink {
  private readonly options: Required<EventSinkOptions>;
  private readonly fetch: Fetch;
  private readonly buffers = new Map<string, ExperimentEvent[]>();
  private readonly backoffs = new Map<string, Backoff>();
  private readonly seenExposures = new Set<string>();
  private buffered = 0;
  private timer: NodeJS.Timeout | undefined;
  /** Flushes run one after another; this is the end of the queue. */
  private lastFlush: Promise<void> = Promise.resolve();
  private flushesQueued = 0;

  /** Counters exposed on `/health` so an operator can see events are flowing. */
  readonly stats = { accepted: 0, delivered: 0, dropped: 0, duplicateExposures: 0 };

  constructor(options: EventSinkOptions, fetchImpl: Fetch = fetch) {
    this.options = {
      timeoutMs: 5000,
      maxBatchSize: 500,
      maxBufferedEvents: 100_000,
      maxRememberedExposures: 200_000,
      maxBackoffMs: 30_000,
      now: Date.now,
      log: (message) => console.error(message),
      ...options,
    };
    this.fetch = fetchImpl;
  }

  /** Events accepted but not yet delivered. */
  get pending(): number {
    return this.buffered;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      // A slow delivery must not pile up a queue of timer flushes behind it.
      if (this.flushesQueued === 0) void this.flush();
    }, this.options.flushIntervalMs);
    this.timer.unref();
  }

  /** Returns false when the exposure was already recorded. */
  trackExposure(exposure: Exposure): boolean {
    const key = exposureKey(exposure);
    if (this.seenExposures.has(key)) {
      this.stats.duplicateExposures++;
      return false;
    }
    if (this.seenExposures.size >= this.options.maxRememberedExposures) {
      // Forgetting only costs a duplicate event, which Flagsmith de-duplicates when it queries.
      this.seenExposures.clear();
    }
    this.seenExposures.add(key);
    this.track(exposure.environmentKey, {
      event: EXPOSURE_EVENT,
      feature_name: exposure.featureName,
      identifier: exposure.identifier,
      value: exposure.variant,
      timestamp: this.options.now(),
    });
    return true;
  }

  track(environmentKey: string, event: ExperimentEvent): void {
    let buffer = this.buffers.get(environmentKey);
    if (!buffer) this.buffers.set(environmentKey, (buffer = []));
    buffer.push(event);
    this.buffered++;
    this.stats.accepted++;
    this.dropOldestBeyondCapacity();
  }

  /**
   * Delivers what is buffered when this flush gets its turn, so it includes
   * events tracked while an earlier flush was still in flight.
   *
   * `force` ignores the retry delay of failing environments: used when someone
   * asks for delivery now, and at shutdown.
   */
  flush({ force = false }: { force?: boolean } = {}): Promise<void> {
    this.flushesQueued++;
    const run = this.lastFlush.then(() => this.deliverAll(force)).finally(() => this.flushesQueued--);
    this.lastFlush = run.catch(() => undefined);
    return run;
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.flush({ force: true });
  }

  private async deliverAll(force: boolean): Promise<void> {
    await Promise.all([...this.buffers.keys()].map((environmentKey) => this.deliver(environmentKey, force)));
  }

  private async deliver(environmentKey: string, force: boolean): Promise<void> {
    const backoff = this.backoffs.get(environmentKey);
    if (!force && backoff && this.options.now() < backoff.retryAt) return;

    // Take the events out while they are in flight; anything tracked meanwhile lands in a fresh buffer.
    const events = this.buffers.get(environmentKey) ?? [];
    this.buffers.delete(environmentKey);

    for (let start = 0; start < events.length; start += this.options.maxBatchSize) {
      const batch = events.slice(start, start + this.options.maxBatchSize);
      const outcome = await this.send(environmentKey, batch);

      if (outcome.kind === "retry") {
        // Put back everything not yet sent, ahead of what arrived meanwhile, so order is kept.
        this.buffers.set(environmentKey, [...events.slice(start), ...(this.buffers.get(environmentKey) ?? [])]);
        this.scheduleRetry(environmentKey, outcome.retryAfterMs);
        this.dropOldestBeyondCapacity();
        return;
      }
      this.backoffs.delete(environmentKey);
      this.buffered -= batch.length;
      if (outcome.kind === "delivered") {
        this.stats.delivered += batch.length - outcome.rejected;
        this.stats.dropped += outcome.rejected;
      } else {
        this.stats.dropped += batch.length;
        this.forgetExposures(environmentKey, batch);
      }
    }
  }

  private scheduleRetry(environmentKey: string, retryAfterMs: number | undefined): void {
    const failures = (this.backoffs.get(environmentKey)?.failures ?? 0) + 1;
    const delay = retryAfterMs ?? Math.min(this.options.flushIntervalMs * 2 ** (failures - 1), this.options.maxBackoffMs);
    this.backoffs.set(environmentKey, { failures, retryAt: this.options.now() + delay });
  }

  /** A dropped exposure was never recorded, so the next evaluation must be able to record it. */
  private forgetExposures(environmentKey: string, events: ExperimentEvent[]): void {
    for (const event of events) {
      if (event.event !== EXPOSURE_EVENT || !event.feature_name || !event.identifier) continue;
      this.seenExposures.delete(
        exposureKey({ environmentKey, featureName: event.feature_name, identifier: event.identifier, variant: String(event.value) }),
      );
    }
  }

  private dropOldestBeyondCapacity(): void {
    let excess = this.buffered - this.options.maxBufferedEvents;
    if (excess <= 0) return;
    this.options.log(`Event buffer is full: dropping the ${excess} oldest event(s)`);
    for (const [environmentKey, buffer] of this.buffers) {
      if (excess <= 0) break;
      const dropped = buffer.splice(0, excess);
      this.forgetExposures(environmentKey, dropped);
      this.buffered -= dropped.length;
      this.stats.dropped += dropped.length;
      excess -= dropped.length;
      if (buffer.length === 0) this.buffers.delete(environmentKey);
    }
  }

  private async send(environmentKey: string, events: ExperimentEvent[]): Promise<Outcome> {
    let response: Response;
    try {
      response = await this.fetch(`${this.options.eventsUrl}/`, {
        method: "POST",
        headers: {
          "X-Environment-Key": environmentKey,
          "Content-Type": "application/json",
          "Flagsmith-SDK-User-Agent": `rosetta-ofrep-gateway/${VERSION}`,
        },
        body: JSON.stringify({ events }),
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
    } catch (cause) {
      this.options.log(`Event delivery failed, will retry: ${(cause as Error).message}`);
      return { kind: "retry" };
    }

    if (response.ok) {
      // Flagsmith validates each event on its own and lists the ones it refused.
      const body = (await response.json().catch(() => null)) as { rejected?: unknown[] } | null;
      const rejected = body?.rejected?.length ?? 0;
      if (rejected) {
        this.options.log(`Flagsmith rejected ${rejected} event(s): ${JSON.stringify(body?.rejected).slice(0, 300)}`);
      }
      return { kind: "delivered", rejected };
    }

    const detail = (await response.text().catch(() => "")).slice(0, 200);
    // 5xx and 429 are worth retrying; anything else will fail the same way again.
    if (response.status >= 500 || response.status === 429) {
      this.options.log(`Event delivery failed with ${response.status}, will retry: ${detail}`);
      const retryAfterSeconds = Number(response.headers.get("Retry-After"));
      return retryAfterSeconds > 0 ? { kind: "retry", retryAfterMs: retryAfterSeconds * 1000 } : { kind: "retry" };
    }
    this.options.log(`Dropping ${events.length} event(s): Flagsmith answered ${response.status}: ${detail}`);
    return { kind: "drop" };
  }
}
