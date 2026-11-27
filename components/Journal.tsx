"use client";

import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { formatYear } from "@/lib/client/engine";
import {
  deleteSpot,
  groupPlaces,
  listMoments,
  listSpots,
  onJournalChange,
  type Place,
  type SavedMoment,
  type Spot,
} from "@/lib/client/journal";
import { muralPanels, renderMural, shareOrDownload } from "@/lib/client/mural";
import { JournalMap } from "./JournalMap";

type Props = { onClose: () => void; onReimagine: (spot: Spot) => void };

/** Full-screen list and map of every place photographed, with each place's past images and a mural. */
export function Journal({ onClose, onReimagine }: Props) {
  const [spots, setSpots] = useState<Spot[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<"list" | "map">("list");
  const [placeKey, setPlaceKey] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const load = (): void => {
      listSpots()
        .then((s) => alive && setSpots(s))
        .catch((err: unknown) => alive && setError(err instanceof Error ? err.message : String(err)));
    };
    load();
    const off = onJournalChange(load);
    return () => {
      alive = false;
      off();
    };
  }, []);

  const places = useMemo(() => groupPlaces(spots ?? []), [spots]);
  const thumbs = useBlobUrls(spots, (s) => s.thumb);
  const place = places.find((p) => p.key === placeKey || p.spots.some((s) => s.id === placeKey)) ?? null;

  return createPortal(
    <div className="journal" data-no-tap>
      {place ? (
        <PlaceView place={place} thumbs={thumbs} onBack={() => setPlaceKey(null)} onReimagine={onReimagine} />
      ) : (
        <>
          <header className="journal-head">
            <button type="button" className="journal-icon" aria-label="Close" onClick={onClose}>
              ×
            </button>
            <h2 className="journal-title">Your places</h2>
            <div className="flip journal-switch" role="group" aria-label="View">
              <button type="button" className="flip-side" aria-pressed={view === "list"} onClick={() => setView("list")}>
                List
              </button>
              <button type="button" className="flip-side" aria-pressed={view === "map"} onClick={() => setView("map")}>
                Map
              </button>
            </div>
          </header>

          {error ? <p className="journal-empty">Could not open saved places: {error}</p> : null}
          {spots && places.length === 0 ? (
            <p className="journal-empty">Nothing here yet. Every photo you take and the past images made from it are kept here, on this phone.</p>
          ) : null}

          {view === "map" && spots ? (
            <JournalMap places={places} thumbs={thumbs} onSelect={setPlaceKey} />
          ) : (
            <ul className="journal-list">
              {places.map((p) => (
                <li key={p.key}>
                  <button type="button" className="place-card" onClick={() => setPlaceKey(p.key)}>
                    {/* Object URLs from IndexedDB blobs: next/image cannot optimise them. */}
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={thumbs.get(p.spots[0].id)} alt="" />
                    <span className="place-card-text">
                      <strong>{p.name}</strong>
                      <em>
                        {p.spots.length} photo{p.spots.length === 1 ? "" : "s"} · {formatDay(p.lastAt)}
                      </em>
                    </span>
                    <span className="place-card-go" aria-hidden="true">
                      ›
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>,
    document.body,
  );
}

type PlaceViewProps = { place: Place; thumbs: Map<string, string>; onBack: () => void; onReimagine: (spot: Spot) => void };

function PlaceView({ place, thumbs, onBack, onReimagine }: PlaceViewProps) {
  const [moments, setMoments] = useState<SavedMoment[] | null>(null);
  const [viewing, setViewing] = useState<number | null>(null);
  const [mural, setMural] = useState<{ blob: Blob; url: string } | null>(null);
  const [muralBusy, setMuralBusy] = useState(false);
  const [muralError, setMuralError] = useState<string | null>(null);
  const [armed, setArmed] = useState<string | null>(null); // spot id awaiting a second tap to delete
  const spotIds = place.spots.map((s) => s.id).join(",");

  useEffect(() => {
    let alive = true;
    const load = (): void => {
      void listMoments(spotIds.split(",")).then((m) => {
        if (alive) setMoments(m.sort((a, b) => a.year - b.year || a.createdAt - b.createdAt));
      });
    };
    load();
    const off = onJournalChange(load);
    return () => {
      alive = false;
      off();
    };
  }, [spotIds]);

  useEffect(() => () => void (mural && URL.revokeObjectURL(mural.url)), [mural]);

  const momentUrls = useBlobUrls(moments, (m) => m.image);
  const spotById = new Map(place.spots.map((s) => [s.id, s]));

  const makeMural = async (): Promise<void> => {
    if (!moments || muralBusy) return;
    setMuralBusy(true);
    setMuralError(null);
    try {
      const blob = await renderMural(muralPanels(moments, place.spots), place.name);
      setMural({ blob, url: URL.createObjectURL(blob) });
    } catch (err) {
      setMuralError(err instanceof Error ? err.message : String(err));
    } finally {
      setMuralBusy(false);
    }
  };

  const years = moments && moments.length > 0 ? `${formatYear(moments[0].year)} – ${formatYear(moments[moments.length - 1].year)}` : null;

  return (
    <>
      <header className="journal-head">
        <button type="button" className="journal-icon" aria-label="Back" onClick={onBack}>
          ‹
        </button>
        <div className="journal-head-text">
          <h2 className="journal-title">{place.name}</h2>
          {years ? <p className="journal-sub">{years}</p> : null}
        </div>
      </header>

      <div className="journal-scroll">
        <button
          type="button"
          className="mural-button"
          disabled={!moments || moments.length === 0 || muralBusy}
          onClick={() => void makeMural()}
        >
          {muralBusy ? "Painting the mural…" : "Make a mural of this place"}
        </button>
        <p className="journal-note">Every image here in year order, blended into one long picture. Today sits between the past and any future years.</p>
        {muralError ? <p className="journal-empty">{muralError}</p> : null}

        <h3 className="journal-section">Through time</h3>
        {moments && moments.length === 0 ? <p className="journal-empty">No past images saved for this place yet.</p> : null}
        <div className="moment-grid">
          {moments?.map((m, i) => (
            <button key={m.id} type="button" className="moment-tile" onClick={() => setViewing(i)}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={momentUrls.get(m.id)} alt="" />
              <span>{formatYear(m.year)}</span>
            </button>
          ))}
        </div>

        <h3 className="journal-section">Your photos</h3>
        <ul className="spot-list">
          {place.spots.map((s) => (
            <li key={s.id} className="spot-row">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={thumbs.get(s.id)} alt="" />
              <span className="place-card-text">
                <strong>{formatDay(s.takenAt)}</strong>
                <em>
                  {s.upload ? "Uploaded" : "Camera"}
                  {s.lat !== null && s.lon !== null ? ` · ${s.lat.toFixed(4)}, ${s.lon.toFixed(4)}` : ""}
                </em>
              </span>
              <button type="button" className="spot-reimagine" onClick={() => onReimagine(s)}>
                Reimagine
              </button>
              <button
                type="button"
                className="spot-delete"
                data-armed={armed === s.id}
                onClick={() => {
                  if (armed === s.id) {
                    setArmed(null);
                    void deleteSpot(s.id);
                    if (place.spots.length === 1) onBack();
                  } else setArmed(s.id);
                }}
              >
                {armed === s.id ? "Delete?" : "Remove"}
              </button>
            </li>
          ))}
        </ul>
      </div>

      {viewing !== null && moments?.[viewing] ? (
        <MomentViewer
          moments={moments}
          index={viewing}
          urls={momentUrls}
          spotById={spotById}
          placeName={place.name}
          onReimagine={onReimagine}
          onIndex={setViewing}
          onClose={() => setViewing(null)}
        />
      ) : null}

      {mural ? (
        <div className="mural-view">
          <header className="journal-head">
            <button type="button" className="journal-icon" aria-label="Close mural" onClick={() => setMural(null)}>
              ×
            </button>
            <h2 className="journal-title">Mural</h2>
            <button
              type="button"
              className="pill-button"
              onClick={() =>
                void shareOrDownload(new File([mural.blob], `time-lens-mural-${slug(place.name)}.jpg`, { type: "image/jpeg" })).catch(
                  () => undefined,
                )
              }
            >
              Save
            </button>
          </header>
          <div className="mural-scroll">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={mural.url} alt={`Mural of ${place.name} through time`} />
          </div>
          <p className="journal-note mural-hint">Scroll sideways to walk through time</p>
        </div>
      ) : null}
    </>
  );
}

type ViewerProps = {
  moments: SavedMoment[];
  index: number;
  urls: Map<string, string>;
  spotById: Map<string, Spot>;
  placeName: string;
  onReimagine: (spot: Spot) => void;
  onIndex: (i: number) => void;
  onClose: () => void;
};

function MomentViewer({ moments, index, urls, spotById, placeName, onReimagine, onIndex, onClose }: ViewerProps) {
  const moment = moments[index];
  const spot = spotById.get(moment.spotId);
  const [today, setToday] = useState(false);
  const originalUrl = useSingleBlobUrl(today ? spot?.original ?? null : null);

  return (
    <div className="viewer">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img className="viewer-img" src={today && originalUrl ? originalUrl : urls.get(moment.id)} alt="" />
      <header className="journal-head viewer-head">
        <button type="button" className="journal-icon" aria-label="Close" onClick={onClose}>
          ×
        </button>
        <p className="journal-sub">{placeName}</p>
      </header>
      <footer className="viewer-foot">
        <p className="moment-year">{today && spot ? new Date(spot.takenAt).getFullYear() : formatYear(moment.year)}</p>
        <p className="moment-title">{today ? "Today" : moment.title}</p>
        {!today ? <p className="moment-caption">{moment.caption}</p> : null}
        <div className="reveal-row reveal-nav">
          <button type="button" className="round-button" aria-label="Earlier" disabled={index <= 0} onClick={() => (setToday(false), onIndex(index - 1))}>
            ‹
          </button>
          <div className="flip" role="group" aria-label="Then and now">
            <button type="button" className="flip-side" aria-pressed={today} disabled={!spot} onClick={() => setToday(true)}>
              Now
            </button>
            <button type="button" className="flip-side" aria-pressed={!today} onClick={() => setToday(false)}>
              {formatYear(moment.year)}
            </button>
          </div>
          <button
            type="button"
            className="round-button"
            aria-label="Later"
            disabled={index >= moments.length - 1}
            onClick={() => (setToday(false), onIndex(index + 1))}
          >
            ›
          </button>
        </div>
        <div className="reveal-row">
          {spot ? (
            <button type="button" className="pill-button" onClick={() => onReimagine(spot)}>
              Reimagine
            </button>
          ) : null}
          <button
            type="button"
            className="pill-button pill-quiet"
            onClick={() =>
              void shareOrDownload(
                new File([moment.image], `time-lens-${slug(placeName)}-${formatYear(moment.year).replace(" ", "")}.jpg`, {
                  type: moment.image.type || "image/jpeg",
                }),
              ).catch(() => undefined)
            }
          >
            Save this image
          </button>
        </div>
      </footer>
    </div>
  );
}

/** Object URLs for a list of records, revoked when the list changes or the view closes. */
function useBlobUrls<T extends { id: string }>(items: T[] | null, pick: (item: T) => Blob): Map<string, string> {
  const [urls, setUrls] = useState<Map<string, string>>(() => new Map());
  useEffect(() => {
    const next = new Map<string, string>();
    for (const item of items ?? []) next.set(item.id, URL.createObjectURL(pick(item)));
    // Object URLs are an external resource: made here so the cleanup below can revoke them.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setUrls(next);
    return () => {
      for (const url of next.values()) URL.revokeObjectURL(url);
    };
    // pick is a fixed accessor at each call site.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items]);
  return urls;
}

function useSingleBlobUrl(blob: Blob | null): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const next = blob ? URL.createObjectURL(blob) : null;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setUrl(next);
    if (!next) return;
    return () => URL.revokeObjectURL(next);
  }, [blob]);
  return url;
}

function formatDay(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "place";
}
