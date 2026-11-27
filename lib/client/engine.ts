// Time Lens client state machine (PLAN.md "Client state machine", D2, D4).
//
// IDLE -> STARTING -> LIVE -> STEADYING -> CAPTURED -> GENERATING -> REVEALING -> LIVE on "moved".
//
// The engine lives outside React. It drives the <video>, the two overlay <img> layers and the
// grain element directly (opacity and filter change every animation frame) and publishes a small
// immutable snapshot for the UI through subscribe/getSnapshot.

import type { ContextResponse, GenerateResponse, Moment, Tier } from "@/lib/types";
import { Animator, easeInOut, linear } from "./animator";
import { isAbortError, postContext, postGenerate, postWarm } from "./api";
import { CameraController, captureFrame, describeError, type Frame } from "./camera";
import { readExifFromJpeg } from "./exif";
import { listMoments, makeThumb, newId, putMoment, putSpot, requestPersistence, type Spot } from "./journal";

/** Separates the hidden custom prompt from the period text; the server reads it as an override. */
const DIRECTION_MARK = " ||DIRECTION|| ";
import {
  StillnessDetector,
  angleDelta,
  requestMotionPermissions,
  type PermissionOutcome,
  type StillnessDebug,
  type StillnessEvent,
} from "./stillness";

export type Phase = "IDLE" | "STARTING" | "LIVE" | "STEADYING" | "CAPTURED" | "GENERATING" | "REVEALING";
export type Mode = "moment" | "timeline";
export type SourceKind = "none" | "camera" | "photo" | "upload";
export type ContextState = "idle" | "loading" | "ready" | "error";

export type LensSnapshot = {
  phase: Phase;
  mode: Mode;
  source: SourceKind;
  status: string;
  cameraError: string | null;
  place: string | null;
  contextState: ContextState;
  moment: Moment | null;
  timelineIndex: number;
  timelineCount: number;
  working: boolean; // a generate or context request this hold depends on is in flight
  waitingForContext: boolean;
  manualHold: boolean;
  frozen: boolean; // camera mode: the captured frame is shown in place of the live video
  historyIndex: number; // which generated moment of this photo is on screen
  historyCount: number;
  showingOriginal: boolean; // the untouched photo is on screen instead of the generated one
  pendingLabel: string | null; // what a new generation is doing, e.g. "Going to 1850…"
  error: string | null;
  debug: boolean;
};

export type LensElements = {
  video: HTMLVideoElement;
  photo: HTMLImageElement;
  layerA: HTMLImageElement;
  layerB: HTMLImageElement;
  grain: HTMLElement;
};

export type TierTiming = { ms: number; runpodMs: number; clientMs: number };

export type LensDebug = {
  phase: Phase;
  stillness: StillnessDebug;
  permissions: { motion: PermissionOutcome; orientation: PermissionOutcome } | null;
  position: { lat: number; lon: number; accuracy: number } | null;
  geoError: string | null;
  tiers: Partial<Record<Tier, TierTiming>>;
  contextMs: number | null;
  warm: string;
  momentCount: number;
  frame: string | null;
  seed: number | null;
};

const HOLD_MS = 1000;
// The reveal is a slow morph: the sepia look settles over the photo first, then the past fades in over several seconds.
const TIER1_OPACITY = 1;
const TIER1_FADE_MS = 7000;
const TIER2_FADE_MS = 7000;
const CAPTURE_FILTER_MS = 2500;
const REROLL_FADE_OUT_MS = 1800;
const TIMELINE_DWELL_MS = 2500;
const FADE_OUT_MS = 300;
const CONTEXT_MOVE_M = 150;
const CONTEXT_TURN_DEG = 60;
const CONTEXT_MIN_INTERVAL_MS = 5000;
const GRAIN_MAX_OPACITY = 0.3;

const INITIAL: LensSnapshot = {
  phase: "IDLE",
  mode: "moment",
  source: "none",
  status: "",
  cameraError: null,
  place: null,
  contextState: "idle",
  moment: null,
  timelineIndex: 0,
  timelineCount: 0,
  working: false,
  waitingForContext: false,
  manualHold: false,
  frozen: false,
  historyIndex: 0,
  historyCount: 0,
  showingOriginal: false,
  pendingLabel: null,
  error: null,
  debug: false,
};

type Layer = { key: "layerA" | "layerB"; el: HTMLImageElement; opacity: number };

type Entry = { id: string; sub: number; moment: Moment; url: string };

type Run = {
  upload: boolean; // the frame is a photo from the library, not the camera
  position: Position | null; // where an uploaded photo was taken, when its EXIF says
  takenAt: Date; // EXIF capture time for uploads, the capture moment for camera frames
  history: Entry[]; // every moment generated from this photo, oldest first
  place: string | null; // geocoded place name from the context used for this photo
  spot: Promise<string | null> | null; // journal id of this photo, once the first moment is stored
  sub: number; // bumped on re-roll so results of the previous roll are dropped
  ctrl: AbortController;
  frame: Frame | null;
  seed: number;
  mode: Mode;
  moments: Moment[];
  index: number;
};

type Position = { lat: number; lon: number; accuracy: number };
type ContextMark = { lat: number; lon: number; heading: number | null; at: number };

function statusFor(s: LensSnapshot): string {
  switch (s.phase) {
    case "IDLE":
      return "";
    case "STARTING":
      return "Starting…";
    case "LIVE":
      if (s.source === "none") return "Camera unavailable";
      if (s.source === "photo") return "Tap Hold still";
      if (s.source === "upload") return "Choose a photo";
      return "Point at a scene and hold still";
    case "STEADYING":
      return "Hold still…";
    case "CAPTURED":
      return s.waitingForContext ? "Finding history here…" : "Got it. You can lower the phone";
    case "GENERATING":
      return "Looking back…";
    case "REVEALING":
      if (s.pendingLabel) return s.pendingLabel;
      if (s.working) return s.mode === "timeline" ? "Going further back…" : "Sharpening…";
      if (s.mode === "timeline") return `${s.timelineIndex + 1} of ${s.timelineCount}`;
      if (s.showingOriginal) return "Your photo, today";
      return "Tap the photo for another moment";
  }
}

export function formatYear(year: number): string {
  return year < 0 ? `${-year} BC` : String(year);
}

export function formatTakenAt(date: Date): string {
  const day = date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return `${day} · ${time}`;
}

export function formatCoords(pos: { lat: number; lon: number }): string {
  const lat = `${Math.abs(pos.lat).toFixed(2)}°${pos.lat >= 0 ? "N" : "S"}`;
  const lon = `${Math.abs(pos.lon).toFixed(2)}°${pos.lon >= 0 ? "E" : "W"}`;
  return `${lat} ${lon}`;
}

/**
 * The year in large serif type over a dark scrim at the bottom, a small caps title under it and, when given,
 * a dimmer line with the place and coordinates.
 */
export async function drawCaption(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  year: string,
  title: string,
  meta: string | null,
): Promise<void> {
  const root = getComputedStyle(document.documentElement);
  const displayFont = `${root.getPropertyValue("--font-display").trim() || "Georgia"}, Georgia, serif`;
  const uiFont = `${root.getPropertyValue("--font-ui").trim() || "Helvetica"}, Helvetica, sans-serif`;
  const unit = Math.min(w, h);
  const yearPx = Math.round(unit * 0.17);
  const titlePx = Math.round(unit * 0.03);
  const yearFont = `600 ${yearPx}px ${displayFont}`;
  const titleFont = `600 ${titlePx}px ${uiFont}`;
  await Promise.all([document.fonts.load(yearFont), document.fonts.load(titleFont)]).catch(() => undefined);

  const pad = Math.round(unit * 0.06);
  const metaLift = meta ? titlePx * 1.9 : 0;
  const scrimH = yearPx * 2.6 + metaLift;
  const scrim = ctx.createLinearGradient(0, h - scrimH, 0, h);
  scrim.addColorStop(0, "rgba(0,0,0,0)");
  scrim.addColorStop(1, "rgba(0,0,0,0.72)");
  ctx.fillStyle = scrim;
  ctx.fillRect(0, h - scrimH, w, scrimH);

  ctx.fillStyle = "#fff";
  ctx.textBaseline = "alphabetic";
  ctx.font = titleFont;
  ctx.letterSpacing = `${(titlePx * 0.16).toFixed(1)}px`;
  if (meta) {
    ctx.fillStyle = "rgba(255,255,255,0.8)";
    ctx.fillText(meta.toUpperCase(), pad, h - pad, w - pad * 2);
    ctx.fillStyle = "#fff";
  }
  ctx.fillText(title.toUpperCase(), pad, h - pad - metaLift, w - pad * 2);
  ctx.letterSpacing = "0px";
  ctx.font = yearFont;
  ctx.fillText(year, pad - yearPx * 0.03, h - pad - metaLift - titlePx * 1.9);
}

function distanceMeters(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const rad = Math.PI / 180;
  const dLat = (bLat - aLat) * rad;
  const dLon = (bLon - aLon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

function randomSeed(): number {
  return Math.floor(Math.random() * 2147483647);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

/**
 * Sets `src` and resolves once the image is loaded and, where possible, decoded, so the fade
 * starts without a hitch. decode() can reject or never settle for a good image (hidden tab,
 * display:none), so the load state decides success and decode only gets a short grace period.
 */
async function loadImage(el: HTMLImageElement, url: string): Promise<boolean> {
  const loaded = new Promise<void>((resolve) => {
    const done = (): void => {
      el.removeEventListener("load", done);
      el.removeEventListener("error", done);
      resolve();
    };
    el.addEventListener("load", done);
    el.addEventListener("error", done);
  });
  el.src = url;
  await loaded;
  if (el.naturalWidth === 0) return false;
  await Promise.race([
    el.decode().catch(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, 400)),
  ]);
  return true;
}

/** A controller that also aborts when `parent` does. */
function childController(parent: AbortSignal): AbortController {
  const child = new AbortController();
  if (parent.aborted) child.abort();
  else parent.addEventListener("abort", () => child.abort(), { once: true });
  return child;
}

export class TimeLensEngine {
  private snap: LensSnapshot = INITIAL;
  private readonly listeners = new Set<() => void>();

  private els: LensElements | null = null;
  private layers: [Layer, Layer] | null = null;
  private front: Layer | null = null;
  private originalShown = false;
  private viewIndex = 0;
  private pendingFade: Promise<void> | null = null;
  private filterAmount = 0;

  private readonly anim = new Animator();
  private readonly camera = new CameraController(
    (message) => this.onCameraLost(message),
    () => this.onCameraAcquired(),
  );
  private readonly detector = new StillnessDetector((event) => this.onStillness(event));

  private session = 0;
  private run: Run | null = null;
  private inflight = 0;
  private lastMomentId: string | null = null;
  private manualTimer: ReturnType<typeof setTimeout> | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;

  private geoWatch: number | null = null;
  private position: Position | null = null;
  private geoError: string | null = null;

  private context: ContextResponse | null = null;
  private contextPromise: Promise<ContextResponse | null> | null = null;
  private contextCtrl: AbortController | null = null;
  private contextMark: ContextMark | null = null;
  private waiters: Array<() => void> = [];

  private photoUrl: string | null = null;
  private wakeLock: WakeLockSentinel | null = null;

  private permissions: LensDebug["permissions"] = null;
  private tierTimings: Partial<Record<Tier, TierTiming>> = {};
  private contextMs: number | null = null;
  private warmState = "not sent";

  // ---- store ---------------------------------------------------------------

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): LensSnapshot => this.snap;
  readonly getServerSnapshot = (): LensSnapshot => INITIAL;

  private patch(partial: Partial<LensSnapshot>): void {
    const next: LensSnapshot = { ...this.snap, ...partial };
    next.status = statusFor(next);
    const keys = Object.keys(next) as Array<keyof LensSnapshot>;
    if (keys.every((k) => next[k] === this.snap[k])) return;
    this.snap = next;
    for (const listener of [...this.listeners]) listener();
  }

  getDebug(): LensDebug {
    const frame = this.run?.frame;
    return {
      phase: this.snap.phase,
      stillness: this.detector.getDebug(),
      permissions: this.permissions,
      position: this.position,
      geoError: this.geoError,
      tiers: { ...this.tierTimings },
      contextMs: this.contextMs,
      warm: this.warmState,
      momentCount: this.context?.moments.length ?? 0,
      frame: frame ? `${frame.width}x${frame.height}` : null,
      seed: this.run?.seed ?? null,
    };
  }

  // ---- lifecycle -----------------------------------------------------------

  attach(els: LensElements): void {
    this.els = els;
    this.layers = [
      { key: "layerA", el: els.layerA, opacity: 0 },
      { key: "layerB", el: els.layerB, opacity: 0 },
    ];
    this.front = null;
    for (const layer of this.layers) layer.el.style.opacity = "0";
    this.applyFilter(0);
    if (new URLSearchParams(window.location.search).get("debug") === "1") this.patch({ debug: true });
  }

  detach(): void {
    this.stop();
    this.els = null;
    this.layers = null;
    this.front = null;
  }

  /**
   * Start button handler. Must be invoked directly from the tap: the motion and orientation
   * permission prompts are issued synchronously, before the first await.
   */
  async start(): Promise<void> {
    const els = this.els;
    if (this.snap.phase !== "IDLE" || !els) return;
    const session = ++this.session;

    const permissions = requestMotionPermissions();
    this.patch({ phase: "STARTING", error: null, cameraError: null });
    // The endpoint can take a while to come up, so warm it while the prompts are on screen.
    this.warm();

    this.permissions = await permissions;
    if (session !== this.session) return;

    let cameraError: string | null = null;
    try {
      await this.camera.start(els.video);
    } catch (err) {
      cameraError = describeError(err);
    }
    if (session !== this.session) {
      this.camera.stop();
      return;
    }

    this.startGeolocation();

    this.patch({ phase: "LIVE", source: cameraError ? "none" : "camera", cameraError });
    this.detector.setFrameSource(cameraError ? null : els.video);
    this.detector.start();
    this.tickTimer = setInterval(this.onTick, 1000);
    document.addEventListener("visibilitychange", this.onVisibility);
    void this.acquireWakeLock();
  }

  /** Start from a library photo: no camera and no motion sensors, only location as a fallback for photos without GPS. */
  async startUpload(file: File): Promise<void> {
    if (this.snap.phase !== "IDLE" || !this.els) return;
    this.session += 1;
    this.patch({ phase: "LIVE", source: "upload", error: null, cameraError: null });
    this.warm();
    this.startGeolocation();
    this.tickTimer = setInterval(this.onTick, 1000);
    await this.uploadPhoto(file);
  }

  /**
   * Opens a saved photo from the journal again so another year can be made from it. Its saved moments come back as
   * history (‹ ›), and new ones are stored under the same photo.
   */
  async reopenSpot(spot: Spot): Promise<void> {
    if (!this.els) return;
    if (this.snap.phase !== "IDLE") this.stop();
    this.session += 1;
    this.patch({ phase: "LIVE", source: "upload", error: null, cameraError: null });
    this.warm();
    this.startGeolocation();
    this.tickTimer = setInterval(this.onTick, 1000);
    const saved = await listMoments([spot.id]).catch(() => []);
    const history: Entry[] = saved
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((m) => ({
        id: m.id,
        sub: -1,
        moment: { id: m.id, year: m.year, title: m.title, caption: m.caption, editPrompt: "" },
        url: URL.createObjectURL(m.image),
      }));
    const url = URL.createObjectURL(spot.original);
    try {
      await this.capture({
        url,
        position: spot.lat !== null && spot.lon !== null ? { lat: spot.lat, lon: spot.lon, accuracy: 50 } : null,
        takenAt: new Date(spot.takenAt),
        spotId: spot.id,
        history,
      });
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  stop(): void {
    this.session += 1;
    this.abortRun();
    this.anim.cancelAll();
    this.clearVisuals();
    this.detector.stop();
    this.detector.setFrameSource(null);
    this.camera.stop();
    if (this.geoWatch !== null) navigator.geolocation.clearWatch(this.geoWatch);
    this.geoWatch = null;
    if (this.tickTimer !== null) clearInterval(this.tickTimer);
    this.tickTimer = null;
    document.removeEventListener("visibilitychange", this.onVisibility);
    this.contextCtrl?.abort();
    this.contextCtrl = null;
    this.contextPromise = null;
    this.contextMark = null;
    this.context = null;
    this.position = null;
    this.geoError = null;
    this.notifyWaiters();
    this.releaseWakeLock();
    if (this.photoUrl) URL.revokeObjectURL(this.photoUrl);
    this.photoUrl = null;
    this.patch({ ...INITIAL, mode: this.snap.mode, debug: this.snap.debug });
  }

  // ---- UI actions ----------------------------------------------------------

  setMode(mode: Mode): void {
    this.patch({ mode });
  }

  toggleDebug(): void {
    this.patch({ debug: !this.snap.debug });
  }

  dismissError(): void {
    this.patch({ error: null });
  }

  /** Desktop fallback: use a picked photo as the scene. */
  async loadPhoto(file: File): Promise<void> {
    const els = this.els;
    if (!els || this.snap.phase === "IDLE" || this.snap.phase === "STARTING") return;
    if (this.snap.phase !== "LIVE") this.reset();
    const url = URL.createObjectURL(file);
    if (!(await loadImage(els.photo, url))) {
      URL.revokeObjectURL(url);
      if (this.photoUrl) els.photo.src = this.photoUrl;
      else els.photo.removeAttribute("src");
      this.patch({ error: `Could not open ${file.name || "that photo"}` });
      return;
    }
    if (this.photoUrl) URL.revokeObjectURL(this.photoUrl);
    this.photoUrl = url;
    this.camera.stop();
    this.detector.setFrameSource(null);
    this.patch({ source: "photo" });
  }

  /** Photo fallback: stands in for the stillness detector. */
  manualHold(): void {
    if (this.snap.source !== "photo" || this.snap.phase !== "LIVE") return;
    this.patch({ manualHold: true });
    this.beginSteadying();
    this.manualTimer = setTimeout(() => {
      this.manualTimer = null;
      if (this.snap.phase === "STEADYING") void this.capture();
    }, HOLD_MS);
  }

  /** Flip between the untouched photo and the generated moment. */
  toggleOriginal(): void {
    if (this.snap.phase !== "REVEALING" || !this.front) return;
    this.setOriginal(!this.originalShown);
  }

  private setOriginal(on: boolean): void {
    if (on === this.originalShown) return;
    this.originalShown = on;
    const front = this.front;
    if (front) void this.anim.to(front.key, front.opacity, on ? 0 : 1, 450, (v) => this.setOpacity(front, v), easeInOut);
    void this.anim.to("filter", this.filterAmount, on ? 0 : 1, 450, (v) => this.applyFilter(v), linear);
    this.patch({ showingOriginal: on });
  }

  /** Step back through the moments already generated from this photo. */
  prevEntry(): void {
    if (this.viewIndex > 0) this.viewEntry(this.viewIndex - 1);
  }

  /** Step forward. Past the newest one, this generates another moment. */
  nextEntry(): void {
    const run = this.run;
    if (!run) return;
    if (this.viewIndex < run.history.length - 1) this.viewEntry(this.viewIndex + 1);
    else this.reroll();
  }

  /** Generate this same photo at a year the user picked. */
  /** `direction` is the hidden custom prompt: extra instructions the moment for this year must follow. */
  goToYear(year: number, direction?: string): void {
    const future = year > new Date().getFullYear();
    const extra = direction?.trim()
      ? `${DIRECTION_MARK}${direction.trim().slice(0, 1000)}`
      : "";
    this.reroll(
      `${future ? "the future year" : "the year"} ${year}. Use exactly the year ${year}${extra}`,
      future ? `Imagining ${year}…` : `Going to ${formatYear(year)}…`,
    );
  }

  private viewEntry(index: number): void {
    const run = this.run;
    const entry = run?.history[index];
    if (!run || !entry || this.snap.phase !== "REVEALING") return;
    run.sub += 1;
    run.ctrl.abort();
    run.ctrl = new AbortController();
    this.viewIndex = index;
    this.setOriginal(false);
    void this.show(run, run.sub, entry.url, 1, 500, entry.moment, undefined, false).catch(() => undefined);
  }

  // ---- journal -------------------------------------------------------------

  /** Stores the moment (and, the first time, its photo) in the on-device journal. A sharper tier overwrites it. */
  private persistEntry(run: Run, entry: Entry): void {
    run.spot ??= this.saveSpot(run);
    const { id, moment, url } = entry;
    void run.spot
      .then(async (spotId) => {
        if (!spotId) return;
        const image = await (await fetch(url)).blob();
        await putMoment({
          id,
          spotId,
          year: moment.year,
          title: moment.title,
          caption: moment.caption,
          image,
          createdAt: Date.now(),
        });
      })
      .catch((err) => console.warn("journal: moment not saved", err));
  }

  private async saveSpot(run: Run): Promise<string | null> {
    const b64 = run.frame?.b64;
    if (!b64) return null;
    const original = await (await fetch(`data:image/jpeg;base64,${b64}`)).blob();
    const pos = run.position ?? this.position;
    const id = newId();
    requestPersistence();
    await putSpot({
      id,
      createdAt: Date.now(),
      takenAt: run.takenAt.getTime(),
      lat: pos ? pos.lat : null,
      lon: pos ? pos.lon : null,
      place: run.place ?? this.snap.place,
      upload: run.upload,
      original,
      thumb: await makeThumb(original),
    });
    return id;
  }

  /** Image URLs for the save sheet's previews: the past image on screen and the untouched photo. */
  savePreviews(): { past: string | null; original: string | null } {
    const img = this.front?.el;
    const b64 = this.run?.frame?.b64;
    return {
      past: img && img.naturalWidth ? img.src : null,
      original: b64 ? `data:image/jpeg;base64,${b64}` : null,
    };
  }

  /**
   * "past" saves the generated image. "both" saves one landscape image with the past on the left and the
   * untouched photo on the right. Every panel is stamped with its year, a title (the era, or the capture
   * date and time), place and coordinates.
   */
  async save(kind: "past" | "both"): Promise<void> {
    try {
      const file = kind === "both" ? await this.renderSideBySide() : await this.renderStamped(false);
      await this.shareOrDownload([file]);
    } catch (err) {
      if (!isAbortError(err)) this.patch({ error: `Save failed: ${describeError(err)}` });
    }
  }

  /** The two panels at the same height, past on the left, with a thin gap between them. */
  private async renderSideBySide(): Promise<File> {
    const [past, original] = await Promise.all([this.stampedCanvas(false), this.stampedCanvas(true)]);
    const h = Math.max(past.height, original.height);
    const scale = (c: HTMLCanvasElement): number => h / c.height;
    const gap = Math.round(h * 0.01);
    const wPast = Math.round(past.width * scale(past));
    const wOrig = Math.round(original.width * scale(original));
    const canvas = document.createElement("canvas");
    canvas.width = wPast + gap + wOrig;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas is unavailable");
    ctx.fillStyle = "#111";
    ctx.fillRect(0, 0, canvas.width, h);
    ctx.drawImage(past, 0, 0, wPast, h);
    ctx.drawImage(original, wPast + gap, 0, wOrig, h);
    const year = this.snap.moment ? formatYear(this.snap.moment.year).replace(" ", "") : "then";
    return this.encode(canvas, `time-lens-${year}-then-and-now.jpg`);
  }

  private async renderStamped(original: boolean): Promise<File> {
    const canvas = await this.stampedCanvas(original);
    const moment = this.snap.moment;
    const run = this.run;
    const yearLabel = original && run ? String(run.takenAt.getFullYear()) : moment ? formatYear(moment.year) : "";
    return this.encode(canvas, `time-lens-${yearLabel.replace(" ", "")}${original ? "-original" : ""}.jpg`);
  }

  private async encode(canvas: HTMLCanvasElement, name: string): Promise<File> {
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
    if (!blob) throw new Error("Could not encode the image");
    return new File([blob], name, { type: "image/jpeg" });
  }

  /** The chosen side drawn onto a canvas with its stamp. */
  private async stampedCanvas(original: boolean): Promise<HTMLCanvasElement> {
    const moment = this.snap.moment;
    const run = this.run;
    if (!moment || !run) throw new Error("Nothing to save yet");
    let source: HTMLImageElement;
    if (original) {
      const b64 = run.frame?.b64;
      if (!b64) throw new Error("The original photo is no longer available");
      source = new Image();
      if (!(await loadImage(source, `data:image/jpeg;base64,${b64}`))) throw new Error("The original photo could not be decoded");
    } else {
      const img = this.front?.el;
      if (!img || !img.naturalWidth) throw new Error("The past image is not ready yet");
      source = img;
    }
    const w = source.naturalWidth;
    const h = source.naturalHeight;
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas is unavailable");
    ctx.drawImage(source, 0, 0, w, h);

    const pos = run.position ?? this.position;
    const where = [this.snap.place, pos ? formatCoords(pos) : null].filter(Boolean).join(" · ") || null;
    const yearLabel = original ? String(run.takenAt.getFullYear()) : formatYear(moment.year);
    const title = original ? formatTakenAt(run.takenAt) : moment.title;
    await drawCaption(ctx, w, h, yearLabel, title, where);
    return canvas;
  }

  private async shareOrDownload(files: File[]): Promise<void> {
    if (navigator.canShare?.({ files })) {
      await navigator.share({ files }); // iOS share sheet has "Save Image" / "Save 2 Images"
      return;
    }
    for (const file of files) {
      const url = URL.createObjectURL(file);
      const a = document.createElement("a");
      a.href = url;
      a.download = file.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    }
  }


  /** Use a photo from the library. Its EXIF position, when present, decides which history is shown. */
  async uploadPhoto(file: File): Promise<void> {
    const phase = this.snap.phase;
    if (!this.els || phase === "IDLE" || phase === "STARTING") return;
    if (phase !== "LIVE") this.reset();
    const { position: gps, takenAt } = await readExifFromJpeg(file);
    const url = URL.createObjectURL(file);
    try {
      if (!gps) {
        this.patch({
          error:
            "This photo has no location, so the history is for where you are now. " +
            "iPhone removes it by default: in the photo picker tap Options and turn Location on.",
        });
      } else {
        this.patch({ error: null });
      }
      await this.capture({
        url,
        position: gps ? { lat: gps.lat, lon: gps.lon, accuracy: 50 } : null,
        takenAt: takenAt ?? (file instanceof File && file.lastModified ? new Date(file.lastModified) : null),
      });
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  /** Camera mode: skip the stillness wait and capture now. */
  shutter(): void {
    if (this.snap.source !== "camera") return;
    if (this.snap.phase === "LIVE" || this.snap.phase === "STEADYING") void this.capture();
  }

  /** Camera mode: drop the frozen frame and go back to the live view. */
  backToLive(): void {
    if (this.snap.phase === "LIVE") return;
    this.reset();
  }

  manualRelease(): void {
    if (this.snap.source !== "photo") return;
    this.reset();
  }

  /** Moment mode: another moment from the same captured frame. */
  reroll(period?: string, label = "Finding another moment…"): void {
    const run = this.run;
    if (!run || run.mode !== "moment" || this.snap.phase !== "REVEALING" || !run.frame) return;
    run.sub += 1;
    run.ctrl.abort();
    run.ctrl = new AbortController();
    run.seed = randomSeed();
    this.setOriginal(false);
    // Back to the aged photo first, so the new moment visibly fades in from the present again.
    const front = this.front;
    if (front) {
      const out = this.anim.to(front.key, front.opacity, 0, REROLL_FADE_OUT_MS, (v) => this.setOpacity(front, v), easeInOut).then(() => undefined);
      this.pendingFade = out;
      void out.then(() => {
        if (this.pendingFade === out) this.pendingFade = null;
      });
    }
    this.patch({ pendingLabel: label, working: true });
    void this.rerollFlow(run, run.sub, period);
  }

  // ---- stillness -----------------------------------------------------------

  private onStillness(event: StillnessEvent): void {
    if (this.snap.source !== "camera") return;
    switch (event) {
      case "still-start":
        if (this.snap.phase === "LIVE") this.beginSteadying();
        break;
      case "still-held":
        if (this.snap.phase === "STEADYING") void this.capture();
        break;
      case "moved":
        // Once the frame is captured it is frozen on screen, so movement no longer matters.
        if (this.snap.phase === "STEADYING") this.reset();
        break;
    }
  }

  private beginSteadying(): void {
    this.patch({ phase: "STEADYING" });
    // Tier 0: the sepia/grain look ramps in over the hold.
    void this.anim.to("filter", this.filterAmount, 1, HOLD_MS, (v) => this.applyFilter(v), linear);
  }

  // ---- capture and reveal --------------------------------------------------

  private stale(run: Run, sub?: number): boolean {
    return this.run !== run || (sub !== undefined && run.sub !== sub);
  }

  private async capture(upload?: {
    url: string;
    position: Position | null;
    takenAt: Date | null;
    spotId?: string; // a saved photo opened again: new moments join it
    history?: Entry[]; // that photo's saved moments
  }): Promise<void> {
    const els = this.els;
    if (!els) return;
    const run: Run = {
      upload: !!upload,
      position: upload?.position ?? null,
      takenAt: upload?.takenAt ?? new Date(),
      history: upload?.history ?? [],
      place: null,
      spot: upload?.spotId ? Promise.resolve(upload.spotId) : null,
      sub: 0,
      ctrl: new AbortController(),
      frame: null,
      seed: randomSeed(),
      mode: this.snap.mode,
      moments: [],
      index: 0,
    };
    this.run = run;
    this.tierTimings = {};
    this.patch({ phase: "CAPTURED" });

    try {
      if (upload && !(await loadImage(els.photo, upload.url))) throw new Error("That photo could not be opened");
      run.frame = await captureFrame(upload || this.snap.source === "photo" ? els.photo : els.video);
    } catch (err) {
      if (!this.stale(run)) this.fail(describeError(err));
      return;
    }
    if (this.stale(run)) return;
    if (this.snap.source === "camera" || upload) {
      // Freeze the captured frame over the live video so the phone can be lowered.
      await loadImage(els.photo, `data:image/jpeg;base64,${run.frame.b64}`);
      if (this.stale(run)) return;
      this.patch({ frozen: true });
    }
    // Tier 0: the photo takes on the aged look while the history and the first image are on their way.
    void this.anim.to("filter", this.filterAmount, 1, CAPTURE_FILTER_MS, (v) => this.applyFilter(v), easeInOut);

    const context = (await this.contextForFrame(run)) ?? (await this.contextForCapture(run));
    if (this.stale(run)) return;
    if (!context) {
      this.reset();
      return;
    }

    run.moments = context.moments;
    run.place = context.place || this.snap.place;
    run.index = run.mode === "timeline" ? 0 : this.pickMomentIndex(context.moments);
    this.patch({ phase: "GENERATING", timelineCount: context.moments.length, timelineIndex: run.index });

    const shown = await this.revealFirst(run);
    if (!shown || this.stale(run, 0)) return;
    if (run.mode === "timeline") await this.timelineFlow(run);
  }

  private pickMomentIndex(moments: Moment[]): number {
    const candidates = moments.map((_, i) => i).filter((i) => moments[i].id !== this.lastMomentId);
    const pool = candidates.length > 0 ? candidates : moments.map((_, i) => i);
    return pool[Math.floor(Math.random() * pool.length)];
  }

  /** Tiers 1 and 2 in parallel. Resolves true once tier 2 is fully shown. */
  private async revealFirst(run: Run): Promise<boolean> {
    const moment = run.moments[run.index];
    const tier1Ctrl = childController(run.ctrl.signal);
    let tier2Landed = false;

    void this.generate(run, moment, 1, tier1Ctrl.signal)
      .then((res) => {
        if (tier2Landed || this.stale(run, 0)) return;
        return this.show(run, 0, res.image, TIER1_OPACITY, TIER1_FADE_MS, moment, () => tier2Landed);
      })
      .catch(() => {
        // Tier 1 is only a preview. Tier 2 reports the error if the endpoint is really down.
      });

    try {
      const res = await this.generate(run, moment, 2, run.ctrl.signal);
      tier2Landed = true;
      tier1Ctrl.abort(); // tier 2 arrived first: skip tier 1
      if (this.stale(run, 0)) return false;
      return await this.show(run, 0, res.image, 1, TIER2_FADE_MS, moment);
    } catch (err) {
      if (!this.stale(run, 0) && !isAbortError(err)) this.fail(describeError(err));
      return false;
    }
  }

  /** Newest to oldest, each from the original frame with the same seed, tier 2 only. */
  private async timelineFlow(run: Run): Promise<void> {
    for (let i = 1; i < run.moments.length; i++) {
      const moment = run.moments[i];
      try {
        const [res] = await Promise.all([
          this.generate(run, moment, 2, run.ctrl.signal),
          sleep(TIMELINE_DWELL_MS, run.ctrl.signal),
        ]);
        if (this.stale(run, 0)) return;
        run.index = i;
        const shown = await this.show(run, 0, res.image, 1, TIER2_FADE_MS, moment);
        if (!shown) return;
      } catch (err) {
        if (!this.stale(run, 0) && !isAbortError(err)) this.patch({ error: describeError(err) });
        return;
      }
    }
  }

  private async rerollFlow(run: Run, sub: number, period?: string): Promise<void> {
    try {
      const context = await this.contextForFrame(run, period);
      if (this.stale(run, sub)) return;
      if (context) run.moments = context.moments;
      run.index = this.pickMomentIndex(run.moments);
      const moment = run.moments[run.index];
      // The current image stays up until the new one is ready, so only tier 2 is requested.
      const res = await this.generate(run, moment, 2, run.ctrl.signal);
      if (this.stale(run, sub)) return;
      await this.show(run, sub, res.image, 1, TIER2_FADE_MS, moment);
    } catch (err) {
      if (!this.stale(run, sub) && !isAbortError(err)) this.patch({ error: describeError(err), pendingLabel: null });
    }
  }

  private async generate(run: Run, moment: Moment, tier: Tier, signal: AbortSignal): Promise<GenerateResponse> {
    const frame = run.frame;
    if (!frame) throw new Error("No captured frame");
    const startedAt = performance.now();
    this.inflight += 1;
    this.patch({ working: true });
    try {
      const res = await postGenerate(
        { image: frame.b64, width: frame.width, height: frame.height, prompt: moment.editPrompt, tier, seed: run.seed },
        signal,
      );
      if (this.run === run) {
        this.tierTimings[tier] = {
          ms: res.ms,
          runpodMs: res.runpodMs,
          clientMs: Math.round(performance.now() - startedAt),
        };
      }
      return res;
    } finally {
      this.inflight -= 1;
      if (this.inflight === 0) this.patch({ working: false });
    }
  }

  /**
   * Cross-fades `url` in on the layer that is not in front. Resolves true when the fade ran to
   * the end and this roll is still current.
   */
  private async show(
    run: Run,
    sub: number,
    url: string,
    target: number,
    ms: number,
    moment: Moment,
    skip?: () => boolean,
    record = true,
  ): Promise<boolean> {
    const layers = this.layers;
    if (!layers) return false;
    const isStale = (): boolean => this.stale(run, sub) || !!skip?.();
    const other = (): Layer => (this.front === layers[0] ? layers[1] : layers[0]);

    let back = other();
    if (back.opacity > 0.001 && this.pendingFade) {
      // That layer is still fading out underneath the current one.
      await this.pendingFade;
      if (isStale()) return false;
      back = other();
    }
    const prev = this.front;
    this.front = back; // reserve before decoding so a concurrent show() takes the other layer

    this.anim.cancel(back.key);
    this.setOpacity(back, 0);
    const loaded = await loadImage(back.el, url);
    if (isStale()) return false;
    if (!loaded) {
      this.front = prev;
      throw new Error("The generated image could not be decoded");
    }

    back.el.style.zIndex = "2";
    if (prev && prev !== back) prev.el.style.zIndex = "1";
    this.lastMomentId = moment.id;
    if (record && target >= 1) {
      const last = run.history[run.history.length - 1];
      let entry: Entry;
      if (last && last.sub === sub && last.moment.year === moment.year && last.moment.title === moment.title) {
        entry = last;
        entry.url = url;
      } else {
        entry = { id: newId(), sub, moment, url };
        run.history.push(entry);
      }
      this.persistEntry(run, entry);
      this.viewIndex = run.history.length - 1;
    }
    this.patch({
      phase: "REVEALING",
      moment,
      timelineIndex: run.index,
      historyIndex: this.viewIndex,
      historyCount: run.history.length,
      pendingLabel: null,
    });

    // While the untouched photo is being shown, new images load underneath without covering it.
    const fade = this.anim.to(back.key, 0, this.originalShown ? 0 : target, ms, (v) => this.setOpacity(back, v), easeInOut);
    if (target >= 1) {
      const settle = fade.then((completed) => {
        if (completed && prev && prev !== back) {
          this.anim.cancel(prev.key);
          this.setOpacity(prev, 0);
        }
      });
      this.pendingFade = settle;
      await settle;
      if (this.pendingFade === settle) this.pendingFade = null;
    }
    return (await fade) && !isStale();
  }

  private setOpacity(layer: Layer, value: number): void {
    layer.opacity = value;
    layer.el.style.opacity = value.toFixed(3);
  }

  private applyFilter(amount: number): void {
    this.filterAmount = amount;
    const els = this.els;
    if (!els) return;
    const css =
      amount <= 0.001
        ? ""
        : `sepia(${(0.85 * amount).toFixed(3)}) contrast(${(1 + 0.18 * amount).toFixed(3)}) ` +
          `brightness(${(1 - 0.06 * amount).toFixed(3)}) saturate(${(1 - 0.25 * amount).toFixed(3)})`;
    els.video.style.filter = css;
    els.photo.style.filter = css;
    els.grain.style.opacity = (GRAIN_MAX_OPACITY * amount).toFixed(3);
    els.grain.style.visibility = amount > 0.001 ? "visible" : "hidden";
  }

  // ---- reset ---------------------------------------------------------------

  private abortRun(): void {
    this.run?.ctrl.abort();
    this.run = null;
    if (this.manualTimer !== null) clearTimeout(this.manualTimer);
    this.manualTimer = null;
  }

  private fail(message: string): void {
    this.reset();
    this.patch({ error: message });
  }

  /** "moved": abort everything, fade the overlay and filter out in 300 ms, back to LIVE. */
  private reset(): void {
    this.abortRun();
    this.originalShown = false;
    this.viewIndex = 0;
    const layers = this.layers;
    if (layers) {
      for (const layer of layers) {
        void this.anim.to(layer.key, layer.opacity, 0, FADE_OUT_MS, (v) => this.setOpacity(layer, v)).then((done) => {
          if (done && !this.run) layer.el.removeAttribute("src");
        });
      }
    }
    void this.anim.to("filter", this.filterAmount, 0, FADE_OUT_MS, (v) => this.applyFilter(v), linear);
    this.front = null;
    this.patch({
      phase: "LIVE",
      moment: null,
      waitingForContext: false,
      manualHold: false,
      frozen: false,
      historyIndex: 0,
      historyCount: 0,
      showingOriginal: false,
      pendingLabel: null,
      timelineIndex: 0,
      timelineCount: 0,
    });
  }

  private clearVisuals(): void {
    if (this.layers) {
      for (const layer of this.layers) {
        this.setOpacity(layer, 0);
        layer.el.removeAttribute("src");
      }
    }
    this.front = null;
    this.pendingFade = null;
    this.applyFilter(0);
    this.els?.photo.removeAttribute("src");
  }

  // ---- geolocation and context ---------------------------------------------

  private startGeolocation(): void {
    const params = new URLSearchParams(window.location.search);
    const lat = Number(params.get("lat"));
    const lon = Number(params.get("lon"));
    if (params.has("lat") && params.has("lon") && Number.isFinite(lat) && Number.isFinite(lon)) {
      // Desktop testing: ?lat=..&lon=.. stands in for GPS.
      this.onPosition({ lat, lon, accuracy: 0 });
      return;
    }
    if (!("geolocation" in navigator)) {
      this.geoError = "Geolocation is not supported by this browser";
      return;
    }
    this.geoWatch = navigator.geolocation.watchPosition(
      (pos) =>
        this.onPosition({ lat: pos.coords.latitude, lon: pos.coords.longitude, accuracy: pos.coords.accuracy }),
      (err) => {
        if (!this.position) {
          this.geoError = err.message || `Geolocation error ${err.code}`;
          this.notifyWaiters();
        }
      },
      { enableHighAccuracy: true, maximumAge: 30000, timeout: 20000 },
    );
  }

  private onPosition(position: Position): void {
    this.position = position;
    this.geoError = null;
    if (!this.contextMark) this.requestContext();
    else this.maybeRefreshContext();
    this.notifyWaiters();
  }

  private readonly onTick = (): void => {
    this.maybeRefreshContext();
  };

  /** Re-request when the user moved >150 m or turned >60 degrees. Only while LIVE. */
  private maybeRefreshContext(): void {
    const mark = this.contextMark;
    const pos = this.position;
    if (this.snap.phase !== "LIVE" || !mark || !pos) return;
    if (performance.now() - mark.at < CONTEXT_MIN_INTERVAL_MS) return;

    const heading = this.detector.getHeading();
    if (mark.heading === null && heading !== null) {
      mark.heading = heading; // first compass reading becomes the baseline
    }
    const moved = distanceMeters(mark.lat, mark.lon, pos.lat, pos.lon) > CONTEXT_MOVE_M;
    const turned =
      mark.heading !== null && heading !== null && angleDelta(mark.heading, heading) > CONTEXT_TURN_DEG;
    if (moved || turned) this.requestContext();
  }

  private requestContext(): void {
    const pos = this.position;
    if (!pos) return;
    this.contextCtrl?.abort();
    const ctrl = new AbortController();
    this.contextCtrl = ctrl;

    const heading = this.detector.getStillHeading();
    this.contextMark = { lat: pos.lat, lon: pos.lon, heading, at: performance.now() };
    this.patch({ contextState: "loading" });

    const startedAt = performance.now();
    const job: Promise<ContextResponse | null> = postContext(
      {
        lat: pos.lat,
        lon: pos.lon,
        accuracy: pos.accuracy,
        heading: heading === null ? null : Math.round(heading),
      },
      ctrl.signal,
    )
      .then((res) => {
        if (this.contextCtrl !== ctrl) return null;
        if (!res || !Array.isArray(res.moments) || res.moments.length === 0) {
          throw new Error("No historical moments were found for this place");
        }
        this.context = res;
        this.contextMs = Math.round(performance.now() - startedAt);
        this.patch({ place: res.place, contextState: "ready" });
        return res;
      })
      .catch((err: unknown) => {
        if (this.contextCtrl !== ctrl || isAbortError(err)) return null;
        this.patch({ contextState: this.context ? "ready" : "error", error: describeError(err) });
        return null;
      })
      .finally(() => {
        if (this.contextPromise === job) this.contextPromise = null;
        this.notifyWaiters();
      });
    this.contextPromise = job;
  }

  /** A fresh random moment whose edit prompt is written from the captured frame itself. */
  private async contextForFrame(run: Run, period?: string): Promise<ContextResponse | null> {
    const pos = run.position ?? this.position;
    const frame = run.frame;
    if (!pos || !frame) return null;
    const heading = run.upload ? null : this.detector.getStillHeading();
    this.patch({ waitingForContext: true });
    try {
      const res = await postContext(
        {
          lat: pos.lat,
          lon: pos.lon,
          accuracy: pos.accuracy,
          heading: heading === null ? null : Math.round(heading),
          image: frame.b64,
          period,
        },
        run.ctrl.signal,
      );
      if (!res || !Array.isArray(res.moments) || res.moments.length === 0) return null;
      return res;
    } catch (err) {
      if (!isAbortError(err)) console.warn("context with photo failed", err);
      return null;
    } finally {
      if (!this.stale(run)) this.patch({ waitingForContext: false });
    }
  }

  /** Context for this hold. Waits for an in-flight request or for the first GPS fix. */
  private async contextForCapture(run: Run): Promise<ContextResponse | null> {
    let retried = false;
    this.patch({ waitingForContext: !this.context || !!this.contextPromise });
    try {
      for (;;) {
        if (this.stale(run)) return null;
        const pending = this.contextPromise;
        if (pending) {
          const res = await pending;
          if (res) return res;
          if (this.stale(run)) return null;
          if (this.contextPromise && this.contextPromise !== pending) continue; // superseded by a newer request
          return this.context; // the refresh failed: fall back to what we had
        }
        if (this.context) return this.context;
        if (this.position) {
          if (retried) return null; // the error is already on screen
          retried = true;
          this.requestContext();
          continue;
        }
        if (this.geoError) {
          this.patch({ error: `Location unavailable: ${this.geoError}` });
          return null;
        }
        await new Promise<void>((resolve) => this.waiters.push(resolve));
      }
    } finally {
      if (!this.stale(run)) this.patch({ waitingForContext: false });
    }
  }

  private notifyWaiters(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const wake of waiters) wake();
  }

  // ---- misc ----------------------------------------------------------------

  private warm(): void {
    this.warmState = "sent";
    postWarm()
      .then(() => {
        this.warmState = "ok";
      })
      .catch((err: unknown) => {
        this.warmState = `failed: ${describeError(err)}`;
      });
  }

  private onCameraLost(message: string): void {
    if (this.snap.source !== "camera") return;
    if (this.snap.phase !== "LIVE") this.reset();
    this.detector.setFrameSource(null);
    this.patch({ source: "none", cameraError: message });
  }

  /** A re-acquire succeeded after the camera had been lost. */
  private onCameraAcquired(): void {
    const els = this.els;
    if (!els || this.snap.source !== "none" || this.snap.phase !== "LIVE") return;
    this.detector.setFrameSource(els.video);
    this.patch({ source: "camera", cameraError: null });
  }

  private readonly onVisibility = (): void => {
    if (document.visibilityState === "visible") {
      void this.acquireWakeLock();
      return;
    }
    const phase = this.snap.phase;
    if (phase !== "LIVE" && phase !== "IDLE" && phase !== "STARTING") this.reset();
  };

  private async acquireWakeLock(): Promise<void> {
    if (this.wakeLock || !("wakeLock" in navigator)) return;
    const session = this.session;
    try {
      const lock = await navigator.wakeLock.request("screen");
      if (session !== this.session) {
        void lock.release().catch(() => undefined);
        return;
      }
      this.wakeLock = lock;
      lock.addEventListener("release", () => {
        if (this.wakeLock === lock) this.wakeLock = null;
      });
    } catch {
      // Not supported, low power mode, or not visible. The app works without it.
    }
  }

  private releaseWakeLock(): void {
    const lock = this.wakeLock;
    this.wakeLock = null;
    if (lock) void lock.release().catch(() => undefined);
  }
}
