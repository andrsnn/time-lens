"use client";

/**
 * On-device journal of every photo taken or uploaded (a "spot") and the past images generated from it
 * ("moments"), kept in IndexedDB so they survive reloads. Nothing leaves the phone.
 */

export type Spot = {
  id: string;
  createdAt: number;
  takenAt: number;
  lat: number | null;
  lon: number | null;
  place: string | null;
  upload: boolean;
  original: Blob; // the untouched photo as captured
  thumb: Blob; // small JPEG for lists and map markers
};

export type SavedMoment = {
  id: string;
  spotId: string;
  year: number;
  title: string;
  caption: string;
  image: Blob;
  createdAt: number;
};

/** Spots within PLACE_RADIUS_M of each other with no conflicting place name are one place. */
export type Place = {
  key: string;
  name: string;
  lat: number | null;
  lon: number | null;
  spots: Spot[]; // newest first
  lastAt: number;
};

const DB_NAME = "time-lens";
const DB_VERSION = 1;
const PLACE_RADIUS_M = 150;

let dbPromise: Promise<IDBDatabase> | null = null;
const listeners = new Set<() => void>();

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("spots")) db.createObjectStore("spots", { keyPath: "id" });
      if (!db.objectStoreNames.contains("moments")) {
        const moments = db.createObjectStore("moments", { keyPath: "id" });
        moments.createIndex("spotId", "spotId");
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB is unavailable"));
  });
  dbPromise.catch(() => (dbPromise = null));
  return dbPromise;
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("Transaction aborted"));
  });
}

function result<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function changed(): void {
  for (const l of listeners) l();
}

export function onJournalChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function newId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** Asks the browser not to evict the journal under storage pressure. Safari may ignore it. */
export function requestPersistence(): void {
  void navigator.storage?.persist?.().catch(() => undefined);
}

export async function putSpot(spot: Spot): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("spots", "readwrite");
  tx.objectStore("spots").put(spot);
  await done(tx);
  changed();
}

export async function putMoment(moment: SavedMoment): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("moments", "readwrite");
  tx.objectStore("moments").put(moment);
  await done(tx);
  changed();
}

export async function listSpots(): Promise<Spot[]> {
  const db = await openDb();
  const spots = await result(db.transaction("spots").objectStore("spots").getAll() as IDBRequest<Spot[]>);
  return spots.sort((a, b) => b.createdAt - a.createdAt);
}

export async function listMoments(spotIds: string[]): Promise<SavedMoment[]> {
  const db = await openDb();
  const index = db.transaction("moments").objectStore("moments").index("spotId");
  const lists = await Promise.all(spotIds.map((id) => result(index.getAll(id) as IDBRequest<SavedMoment[]>)));
  return lists.flat();
}

export async function countMoments(): Promise<Map<string, number>> {
  const db = await openDb();
  const all = await result(db.transaction("moments").objectStore("moments").getAll() as IDBRequest<SavedMoment[]>);
  const counts = new Map<string, number>();
  for (const m of all) counts.set(m.spotId, (counts.get(m.spotId) ?? 0) + 1);
  return counts;
}

export async function deleteSpot(spotId: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(["spots", "moments"], "readwrite");
  tx.objectStore("spots").delete(spotId);
  const moments = tx.objectStore("moments");
  const keys = await result(moments.index("spotId").getAllKeys(spotId));
  for (const key of keys) moments.delete(key);
  await done(tx);
  changed();
}

export async function deleteMoment(momentId: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("moments", "readwrite");
  tx.objectStore("moments").delete(momentId);
  await done(tx);
  changed();
}

function distanceMeters(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const rad = Math.PI / 180;
  const dLat = (bLat - aLat) * rad;
  const dLon = (bLon - aLon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** First part of a geocoded place ("Walnut Street Bridge, Chattanooga, Tennessee" -> "Walnut Street Bridge"). */
export function shortPlace(name: string | null): string {
  return name?.split(",")[0]?.trim() || "Unknown place";
}

/** Groups spots into places: nearby spots join the closest place, spots with no position group by name. */
export function groupPlaces(spots: Spot[]): Place[] {
  const places: Place[] = [];
  const oldestFirst = [...spots].sort((a, b) => a.createdAt - b.createdAt);
  for (const spot of oldestFirst) {
    let best: Place | null = null;
    let bestD = Infinity;
    for (const p of places) {
      if (spot.lat !== null && spot.lon !== null && p.lat !== null && p.lon !== null) {
        const d = distanceMeters(spot.lat, spot.lon, p.lat, p.lon);
        if (d <= PLACE_RADIUS_M && d < bestD) {
          best = p;
          bestD = d;
        }
      } else if (spot.lat === null && p.lat === null && shortPlace(spot.place) === p.name) {
        best = p;
        bestD = 0;
      }
    }
    if (best) {
      best.spots.unshift(spot);
      best.lastAt = Math.max(best.lastAt, spot.createdAt);
    } else {
      places.push({
        key: spot.id,
        name: shortPlace(spot.place),
        lat: spot.lat,
        lon: spot.lon,
        spots: [spot],
        lastAt: spot.createdAt,
      });
    }
  }
  return places.sort((a, b) => b.lastAt - a.lastAt);
}

/** A JPEG no larger than `maxSide` on its long side. */
export async function makeThumb(source: Blob, maxSide = 360): Promise<Blob> {
  const bitmap = await createImageBitmap(source);
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.8));
  if (!blob) throw new Error("Could not make a thumbnail");
  return blob;
}
