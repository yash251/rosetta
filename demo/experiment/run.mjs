// Runs a whole Flagsmith experiment through Rosetta, and doubles as the
// end-to-end smoke test: it exits non-zero if any step fails.
//
// Simulated visitors read the experiment flag with a stock OpenFeature SDK and
// the community OFREP provider. No Flagsmith SDK is involved. Some of them
// "purchase", at a rate that depends on the variant they were given, and the
// script then reads the verdict from Flagsmith's own results.

import { OFREPProvider } from "@openfeature/ofrep-provider";
import { OpenFeature } from "@openfeature/server-sdk";

const ROSETTA_URL = (process.env.ROSETTA_URL ?? "http://localhost:8080").replace(/\/+$/, "");
const FLAGSMITH_API_URL = (process.env.FLAGSMITH_API_URL ?? "http://localhost:8000/api/v1").replace(/\/+$/, "");
const ENVIRONMENT_KEY = process.env.SEED_ENVIRONMENT_KEY ?? "rosetta-demo-key";
const ADMIN_EMAIL = process.env.SEED_ADMIN_EMAIL ?? "admin@rosetta.local";
const ADMIN_PASSWORD = process.env.SEED_ADMIN_PASSWORD ?? "Rosetta-demo-2026!";

const FLAG = "checkout_button";
const CONVERSION_EVENT = "purchase";
const VISITORS = Number(process.env.VISITORS || 600);
/** Below this, chance alone could make Flagsmith favour the wrong variant and fail the run. */
const MIN_VISITORS = 300;
/** The planted truth: how likely a visitor is to purchase under each variant. */
const PURCHASE_RATE = { control: 0.2, treatment: 0.32 };
/** The flag value each variant serves, as seeded. */
const VARIANT_VALUE = { control: "blue", treatment: "green" };
/** What the application would show if the flag could not be evaluated. */
const CODE_DEFAULT = "blue";

const fail = (message) => {
  console.error(`\nFAILED: ${message}`);
  process.exit(1);
};

/** Small seeded generator, so a run can be repeated exactly with the same SEED. */
function mulberry32(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function postToRosetta(path, body) {
  const response = await fetch(`${ROSETTA_URL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-API-Key": ENVIRONMENT_KEY },
    body: JSON.stringify(body),
  });
  if (!response.ok) fail(`POST ${path} on Rosetta answered ${response.status}: ${await response.text()}`);
  return response.json();
}

let adminToken;
async function flagsmith(method, path, body) {
  const response = await fetch(`${FLAGSMITH_API_URL}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(adminToken ? { Authorization: `Token ${adminToken}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // An HTML error page: leave data empty and let the caller report the status.
  }
  return { status: response.status, ok: response.ok, data };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function findExperiment() {
  const login = await flagsmith("POST", "/auth/login/", { email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
  if (!login.ok) fail(`Could not log in to Flagsmith as ${ADMIN_EMAIL} (${login.status}). Has the seed run?`);
  adminToken = login.data.key;

  const experiments = await flagsmith("GET", `/environments/${ENVIRONMENT_KEY}/experiments/`);
  const experiment = experiments.data?.results?.find((each) => each.feature?.name === FLAG && each.status === "running");
  if (!experiment) fail(`No running experiment on ${FLAG}. Has the seed run, and is the experiment still running?`);
  return experiment;
}

/**
 * Asks Flagsmith to recompute the results and waits for them. Flagsmith allows
 * one refresh every five minutes, so a run soon after another has to wait.
 */
async function freshResults(experimentPath, staleAsOf) {
  for (;;) {
    const refresh = await flagsmith("POST", `${experimentPath}/results/refresh/`);
    if (refresh.ok) break;
    if (refresh.status !== 429) fail(`Refreshing results answered ${refresh.status}: ${JSON.stringify(refresh.data)}`);
    const wait = Number(/(\d+) second/.exec(refresh.data?.detail ?? "")?.[1] ?? 30);
    console.log(`  Flagsmith refreshes results at most every five minutes; waiting ${wait}s…`);
    await sleep((wait + 1) * 1000);
  }
  for (let attempt = 0; attempt < 60; attempt++) {
    await sleep(1000);
    const { data } = await flagsmith("GET", `${experimentPath}/results/`);
    if (data?.results?.as_of && data.results.as_of !== staleAsOf) return data.results;
  }
  fail("Flagsmith did not produce fresh results within a minute. Is the task processor running?");
}

/** How long to wait for Flagsmith to count this run's events before calling them lost. */
const STORED_EVENTS_WAIT_S = 180;

/** Events Flagsmith has stored for the environment, counted by Flagsmith itself. */
async function eventsStoredInFlagsmith() {
  const { data } = await flagsmith("GET", `/environments/${ENVIRONMENT_KEY}/warehouse-connections/`);
  return data?.[0]?.total_events_received ?? 0;
}

const eventCounters = async () => (await (await fetch(`${ROSETTA_URL}/health`)).json()).events;

async function main() {
  if (!Number.isInteger(VISITORS) || VISITORS < MIN_VISITORS) {
    fail(`VISITORS must be a whole number of at least ${MIN_VISITORS}; with fewer, chance could pick the wrong winner`);
  }
  const seed = Number(process.env.SEED || Date.now() % 2 ** 31);
  const random = mulberry32(seed);
  // Fresh visitors every run, even with a repeated SEED: an identity the
  // experiment has already enrolled would not be enrolled again.
  const runId = Date.now().toString(36);

  const experiment = await findExperiment();
  const experimentPath = `/environments/${ENVIRONMENT_KEY}/experiments/${experiment.id}`;
  const staleResults = (await flagsmith("GET", `${experimentPath}/results/`)).data?.results;
  const storedBefore = await eventsStoredInFlagsmith();
  const countersBefore = await eventCounters();
  console.log(`Experiment "${experiment.name}" on ${FLAG}`);
  console.log(`  Hypothesis: ${experiment.hypothesis}`);
  console.log(`  Planted purchase rates: control ${PURCHASE_RATE.control * 100}%, treatment ${PURCHASE_RATE.treatment * 100}%  (seed ${seed})\n`);

  // The only flag client in this script: the OpenFeature SDK with the OFREP provider.
  await OpenFeature.setProviderAndWait(
    new OFREPProvider({ baseUrl: ROSETTA_URL, headers: [["X-API-Key", ENVIRONMENT_KEY]] }),
  );
  const client = OpenFeature.getClient();

  const tally = Object.fromEntries(Object.keys(PURCHASE_RATE).map((variant) => [variant, { visitors: 0, purchases: 0 }]));
  for (let i = 0; i < VISITORS; i++) {
    const targetingKey = `visitor-${runId}-${i}`;
    const details = await client.getStringDetails(FLAG, CODE_DEFAULT, { targetingKey });
    if (details.errorCode) fail(`Evaluating ${FLAG} for ${targetingKey} failed: ${details.errorCode} ${details.errorMessage ?? ""}`);
    const variant = details.variant;
    if (!(variant in tally)) fail(`Unexpected variant "${variant}" for ${targetingKey}`);
    if (details.value !== VARIANT_VALUE[variant]) {
      fail(`Variant ${variant} served "${details.value}" to ${targetingKey}, expected "${VARIANT_VALUE[variant]}"`);
    }

    tally[variant].visitors++;
    if (random() < PURCHASE_RATE[variant]) {
      tally[variant].purchases++;
      await postToRosetta("/rosetta/v1/track", { event: CONVERSION_EVENT, context: { targetingKey } });
    }
  }
  const purchases = Object.values(tally).reduce((sum, each) => sum + each.purchases, 0);
  const eventsSent = VISITORS + purchases;

  console.log(`Simulated ${VISITORS} visitors through the OpenFeature SDK:`);
  for (const [variant, { visitors, purchases: bought }] of Object.entries(tally)) {
    console.log(`  ${variant.padEnd(10)} ${String(visitors).padStart(4)} visitors, ${String(bought).padStart(4)} purchased`);
  }

  // This run's own events, counted twice over: by the gateway and by Flagsmith.
  // Flagsmith's experiment results cover every run so far, so they could not
  // show that this run lost events.
  await postToRosetta("/rosetta/v1/flush", {});
  const counters = await eventCounters();
  const delivered = counters.delivered - countersBefore.delivered;
  const dropped = counters.dropped - countersBefore.dropped;
  if (counters.pending > 0 || dropped > 0 || delivered !== eventsSent) {
    fail(
      `Rosetta delivered ${delivered} of this run's ${eventsSent} events ` +
        `(${VISITORS} exposures + ${purchases} purchases), dropped ${dropped}, and still holds ${counters.pending}`,
    );
  }
  // Flagsmith counts stored events in the background, usually within seconds
  // but sometimes a minute or more later, so a short wait is not a failure.
  let stored = 0;
  for (let attempt = 1; attempt <= STORED_EVENTS_WAIT_S && stored < eventsSent; attempt++) {
    await sleep(1000);
    stored = (await eventsStoredInFlagsmith()) - storedBefore;
    if (attempt === 10 && stored < eventsSent) console.log("  Waiting for Flagsmith to count the stored events…");
  }
  if (stored !== eventsSent) fail(`Flagsmith stored ${stored} new events, but this run sent ${eventsSent}`);
  console.log(`  ${eventsSent} events delivered by Rosetta and stored by Flagsmith (${VISITORS} exposures + ${purchases} purchases)`);

  console.log("\nAsking Flagsmith for results…");
  const results = await freshResults(experimentPath, staleResults?.as_of);
  const metric = results.payload?.metrics?.[0];
  if (!metric) fail(`Flagsmith returned no metric results: ${JSON.stringify(results).slice(0, 300)}`);

  console.log(`\nFlagsmith's results (all runs so far):`);
  for (const [variant, stats] of Object.entries(metric.variants)) {
    const rate = stats.n ? ((stats.sum / stats.n) * 100).toFixed(1) : "0.0";
    console.log(`  ${variant.padEnd(10)} ${String(stats.n).padStart(5)} enrolled, ${String(stats.sum).padStart(5)} purchased  (${rate}%)`);
  }
  const verdict = metric.inference?.treatment;
  if (verdict) {
    console.log(
      `  treatment vs control: lift ${(verdict.lift * 100).toFixed(1)}%  ` +
        `(95% interval ${(verdict.ci_low * 100).toFixed(1)}% to ${(verdict.ci_high * 100).toFixed(1)}%), ` +
        `chance to win ${(verdict.chance_to_win * 100).toFixed(2)}%`,
    );
  }

  // The results cover every run so far, so they can exceed this run's numbers
  // but never fall short of them.
  for (const [variant, { visitors, purchases: bought }] of Object.entries(tally)) {
    const stats = metric.variants[variant] ?? { n: 0, sum: 0 };
    if (stats.n < visitors || stats.sum < bought) {
      fail(`Flagsmith has ${stats.n} enrolled and ${stats.sum} purchased for ${variant}, fewer than the ${visitors} and ${bought} this run sent`);
    }
  }
  if (!verdict || verdict.chance_to_win <= 0.5) {
    fail("Flagsmith does not favour the variant that was given the higher purchase rate");
  }
  console.log(`\nOK: every event of this run reached Flagsmith, and Flagsmith favours the variant with the higher planted rate.`);
  await OpenFeature.close();
}

main().catch((error) => fail(error.stack ?? String(error)));
