import { describe, expect, it } from "vitest";
import { InvalidReportError, STALE_AFTER_MS, TileStore, isStale, parseReport } from "./tiles";

const report = (overrides: Record<string, unknown> = {}) => ({
  id: "node",
  language: "Node.js",
  sdk: "@openfeature/server-sdk",
  provider: "@openfeature/ofrep-provider",
  flags: { party_mode: false, headline: "Hello" },
  ...overrides,
});

describe("parseReport", () => {
  it("accepts a well-formed report and trims its labels", () => {
    expect(parseReport(report({ language: " Node.js " }))).toEqual(report());
  });

  it("refuses bodies that are not a report", () => {
    for (const body of [null, "node", [], report({ id: "" }), report({ language: 7 }), report({ sdk: "x".repeat(101) }), report({ flags: [] })]) {
      expect(() => parseReport(body)).toThrow(InvalidReportError);
    }
  });

  it("refuses more flags than a tile could show", () => {
    const tooMany = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`flag_${i}`, true]));
    expect(() => parseReport(report({ flags: tooMany }))).toThrow(/at most 20 flags/);
    expect(() => parseReport(report({ flags: { banner: "x".repeat(9000) } }))).toThrow(/bytes/);
    expect(() => parseReport(report({ flags: { banner: "🪨".repeat(2500) } }))).toThrow(/bytes/);
  });
});

describe("TileStore", () => {
  it("keeps the latest report from each client, in order of first appearance", () => {
    const store = new TileStore();
    store.record(parseReport(report({ id: "node" })), 1000);
    store.record(parseReport(report({ id: "python", language: "Python" })), 2000);
    store.record(parseReport(report({ id: "node", flags: { party_mode: true } })), 3000);

    expect(store.list().map((tile) => [tile.id, tile.lastSeenAt])).toEqual([
      ["node", 3000],
      ["python", 2000],
    ]);
    expect(store.list()[0]!.flags).toEqual({ party_mode: true });
  });

  it("stops accepting new clients while full of live ones, but still updates known ones", () => {
    const store = new TileStore();
    for (let i = 0; i < 50; i++) store.record(parseReport(report({ id: `client-${i}` })), 0);
    expect(() => store.record(parseReport(report({ id: "one-too-many" })), 0)).toThrow(/at most 50 live tiles/);
    expect(() => store.record(parseReport(report({ id: "client-3" })), 5)).not.toThrow();
  });

  it("makes room for a new client by dropping the tile that has been quiet longest", () => {
    const store = new TileStore();
    for (let i = 0; i < 50; i++) store.record(parseReport(report({ id: `client-${i}` })), i);
    const later = STALE_AFTER_MS + 10;
    for (let i = 2; i < 50; i++) store.record(parseReport(report({ id: `client-${i}` })), later);

    store.record(parseReport(report({ id: "newcomer" })), later);
    const ids = store.list().map((tile) => tile.id);
    expect(ids).toHaveLength(50);
    expect(ids).not.toContain("client-0");
    expect(ids).toContain("client-1");
    expect(ids).toContain("newcomer");
  });
});

describe("isStale", () => {
  it("marks a tile stale only after its client has been quiet for a while", () => {
    expect(isStale({ lastSeenAt: 0 }, STALE_AFTER_MS)).toBe(false);
    expect(isStale({ lastSeenAt: 0 }, STALE_AFTER_MS + 1)).toBe(true);
  });
});
