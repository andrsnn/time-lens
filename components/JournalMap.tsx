"use client";

import { useEffect, useRef } from "react";
import type { Map as LeafletMap } from "leaflet";
import "leaflet/dist/leaflet.css";
import type { Place } from "@/lib/client/journal";

type Props = { places: Place[]; thumbs: Map<string, string>; onSelect: (key: string) => void };

/** Every place with a position as a photo marker on a darkened OpenStreetMap basemap. */
export function JournalMap({ places, thumbs, onSelect }: Props) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<LeafletMap | null>(null);
  const onSelectRef = useRef(onSelect);
  useEffect(() => {
    onSelectRef.current = onSelect;
  }, [onSelect]);

  useEffect(() => {
    let cancelled = false;
    let map: LeafletMap | null = null;
    void import("leaflet").then((L) => {
      if (cancelled || !hostRef.current) return;
      map = L.map(hostRef.current, { zoomControl: false, attributionControl: true });
      mapRef.current = map;
      // Standard OSM tiles, darkened in CSS (.journal-map .leaflet-tile-pane).
      L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19,
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
      }).addTo(map);

      const located = places.filter((p) => p.lat !== null && p.lon !== null);
      const bounds = L.latLngBounds([]);
      for (const place of located) {
        const at = L.latLng(place.lat as number, place.lon as number);
        bounds.extend(at);
        const thumb = thumbs.get(place.spots[0].id);
        const count = place.spots.length;
        const icon = L.divIcon({
          className: "map-pin",
          html:
            `<span class="map-pin-img" style="background-image:url('${thumb ?? ""}')"></span>` +
            (count > 1 ? `<span class="map-pin-count">${count}</span>` : ""),
          iconSize: [52, 52],
          iconAnchor: [26, 26],
        });
        L.marker(at, { icon, title: place.name })
          .addTo(map)
          .on("click", () => onSelectRef.current(place.key));
      }
      if (located.length === 0) map.setView([20, 0], 2);
      else if (located.length === 1) map.setView(bounds.getCenter(), 16);
      else map.fitBounds(bounds, { padding: [48, 48], maxZoom: 16 });
    });
    return () => {
      cancelled = true;
      map?.remove();
      mapRef.current = null;
    };
  }, [places, thumbs]);

  return <div ref={hostRef} className="journal-map" data-no-tap />;
}
