import { serve } from "@hono/node-server";
import { VERSION, createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { FlagsmithClient } from "./flagsmith.ts";

const config = loadConfig();
const flagsmith = new FlagsmithClient(config);
const server = serve({ fetch: createApp({ config, flagsmith }).fetch, port: config.port }, (info) => {
  console.log(`rosetta ${VERSION} listening on :${info.port} -> ${config.flagsmithApiUrl}`);
});

// Let requests in flight finish; give up after ten seconds so a stuck one can't block a deploy.
const shutdown = (): void => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 10_000).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
