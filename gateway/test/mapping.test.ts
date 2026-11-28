import { describe, expect, it } from "vitest";
import { InvalidContextError, contextToIdentity, mapEnabledSwitch, mapFlag, mapReason } from "../src/mapping.ts";
import { expectSchema, flag } from "./helpers.ts";

describe("contextToIdentity", () => {
  it("uses targetingKey as the identifier and other properties as traits", () => {
    expect(contextToIdentity({ targetingKey: "user-1", plan: "pro", age: 31, vip: true })).toEqual({
      identifier: "user-1",
      traits: [
        { trait_key: "plan", trait_value: "pro" },
        { trait_key: "age", trait_value: 31 },
        { trait_key: "vip", trait_value: true },
      ],
    });
  });

  it("returns null without a targeting key, so the environment defaults are used", () => {
    expect(contextToIdentity({ plan: "pro" })).toBeNull();
    expect(contextToIdentity({ targetingKey: "" })).toBeNull();
  });

  it("flattens nested objects, encodes arrays, and skips nulls", () => {
    expect(contextToIdentity({ targetingKey: "u", company: { plan: "pro", seats: { used: 3 } }, tags: ["a", "b"], gone: null })?.traits).toEqual([
      { trait_key: "company.plan", trait_value: "pro" },
      { trait_key: "company.seats.used", trait_value: 3 },
      { trait_key: "tags", trait_value: '["a","b"]' },
    ]);
  });

  it("rejects contexts Flagsmith could not store", () => {
    expect(() => contextToIdentity({ targetingKey: 42 })).toThrow(InvalidContextError);
    expect(() => contextToIdentity({ targetingKey: "u", bio: "x".repeat(2001) })).toThrow(/at most 2000/);
    expect(() => contextToIdentity({ targetingKey: "u", ["k".repeat(201)]: 1 })).toThrow(/longer than 200/);
    expect(() => contextToIdentity({ targetingKey: "u", ratio: Infinity })).toThrow(/finite/);
  });
});

describe("mapReason", () => {
  it.each([
    ["STATIC", "STATIC"],
    ["SPLIT; weight=50.0", "SPLIT"],
    ["TARGETING_MATCH; segment=experiment-1-rollout", "TARGETING_MATCH"],
    ["IDENTITY_OVERRIDE", "TARGETING_MATCH"],
    ["SOMETHING_NEW", "UNKNOWN"],
    [null, "UNKNOWN"],
  ])("maps %s to %s", (flagsmithReason, ofrepReason) => {
    expect(mapReason(flagsmithReason)).toBe(ofrepReason);
  });
});

describe("mapFlag", () => {
  it("maps a flag without a value to a boolean", () => {
    expect(mapFlag(flag("dark_mode", { enabled: true })).value).toBe(true);
    expect(mapFlag(flag("dark_mode", { enabled: false })).value).toBe(false);
  });

  it("maps an enabled flag with a value to that value, keeping its type", () => {
    expect(mapFlag(flag("colour", { feature_state_value: "blue" })).value).toBe("blue");
    expect(mapFlag(flag("max_items", { feature_state_value: 25 })).value).toBe(25);
    expect(mapFlag(flag("strict", { feature_state_value: false })).value).toBe(false);
  });

  it("delivers a JSON object string as an object, and leaves other strings alone", () => {
    expect(mapFlag(flag("banner", { feature_state_value: '{"text":"Sale","pct":20}' })).value).toEqual({ text: "Sale", pct: 20 });
    expect(mapFlag(flag("broken", { feature_state_value: "{not json}" })).value).toBe("{not json}");
    expect(mapFlag(flag("list", { feature_state_value: "[1,2]" })).value).toBe("[1,2]");
  });

  it("defers a disabled flag with a value to the code default", () => {
    const result = mapFlag(flag("banner", { enabled: false, feature_state_value: "hello" }));
    expect(result).not.toHaveProperty("value");
    expect(result.reason).toBe("DISABLED");
    expect(result.metadata["enabled"]).toBe(false);
  });

  it("carries the experiment variant and the full Flagsmith reason", () => {
    const result = mapFlag(flag("checkout", { feature_state_value: "green", reason: "SPLIT; weight=50.0", variant: "treatment" }));
    expect(result).toMatchObject({ value: "green", reason: "SPLIT", variant: "treatment" });
    expect(result.metadata["flagsmithReason"]).toBe("SPLIT; weight=50.0");
  });

  it("always names a variant, because some providers refuse an evaluation without one", () => {
    expect(mapFlag(flag("dark_mode", { enabled: true })).variant).toBe("enabled");
    expect(mapFlag(flag("dark_mode", { enabled: false })).variant).toBe("disabled");
    expect(mapFlag(flag("colour", { feature_state_value: "blue" })).variant).toBe("default");
    expect(mapFlag(flag("banner", { enabled: false, feature_state_value: "hello" })).variant).toBe("disabled");
    expect(mapFlag(flag("checkout", { feature_state_value: "blue", variant: "control" })).variant).toBe("control");
    expect(mapEnabledSwitch(flag("colour", { feature_state_value: "blue" })).variant).toBe("enabled");
    expect(mapEnabledSwitch(flag("checkout", { feature_state_value: "blue", variant: "control" })).variant).toBe("control");
  });

  it("always produces a valid OFREP evaluationSuccess", () => {
    for (const candidate of [
      flag("a"),
      flag("b", { enabled: false }),
      flag("c", { feature_state_value: "x", variant: "control" }),
      flag("d", { feature_state_value: 1.5 }),
      flag("e", { feature_state_value: '{"a":{"b":[1]}}' }),
      flag("f", { enabled: false, feature_state_value: "x", reason: null }),
    ]) {
      expectSchema("evaluationSuccess", mapFlag(candidate));
      expectSchema("evaluationSuccess", mapEnabledSwitch(candidate));
    }
  });
});

describe("the OFREP schema check itself", () => {
  it("refuses a value of a type the spec does not allow", () => {
    expect(() => expectSchema("evaluationSuccess", { key: "a", reason: "STATIC", value: [1, 2] })).toThrow(/does not match/);
    expect(() => expectSchema("evaluationSuccess", { key: "a", reason: "STATIC", value: null })).toThrow(/does not match/);
  });
});

describe("mapEnabledSwitch", () => {
  it("exposes the switch of a flag that also has a value", () => {
    expect(mapEnabledSwitch(flag("banner", { enabled: false, feature_state_value: "hello" }))).toMatchObject({
      key: "banner.enabled",
      value: false,
      reason: "STATIC",
    });
  });
});
