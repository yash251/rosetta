import { describe, expect, it } from "vitest";
import { expectSchema, fakeUpstream, flag, flagsmithWith, gateway, json } from "./helpers.ts";

const FLAGS = [
  flag("dark_mode"),
  flag("max_items", { feature_state_value: 25 }),
  flag("banner", { enabled: false, feature_state_value: '{"text":"Sale"}' }),
  flag("checkout_button", { feature_state_value: "green", reason: "SPLIT; weight=50.0", variant: "treatment" }),
];

describe("POST /ofrep/v1/evaluate/flags/{key}", () => {
  it("evaluates a flag for an identity and answers with a spec-valid body", async () => {
    const upstream = flagsmithWith(FLAGS);
    const response = await gateway(upstream).post("/ofrep/v1/evaluate/flags/checkout_button", {
      context: { targetingKey: "user-1", plan: "pro" },
    });

    expect(response.status).toBe(200);
    const body = await response.json();
    expectSchema("serverEvaluationSuccess", body);
    expect(body).toMatchObject({ key: "checkout_button", value: "green", reason: "SPLIT", variant: "treatment" });

    expect(upstream.calls[0]).toMatchObject({
      url: "http://flagsmith.test/api/v1/identities/",
      method: "POST",
      body: { identifier: "user-1", traits: [{ trait_key: "plan", trait_value: "pro" }] },
    });
    expect(upstream.calls[0]!.headers["x-environment-key"]).toBe("env-key");
  });

  it("uses the environment defaults when the context has no targeting key", async () => {
    const upstream = flagsmithWith(FLAGS);
    const response = await gateway(upstream).post("/ofrep/v1/evaluate/flags/max_items", { context: {} });

    const body = await response.json();
    expectSchema("serverEvaluationSuccess", body);
    expect(body).toMatchObject({ key: "max_items", value: 25, reason: "STATIC" });
    expect(upstream.calls[0]).toMatchObject({ url: "http://flagsmith.test/api/v1/flags/", method: "GET" });
  });

  it("accepts the environment key as a bearer token", async () => {
    const upstream = flagsmithWith(FLAGS);
    await gateway(upstream).post("/ofrep/v1/evaluate/flags/dark_mode", { context: {} }, { Authorization: "Bearer other-key" });
    expect(upstream.calls[0]!.headers["x-environment-key"]).toBe("other-key");
  });

  it("evaluates identities transiently when configured to", async () => {
    const upstream = flagsmithWith(FLAGS);
    await gateway(upstream, { transientIdentities: true }).post("/ofrep/v1/evaluate/flags/dark_mode", { context: { targetingKey: "u" } });
    expect(upstream.calls[0]!.body.transient).toBe(true);
  });

  it("answers a disabled flag with a value as a code default", async () => {
    const response = await gateway(flagsmithWith(FLAGS)).post("/ofrep/v1/evaluate/flags/banner", { context: {} });
    const body = await response.json();
    expectSchema("serverEvaluationSuccess", body);
    expect(body).not.toHaveProperty("value");
    expect(body.reason).toBe("DISABLED");
  });

  it("serves '<flag>.enabled' as the boolean switch of a flag with a value", async () => {
    const response = await gateway(flagsmithWith(FLAGS)).post("/ofrep/v1/evaluate/flags/banner.enabled", { context: {} });
    const body = await response.json();
    expectSchema("serverEvaluationSuccess", body);
    expect(body).toMatchObject({ key: "banner.enabled", value: false });
  });

  it("answers 404 FLAG_NOT_FOUND for an unknown flag", async () => {
    const response = await gateway(flagsmithWith(FLAGS)).post("/ofrep/v1/evaluate/flags/nope", { context: {} });
    expect(response.status).toBe(404);
    const body = await response.json();
    expectSchema("flagNotFound", body);
    expect(body).toMatchObject({ key: "nope", errorCode: "FLAG_NOT_FOUND" });
  });

  it("answers 400 for a malformed body or context", async () => {
    const { post } = gateway(flagsmithWith(FLAGS));
    for (const [body, errorCode] of [
      ["{not json", "PARSE_ERROR"],
      [{}, "INVALID_CONTEXT"],
      [{ context: [] }, "INVALID_CONTEXT"],
      [{ context: { targetingKey: 7 } }, "INVALID_CONTEXT"],
    ] as const) {
      const response = await post("/ofrep/v1/evaluate/flags/dark_mode", body);
      expect(response.status).toBe(400);
      const failure = await response.json();
      expectSchema("evaluationFailure", failure);
      expect(failure).toMatchObject({ key: "dark_mode", errorCode });
    }
  });

  it("answers 401 without a key, and when Flagsmith rejects the key", async () => {
    const noKey = await gateway(flagsmithWith(FLAGS)).post("/ofrep/v1/evaluate/flags/dark_mode", { context: {} }, {});
    expect(noKey.status).toBe(401);

    const rejecting = fakeUpstream(() => json({ detail: "Invalid or missing Environment Key" }, 403));
    const badKey = await gateway(rejecting).post("/ofrep/v1/evaluate/flags/dark_mode", { context: {} });
    expect(badKey.status).toBe(401);
  });

  it("answers 400 INVALID_CONTEXT when Flagsmith itself refuses the context", async () => {
    const refusing = fakeUpstream(() => json({ traits: ["Invalid trait"] }, 400));
    const response = await gateway(refusing).post("/ofrep/v1/evaluate/flags/dark_mode", { context: { targetingKey: "u" } });
    expect(response.status).toBe(400);
    const body = await response.json();
    expectSchema("evaluationFailure", body);
    expect(body).toMatchObject({ key: "dark_mode", errorCode: "INVALID_CONTEXT" });
  });

  it("passes Flagsmith's rate limit on with Retry-After", async () => {
    const limited = fakeUpstream(() => json({ detail: "throttled" }, 429, { "Retry-After": "7" }));
    const response = await gateway(limited).post("/ofrep/v1/evaluate/flags/dark_mode", { context: {} });
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("7");

    const silent = fakeUpstream(() => json({ detail: "throttled" }, 429));
    const withoutHint = await gateway(silent).post("/ofrep/v1/evaluate/flags/dark_mode", { context: {} });
    expect(withoutHint.headers.has("Retry-After")).toBe(false);
  });

  it("tries again when the connection to Flagsmith drops, which a reused idle connection can do", async () => {
    let attempts = 0;
    const flaky = fakeUpstream(() => {
      if (++attempts === 1) throw new TypeError("fetch failed", { cause: { code: "UND_ERR_SOCKET" } });
      return json([flag("dark_mode")]);
    });
    const response = await gateway(flaky).post("/ofrep/v1/evaluate/flags/dark_mode", { context: {} });
    expect(response.status).toBe(200);
    expect(flaky.calls).toHaveLength(2);
  });

  it("does not try again after a timeout, so a slow Flagsmith is not asked twice", async () => {
    const slow = fakeUpstream(() => {
      throw new DOMException("The operation timed out", "TimeoutError");
    });
    const response = await gateway(slow).post("/ofrep/v1/evaluate/flags/dark_mode", { context: {} });
    expect(response.status).toBe(500);
    expect(slow.calls).toHaveLength(1);
  });

  it("answers 500 with details when Flagsmith fails or is unreachable", async () => {
    const failing = fakeUpstream(() => json({}, 502));
    const failed = await gateway(failing).post("/ofrep/v1/evaluate/flags/dark_mode", { context: {} });
    expect(failed.status).toBe(500);
    expectSchema("generalErrorResponse", await failed.json());

    const down = fakeUpstream(() => {
      throw new Error("connect ECONNREFUSED");
    });
    const unreachable = await gateway(down).post("/ofrep/v1/evaluate/flags/dark_mode", { context: {} });
    expect(unreachable.status).toBe(500);
    const body = await unreachable.json();
    expectSchema("generalErrorResponse", body);
    expect(body.errorDetails).toMatch(/Could not reach Flagsmith/);
  });
});

describe("POST /ofrep/v1/evaluate/flags", () => {
  it("evaluates every flag and answers with a spec-valid body and an ETag", async () => {
    const response = await gateway(flagsmithWith(FLAGS)).post("/ofrep/v1/evaluate/flags", { context: { targetingKey: "user-1" } });

    expect(response.status).toBe(200);
    expect(response.headers.get("ETag")).toMatch(/^"[0-9a-f]{32}"$/);
    const body = await response.json();
    expectSchema("bulkEvaluationSuccess", body);
    expect(body.flags.map((evaluated: { key: string }) => evaluated.key)).toEqual(["dark_mode", "max_items", "banner", "checkout_button"]);
  });

  it("answers 304 with no body while the flags are unchanged", async () => {
    const { post } = gateway(flagsmithWith(FLAGS));
    const etag = (await post("/ofrep/v1/evaluate/flags", { context: {} })).headers.get("ETag")!;

    for (const sent of [etag, etag.replaceAll('"', ""), `W/${etag}`, `"stale", ${etag}`]) {
      const response = await post("/ofrep/v1/evaluate/flags", { context: {} }, { "X-API-Key": "env-key", "If-None-Match": sent });
      expect(response.status).toBe(304);
      expect(await response.text()).toBe("");
    }
  });

  it("answers 200 with a new ETag once a flag changes", async () => {
    const flags = [flag("dark_mode", { enabled: true })];
    const { post } = gateway(flagsmithWith(flags));
    const etag = (await post("/ofrep/v1/evaluate/flags", { context: {} })).headers.get("ETag")!;

    flags[0]!.enabled = false;
    const response = await post("/ofrep/v1/evaluate/flags", { context: {} }, { "X-API-Key": "env-key", "If-None-Match": etag });
    expect(response.status).toBe(200);
    expect(response.headers.get("ETag")).not.toBe(etag);
  });

  it("answers 400 with a spec-valid bulk failure for an invalid context", async () => {
    const response = await gateway(flagsmithWith(FLAGS)).post("/ofrep/v1/evaluate/flags", { context: { targetingKey: 7 } });
    expect(response.status).toBe(400);
    const body = await response.json();
    expectSchema("bulkEvaluationFailure", body);
    expect(body.errorCode).toBe("INVALID_CONTEXT");
  });

  it("lets a browser call it from another origin", async () => {
    const response = await gateway(flagsmithWith(FLAGS)).app.request("/ofrep/v1/evaluate/flags", {
      method: "OPTIONS",
      headers: { Origin: "http://app.example", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "x-api-key" },
    });
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response.headers.get("Access-Control-Allow-Headers")).toMatch(/X-API-Key/i);
  });
});
