// Keyed requestAnimationFrame tweens. Starting a tween on a key replaces the running one.

type Tween = {
  from: number;
  to: number;
  startedAt: number;
  ms: number;
  ease: (t: number) => number;
  apply: (value: number) => void;
  resolve: (completed: boolean) => void;
};

export const linear = (t: number): number => t;
export const easeInOut = (t: number): number => t * t * (3 - 2 * t);

export class Animator {
  private readonly tweens = new Map<string, Tween>();
  private raf = 0;

  /** Resolves true when the tween ran to the end, false when it was replaced or cancelled. */
  to(
    key: string,
    from: number,
    to: number,
    ms: number,
    apply: (value: number) => void,
    ease: (t: number) => number = easeInOut,
  ): Promise<boolean> {
    this.cancel(key);
    if (ms <= 0 || from === to) {
      apply(to);
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      this.tweens.set(key, { from, to, startedAt: performance.now(), ms, ease, apply, resolve });
      if (!this.raf) this.raf = requestAnimationFrame(this.tick);
    });
  }

  cancel(key: string): void {
    const tween = this.tweens.get(key);
    if (!tween) return;
    this.tweens.delete(key);
    tween.resolve(false);
  }

  cancelAll(): void {
    for (const key of [...this.tweens.keys()]) this.cancel(key);
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  private readonly tick = (now: number): void => {
    this.raf = 0;
    for (const [key, tween] of [...this.tweens]) {
      const t = Math.min(1, Math.max(0, (now - tween.startedAt) / tween.ms));
      tween.apply(tween.from + (tween.to - tween.from) * tween.ease(t));
      if (t >= 1 && this.tweens.get(key) === tween) {
        this.tweens.delete(key);
        tween.resolve(true);
      }
    }
    if (this.tweens.size > 0) this.raf = requestAnimationFrame(this.tick);
  };
}
