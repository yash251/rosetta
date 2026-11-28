// Seeds a fresh self-hosted Flagsmith with everything the Rosetta demo needs,
// through Flagsmith's own API. Safe to run again: it creates only what is missing.
//
// No dependencies: runs on the stock node image.

const API = (process.env.FLAGSMITH_API_URL ?? "http://localhost:8000/api/v1").replace(/\/+$/, "");
const ADMIN_EMAIL = process.env.SEED_ADMIN_EMAIL ?? "admin@rosetta.local";
const ADMIN_PASSWORD = process.env.SEED_ADMIN_PASSWORD ?? "Rosetta-demo-2026!";
const ENVIRONMENT_KEY = process.env.SEED_ENVIRONMENT_KEY ?? "rosetta-demo-key";
const DASHBOARD_URL = process.env.SEED_DASHBOARD_URL ?? "http://localhost:8000";
const GATEWAY_URL = process.env.SEED_GATEWAY_URL ?? "http://localhost:8080";
/** Where this script reaches the gateway to check the result; unset skips the check. */
const GATEWAY_INTERNAL_URL = process.env.ROSETTA_URL?.replace(/\/+$/, "");

const ORGANISATION = "Rosetta";
const PROJECT = "Polyglot Demo";
const ENVIRONMENT = "Demo";

/** One flag of each kind the gateway maps, plus the flag the experiment runs on. */
const FEATURES = [
  { name: "party_mode", default_enabled: false, description: "Plain on/off flag: evaluates as a boolean." },
  { name: "headline", default_enabled: true, initial_value: "Hello from Flagsmith", description: "String value." },
  { name: "accent_colour", default_enabled: true, initial_value: "#6c5ce7", description: "String value the wall paints its tiles with." },
  { name: "pulse_seconds", default_enabled: true, initial_value: "3", description: "Number value." },
  {
    name: "banner",
    default_enabled: true,
    initial_value: JSON.stringify({ text: "One protocol, every language", emoji: "🪨" }),
    description: "JSON value: evaluates as an object. Switch it off and clients fall back to their code default.",
  },
  {
    name: "checkout_button",
    type: "MULTIVARIATE",
    default_enabled: true,
    initial_value: "blue",
    description: "The experiment flag: blue (control) against green (treatment).",
    multivariate_options: [{ type: "unicode", string_value: "green", default_percentage_allocation: 50 }],
  },
];

/**
 * The variant key of each multivariate option, by the option's value. An
 * exposure is recorded under this key; an option without one reports no
 * variant, so its users would never be enrolled.
 */
const VARIANT_KEYS = { green: "treatment" };

const METRIC = { name: "Purchase", event: "purchase" };
const EXPERIMENT = {
  name: "Green checkout button",
  hypothesis: "A green checkout button gets more visitors to purchase than the blue one.",
};

let token;

async function call(method, path, body) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Token ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { ok: response.ok, status: response.status, data };
}

async function callOrThrow(method, path, body) {
  const result = await call(method, path, body);
  if (!result.ok) {
    throw new Error(`${method} ${path} answered ${result.status}: ${JSON.stringify(result.data).slice(0, 400)}`);
  }
  return result.data;
}

/** Reads a whole list. Some endpoints paginate and some answer with a bare array. */
async function list(path) {
  const data = await callOrThrow("GET", `${path}${path.includes("?") ? "&" : "?"}page_size=500`);
  if (Array.isArray(data)) return data;
  if (data?.next) throw new Error(`${path} has more than 500 entries; the seed does not page through them`);
  return data?.results ?? [];
}

async function waitForFlagsmith() {
  for (let attempt = 0; attempt < 90; attempt++) {
    try {
      if ((await fetch(`${API.replace(/\/api\/v1$/, "")}/health`)).ok) return;
    } catch {
      // Not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(`Flagsmith did not become healthy at ${API}`);
}

async function signIn() {
  const signUp = await call("POST", "/auth/users/", {
    email: ADMIN_EMAIL,
    password: ADMIN_PASSWORD,
    first_name: "Rosetta",
    last_name: "Admin",
  });
  if (signUp.ok) return signUp.data.key;
  // Most likely the account already exists because this is a second run.
  const login = await call("POST", "/auth/login/", { email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
  if (login.ok) return login.data.key;
  throw new Error(
    `Could not sign up or log in as ${ADMIN_EMAIL}. Sign-up answered ${signUp.status}: ${JSON.stringify(signUp.data).slice(0, 200)}. ` +
      `Login answered ${login.status}. If the password was changed after the first run, set SEED_ADMIN_PASSWORD to match.`,
  );
}

async function findOrCreate(label, listPath, matches, create) {
  const existing = (await list(listPath)).find(matches);
  if (existing) {
    console.log(`  = ${label}`);
    return existing;
  }
  const created = await create();
  console.log(`  + ${label}`);
  return created;
}

async function seed() {
  console.log(`Seeding Flagsmith at ${API}`);
  await waitForFlagsmith();
  token = await signIn();

  const organisation = await findOrCreate(
    `organisation "${ORGANISATION}"`,
    "/organisations/",
    (each) => each.name === ORGANISATION,
    () => callOrThrow("POST", "/organisations/", { name: ORGANISATION }),
  );
  const project = await findOrCreate(
    `project "${PROJECT}"`,
    `/projects/?organisation=${organisation.id}`,
    (each) => each.name === PROJECT,
    () => callOrThrow("POST", "/projects/", { name: PROJECT, organisation: organisation.id }),
  );
  await findOrCreate(
    `environment "${ENVIRONMENT}" with key ${ENVIRONMENT_KEY}`,
    `/environments/?project=${project.id}`,
    (each) => each.api_key === ENVIRONMENT_KEY,
    () => callOrThrow("POST", "/environments/", { name: ENVIRONMENT, project: project.id, api_key: ENVIRONMENT_KEY }),
  );

  const features = {};
  for (const feature of FEATURES) {
    features[feature.name] = await findOrCreate(
      `flag ${feature.name}`,
      `/projects/${project.id}/features/`,
      (each) => each.name === feature.name,
      () => callOrThrow("POST", `/projects/${project.id}/features/`, feature),
    );
  }

  // Creating a feature ignores an option's key, so it is set afterwards.
  const experimentFeature = features.checkout_button;
  const options = await list(`/projects/${project.id}/features/${experimentFeature.id}/mv-options/`);
  for (const option of options) {
    const key = VARIANT_KEYS[option.string_value];
    if (option.key || !key) continue;
    // PUT, not PATCH: Flagsmith answers a PATCH without default_percentage_allocation with a 500.
    await callOrThrow("PUT", `/projects/${project.id}/features/${experimentFeature.id}/mv-options/${option.id}/`, {
      type: option.type,
      string_value: option.string_value,
      default_percentage_allocation: option.default_percentage_allocation,
      key,
      feature: experimentFeature.id,
    });
    console.log(`  + variant key "${key}" on checkout_button`);
  }

  const environmentPath = `/environments/${ENVIRONMENT_KEY}`;

  // "Flagsmith database" in the dashboard: events are stored in Flagsmith's own
  // Postgres. Over the API that is the postgres type with this config; the
  // type named "flagsmith" is the managed warehouse, which only exists on Flagsmith Cloud.
  const warehouse = await findOrCreate(
    "events store (Flagsmith database)",
    `${environmentPath}/warehouse-connections/`,
    (each) => each.warehouse_type === "postgres" && each.config?.source === "flagsmith_database",
    () => callOrThrow("POST", `${environmentPath}/warehouse-connections/`, { warehouse_type: "postgres", config: { source: "flagsmith_database" } }),
  );
  if (warehouse.status !== "connected") {
    throw new Error(`The events store is "${warehouse.status}", not connected: ${warehouse.status_detail ?? "no detail"}`);
  }

  const metric = await findOrCreate(
    `metric "${METRIC.name}" (event: ${METRIC.event})`,
    `${environmentPath}/experiment-metrics/`,
    (each) => each.name === METRIC.name,
    () =>
      callOrThrow("POST", `${environmentPath}/experiment-metrics/`, {
        name: METRIC.name,
        description: "Visitors who purchased at least once.",
        aggregation: "occurrence",
        direction: "up",
        definition: { version: 1, event: METRIC.event },
      }),
  );

  const experiment = await findOrCreate(
    `experiment "${EXPERIMENT.name}"`,
    `${environmentPath}/experiments/`,
    // Any experiment on the flag counts, whatever its state: someone who completed
    // or paused it in the dashboard does not want it recreated on the next start.
    // Listed experiments embed the whole feature; a created one carries only its id.
    (each) => (each.feature?.id ?? each.feature) === experimentFeature.id,
    () =>
      callOrThrow("POST", `${environmentPath}/experiments/`, {
        ...EXPERIMENT,
        feature: experimentFeature.id,
        metrics: [{ metric: metric.id, expected_direction: "increase" }],
        experiment_rollout: {
          enabled: true,
          rollout_percentage: 100,
          feature_state_value: { type: "string", value: "blue" },
          multivariate_feature_state_values: options.map((option) => ({
            multivariate_feature_option: option.id,
            percentage_allocation: option.default_percentage_allocation,
          })),
        },
      }),
  );
  if (experiment.status === "created") {
    await callOrThrow("POST", `${environmentPath}/experiments/${experiment.id}/start/`);
    console.log("  + experiment started");
  }

  if (GATEWAY_INTERNAL_URL) await checkThroughGateway();

  console.log(`
Rosetta demo is ready.

  Flagsmith dashboard   ${DASHBOARD_URL}
    email               ${ADMIN_EMAIL}
    password            ${ADMIN_PASSWORD}
  Rosetta (OFREP)       ${GATEWAY_URL}
    API key             ${ENVIRONMENT_KEY}   (the Flagsmith environment key)

  Try it:
    curl -s -X POST ${GATEWAY_URL}/ofrep/v1/evaluate/flags/headline \\
      -H 'X-API-Key: ${ENVIRONMENT_KEY}' -H 'Content-Type: application/json' \\
      -d '{"context":{"targetingKey":"user-1"}}'
`);
}

/**
 * The point of the seed is flags an OpenFeature client can read, so read them
 * the way a client would. Bulk evaluation, because it records no exposure: a
 * single-flag read would enrol this check in the experiment as a visitor.
 */
async function checkThroughGateway() {
  const response = await fetch(`${GATEWAY_INTERNAL_URL}/ofrep/v1/evaluate/flags`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-API-Key": ENVIRONMENT_KEY },
    body: JSON.stringify({ context: { targetingKey: "seed-check" } }),
  });
  const body = await response.json().catch(() => null);
  const variant = body?.flags?.find((flag) => flag.key === "checkout_button")?.variant;
  if (!response.ok || !variant) {
    throw new Error(`Evaluating through the gateway answered ${response.status}: ${JSON.stringify(body).slice(0, 300)}`);
  }
  console.log(`  = gateway evaluates ${body.flags.length} flags (checkout_button variant: ${variant})`);
}

seed().catch((error) => {
  console.error(`Seeding failed: ${error.message}`);
  process.exit(1);
});
