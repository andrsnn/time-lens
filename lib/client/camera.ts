// Rear camera acquisition, re-acquisition and frame capture.

export type Frame = {
  b64: string; // base64 JPEG, no data: prefix
  width: number; // pixel size of the encoded JPEG
  height: number;
};

export const CAMERA_CONSTRAINTS: MediaStreamConstraints = {
  audio: false,
  video: {
    facingMode: { ideal: "environment" },
    width: { ideal: 1920 },
    height: { ideal: 1080 },
  },
};

export function describeError(err: unknown): string {
  if (err instanceof DOMException) {
    return err.message ? `${err.name}: ${err.message}` : err.name;
  }
  if (err instanceof Error) return err.message;
  return String(err);
}

function stopStream(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop();
}

/**
 * Owns the MediaStream for one <video>. Re-acquires the camera when the page
 * becomes visible again or when iOS ends the track.
 */
export class CameraController {
  private video: HTMLVideoElement | null = null;
  private stream: MediaStream | null = null;
  private running = false;
  private acquiring: Promise<void> | null = null;

  constructor(
    private readonly onLost?: (message: string) => void,
    private readonly onAcquired?: () => void,
  ) {}

  get active(): boolean {
    return this.running && this.hasLiveTrack();
  }

  async start(video: HTMLVideoElement): Promise<void> {
    this.video = video;
    this.running = true;
    try {
      await this.acquire();
    } catch (err) {
      this.running = false;
      throw err;
    }
    document.addEventListener("visibilitychange", this.onVisibility);
  }

  stop(): void {
    this.running = false;
    document.removeEventListener("visibilitychange", this.onVisibility);
    this.releaseStream();
    if (this.video) {
      this.video.pause();
      this.video.srcObject = null;
    }
    this.video = null;
  }

  private hasLiveTrack(): boolean {
    const track = this.stream?.getVideoTracks()[0];
    return !!track && track.readyState === "live";
  }

  private releaseStream(): void {
    if (!this.stream) return;
    for (const track of this.stream.getTracks()) {
      track.removeEventListener("ended", this.onTrackEnded);
    }
    stopStream(this.stream);
    this.stream = null;
  }

  private acquire(): Promise<void> {
    if (this.acquiring) return this.acquiring;
    const job = this.doAcquire().finally(() => {
      if (this.acquiring === job) this.acquiring = null;
    });
    this.acquiring = job;
    return job;
  }

  private async doAcquire(): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("Camera API unavailable (the page must be served over HTTPS)");
    }
    const stream = await navigator.mediaDevices.getUserMedia(CAMERA_CONSTRAINTS);
    const video = this.video;
    if (!this.running || !video) {
      stopStream(stream);
      return;
    }
    this.releaseStream();
    this.stream = stream;
    for (const track of stream.getVideoTracks()) {
      track.addEventListener("ended", this.onTrackEnded);
    }
    // React does not reliably reflect these as attributes, and iOS needs all three.
    video.muted = true;
    video.playsInline = true;
    video.autoplay = true;
    video.srcObject = stream;
    await this.play();
    this.onAcquired?.();
  }

  private async play(): Promise<void> {
    try {
      await this.video?.play();
    } catch {
      // Interrupted by a new load or refused autoplay. The next visibility change retries.
    }
  }

  private reacquire(): void {
    if (!this.running) return;
    this.acquire().catch((err: unknown) => this.onLost?.(describeError(err)));
  }

  private readonly onTrackEnded = (): void => {
    // While hidden iOS refuses getUserMedia, so wait for the page to come back.
    if (document.visibilityState === "visible") this.reacquire();
  };

  private readonly onVisibility = (): void => {
    if (!this.running || document.visibilityState !== "visible") return;
    if (this.hasLiveTrack()) void this.play();
    else this.reacquire();
  };
}

export function waitForVideoReady(video: HTMLVideoElement, timeoutMs = 4000): Promise<void> {
  if (video.readyState >= 2 && video.videoWidth > 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const events = ["loadeddata", "canplay", "playing", "resize"] as const;
    const cleanup = (): void => {
      clearTimeout(timer);
      for (const name of events) video.removeEventListener(name, check);
    };
    const check = (): void => {
      if (video.readyState >= 2 && video.videoWidth > 0) {
        cleanup();
        resolve();
      }
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Camera produced no frames"));
    }, timeoutMs);
    for (const name of events) video.addEventListener(name, check);
  });
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("Could not read the captured frame"));
    reader.onload = () => {
      const url = typeof reader.result === "string" ? reader.result : "";
      const comma = url.indexOf(",");
      if (comma < 0) reject(new Error("Could not encode the captured frame"));
      else resolve(url.slice(comma + 1));
    };
    reader.readAsDataURL(blob);
  });
}

/**
 * Encodes the current video frame (or a picked photo) as a JPEG whose long side is
 * at most `maxSide`. Source dimensions are read at capture time because iOS swaps
 * videoWidth/videoHeight when the phone rotates.
 */
export async function captureFrame(
  source: HTMLVideoElement | HTMLImageElement,
  maxSide = 1024,
  quality = 0.85,
): Promise<Frame> {
  let sw: number;
  let sh: number;
  if (source instanceof HTMLVideoElement) {
    await waitForVideoReady(source);
    sw = source.videoWidth;
    sh = source.videoHeight;
  } else {
    sw = source.naturalWidth;
    sh = source.naturalHeight;
  }
  if (!sw || !sh) throw new Error("No image to capture");

  const scale = Math.min(1, maxSide / Math.max(sw, sh));
  const width = Math.max(16, Math.round(sw * scale));
  const height = Math.max(16, Math.round(sh * scale));

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas is unavailable");
  ctx.drawImage(source, 0, 0, width, height);

  const blob = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob(resolve, "image/jpeg", quality);
  });
  // Free the backing store now. iOS caps total canvas memory.
  canvas.width = 0;
  canvas.height = 0;
  if (!blob) throw new Error("JPEG encoding failed");

  return { b64: await blobToBase64(blob), width, height };
}
