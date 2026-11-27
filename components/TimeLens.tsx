"use client";

import { useEffect, useRef, useState, type ChangeEvent, type MouseEvent } from "react";
import { formatYear } from "@/lib/client/engine";
import { useTimeLens } from "@/lib/client/useTimeLens";
import { DebugHud } from "./DebugHud";
import { Hero } from "./Hero";
import { Journal } from "./Journal";
import { ProgressRing } from "./ProgressRing";
import { RevealControls } from "./RevealControls";

const AUTO_HIDE_MS = 5000;
const TRIPLE_TAP_MS = 600;
const REROLL_DELAY_MS = 320;

export function TimeLens() {
  const { engine, state, videoRef, photoRef, layerARef, layerBRef, grainRef } = useTimeLens();
  const taps = useRef<number[]>([]);
  const rerollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [clean, setClean] = useState(false); // the photo with no interface over it
  const [expanded, setExpanded] = useState(false); // full caption
  const [journal, setJournal] = useState(false); // saved places, map and murals
  const revealingRef = useRef(false);
  const lastTouch = useRef(0);
  const panelOpen = useRef(false);

  // iOS ignores user-scalable=no, so pinch zoom is blocked here.
  useEffect(() => {
    const block = (event: Event): void => event.preventDefault();
    document.addEventListener("gesturestart", block);
    return () => {
      document.removeEventListener("gesturestart", block);
      if (rerollTimer.current !== null) clearTimeout(rerollTimer.current);
    };
  }, []);

  const idle = state.phase === "IDLE" || state.phase === "STARTING";
  const revealing = state.phase === "REVEALING" && state.moment !== null;
  useEffect(() => {
    revealingRef.current = revealing;
  }, [revealing]);
  // A new generation brings the controls back so its label is visible.
  const hideUi = clean && revealing && !state.pendingLabel;
  const settled = revealing && !state.working && !state.waitingForContext;

  // Once a moment has settled, the controls slide away after a pause unless the user is using them.
  useEffect(() => {
    if (!settled || clean) return;
    const check = (): void => {
      if (panelOpen.current || performance.now() - lastTouch.current < AUTO_HIDE_MS) {
        timer = setTimeout(check, 1000);
        return;
      }
      setClean(true);
    };
    let timer = setTimeout(check, AUTO_HIDE_MS);
    return () => clearTimeout(timer);
  }, [settled, clean]);

  const onRootClick = (event: MouseEvent<HTMLElement>): void => {
    const now = performance.now();
    taps.current = [...taps.current.filter((t) => now - t < TRIPLE_TAP_MS), now];
    if (rerollTimer.current !== null) {
      clearTimeout(rerollTimer.current);
      rerollTimer.current = null;
    }
    if (taps.current.length >= 3) {
      taps.current = [];
      engine.toggleDebug();
      return;
    }
    const target = event.target;
    if (target instanceof Element && target.closest("button, label, input, [data-no-tap]")) return;
    // Delayed so a triple-tap does not also toggle. A tap on the photo shows it without the interface.
    rerollTimer.current = setTimeout(() => {
      rerollTimer.current = null;
      if (revealingRef.current) setClean((c) => !c);
    }, REROLL_DELAY_MS);
  };

  const onUploadPhoto = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) void engine.uploadPhoto(file);
  };

  const onPickPhoto = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) void engine.loadPhoto(file);
  };

  const ring =
    state.phase === "STEADYING" ? (
      <ProgressRing key="fill" variant="fill" durationMs={1000} />
    ) : state.phase === "CAPTURED" || state.phase === "GENERATING" || state.working ? (
      <ProgressRing key="spin" variant="spin" durationMs={900} />
    ) : null;

  return (
    <main className="lens-root" onClick={onRootClick} onPointerDown={() => (lastTouch.current = performance.now())}>
      <div className="stage">
        <video ref={videoRef} className="layer" autoPlay playsInline muted />
        {/* The overlay layers are driven imperatively with data: URLs, so next/image does not apply. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img ref={photoRef} className="layer" alt="" hidden={state.source !== "photo" && !state.frozen} />
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img ref={layerARef} className="layer overlay" alt="" />
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img ref={layerBRef} className="layer overlay" alt="" />
        <div ref={grainRef} className="layer grain" />
      </div>

      {idle ? (
        <Hero
          starting={state.phase === "STARTING"}
          onStart={() => void engine.start()}
          onUpload={(file) => void engine.startUpload(file)}
          onPlaces={() => setJournal(true)}
        />
      ) : (
        <>
          <header className="top-bar" data-hidden={hideUi}>
            {state.place && !revealing ? <p className="place">{state.place}</p> : null}
            <button type="button" className="places-button" aria-label="Your places" onClick={() => setJournal(true)}>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 0 1 13 0c0 5.4-6.5 11-6.5 11z" />
                <circle cx="12" cy="10" r="2.4" />
              </svg>
            </button>
          </header>

          {state.source === "none" ? (
            <section className="fallback" data-no-tap>
              <p className="fallback-title">Camera unavailable</p>
              {state.cameraError ? <p className="fallback-error">{state.cameraError}</p> : null}
              <label className="pill-button">
                Choose a photo
                <input type="file" accept="image/*" className="sr-only" onChange={onPickPhoto} />
              </label>
            </section>
          ) : null}

          <footer className="bottom-bar" data-hidden={hideUi} data-reveal={revealing}>
            {revealing && state.moment ? (
              state.showingOriginal ? (
                <div className="moment" key="today">
                  <p className="moment-year">{new Date().getFullYear()}</p>
                  <p className="moment-title">Today</p>
                </div>
              ) : (
                <div className="moment" key={`${state.moment.year}-${state.moment.title}`}>
                  <p className="moment-year">{formatYear(state.moment.year)}</p>
                  <p className="moment-title">{state.moment.title}</p>
                  <p className="moment-caption" data-no-tap data-expanded={expanded} onClick={() => setExpanded((e) => !e)}>
                    {state.moment.caption}
                  </p>
                </div>
              )
            ) : null}

            {revealing ? (
              <RevealControls
                engine={engine}
                state={state}
                onPanelChange={(open) => (panelOpen.current = open)}
              />
            ) : null}

            <div className="status" role="status" hidden={revealing && !ring && !state.pendingLabel}>
              {ring}
              <span>{state.status}</span>
            </div>

            {state.source === "camera" ? (
              <div className="photo-controls">
                {state.phase === "LIVE" || state.phase === "STEADYING" ? (
                  <button type="button" className="pill-button" onClick={() => engine.shutter()}>
                    Capture now
                  </button>
                ) : (
                  !revealing ? (
                    <button type="button" className="pill-button pill-quiet" onClick={() => engine.backToLive()}>
                      Back to camera
                    </button>
                  ) : null
                )}
              </div>
            ) : null}

            {state.source === "upload" && state.phase === "LIVE" ? (
              <div className="photo-controls">
                <label className="pill-button">
                  Choose a photo
                  <input type="file" accept="image/*" className="sr-only" onChange={onUploadPhoto} />
                </label>
                <button type="button" className="pill-button pill-quiet" onClick={() => engine.stop()}>
                  Back
                </button>
              </div>
            ) : null}

            {state.source === "photo" ? (
              <div className="photo-controls">
                <button
                  type="button"
                  className="pill-button"
                  onClick={() => (state.manualHold ? engine.manualRelease() : engine.manualHold())}
                >
                  {state.manualHold ? "Release" : "Hold still"}
                </button>
                <label className="pill-button pill-quiet">
                  Change photo
                  <input type="file" accept="image/*" className="sr-only" onChange={onPickPhoto} />
                </label>
              </div>
            ) : null}
          </footer>
        </>
      )}

      {hideUi ? <p className="clean-hint">Tap to bring the controls back</p> : null}

      {state.error ? (
        <div className="toast" role="alert" data-no-tap>
          <p className="toast-text">{state.error}</p>
          <button type="button" className="toast-close" aria-label="Dismiss" onClick={() => engine.dismissError()}>
            ×
          </button>
        </div>
      ) : null}

      {state.debug ? <DebugHud engine={engine} /> : null}

      {journal ? (
        <Journal
          onClose={() => setJournal(false)}
          onReimagine={(spot) => {
            setJournal(false);
            setClean(false);
            void engine.reopenSpot(spot);
          }}
        />
      ) : null}
    </main>
  );
}
