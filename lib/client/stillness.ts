// Stillness detection (PLAN.md D5).
//
// Primary signal: gyro + accelerometer, EMA smoothed, with hysteresis.
//   still: rotation < 4 deg/s AND accel < 0.35 m/s^2, held for 1500 ms
//   moved: rotation > 12 deg/s OR accel > 1.0 m/s^2, sustained for 150 ms
// Fallback (no motion events, permission denied, or rotationRate null) and capture veto:
//   64x48 grayscale frame differencing at 8 Hz
//   still: mean abs diff < 4, moved: > 10 on two consecutive frames

export type StillnessEvent = "still-start" | "still-held" | "moved";
export type StillnessState = "moving" | "settling" | "held";
export type StillnessSource = "sensor" | "frame" | "none";
export type PermissionOutcome = "granted" | "denied" | "unsupported" | "error";

export type StillnessDebug = {
  state: StillnessState;
  source: StillnessSource;
  rotation: number | null; // deg/s, smoothed
  accel: number | null; // m/s^2, smoothed
  frameDiff: number | null; // mean abs diff, 0-255
  heading: number | null;
  headingAccuracy: number | null;
};

const EMA_ALPHA = 0.2;
const GRAVITY_ALPHA = 0.05;
const STILL_ROT = 10;
const STILL_ACC = 0.6;
const MOVED_ROT = 30;
const MOVED_ACC = 2.5;
const HOLD_MS = 1000;
const SUSTAIN_MS = 150;
const SENSOR_STALE_MS = 1000;
const DIFF_W = 64;
const DIFF_H = 48;
const DIFF_INTERVAL_MS = 125; // 8 Hz
const DIFF_STILL = 4;
const DIFF_MOVED = 10;
const DIFF_CONSECUTIVE = 2;
const COMPASS_MAX_ACCURACY = 25;

type Level = "still" | "mid" | "moved";

// iOS-only APIs, declared narrowly.
interface PermissionRequestable {
  requestPermission?: () => Promise<"granted" | "denied">;
}
interface CompassOrientationEvent extends DeviceOrientationEvent {
  readonly webkitCompassHeading?: number;
  readonly webkitCompassAccuracy?: number;
}

function sensorEventClass(name: "DeviceMotionEvent" | "DeviceOrientationEvent"): PermissionRequestable | undefined {
  const holder = window as unknown as Partial<Record<typeof name, PermissionRequestable>>;
  return holder[name];
}

async function settle(request: Promise<"granted" | "denied"> | null): Promise<PermissionOutcome> {
  if (!request) return "unsupported";
  try {
    return (await request) === "granted" ? "granted" : "denied";
  } catch {
    return "error";
  }
}

/**
 * Must be called synchronously from a tap handler. Both requestPermission() calls are
 * issued before anything is awaited so they share the same user gesture.
 */
export function requestMotionPermissions(): Promise<{ motion: PermissionOutcome; orientation: PermissionOutcome }> {
  const call = (target: PermissionRequestable | undefined): Promise<"granted" | "denied"> | null => {
    if (typeof target?.requestPermission !== "function") return null;
    try {
      return target.requestPermission();
    } catch (err) {
      return Promise.reject(err);
    }
  };
  const motion = call(sensorEventClass("DeviceMotionEvent"));
  const orientation = call(sensorEventClass("DeviceOrientationEvent"));
  return Promise.all([settle(motion), settle(orientation)]).then(([m, o]) => ({ motion: m, orientation: o }));
}

export function angleDelta(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

function ema(prev: number | null, next: number, alpha = EMA_ALPHA): number {
  return prev === null ? next : prev + alpha * (next - prev);
}

export class StillnessDetector {
  private running = false;
  private state: StillnessState = "moving";
  private activeSource: StillnessSource = "none";

  // sensors
  private rotation: number | null = null;
  private accel: number | null = null;
  private gravity: [number, number, number] | null = null;
  private lastSensorAt = -Infinity;

  // hysteresis bookkeeping
  private stillSince = 0;
  private nonStillSince: number | null = null;
  private nonStillCount = 0;
  private movedSince: number | null = null;
  private movedCount = 0;

  // frame differencing
  private frameSource: HTMLVideoElement | null = null;
  private diffTimer: ReturnType<typeof setInterval> | null = null;
  private diffCanvas: HTMLCanvasElement | null = null;
  private diffCtx: CanvasRenderingContext2D | null = null;
  private prevGray: Uint8Array | null = null;
  private frameDiff: number | null = null;
  private recentDiffs: number[] = [];

  // compass
  private headingSin: number | null = null;
  private headingCos: number | null = null;
  private headingAccuracy: number | null = null;
  private windowSin = 0;
  private windowCos = 0;
  private windowCount = 0;

  constructor(private readonly onEvent: (event: StillnessEvent) => void) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.resetMachine();
    window.addEventListener("devicemotion", this.onMotion);
    window.addEventListener("deviceorientation", this.onOrientation);
    this.diffTimer = setInterval(this.onDiffTick, DIFF_INTERVAL_MS);
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    window.removeEventListener("devicemotion", this.onMotion);
    window.removeEventListener("deviceorientation", this.onOrientation);
    if (this.diffTimer !== null) clearInterval(this.diffTimer);
    this.diffTimer = null;
    this.prevGray = null;
    this.frameDiff = null;
    this.recentDiffs = [];
    this.rotation = null;
    this.accel = null;
    this.gravity = null;
    this.lastSensorAt = -Infinity;
    this.activeSource = "none";
    this.state = "moving";
  }

  /** The playing camera <video>, or null when there is none (photo fallback). */
  setFrameSource(video: HTMLVideoElement | null): void {
    this.frameSource = video;
    this.prevGray = null;
    this.frameDiff = null;
    this.recentDiffs = [];
  }

  /** Latest smoothed compass heading in degrees, or null. */
  getHeading(): number | null {
    if (this.headingSin === null || this.headingCos === null) return null;
    return toDegrees(this.headingSin, this.headingCos);
  }

  /** Heading averaged over the current still window. Falls back to the latest heading. */
  getStillHeading(): number | null {
    if (this.state !== "moving" && this.windowCount > 0) {
      return toDegrees(this.windowSin, this.windowCos);
    }
    return this.getHeading();
  }

  getDebug(): StillnessDebug {
    return {
      state: this.state,
      source: this.activeSource,
      rotation: this.rotation,
      accel: this.accel,
      frameDiff: this.frameDiff,
      heading: this.getHeading(),
      headingAccuracy: this.headingAccuracy,
    };
  }

  // ---- sensors -------------------------------------------------------------

  private readonly onMotion = (event: DeviceMotionEvent): void => {
    const r = event.rotationRate;
    // rotationRate null (desktop, or permission denied) means frame differencing takes over.
    if (!r || r.alpha === null || r.beta === null || r.gamma === null) return;

    const now = performance.now();
    const fresh = now - this.lastSensorAt > SENSOR_STALE_MS;
    const rotation = Math.hypot(r.alpha, r.beta, r.gamma);
    const accel = this.linearAccel(event, fresh);

    this.rotation = fresh ? rotation : ema(this.rotation, rotation);
    this.accel = fresh ? accel : ema(this.accel, accel);
    this.lastSensorAt = now;

    let level: Level = "mid";
    if (this.rotation > MOVED_ROT || this.accel > MOVED_ACC) level = "moved";
    else if (this.rotation < STILL_ROT && this.accel < STILL_ACC) level = "still";
    this.step(level, now, "sensor");
  };

  private linearAccel(event: DeviceMotionEvent, fresh: boolean): number {
    const a = event.acceleration;
    if (a && a.x !== null && a.y !== null && a.z !== null) {
      return Math.hypot(a.x, a.y, a.z);
    }
    // No gravity-free reading: subtract a slow-moving gravity estimate instead.
    const g = event.accelerationIncludingGravity;
    if (!g || g.x === null || g.y === null || g.z === null) return 0;
    if (!this.gravity || fresh) {
      this.gravity = [g.x, g.y, g.z];
      return 0;
    }
    const [gx, gy, gz] = this.gravity;
    this.gravity = [
      gx + GRAVITY_ALPHA * (g.x - gx),
      gy + GRAVITY_ALPHA * (g.y - gy),
      gz + GRAVITY_ALPHA * (g.z - gz),
    ];
    return Math.hypot(g.x - this.gravity[0], g.y - this.gravity[1], g.z - this.gravity[2]);
  }

  private readonly onOrientation = (event: DeviceOrientationEvent): void => {
    const e = event as CompassOrientationEvent;
    let heading: number | null = null;
    let accuracy: number | null = null;
    if (typeof e.webkitCompassHeading === "number" && Number.isFinite(e.webkitCompassHeading)) {
      accuracy = typeof e.webkitCompassAccuracy === "number" ? e.webkitCompassAccuracy : null;
      if (accuracy !== null && (accuracy < 0 || accuracy > COMPASS_MAX_ACCURACY)) {
        this.headingAccuracy = accuracy;
        return;
      }
      heading = e.webkitCompassHeading;
    } else if (event.absolute && event.alpha !== null) {
      heading = (360 - event.alpha) % 360; // non-iOS browsers
    }
    if (heading === null) return;

    const rad = (heading * Math.PI) / 180;
    const s = Math.sin(rad);
    const c = Math.cos(rad);
    this.headingSin = ema(this.headingSin, s);
    this.headingCos = ema(this.headingCos, c);
    this.headingAccuracy = accuracy;
    if (this.state !== "moving") {
      this.windowSin += s;
      this.windowCos += c;
      this.windowCount += 1;
    }
  };

  // ---- frame differencing --------------------------------------------------

  private readonly onDiffTick = (): void => {
    const diff = this.sampleDiff();
    if (diff === null) return;
    this.frameDiff = diff;
    this.recentDiffs.push(diff);
    if (this.recentDiffs.length > DIFF_CONSECUTIVE) this.recentDiffs.shift();

    const now = performance.now();
    if (now - this.lastSensorAt <= SENSOR_STALE_MS) return; // sensors are the primary signal
    const level: Level = diff > DIFF_MOVED ? "moved" : diff < DIFF_STILL ? "still" : "mid";
    this.step(level, now, "frame");
  };

  private sampleDiff(): number | null {
    const video = this.frameSource;
    if (!video || video.readyState < 2 || video.videoWidth === 0 || document.visibilityState !== "visible") {
      this.prevGray = null;
      return null;
    }
    if (!this.diffCtx) {
      this.diffCanvas = document.createElement("canvas");
      this.diffCanvas.width = DIFF_W;
      this.diffCanvas.height = DIFF_H;
      this.diffCtx = this.diffCanvas.getContext("2d", { willReadFrequently: true });
      if (!this.diffCtx) return null;
    }
    let data: Uint8ClampedArray;
    try {
      this.diffCtx.drawImage(video, 0, 0, DIFF_W, DIFF_H);
      data = this.diffCtx.getImageData(0, 0, DIFF_W, DIFF_H).data;
    } catch {
      return null;
    }
    const gray = new Uint8Array(DIFF_W * DIFF_H);
    for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
      gray[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
    }
    const prev = this.prevGray;
    this.prevGray = gray;
    if (!prev) return null;
    let sum = 0;
    for (let i = 0; i < gray.length; i++) sum += Math.abs(gray[i] - prev[i]);
    return sum / gray.length;
  }

  // ---- hysteresis state machine -------------------------------------------

  private resetMachine(): void {
    this.state = "moving";
    this.nonStillSince = null;
    this.nonStillCount = 0;
    this.movedSince = null;
    this.movedCount = 0;
  }

  private step(level: Level, now: number, source: Exclude<StillnessSource, "none">): void {
    if (!this.running) return;
    if (source !== this.activeSource) {
      this.activeSource = source;
      this.nonStillSince = null;
      this.nonStillCount = 0;
      this.movedSince = null;
      this.movedCount = 0;
    }

    if (level === "still") {
      this.nonStillSince = null;
      this.nonStillCount = 0;
    } else {
      this.nonStillSince ??= now;
      this.nonStillCount += 1;
    }
    if (level === "moved") {
      this.movedSince ??= now;
      this.movedCount += 1;
    } else {
      this.movedSince = null;
      this.movedCount = 0;
    }

    const sustained = (since: number | null, count: number): boolean =>
      source === "sensor" ? since !== null && now - since >= SUSTAIN_MS : count >= DIFF_CONSECUTIVE;

    switch (this.state) {
      case "moving":
        if (level === "still") {
          this.state = "settling";
          this.stillSince = now;
          this.windowSin = 0;
          this.windowCos = 0;
          this.windowCount = 0;
          this.onEvent("still-start");
        }
        break;
      case "settling":
        // Hand tremor sits between the still and moved thresholds. Only a sustained swing resets.
        if (sustained(this.movedSince, this.movedCount)) {
          this.state = "moving";
          this.onEvent("moved");
        } else if (level !== "moved" && now - this.stillSince >= HOLD_MS) {
          this.state = "held";
          this.onEvent("still-held");
        }
        break;
      case "held":
        // Only the (higher) moved thresholds end a hold.
        if (sustained(this.movedSince, this.movedCount)) {
          this.state = "moving";
          this.onEvent("moved");
        }
        break;
    }
  }
}

function toDegrees(sin: number, cos: number): number {
  const deg = (Math.atan2(sin, cos) * 180) / Math.PI;
  return (deg + 360) % 360;
}
