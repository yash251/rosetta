import { TileStore } from "./tiles";

// Next.js may load a module once per route, so the store lives on globalThis to
// be the same object for the route that writes and the one that reads.
const globalStore = globalThis as typeof globalThis & { __rosettaWallTiles?: TileStore };

/** The wall server's one store. Server only: the page gets tiles from the API. */
export const tileStore: TileStore = (globalStore.__rosettaWallTiles ??= new TileStore());
