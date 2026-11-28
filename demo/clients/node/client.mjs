// A wall tile. Reads the demo flags through Rosetta with the stock OpenFeature
// server SDK and the community OFREP provider, and tells the wall what it got.
// There is no Flagsmith SDK here, and nothing Flagsmith-specific but the API key.

import { OFREPProvider } from "@openfeature/ofrep-provider";
import { OpenFeature } from "@openfeature/server-sdk";

const ROSETTA_URL = (process.env.ROSETTA_URL ?? "http://localhost:8080").replace(/\/+$/, "");
const WALL_URL = (process.env.WALL_URL ?? "http://localhost:3000").replace(/\/+$/, "");
const ENVIRONMENT_KEY = process.env.FLAGSMITH_ENVIRONMENT_KEY ?? "rosetta-demo-key";
const INTERVAL_MS = Number(process.env.INTERVAL_MS || 2000);

const TILE = {
  id: "node",
  language: "Node.js",
  sdk: "@openfeature/server-sdk",
  provider: "@openfeature/ofrep-provider",
};
const CONTEXT = { targetingKey: "wall-node" };

await OpenFeature.setProviderAndWait(
  new OFREPProvider({ baseUrl: ROSETTA_URL, headers: [["X-API-Key", ENVIRONMENT_KEY]] }),
);
const client = OpenFeature.getClient();

/** Each flag is read as its own type, with the default this program would use without it. */
async function readFlags() {
  const details = await Promise.all([
    client.getBooleanDetails("party_mode", false, CONTEXT),
    client.getStringDetails("headline", "(code default)", CONTEXT),
    client.getStringDetails("accent_colour", "#3a3f4b", CONTEXT),
    client.getNumberDetails("pulse_seconds", 0, CONTEXT),
    client.getObjectDetails("banner", { text: "(code default)" }, CONTEXT),
  ]);
  for (const { flagKey, errorCode, errorMessage } of details) {
    if (errorCode) console.error(`${flagKey} fell back to its code default: ${errorCode} ${errorMessage ?? ""}`);
  }
  return Object.fromEntries(details.map(({ flagKey, value }) => [flagKey, value]));
}

async function tick() {
  try {
    const response = await fetch(`${WALL_URL}/api/report`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...TILE, flags: await readFlags() }),
    });
    if (!response.ok) console.error(`The wall answered ${response.status}: ${await response.text()}`);
  } catch (error) {
    console.error(`Could not report to the wall: ${error.message}`);
  }
}

console.log(`${TILE.language} tile: reading flags from ${ROSETTA_URL} every ${INTERVAL_MS}ms`);
for (;;) {
  await tick();
  await new Promise((resolve) => setTimeout(resolve, INTERVAL_MS));
}
