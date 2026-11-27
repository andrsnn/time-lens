"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { TimeLensEngine, type LensSnapshot } from "./engine";

export type TimeLensBinding = {
  engine: TimeLensEngine;
  state: LensSnapshot;
  videoRef: RefObject<HTMLVideoElement | null>;
  photoRef: RefObject<HTMLImageElement | null>;
  layerARef: RefObject<HTMLImageElement | null>;
  layerBRef: RefObject<HTMLImageElement | null>;
  grainRef: RefObject<HTMLDivElement | null>;
};

/**
 * Binds the Time Lens engine (state machine, camera, stillness, fetches, overlay animation) to
 * the five stage elements. The engine is created once and torn down on unmount: tracks stopped,
 * listeners removed, rAF cancelled, fetches aborted.
 */
export function useTimeLens(): TimeLensBinding {
  const [engine] = useState(() => new TimeLensEngine());
  const state = useSyncExternalStore(engine.subscribe, engine.getSnapshot, engine.getServerSnapshot);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const photoRef = useRef<HTMLImageElement | null>(null);
  const layerARef = useRef<HTMLImageElement | null>(null);
  const layerBRef = useRef<HTMLImageElement | null>(null);
  const grainRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!videoRef.current || !photoRef.current || !layerARef.current || !layerBRef.current || !grainRef.current) return;
    engine.attach({
      video: videoRef.current,
      photo: photoRef.current,
      layerA: layerARef.current,
      layerB: layerBRef.current,
      grain: grainRef.current,
    });
    return () => engine.detach();
  }, [engine]);

  return { engine, state, videoRef, photoRef, layerARef, layerBRef, grainRef };
}
