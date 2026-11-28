"use client";

import { useEffect, useState, type CSSProperties } from "react";
import { WALL_FLAGS, type FlagValues } from "@/lib/flags";
import { isStale, type Tile } from "@/lib/tiles";
import { BROWSER_PROVIDER, BROWSER_SDK, useBrowserFlags } from "./use-browser-flags";

const SERVER_POLL_INTERVAL_MS = 1000;
const FALLBACK_COLOUR = WALL_FLAGS.accent_colour.codeDefault;

interface TileView {
  id: string;
  language: string;
  sdk: string;
  provider: string;
  flags: FlagValues | null;
  stale: boolean;
}

/** Only a plain hex colour is let into the page's styles; anything else falls back. */
const safeColour = (value: unknown): string =>
  typeof value === "string" && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value) ? value : FALLBACK_COLOUR;

/** Black or white, whichever reads better on the given hex colour. */
function textOn(colour: string): string {
  const hex = colour.length === 4 ? [...colour.slice(1)].map((c) => c + c).join("") : colour.slice(1);
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number];
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance > 0.55 ? "#14161a" : "#ffffff";
}

/** The wall's flags first, in one fixed order, so every tile lists them alike whatever order its client sent. */
function inWallOrder(flags: FlagValues): [string, FlagValues[string]][] {
  const known = Object.keys(WALL_FLAGS).filter((key) => Object.hasOwn(flags, key));
  const others = Object.keys(flags).filter((key) => !Object.hasOwn(WALL_FLAGS, key));
  return [...known, ...others].map((key) => [key, flags[key] ?? null]);
}

const show = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value));

function TileCard({ tile }: { tile: TileView }) {
  const flags = tile.flags ?? {};
  const colour = safeColour(flags["accent_colour"]);
  const pulse = typeof flags["pulse_seconds"] === "number" ? Math.min(Math.max(flags["pulse_seconds"], 0), 20) : 0;
  const banner = flags["banner"] && typeof flags["banner"] === "object" ? (flags["banner"] as Record<string, unknown>) : {};

  const style = {
    "--accent": colour,
    "--on-accent": textOn(colour),
    "--pulse": pulse > 0 ? `${Math.max(pulse, 0.3)}s` : "0s",
  } as CSSProperties;
  const classes = ["tile", tile.stale && "stale", flags["party_mode"] === true && "party", pulse > 0 && "pulsing"]
    .filter(Boolean)
    .join(" ");

  return (
    <article className={classes} style={style} data-tile={tile.id}>
      <header className="tile-face">
        <div className="tile-top">
          <h2>{tile.language}</h2>
          <span className="status">{tile.stale ? "stale" : tile.flags ? "live" : "connecting"}</span>
        </div>
        <p className="headline">{tile.flags ? show(flags["headline"]) : "…"}</p>
        <p className="banner">
          {typeof banner["emoji"] === "string" && <span aria-hidden="true">{banner["emoji"]} </span>}
          {typeof banner["text"] === "string" ? banner["text"] : ""}
        </p>
      </header>
      <dl className="flags">
        {inWallOrder(flags).map(([key, value]) => (
          <div key={key}>
            <dt>{key}</dt>
            <dd>{show(value)}</dd>
          </div>
        ))}
      </dl>
      <footer className="packages">
        <code>{tile.sdk}</code>
        <code>{tile.provider}</code>
      </footer>
    </article>
  );
}

/** Tiles for the clients that report to the wall, as the wall's server last heard from them. */
function useReportedTiles(): TileView[] {
  const [tiles, setTiles] = useState<TileView[]>([]);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const response = await fetch("/api/tiles", { cache: "no-store" });
        const { now, tiles: reported } = (await response.json()) as { now: number; tiles: Tile[] };
        // Prefixed so that a client reporting the id "browser" cannot collide with this page's own tile.
        if (!cancelled) setTiles(reported.map((tile) => ({ ...tile, id: `reported:${tile.id}`, stale: isStale(tile, now) })));
      } catch {
        // The wall's own server is unreachable: nothing it told us can be trusted to be current.
        if (!cancelled) setTiles((previous) => previous.map((tile) => ({ ...tile, stale: true })));
      }
    };
    void load();
    const timer = setInterval(() => void load(), SERVER_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  return tiles;
}

export interface WallProps {
  gatewayUrl: string;
  environmentKey: string;
  dashboardUrl: string;
}

export function Wall({ gatewayUrl, environmentKey, dashboardUrl }: WallProps) {
  const reported = useReportedTiles();
  const browser = useBrowserFlags(gatewayUrl, environmentKey);
  const browserTile: TileView = {
    id: "browser",
    language: "Browser (this page)",
    sdk: BROWSER_SDK,
    provider: BROWSER_PROVIDER,
    flags: browser.flags,
    stale: browser.stale,
  };
  const tiles = [browserTile, ...reported];

  return (
    <main>
      <header className="intro">
        <h1>One flag, every language</h1>
        <p>
          Each tile is a separate program reading the same Flagsmith flags through Rosetta at <code>{gatewayUrl}</code>, with
          nothing but a stock OpenFeature SDK and the OFREP provider for its language. Change a flag in the{" "}
          <a href={dashboardUrl} target="_blank" rel="noreferrer">
            Flagsmith dashboard
          </a>{" "}
          and every tile follows.
        </p>
        <p className="hint">
          Try <code>accent_colour</code>, <code>headline</code>, <code>party_mode</code>, <code>pulse_seconds</code> or{" "}
          <code>banner</code>.
        </p>
      </header>
      <section className="tiles" aria-label="Clients">
        {tiles.map((tile) => (
          <TileCard key={tile.id} tile={tile} />
        ))}
      </section>
    </main>
  );
}
