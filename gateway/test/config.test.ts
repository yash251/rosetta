import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";

describe("loadConfig", () => {
  it("defaults to a local Flagsmith and strips trailing slashes", () => {
    expect(loadConfig({})).toMatchObject({ flagsmithApiUrl: "http://localhost:8000/api/v1", port: 8080, corsOrigin: "*" });
    expect(loadConfig({ FLAGSMITH_API_URL: "http://flagsmith:8000/api/v1/" }).flagsmithApiUrl).toBe("http://flagsmith:8000/api/v1");
  });

  it("refuses a timeout that would abort every request", () => {
    expect(() => loadConfig({ ROSETTA_UPSTREAM_TIMEOUT_MS: "0" })).toThrow(/positive integer/);
    expect(() => loadConfig({ ROSETTA_UPSTREAM_TIMEOUT_MS: "soon" })).toThrow(/positive integer/);
    expect(loadConfig({ ROSETTA_UPSTREAM_TIMEOUT_MS: " " }).upstreamTimeoutMs).toBe(10_000);
  });
});
