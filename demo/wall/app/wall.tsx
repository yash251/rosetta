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

const statusOf = (tile: TileView): string => (tile.stale ? "stale" : tile.flags ? "live" : "connecting");

/** How one tile looks: the colour and motion its flags ask for, greyed when it has gone stale. */
function appearance(tile: TileView): { className: string; style: CSSProperties } {
  const flags = tile.flags ?? {};
  const colour = safeColour(flags["accent_colour"]);
  const pulse = typeof flags["pulse_seconds"] === "number" ? Math.min(Math.max(flags["pulse_seconds"], 0), 20) : 0;
  return {
    className: [tile.stale && "stale", flags["party_mode"] === true && "party", pulse > 0 && "pulsing"].filter(Boolean).join(" "),
    style: {
      "--accent": colour,
      "--on-accent": textOn(colour),
      "--pulse": pulse > 0 ? `${Math.max(pulse, 0.3)}s` : "0s",
    } as CSSProperties,
  };
}

const bannerText = (flags: FlagValues): string => {
  const banner = flags["banner"];
  const text = banner && typeof banner === "object" ? (banner as Record<string, unknown>)["text"] : undefined;
  return typeof text === "string" ? text : "";
};

/** Every flag a tile read except the headline, which each tile shows in full. */
const otherFlags = (flags: FlagValues): [string, FlagValues[string]][] => inWallOrder(flags).filter(([key]) => key !== "headline");

/** The large tile: this page, reading the flags in the browser. */
function FeatureTile({ tile }: { tile: TileView }) {
  const flags = tile.flags ?? {};
  const { className, style } = appearance(tile);
  return (
    <article className={`feature ${className}`} style={style} data-tile={tile.id}>
      <div>
        <h2 className="feature-label">
          {tile.language} · <span className="status">{statusOf(tile)}</span>
        </h2>
        <p className="headline">{tile.flags ? show(flags["headline"]) : "…"}</p>
        <p className="banner">{bannerText(flags)}</p>
      </div>
      <dl className="values">
        {otherFlags(flags).map(([key, value]) => (
          <div key={key}>
            <dt>{key}</dt>
            <dd>{show(value)}</dd>
          </div>
        ))}
        <div>
          <dt>sdk</dt>
          <dd>{tile.sdk}</dd>
        </div>
        <div>
          <dt>provider</dt>
          <dd>{tile.provider}</dd>
        </div>
      </dl>
    </article>
  );
}

/** One reporting program, as a row. */
function TileRow({ tile }: { tile: TileView }) {
  const flags = tile.flags ?? {};
  const { className, style } = appearance(tile);
  return (
    <li className={`row ${className}`} style={style} data-tile={tile.id}>
      <span className="swatch" aria-hidden="true" />
      <div className="row-name">
        <h3>{tile.language}</h3>
        <code>{tile.sdk}</code>
        <code>{tile.provider}</code>
      </div>
      <div className="row-flags">
        <p className="headline">
          {show(flags["headline"])} <span className="banner">{bannerText(flags)}</span>
        </p>
        <p className="values">
          {otherFlags(flags).map(([key, value]) => (
            <span key={key}>
              <span className="key">{key}</span> {show(value)}
            </span>
          ))}
        </p>
      </div>
      <span className="status">{statusOf(tile)}</span>
    </li>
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

  return (
    <main>
      <nav>
        <span className="wordmark">Rosetta</span>
        <a className="button" href={dashboardUrl} target="_blank" rel="noreferrer">
          Open Flagsmith dashboard
        </a>
      </nav>
      <header className="intro">
        <h1>
          One flag,
          <br />
          <em>every language.</em>
        </h1>
        <div>
          <p>
            Each program here reads the same Flagsmith flags through Rosetta at <code>{gatewayUrl}</code>, with nothing but a
            stock OpenFeature SDK and the OFREP provider for its language. Change a flag and watch them all follow.
          </p>
          <ul className="flag-names" aria-label="Flags to try">
            {Object.keys(WALL_FLAGS).map((key) => (
              <li key={key}>
                <code>{key}</code>
              </li>
            ))}
          </ul>
        </div>
      </header>
      <div className="wall">
        <FeatureTile tile={browserTile} />
        <section aria-label="Programs reporting to the wall">
          <h2 className="list-title">
            {reported.length === 0 ? "waiting for the first program to report" : `${reported.length} more, same flags`}
          </h2>
          <ul>
            {reported.map((tile) => (
              <TileRow key={tile.id} tile={tile} />
            ))}
          </ul>
        </section>
      </div>
    </main>
  );
}
