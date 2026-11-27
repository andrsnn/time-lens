import { getContext, HistoryError } from "@/lib/server/history";
import type { ContextRequest } from "@/lib/types";

export const runtime = "nodejs";
export const maxDuration = 90;

function err(error: string, status: number) {
  return Response.json({ error }, { status });
}

export async function POST(request: Request) {
  let body: Partial<ContextRequest>;
  try {
    body = await request.json();
  } catch {
    return err("Body must be JSON", 400);
  }

  const { lat, lon, heading, image } = body;
  const period = typeof (body as { period?: unknown }).period === "string" ? (body as { period: string }).period : undefined; // test override
  if (typeof lat !== "number" || !Number.isFinite(lat) || lat < -90 || lat > 90) {
    return err("lat must be a number between -90 and 90", 400);
  }
  if (typeof lon !== "number" || !Number.isFinite(lon) || lon < -180 || lon > 180) {
    return err("lon must be a number between -180 and 180", 400);
  }
  if (heading != null && (typeof heading !== "number" || !Number.isFinite(heading))) {
    return err("heading must be a number or null", 400);
  }

  if (image != null && (typeof image !== "string" || image.length > 4_000_000)) {
    return err("image must be a base64 JPEG string under 4 MB", 400);
  }

  try {
    return Response.json(await getContext(lat, lon, heading ?? null, image, period));
  } catch (e) {
    const error = e as Error;
    console.error("[context] failed:", error.message);
    return err(error.message, error instanceof HistoryError ? error.status : 500);
  }
}
