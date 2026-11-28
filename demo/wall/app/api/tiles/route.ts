import { tileStore } from "@/lib/tile-store";

export const dynamic = "force-dynamic";

/** The page polls this. `now` is the server's clock, so staleness does not depend on the browser's. */
export function GET(): Response {
  return Response.json({ now: Date.now(), tiles: tileStore.list() }, { headers: { "Cache-Control": "no-store" } });
}
