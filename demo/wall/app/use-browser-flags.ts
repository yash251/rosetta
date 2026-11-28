"use client";

import { OFREPWebProvider } from "@openfeature/ofrep-web-provider";
import { OpenFeature, ProviderEvents, ProviderStatus, type Client, type JsonValue } from "@openfeature/web-sdk";
import { useEffect, useState } from "react";
import { WALL_FLAGS, type FlagValues } from "@/lib/flags";

export const BROWSER_SDK = "@openfeature/web-sdk";
export const BROWSER_PROVIDER = "@openfeature/ofrep-web-provider";

/** How often the provider asks the gateway whether anything changed. */
const POLL_INTERVAL_MS = 2000;
/** How often to re-evaluate while the gateway is unreachable. */
const RECOVERY_INTERVAL_MS = 3000;
const CONTEXT = { targetingKey: "wall-browser" };

/** Reads every wall flag from the provider's local cache, each as its own type. */
function readFlags(client: Client): FlagValues {
  const values: FlagValues = {};
  for (const [key, flag] of Object.entries(WALL_FLAGS)) {
    switch (flag.type) {
      case "boolean":
        values[key] = client.getBooleanValue(key, flag.codeDefault);
        break;
      case "string":
        values[key] = client.getStringValue(key, flag.codeDefault);
        break;
      case "number":
        values[key] = client.getNumberValue(key, flag.codeDefault);
        break;
      case "object":
        values[key] = client.getObjectValue(key, flag.codeDefault as JsonValue) as FlagValues[string];
        break;
    }
  }
  return values;
}

/**
 * OpenFeature keeps one provider for the whole page, so it is installed once
 * and left in place for the page's lifetime. Installing and clearing it from a
 * component effect would race with itself whenever the effect re-runs.
 */
let installed: Promise<void> | undefined;

function installProvider(gatewayUrl: string, environmentKey: string): Promise<void> {
  installed ??= (async () => {
    await OpenFeature.setContext(CONTEXT);
    await OpenFeature.setProviderAndWait(
      new OFREPWebProvider({
        baseUrl: gatewayUrl,
        pollInterval: POLL_INTERVAL_MS,
        headers: [["X-API-Key", environmentKey]],
      }),
    );
  })();
  return installed;
}

export interface BrowserFlags {
  /** Null until the provider has evaluated for the first time. */
  flags: FlagValues | null;
  /** True while the provider cannot reach the gateway; the flags shown are the last it got. */
  stale: boolean;
}

/**
 * This page as an OpenFeature client: the stock web SDK with the OFREP web
 * provider, pointed at the gateway. The provider evaluates every flag in one
 * bulk request and then polls with the ETag it was given.
 */
export function useBrowserFlags(gatewayUrl: string, environmentKey: string): BrowserFlags {
  const [state, setState] = useState<BrowserFlags>({ flags: null, stale: false });

  useEffect(() => {
    let cancelled = false;
    const client = OpenFeature.getClient();
    const refresh = () => {
      if (!cancelled) setState({ flags: readFlags(client), stale: false });
    };
    const markStale = () => {
      if (!cancelled) setState((previous) => ({ ...previous, stale: true }));
    };
    const fresh = [ProviderEvents.Ready, ProviderEvents.ConfigurationChanged, ProviderEvents.ContextChanged] as const;
    const broken = [ProviderEvents.Error, ProviderEvents.Stale] as const;

    // Handlers go on only once the real provider is in place: before that, the
    // SDK's placeholder provider reports itself ready and would show code defaults as live.
    const subscribed = installProvider(gatewayUrl, environmentKey)
      .then(refresh, markStale)
      .then(() => {
        if (cancelled) return;
        fresh.forEach((event) => client.addHandler(event, refresh));
        broken.forEach((event) => client.addHandler(event, markStale));
      });

    // The provider says nothing when a poll succeeds with nothing changed, so
    // after an outage it would stay marked stale until a flag next changed.
    // Setting the context again makes it evaluate afresh and report the outcome.
    const recovery = setInterval(() => {
      if (!cancelled && client.providerStatus !== ProviderStatus.READY) void OpenFeature.setContext(CONTEXT).catch(() => {});
    }, RECOVERY_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearInterval(recovery);
      void subscribed.then(() => {
        fresh.forEach((event) => client.removeHandler(event, refresh));
        broken.forEach((event) => client.removeHandler(event, markStale));
      });
    };
  }, [gatewayUrl, environmentKey]);

  return state;
}
