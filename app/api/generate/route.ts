import sharp from "sharp";
import { runKlein, RunpodError } from "@/lib/server/runpod";
import type { GenerateRequest, GenerateResponse, Tier } from "@/lib/types";

export const runtime = "nodejs";
export const maxDuration = 120;

const TIERS: Record<Tier, { longSide: number; steps: number }> = {
  1: { longSide: 768, steps: 4 },
  2: { longSide: 1024, steps: 4 },
  3: { longSide: 1344, steps: 4 }, // 8 steps doubled the time for little visible gain
};

const MAX_IMAGE_B64 = 8_000_000;

function err(error: string, status: number) {
  return Response.json({ error }, { status });
}

function floor16(n: number): number {
  return Math.max(16, Math.floor(n / 16) * 16);
}

function outputSize(width: number, height: number, longSide: number) {
  const scale = longSide / Math.max(width, height);
  return { width: floor16(width * scale), height: floor16(height * scale) };
}

export async function POST(request: Request) {
  const t0 = Date.now();

  let body: Partial<GenerateRequest>;
  try {
    body = await request.json();
  } catch {
    return err("Body must be JSON", 400);
  }

  const { image, width, height, prompt, tier, seed } = body;
  if (typeof image !== "string" || image.length < 100) return err("image (base64 JPEG) is required", 400);
  if (image.startsWith("data:")) return err("image must be raw base64 without a data: prefix", 400);
  if (image.length > MAX_IMAGE_B64) return err("image is too large (max ~6 MB)", 413);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width! < 64 || height! < 64) {
    return err("width and height must be numbers >= 64", 400);
  }
  if (typeof prompt !== "string" || !prompt.trim()) return err("prompt is required", 400);
  if (tier !== 1 && tier !== 2 && tier !== 3) return err("tier must be 1, 2 or 3", 400);
  if (!Number.isFinite(seed)) return err("seed must be a number", 400);

  const cfg = TIERS[tier];
  const size = outputSize(width!, height!, cfg.longSide);

  try {
    // The worker pads a reference that does not match the canvas with gray bars (and never upscales it),
    // so send the photo at exactly the output size.
    const fitted = await sharp(Buffer.from(image, "base64"))
      .resize(size.width, size.height, { fit: "cover" })
      .jpeg({ quality: 90 })
      .toBuffer();
    const result = await runKlein(
      {
        prompt: prompt.trim(),
        image: fitted.toString("base64"),
        width: size.width,
        height: size.height,
        num_inference_steps: cfg.steps,
        seed: Math.floor(Math.abs(seed!)) % 2147483647,
      },
      request.signal,
    );

    const jpeg = await sharp(Buffer.from(result.pngB64, "base64")).jpeg({ quality: 85 }).toBuffer();
    const res: GenerateResponse = {
      image: `data:image/jpeg;base64,${jpeg.toString("base64")}`,
      ms: Date.now() - t0,
      runpodMs: result.executionMs,
      tier,
    };
    console.log(
      `[generate] tier ${tier} ${size.width}x${size.height} total ${res.ms}ms exec ${result.executionMs}ms queue ${result.delayMs}ms`,
    );
    return Response.json(res);
  } catch (e) {
    const error = e as Error;
    if (error.name === "AbortError" || request.signal.aborted) {
      console.log(`[generate] tier ${tier} aborted after ${Date.now() - t0}ms`);
      return err("aborted", 499);
    }
    console.error(`[generate] tier ${tier} failed:`, error.message);
    return err(error.message, error instanceof RunpodError ? error.status : 500);
  }
}
