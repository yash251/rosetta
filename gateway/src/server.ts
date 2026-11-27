import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { EventSink } from "./events.ts";
import { FlagsmithClient } from "./flagsmith.ts";
import { VERSION } from "./version.ts";

const config = loadConfig();
const flagsmith = new FlagsmithClient(config);
const events = new EventSink({
  eventsUrl: config.flagsmithEventsUrl,
  flushIntervalMs: config.eventFlushIntervalMs,
  timeoutMs: config.upstreamTimeoutMs,
});
events.start();

const server = serve({ fetch: createApp({ config, flagsmith, events }).fetch, port: config.port }, (info) => {
  console.log(`rosetta ${VERSION} listening on :${info.port} -> ${config.flagsmithApiUrl}`);
});

// Stop taking requests and deliver the events still buffered, which would
// otherwise be lost. Idle keep-alive connections would hold `close` open, so
// delivery does not wait for it. Give up after ten seconds so nothing can block a deploy.
const shutdown = (): void => {
  server.close();
  void events.stop().finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 10_000).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
