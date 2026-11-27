import { describe, expect, it } from "vitest";
import { EventSink } from "../src/events.ts";
import { fakeUpstream, flag, flagsmithWith, gateway, json } from "./helpers.ts";

const FLAGS = [
  flag("dark_mode"),
  flag("checkout_button", { feature_state_value: "green", reason: "SPLIT; weight=50.0", variant: "treatment" }),
];
const eventCalls = (upstream: ReturnType<typeof flagsmithWith>) => upstream.calls.filter((call) => call.url.endsWith("/events/"));

describe("automatic exposures", () => {
  it("records one exposure when an identity evaluates an experiment flag, however often", async () => {
    const upstream = flagsmithWith(FLAGS);
    const { post, events } = gateway(upstream);
    for (let i = 0; i < 3; i++) {
      await post("/ofrep/v1/evaluate/flags/checkout_button", { context: { targetingKey: "user-1" } });
    }
    await events.flush();

    const [call] = eventCalls(upstream);
    expect(eventCalls(upstream)).toHaveLength(1);
    expect(call!.url).toBe("http://flagsmith.test/api/v1/events/");
    expect(call!.headers["x-environment-key"]).toBe("env-key");
    expect(call!.body.events).toEqual([
      { event: "$flag_exposure", feature_name: "checkout_button", identifier: "user-1", value: "treatment", timestamp: expect.any(Number) },
    ]);
    expect(events.stats.duplicateExposures).toBe(2);
  });

  it("records nothing for flags without a variant, anonymous contexts, or bulk evaluation", async () => {
    const upstream = flagsmithWith(FLAGS);
    const { post, events } = gateway(upstream);
    await post("/ofrep/v1/evaluate/flags/dark_mode", { context: { targetingKey: "user-1" } });
    await post("/ofrep/v1/evaluate/flags/checkout_button", { context: {} });
    await post("/ofrep/v1/evaluate/flags", { context: { targetingKey: "user-1" } });
    await events.flush();
    expect(eventCalls(upstream)).toHaveLength(0);
  });

  it("can be switched off", async () => {
    const upstream = flagsmithWith(FLAGS);
    const { post, events } = gateway(upstream, { autoExposures: false });
    await post("/ofrep/v1/evaluate/flags/checkout_button", { context: { targetingKey: "user-1" } });
    await events.flush();
    expect(eventCalls(upstream)).toHaveLength(0);
  });

  it("records the exposure against the feature when its '.enabled' switch is read", async () => {
    const upstream = flagsmithWith(FLAGS);
    const { post, events } = gateway(upstream);
    await post("/ofrep/v1/evaluate/flags/checkout_button.enabled", { context: { targetingKey: "user-1" } });
    await events.flush();
    expect(eventCalls(upstream)[0]!.body.events[0]).toMatchObject({ feature_name: "checkout_button", value: "treatment" });
  });
});

describe("POST /rosetta/v1/exposures", () => {
  it("records an exposure for a client that evaluated in bulk", async () => {
    const upstream = flagsmithWith(FLAGS);
    const { post, events } = gateway(upstream);
    const response = await post("/rosetta/v1/exposures", { flagKey: "checkout_button", context: { targetingKey: "user-9" } });

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ recorded: true, variant: "treatment" });
    await events.flush();
    expect(eventCalls(upstream)[0]!.body.events[0]).toMatchObject({ identifier: "user-9", value: "treatment" });
  });

  it("refuses an exposure without a targeting key, without a flag key, or for an unknown flag", async () => {
    const { post } = gateway(flagsmithWith(FLAGS));
    const anonymous = await post("/rosetta/v1/exposures", { flagKey: "checkout_button", context: {} });
    expect(anonymous.status).toBe(400);
    expect((await anonymous.json()).errorCode).toBe("TARGETING_KEY_MISSING");
    expect((await post("/rosetta/v1/exposures", { context: { targetingKey: "u" } })).status).toBe(400);
    expect((await post("/rosetta/v1/exposures", { flagKey: "nope", context: { targetingKey: "u" } })).status).toBe(404);
  });
});

describe("POST /rosetta/v1/track", () => {
  it("delivers a conversion event for the identity", async () => {
    const upstream = flagsmithWith(FLAGS);
    const { post, events } = gateway(upstream);
    const response = await post("/rosetta/v1/track", { event: "purchase", context: { targetingKey: "user-1" }, value: 99.5 });

    expect(response.status).toBe(202);
    await events.flush();
    expect(eventCalls(upstream)[0]!.body.events).toEqual([
      { event: "purchase", identifier: "user-1", value: 99.5, timestamp: expect.any(Number) },
    ]);
  });

  it("refuses events it could not attribute, reserved names, and events Flagsmith would refuse for size", async () => {
    const { post, events } = gateway(flagsmithWith(FLAGS));
    for (const body of [
      { event: "purchase", context: {} },
      { event: "$flag_exposure", context: { targetingKey: "u" } },
      { context: { targetingKey: "u" } },
      { event: "purchase", context: { targetingKey: "u".repeat(2001) } },
      { event: "purchase", context: { targetingKey: "u" }, value: "x".repeat(130 * 1024) },
    ]) {
      expect((await post("/rosetta/v1/track", body)).status).toBe(400);
    }
    expect(events.pending).toBe(0);
  });
});

describe("delivery reporting", () => {
  it("delivers on demand through the flush endpoint and reports what is left", async () => {
    const upstream = flagsmithWith(FLAGS);
    const { post } = gateway(upstream);
    await post("/rosetta/v1/track", { event: "purchase", context: { targetingKey: "user-1" } });

    const response = await post("/rosetta/v1/flush", {});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ accepted: 1, delivered: 1, dropped: 0, duplicateExposures: 0, pending: 0 });
    expect(eventCalls(upstream)).toHaveLength(1);
    expect((await post("/rosetta/v1/flush", {}, {})).status).toBe(401);
  });

  it("reports the delivery counters on the health endpoint", async () => {
    const { app, post } = gateway(flagsmithWith(FLAGS));
    await post("/ofrep/v1/evaluate/flags/checkout_button", { context: { targetingKey: "user-1" } });
    await post("/ofrep/v1/evaluate/flags/checkout_button", { context: { targetingKey: "user-1" } });

    const health = await (await app.request("/health")).json();
    expect(health.events).toEqual({ accepted: 1, delivered: 0, dropped: 0, duplicateExposures: 1, pending: 1 });
  });

  it("sends events to a separate ingestion service when one is configured", async () => {
    const upstream = flagsmithWith(FLAGS);
    const { post, events } = gateway(upstream, { flagsmithEventsUrl: "http://ingest.test/v1/events" });
    await post("/rosetta/v1/track", { event: "purchase", context: { targetingKey: "user-1" } });
    await events.flush();
    expect(eventCalls(upstream)[0]!.url).toBe("http://ingest.test/v1/events/");
  });
});

describe("EventSink delivery", () => {
  let clock = 0;
  const sink = (fetch: typeof globalThis.fetch, options = {}) =>
    new EventSink(
      { eventsUrl: "http://flagsmith.test/api/v1/events", flushIntervalMs: 1000, now: () => clock, log: () => {}, ...options },
      fetch,
    );
  const event = (name: string) => ({ event: name, identifier: "u", timestamp: 1 });
  const accepting = () => fakeUpstream((call) => json({ accepted: call.body.events.length, rejected: [] }, 202));
  const sent = (upstream: ReturnType<typeof fakeUpstream>) =>
    upstream.calls.map((call) => call.body.events.map((each: { event: string }) => each.event));

  it("keeps events through an outage and delivers them, in order, once Flagsmith is back", async () => {
    let healthy = false;
    const upstream = fakeUpstream((call) => (healthy ? json({ accepted: call.body.events.length, rejected: [] }, 202) : json({}, 503)));
    const events = sink(upstream.fetch);
    events.track("env", event("first"));
    for (let second = 0; second < 600; second++) {
      clock = second * 1000;
      await events.flush();
    }
    expect(events.stats.dropped).toBe(0);

    events.track("env", event("second"));
    healthy = true;
    await events.flush({ force: true });
    expect(sent(upstream).at(-1)).toEqual(["first", "second"]);
    expect(events.stats).toMatchObject({ delivered: 2, dropped: 0 });
    expect(events.pending).toBe(0);
  });

  it("waits longer between attempts while an environment keeps failing", async () => {
    clock = 0;
    const upstream = fakeUpstream(() => json({}, 500));
    const events = sink(upstream.fetch, { maxBackoffMs: 30_000 });
    events.track("env", event("purchase"));
    const attemptsAt: number[] = [];
    for (let second = 0; second <= 120; second++) {
      clock = second * 1000;
      const before = upstream.calls.length;
      await events.flush();
      if (upstream.calls.length > before) attemptsAt.push(second);
    }
    expect(attemptsAt).toEqual([0, 1, 3, 7, 15, 31, 61, 91]);
  });

  it("waits as long as Flagsmith asks when it is rate limited", async () => {
    clock = 0;
    const upstream = fakeUpstream(() => json({}, 429, { "Retry-After": "20" }));
    const events = sink(upstream.fetch);
    events.track("env", event("purchase"));
    await events.flush();
    clock = 19_000;
    await events.flush();
    expect(upstream.calls).toHaveLength(1);
    clock = 20_000;
    await events.flush();
    expect(upstream.calls).toHaveLength(2);
  });

  it("drops the oldest events once the buffer is full, so memory stays bounded", async () => {
    const upstream = fakeUpstream(() => json({}, 503));
    const events = sink(upstream.fetch, { maxBufferedEvents: 3 });
    for (const name of ["a", "b", "c", "d", "e"]) events.track("env", event(name));
    expect(events.pending).toBe(3);
    expect(events.stats.dropped).toBe(2);

    await events.flush({ force: true });
    expect(sent(upstream)[0]).toEqual(["c", "d", "e"]);
  });

  it("drops events Flagsmith refuses, rather than retrying them forever", async () => {
    const upstream = fakeUpstream(() => json({ detail: "This environment does not store events in Flagsmith." }, 404));
    const events = sink(upstream.fetch);
    events.track("env", event("purchase"));
    await events.flush();
    await events.flush();

    expect(upstream.calls).toHaveLength(1);
    expect(events.stats.dropped).toBe(1);
    expect(events.pending).toBe(0);
  });

  it("records an exposure again if the first attempt to record it was dropped", async () => {
    let storesEvents = false;
    const upstream = fakeUpstream((call) =>
      storesEvents ? json({ accepted: call.body.events.length, rejected: [] }, 202) : json({ detail: "no events store" }, 404),
    );
    const events = sink(upstream.fetch);
    const exposure = { environmentKey: "env", featureName: "checkout", identifier: "user-1", variant: "treatment" };
    expect(events.trackExposure(exposure)).toBe(true);
    await events.flush();

    storesEvents = true;
    expect(events.trackExposure(exposure)).toBe(true);
    await events.flush();
    expect(events.stats).toMatchObject({ delivered: 1, dropped: 1, duplicateExposures: 0 });
  });

  it("counts events Flagsmith rejects inside an accepted batch as dropped", async () => {
    const upstream = fakeUpstream(() => json({ accepted: 1, rejected: [{ index: 1, error: "Timestamp is too far in the future." }] }, 202));
    const events = sink(upstream.fetch);
    events.track("env", event("good"));
    events.track("env", event("bad"));
    await events.flush();
    expect(events.stats).toMatchObject({ delivered: 1, dropped: 1 });
  });

  it("delivers events tracked while an earlier flush was still in flight", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const upstream = fakeUpstream(async (call) => {
      if (upstream.calls.length === 1) await gate;
      return json({ accepted: call.body.events.length, rejected: [] }, 202);
    });
    const events = sink(upstream.fetch);
    events.track("env", event("early"));
    const first = events.flush();
    await Promise.resolve();
    events.track("env", event("late"));
    const second = events.flush();
    release();
    await Promise.all([first, second]);

    expect(sent(upstream)).toEqual([["early"], ["late"]]);
    expect(events.pending).toBe(0);
  });

  it("splits large buffers into batches, and keeps environments apart", async () => {
    const upstream = accepting();
    const events = sink(upstream.fetch, { maxBatchSize: 2 });
    for (let i = 0; i < 5; i++) events.track("env-a", event(`a${i}`));
    events.track("env-b", event("b0"));
    await events.flush();

    const sizes = (key: string) => upstream.calls.filter((call) => call.headers["x-environment-key"] === key).map((call) => call.body.events.length);
    expect(sizes("env-a")).toEqual([2, 2, 1]);
    expect(sizes("env-b")).toEqual([1]);
  });
});
