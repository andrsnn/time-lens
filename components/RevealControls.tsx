"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { formatYear, type LensSnapshot, type TimeLensEngine } from "@/lib/client/engine";

const THIS_YEAR = new Date().getFullYear();
const DIAL_MIN = 1400;
const DIAL_MAX = 3000; // past today the server imagines the future
const PX_PER_YEAR = 8;
const SECRET_TAPS = 10; // taps on the dial's year that open the custom prompt
const SECRET_GAP_MS = 1500;

type Props = { engine: TimeLensEngine; state: LensSnapshot; onPanelChange: (open: boolean) => void };

/**
 * Shown once a moment is on screen. Two rows: step between moments and flip then/now, then Year, Save and
 * the source action. Save stores whichever side is showing. Tapping the photo hides all of it.
 */
export function RevealControls({ engine, state, onPanelChange }: Props) {
  const [dial, setDialState] = useState(false);
  const [saving, setSavingState] = useState(false);
  const [direction, setDirection] = useState<string | null>(null); // hidden custom prompt, null until unlocked
  const setDial = (open: boolean): void => {
    setDialState(open);
    onPanelChange(open);
  };
  const setSaving = (open: boolean): void => {
    setSavingState(open);
    onPanelChange(open);
  };
  const moment = state.moment;
  if (!moment) return null;
  const busy = state.working || state.waitingForContext;

  if (dial) {
    return (
      <div className="reveal" data-no-tap>
        <YearDial
          initial={moment.year}
          direction={direction}
          onDirection={setDirection}
          onCancel={() => setDial(false)}
          onPick={(year) => {
            setDial(false);
            engine.goToYear(year, direction ?? undefined);
          }}
        />
      </div>
    );
  }

  return (
    <div className="reveal" data-no-tap>
      <div className="reveal-row reveal-nav">
        <button
          type="button"
          className="round-button"
          aria-label="Previous moment"
          disabled={state.historyIndex <= 0}
          onClick={() => engine.prevEntry()}
        >
          ‹
        </button>
        <div className="flip" role="group" aria-label="Then and now">
          <button type="button" className="flip-side" aria-pressed={state.showingOriginal} onClick={() => state.showingOriginal || engine.toggleOriginal()}>
            {THIS_YEAR}
          </button>
          <button type="button" className="flip-side" aria-pressed={!state.showingOriginal} onClick={() => state.showingOriginal && engine.toggleOriginal()}>
            {formatYear(moment.year)}
          </button>
        </div>
        <button type="button" className="round-button" aria-label="Next moment" disabled={busy} onClick={() => engine.nextEntry()}>
          ›
        </button>
      </div>
      <div className="tool-row">
        <button type="button" className="tool-button" disabled={busy} onClick={() => setDial(true)}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="9" />
            <path d="M12 7v5l3 2" />
          </svg>
          Year
        </button>
        <button type="button" className="tool-button" onClick={() => setSaving(true)}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 3v12M7 10l5 5 5-5M5 20h14" />
          </svg>
          Save
        </button>
        {state.source === "upload" ? (
          <>
            <label className="tool-button">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <rect x="3.5" y="5" width="17" height="14" rx="2" />
                <path d="M3.5 16l5-5 4 4 3-3 5 5" />
              </svg>
              New photo
              <input
                type="file"
                accept="image/*"
                className="sr-only"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) void engine.uploadPhoto(file);
                }}
              />
            </label>
            <button type="button" className="tool-button" onClick={() => engine.stop()}>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
              Done
            </button>
          </>
        ) : state.source === "camera" ? (
          <button type="button" className="tool-button" onClick={() => engine.backToLive()}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M4 8h3l2-3h6l2 3h3v11H4z" />
              <circle cx="12" cy="13" r="3.5" />
            </svg>
            Camera
          </button>
        ) : null}
      </div>
      {saving ? <SaveSheet engine={engine} year={formatYear(moment.year)} onClose={() => setSaving(false)} /> : null}
    </div>
  );
}

type SaveSheetProps = { engine: TimeLensEngine; year: string; onClose: () => void };

/** Bottom sheet: save the past image alone, or with the original photo. Both come stamped with year and place. */
function SaveSheet({ engine, year, onClose }: SaveSheetProps) {
  const [previews] = useState(() => engine.savePreviews());
  const [busy, setBusy] = useState<"past" | "both" | null>(null);
  const thisYear = String(new Date().getFullYear());

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const pick = async (kind: "past" | "both"): Promise<void> => {
    if (busy) return;
    setBusy(kind);
    try {
      await engine.save(kind);
    } finally {
      setBusy(null);
      onClose();
    }
  };

  return createPortal(
    <div className="sheet-backdrop" data-no-tap onClick={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="sheet" role="dialog" aria-modal="true" aria-label="Save">
        <div className="sheet-grip" />
        <p className="sheet-title">Save</p>
        <p className="sheet-sub">Stamped with the year and location</p>

        <button type="button" className="sheet-option" disabled={!!busy || !previews.past} onClick={() => void pick("past")}>
          <span className="sheet-thumbs">
            {previews.past ? <Thumb src={previews.past} label={year} /> : null}
          </span>
          <span className="sheet-text">
            <strong>{year} photo</strong>
            <em>{busy === "past" ? "Preparing…" : "The past image only"}</em>
          </span>
        </button>

        <button
          type="button"
          className="sheet-option"
          disabled={!!busy || !previews.past || !previews.original}
          onClick={() => void pick("both")}
        >
          <span className="sheet-thumbs sheet-thumbs-pair">
            {previews.past ? <Thumb src={previews.past} label={year} /> : null}
            {previews.original ? <Thumb src={previews.original} label={thisYear} /> : null}
          </span>
          <span className="sheet-text">
            <strong>Then and now</strong>
            <em>{busy === "both" ? "Preparing…" : "One image, side by side"}</em>
          </span>
        </button>

        <button type="button" className="sheet-cancel" disabled={!!busy} onClick={onClose}>
          Cancel
        </button>
      </div>
    </div>,
    document.body,
  );
}

function Thumb({ src, label }: { src: string; label: string }) {
  return (
    <span className="sheet-thumb">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={src} alt="" />
      <span>{label}</span>
    </span>
  );
}

type DialProps = {
  initial: number;
  direction: string | null;
  onDirection: (text: string) => void;
  onPick: (year: number) => void;
  onCancel: () => void;
};

/** A horizontal year ruler: drag it under the fixed needle, then lock the year in. */
function YearDial({ initial, direction, onDirection, onPick, onCancel }: DialProps) {
  const stripRef = useRef<HTMLDivElement | null>(null);
  const taps = useRef<number[]>([]);
  const clamp = (y: number): number => Math.min(DIAL_MAX, Math.max(DIAL_MIN, Math.round(y)));
  const [year, setYear] = useState(() => clamp(initial));
  const era = year > THIS_YEAR ? "future" : year < THIS_YEAR ? "past" : "now";

  useEffect(() => {
    const strip = stripRef.current;
    if (strip) strip.scrollLeft = (clamp(initial) - DIAL_MIN) * PX_PER_YEAR;
    // Only on open: the strip owns its scroll position after that.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const decades: number[] = [];
  for (let y = Math.ceil(DIAL_MIN / 10) * 10; y <= DIAL_MAX; y += 10) decades.push(y);

  return (
    <div className="dial" data-era={era}>
      <p
        className="dial-year"
        data-future={year > THIS_YEAR}
        onClick={(e) => {
          // Stops the root's triple-tap debug toggle from counting these.
          e.stopPropagation();
          const now = performance.now();
          taps.current = [...taps.current.filter((t) => now - t < SECRET_GAP_MS * SECRET_TAPS), now].filter(
            (t, i, all) => i === 0 || t - all[i - 1] < SECRET_GAP_MS,
          );
          if (taps.current.length >= SECRET_TAPS && direction === null) {
            taps.current = [];
            onDirection("");
          }
        }}
      >
        {year}
      </p>
      <p className="dial-era">
        {era === "future"
          ? `${year - THIS_YEAR} ${year - THIS_YEAR === 1 ? "year" : "years"} into the future ▶`
          : era === "past"
            ? `◀ ${THIS_YEAR - year} ${THIS_YEAR - year === 1 ? "year" : "years"} into the past`
            : "Today"}
      </p>
      <div className="dial-window">
        <div
          ref={stripRef}
          className="dial-strip"
          onScroll={(e) => setYear(clamp(DIAL_MIN + e.currentTarget.scrollLeft / PX_PER_YEAR))}
        >
          <div className="dial-track" style={{ width: (DIAL_MAX - DIAL_MIN) * PX_PER_YEAR }}>
            {decades.map((y) => (
              <span key={y} className="dial-tick" data-major={y % 50 === 0} style={{ left: (y - DIAL_MIN) * PX_PER_YEAR }}>
                {y % 50 === 0 ? <em>{y}</em> : null}
              </span>
            ))}
            <span className="dial-tick dial-now" style={{ left: (THIS_YEAR - DIAL_MIN) * PX_PER_YEAR }}>
              <em>Now</em>
            </span>
            <span className="dial-past" style={{ width: (THIS_YEAR - DIAL_MIN) * PX_PER_YEAR }} />
            <span className="dial-future" style={{ left: (THIS_YEAR - DIAL_MIN) * PX_PER_YEAR }} />
          </div>
        </div>
        <div className="dial-needle" />
      </div>
      {direction !== null ? (
        <textarea
          className="dial-direction"
          value={direction}
          maxLength={1000}
          rows={3}
          placeholder={`Custom prompt for ${year}, e.g. "the bridge is made of candy"`}
          onChange={(e) => onDirection(e.target.value)}
        />
      ) : null}
      <div className="reveal-row">
        <button type="button" className="pill-button pill-quiet" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="pill-button" onClick={() => onPick(year)}>
          {era === "future" ? `Forward to ${year}` : era === "past" ? `Back to ${year}` : `See ${year}`}
        </button>
      </div>
    </div>
  );
}
