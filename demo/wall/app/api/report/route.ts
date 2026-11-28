import { tileStore } from "@/lib/tile-store";
import { InvalidReportError, parseReport } from "@/lib/tiles";

/** A report is a few labels and flag values; anything much larger is not one. */
const MAX_BODY_BYTES = 16 * 1024;

/** A client posts here each time it has read the flags. */
export async function POST(request: Request): Promise<Response> {
  // Refuse an oversized body from its declared length, before reading any of it.
  const declaredLength = Number(request.headers.get("Content-Length"));
  if (!Number.isFinite(declaredLength) || declaredLength > MAX_BODY_BYTES) {
    return Response.json({ error: `A report must declare a length of at most ${MAX_BODY_BYTES} bytes` }, { status: 413 });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Request body is not valid JSON" }, { status: 400 });
  }
  try {
    tileStore.record(parseReport(body), Date.now());
  } catch (error) {
    if (error instanceof InvalidReportError) return Response.json({ error: error.message }, { status: 400 });
    throw error;
  }
  return new Response(null, { status: 204 });
}
