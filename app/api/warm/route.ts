import { warm } from "@/lib/server/runpod";

export const runtime = "nodejs";

export async function POST() {
  // Fire and forget: the client only needs the worker to start booting.
  warm().catch((e) => console.error("[warm]", (e as Error).message));
  return Response.json({ ok: true });
}
