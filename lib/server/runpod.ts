// FLUX.2 klein 4B RunPod serverless client. See PLAN.md "RunPod call".

// Your own RunPod serverless endpoint running a FLUX.2 klein worker (see README).
const ENDPOINT_ID = process.env.RUNPOD_ENDPOINT_ID ?? "";
const BASE = `https://api.runpod.ai/v2/${ENDPOINT_ID}`;
const POLL_MS = 700;
const MAX_RETRIES = 3;
const JOB_TIMEOUT_MS = 110_000;

export type KleinInput = {
  prompt: string;
  image: string; // base64, no data: prefix
  width: number;
  height: number;
  num_inference_steps: number;
  seed: number;
};

export type KleinResult = {
  pngB64: string;
  executionMs: number;
  delayMs: number;
};

type RunpodJob = {
  id?: string;
  status?: string;
  output?: { image_b64?: string; error?: string } | null;
  error?: unknown;
  executionTime?: number;
  delayTime?: number;
};

export class RunpodError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.name = "RunpodError";
    this.status = status;
  }
}

function apiKey(): string {
  const key = process.env.RUNPOD_API_KEY;
  if (!key) throw new RunpodError("RUNPOD_API_KEY is not set", 500);
  if (!ENDPOINT_ID) throw new RunpodError("RUNPOD_ENDPOINT_ID is not set", 500);
  return key;
}

function abortError(): Error {
  const e = new Error("aborted");
  e.name = "AbortError";
  return e;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError());
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// fetch with retry on 429 / 5xx / network errors. Aborts are never retried.
async function rpFetch(path: string, init: RequestInit, signal?: AbortSignal): Promise<RunpodJob> {
  let lastErr = "";
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) await sleep(400 * 2 ** (attempt - 1), signal);
    let res: Response;
    try {
      res = await fetch(`${BASE}${path}`, {
        ...init,
        signal,
        headers: {
          Authorization: `Bearer ${apiKey()}`,
          "Content-Type": "application/json",
          ...(init.headers ?? {}),
        },
      });
    } catch (e) {
      if (signal?.aborted) throw abortError();
      lastErr = `network error: ${(e as Error).message}`;
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      lastErr = `RunPod HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 500)}`;
      continue;
    }
    if (!res.ok) {
      const body = (await res.text().catch(() => "")).slice(0, 500);
      throw new RunpodError(`RunPod HTTP ${res.status}: ${body}`);
    }
    return (await res.json()) as RunpodJob;
  }
  throw new RunpodError(`${lastErr} (after ${MAX_RETRIES} retries)`);
}

function cancel(id: string): void {
  // Fire and forget, deliberately without the caller's (already aborted) signal.
  fetch(`${BASE}/cancel/${id}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey()}` },
  }).catch(() => {});
}

function describeFailure(job: RunpodJob): string {
  const detail = job.error ?? job.output?.error ?? job.output ?? "";
  const text = typeof detail === "string" ? detail : JSON.stringify(detail);
  return `RunPod job ${job.status}${text ? `: ${text.slice(0, 800)}` : ""}`;
}

export async function runKlein(input: KleinInput, signal?: AbortSignal): Promise<KleinResult> {
  if (signal?.aborted) throw abortError();
  let job = await rpFetch("/run", { method: "POST", body: JSON.stringify({ input }) }, signal);
  const id = job.id;
  const started = Date.now();

  try {
    while (job.status !== "COMPLETED") {
      if (job.status === "FAILED" || job.status === "CANCELLED" || job.status === "TIMED_OUT") {
        throw new RunpodError(describeFailure(job));
      }
      if (!id) throw new RunpodError(`RunPod /run returned no job id: ${JSON.stringify(job).slice(0, 300)}`);
      if (Date.now() - started > JOB_TIMEOUT_MS) {
        cancel(id);
        throw new RunpodError(`RunPod job ${id} still ${job.status} after ${JOB_TIMEOUT_MS / 1000}s`, 504);
      }
      await sleep(POLL_MS, signal);
      job = await rpFetch(`/status/${id}`, { method: "GET" }, signal);
    }
  } catch (e) {
    if ((e as Error).name === "AbortError" && id) cancel(id);
    throw e;
  }

  const pngB64 = job.output?.image_b64;
  if (!pngB64) {
    throw new RunpodError(`RunPod job completed without image_b64: ${JSON.stringify(job.output ?? null).slice(0, 500)}`);
  }
  return { pngB64, executionMs: job.executionTime ?? 0, delayMs: job.delayTime ?? 0 };
}

// Wake a worker. Does not wait for the job.
export async function warm(): Promise<void> {
  await rpFetch("/run", { method: "POST", body: JSON.stringify({ input: { warm: true } }) });
}
