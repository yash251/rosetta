import { readFileSync } from "node:fs";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { parse } from "yaml";
import { createApp } from "../src/app.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { EventSink } from "../src/events.ts";
import { FlagsmithClient, type Fetch } from "../src/flagsmith.ts";
import type { FlagsmithFlag } from "../src/mapping.ts";

/** The official OFREP OpenAPI document, vendored unmodified from open-feature/protocol. */
const spec = parse(readFileSync(new URL("./ofrep-openapi.yaml", import.meta.url), "utf8"));

// The spec lists the value types under `oneOf`, which no response can satisfy:
// `codeDefaultFlag` has no constraints so it matches every body, and every
// integer also matches `floatFlag`. Validate what the prose of the spec
// describes instead: a value of one of the five types, or no value at all.
// Nothing else in the document is changed.
const valueUnion = spec.components.schemas.evaluationSuccess.allOf[1];
valueUnion.anyOf = [
  ...valueUnion.oneOf.filter((schema: { $ref: string }) => !schema.$ref.endsWith("/codeDefaultFlag")),
  { not: { required: ["value"] } },
];
delete valueUnion.oneOf;

const ajv = new Ajv2020({ strict: false, allErrors: true, formats: { float: true } });
(addFormats as unknown as (ajv: Ajv2020) => void)(ajv);
ajv.addSchema(spec, "ofrep");

const validators = new Map<string, ValidateFunction>();

/** Asserts `body` is valid against a named schema of the official OFREP spec. */
export function expectSchema(schema: string, body: unknown): void {
  let validate = validators.get(schema);
  if (!validate) validators.set(schema, (validate = ajv.compile({ $ref: `ofrep#/components/schemas/${schema}` })));
  if (!validate(body)) {
    throw new Error(`Body does not match OFREP schema '${schema}': ${JSON.stringify(validate.errors)}\n${JSON.stringify(body)}`);
  }
}

export const flag = (name: string, overrides: Partial<FlagsmithFlag> = {}): FlagsmithFlag => ({
  feature: { id: name.length, name, type: "STANDARD" },
  feature_state_value: null,
  enabled: true,
  reason: "STATIC",
  ...overrides,
});

export interface UpstreamCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
}

/** A stand-in for Flagsmith: records every call and answers from `respond`. */
export function fakeUpstream(respond: (call: UpstreamCall) => Response | Promise<Response>) {
  const calls: UpstreamCall[] = [];
  const fetch: Fetch = async (input, init) => {
    const call: UpstreamCall = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    return respond(call);
  };
  return { calls, fetch };
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

/** Answers the two evaluation endpoints from one flag list, and accepts events. */
export const flagsmithWith = (flags: FlagsmithFlag[]) =>
  fakeUpstream((call) => {
    if (call.url.endsWith("/flags/")) return json(flags.map(({ variant: _variant, ...rest }) => rest));
    if (call.url.endsWith("/identities/")) return json({ identifier: call.body.identifier, traits: [], flags });
    if (call.url.endsWith("/events/")) return json({ accepted: call.body.events.length, rejected: [] }, 202);
    return json({ detail: "not found" }, 404);
  });

export function gateway(upstream: { fetch: Fetch }, configOverrides: Partial<Config> = {}) {
  const config = { ...loadConfig({ FLAGSMITH_API_URL: "http://flagsmith.test/api/v1" }), ...configOverrides };
  const flagsmith = new FlagsmithClient(config, upstream.fetch);
  // No timer in tests: each test flushes when it wants delivery to happen.
  const events = new EventSink({ eventsUrl: config.flagsmithEventsUrl, flushIntervalMs: 1000, log: () => {} }, upstream.fetch);
  const app = createApp({ config, flagsmith, events });
  const post = (path: string, body: unknown, headers: Record<string, string> = { "X-API-Key": "env-key" }) =>
    app.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  return { app, events, post };
}
