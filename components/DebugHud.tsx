"use client";

import { useEffect, useState } from "react";
import type { LensDebug, TimeLensEngine } from "@/lib/client/engine";
import type { Tier } from "@/lib/types";

const TIERS: Tier[] = [1, 2, 3];

function num(value: number | null, digits: number): string {
  return value === null ? "–" : value.toFixed(digits);
}

export function DebugHud({ engine }: { engine: TimeLensEngine }) {
  const [info, setInfo] = useState<LensDebug | null>(null);

  useEffect(() => {
    const timer = setInterval(() => setInfo(engine.getDebug()), 200);
    return () => clearInterval(timer);
  }, [engine]);

  if (!info) return null;
  const s = info.stillness;
  const perms = info.permissions;

  return (
    <pre className="debug-hud" data-no-tap>
      {[
        `state    ${info.phase} / ${s.state} (${s.source})`,
        `rot      ${num(s.rotation, 2)} deg/s`,
        `accel    ${num(s.accel, 3)} m/s2`,
        `diff     ${num(s.frameDiff, 2)}`,
        `heading  ${num(s.heading, 0)} (acc ${num(s.headingAccuracy, 0)})`,
        info.position
          ? `gps      ${info.position.lat.toFixed(5)}, ${info.position.lon.toFixed(5)} ±${info.position.accuracy.toFixed(0)} m`
          : `gps      ${info.geoError ?? "waiting"}`,
        `perms    motion ${perms?.motion ?? "–"}, orient ${perms?.orientation ?? "–"}`,
        `context  ${info.momentCount} moments, ${info.contextMs === null ? "–" : `${info.contextMs} ms`}`,
        `warm     ${info.warm}`,
        `frame    ${info.frame ?? "–"} seed ${info.seed ?? "–"}`,
        ...TIERS.map((tier) => {
          const t = info.tiers[tier];
          return `tier ${tier}   ${t ? `${t.ms} ms api, ${t.runpodMs} ms runpod, ${t.clientMs} ms client` : "–"}`;
        }),
      ].join("\n")}
    </pre>
  );
}
