"use client";

import { useEffect, useRef, useState } from "react";

type Scene = { n: number; place: string; year: number; era: string };

// Made with Time Lens itself from Wikimedia Commons photos (credits at the bottom of the screen).
const SCENES: Scene[] = [
  { n: 1, place: "The Embarcadero, San Francisco", year: 1880, era: "Before the Ferry Building" },
  { n: 2, place: "Tennessee River, Chattanooga", year: 1750, era: "Cherokee river crossing" },
  { n: 4, place: "Brooklyn Bridge, New York", year: 1935, era: "Night traffic on the East River" },
  { n: 3, place: "Walnut Street Bridge, Chattanooga", year: 1935, era: "The Depression years" },
];

const NOW_MS = 1600; // the present-day photo holds
const FADE_MS = 3200; // it falls back through time
const THEN_MS = 2600; // the past holds
const THIS_YEAR = new Date().getFullYear();

type Props = { starting: boolean; onStart: () => void; onUpload: (file: File) => void; onPlaces: () => void };

export function Hero({ starting, onStart, onUpload, onPlaces }: Props) {
  const [index, setIndex] = useState(0);
  const [past, setPast] = useState(false);
  const yearRef = useRef<HTMLSpanElement | null>(null);
  const scene = SCENES[index];

  // now -> fade to the past -> hold -> next scene
  useEffect(() => {
    const toPast = setTimeout(() => setPast(true), NOW_MS);
    const next = setTimeout(() => {
      setPast(false);
      setIndex((i) => (i + 1) % SCENES.length);
    }, NOW_MS + FADE_MS + THEN_MS);
    return () => {
      clearTimeout(toPast);
      clearTimeout(next);
    };
  }, [index]);

  // The year counts down while the photo fades.
  useEffect(() => {
    const el = yearRef.current;
    if (!el) return;
    if (!past) {
      el.textContent = String(THIS_YEAR);
      return;
    }
    const startedAt = performance.now();
    let raf = 0;
    const tick = (now: number) => {
      const t = Math.min(1, (now - startedAt) / FADE_MS);
      const eased = 1 - (1 - t) ** 3;
      el.textContent = String(Math.round(THIS_YEAR - (THIS_YEAR - scene.year) * eased));
      if (t < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [past, scene.year]);

  return (
    <section className="hero">
      <div className="hero-stage" aria-hidden="true">
        {SCENES.map((s, i) => (
          <div key={s.n} className="hero-scene" data-active={i === index}>
            {/* Static demo images: next/image adds nothing for a full-bleed cross-fade. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img className="hero-img" src={`/hero/${s.n}-now.jpg`} alt="" />
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img className="hero-img hero-then" src={`/hero/${s.n}-then.jpg`} alt="" data-on={i === index && past} />
          </div>
        ))}
        <div className="hero-shade" />
        <div className="hero-frame" />
      </div>

      <div className="hero-readout" aria-hidden="true">
        <span ref={yearRef} className="hero-year">
          {THIS_YEAR}
        </span>
        <span className="hero-place">{scene.place}</span>
        <span className="hero-era" data-on={past}>
          {scene.era}
        </span>
      </div>

      <div className="hero-copy">
        <h1 className="hero-title">Time Lens</h1>
        <p className="hero-text">Point your camera at any place. Hold still. Watch it slip back through time.</p>
        <button type="button" className="start-button" disabled={starting} onClick={onStart}>
          {starting ? "Starting…" : "Open the lens"}
        </button>
        <label className="hero-upload">
          or upload a photo
          <input
            type="file"
            accept="image/*"
            className="sr-only"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) onUpload(file);
            }}
          />
        </label>
        <button type="button" className="hero-places" onClick={onPlaces}>
          Your places
        </button>
        <p className="hero-note">Real history for wherever you are standing. Save what you find.</p>
        <details className="hero-credits">
          <summary>Photo credits</summary>
          Present-day photos from Wikimedia Commons: JaGa (CC BY-SA 4.0), Snickersnack30 (CC BY-SA 3.0), Stephen
          Matthew Milligan (CC BY-SA 3.0), Martin St-Amant (CC BY 3.0). Cropped, and the past versions were generated
          from them by Time Lens.
        </details>
      </div>
    </section>
  );
}
