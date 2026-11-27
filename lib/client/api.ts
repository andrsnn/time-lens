import type { ContextRequest, ContextResponse, GenerateRequest, GenerateResponse } from "@/lib/types";

export class ApiRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

export function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

async function readErrorText(res: Response): Promise<string> {
  let text = "";
  try {
    text = await res.text();
  } catch {
    // fall through to the status line
  }
  if (text) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object" && "error" in parsed) {
        const message = (parsed as { error: unknown }).error;
        if (typeof message === "string" && message) return message;
      }
    } catch {
      // not JSON
    }
    if (!text.trimStart().startsWith("<")) return text.slice(0, 300);
  }
  return `HTTP ${res.status} ${res.statusText}`.trim();
}

async function postJson<T>(url: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
    cache: "no-store",
  });
  if (!res.ok) throw new ApiRequestError(await readErrorText(res), res.status);
  return (await res.json()) as T;
}

export function postWarm(signal?: AbortSignal): Promise<{ ok: boolean }> {
  return postJson<{ ok: boolean }>("/api/warm", undefined, signal);
}

export function postContext(body: ContextRequest, signal?: AbortSignal): Promise<ContextResponse> {
  return postJson<ContextResponse>("/api/context", body, signal);
}

export function postGenerate(body: GenerateRequest, signal?: AbortSignal): Promise<GenerateResponse> {
  return postJson<GenerateResponse>("/api/generate", body, signal);
}
