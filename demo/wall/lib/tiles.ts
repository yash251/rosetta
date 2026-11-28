import type { FlagValues } from "./flags";

/** What a client sends each time it has read the flags. Any language can produce it. */
export interface Report {
  /** Stable per client process, e.g. `node`. One tile per id. */
  id: string;
  /** Shown as the tile's title, e.g. `Node.js`. */
  language: string;
  /** The OpenFeature SDK package the client uses. */
  sdk: string;
  /** The OFREP provider package the client uses. */
  provider: string;
  flags: FlagValues;
}

export interface Tile extends Report {
  /** When the wall last heard from this client, in epoch milliseconds. */
  lastSeenAt: number;
}

export class InvalidReportError extends Error {}

const MAX_TILES = 50;
const MAX_FLAGS = 20;
const MAX_LABEL_LENGTH = 100;
const MAX_FLAGS_BYTES = 8 * 1024;

const label = (report: Record<string, unknown>, field: keyof Report): string => {
  const value = report[field];
  if (typeof value !== "string" || !value.trim() || value.length > MAX_LABEL_LENGTH) {
    throw new InvalidReportError(`'${field}' must be a non-empty string of at most ${MAX_LABEL_LENGTH} characters`);
  }
  return value.trim();
};

/** Checks an untrusted request body and returns it as a report. */
export function parseReport(body: unknown): Report {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new InvalidReportError("A report must be a JSON object");
  }
  const report = body as Record<string, unknown>;
  const flags = report["flags"];
  if (!flags || typeof flags !== "object" || Array.isArray(flags)) {
    throw new InvalidReportError("'flags' must be an object of flag values");
  }
  if (Object.keys(flags).length > MAX_FLAGS || new TextEncoder().encode(JSON.stringify(flags)).length > MAX_FLAGS_BYTES) {
    throw new InvalidReportError(`'flags' must hold at most ${MAX_FLAGS} flags and ${MAX_FLAGS_BYTES} bytes`);
  }
  return {
    id: label(report, "id"),
    language: label(report, "language"),
    sdk: label(report, "sdk"),
    provider: label(report, "provider"),
    flags: flags as FlagValues,
  };
}

/** The wall's memory: the latest report from each client. */
export class TileStore {
  private readonly tiles = new Map<string, Tile>();

  record(report: Report, now: number): void {
    if (!this.tiles.has(report.id) && this.tiles.size >= MAX_TILES && !this.evictQuietest(now)) {
      throw new InvalidReportError(`The wall holds at most ${MAX_TILES} live tiles`);
    }
    this.tiles.set(report.id, { ...report, lastSeenAt: now });
  }

  /** Makes room by dropping the stale tile that has been quiet longest. False when every tile is live. */
  private evictQuietest(now: number): boolean {
    const quietest = this.list()
      .filter((tile) => isStale(tile, now))
      .sort((a, b) => a.lastSeenAt - b.lastSeenAt)[0];
    if (!quietest) return false;
    this.tiles.delete(quietest.id);
    return true;
  }

  /** Every tile, in the order clients first appeared, so tiles do not jump around. */
  list(): Tile[] {
    return [...this.tiles.values()];
  }
}

/** A client that has gone quiet for this long is shown as stale. */
export const STALE_AFTER_MS = 6000;

export const isStale = (tile: Pick<Tile, "lastSeenAt">, now: number): boolean => now - tile.lastSeenAt > STALE_AFTER_MS;
