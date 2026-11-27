"use client";

import { formatYear } from "./engine";
import type { SavedMoment, Spot } from "./journal";

export type MuralPanel = { image: Blob; year: number; label: string };

// Canvas limits that hold on iOS Safari (area 16.7M px) with some margin.
const MAX_AREA = 14_000_000;
const MAX_SIDE = 16_000;
const MAX_HEIGHT = 1024;
const MIN_HEIGHT = 240;
const BLEND = 0.14; // overlap between neighbouring panels, as a share of the image height
const BAND = 0.2; // timeline band under the images, as a share of the image height

/**
 * Every image of a place in year order, oldest on the left, with today's photo placed before any future years: the panels share one height and
 * blend into each other, with a timeline of years along the bottom.
 */
export function muralPanels(moments: SavedMoment[], spots: Spot[]): MuralPanel[] {
  const panels: MuralPanel[] = [...moments]
    .sort((a, b) => a.year - b.year || a.createdAt - b.createdAt)
    .map((m) => ({ image: m.image, year: m.year, label: m.title }));
  const latest = [...spots].sort((a, b) => b.takenAt - a.takenAt)[0];
  if (latest) {
    // Today sits between the past and any imagined future years.
    const year = new Date(latest.takenAt).getFullYear();
    const at = panels.findIndex((p) => p.year > year);
    panels.splice(at === -1 ? panels.length : at, 0, { image: latest.original, year, label: "Today" });
  }
  return panels;
}

export async function renderMural(panels: MuralPanel[], placeName: string): Promise<Blob> {
  if (panels.length === 0) throw new Error("No images for this place yet");
  const bitmaps = await Promise.all(panels.map((p) => createImageBitmap(p.image)));
  try {
    const aspects = bitmaps.map((b) => b.width / b.height);
    // Width per unit of height once neighbours overlap.
    const k = aspects.reduce((sum, a) => sum + a, 0) - BLEND * (panels.length - 1);
    const h = Math.round(
      Math.max(
        MIN_HEIGHT,
        Math.min(
          MAX_HEIGHT,
          Math.min(...bitmaps.map((b) => b.height)),
          MAX_SIDE / k,
          Math.sqrt(MAX_AREA / (k * (1 + BAND))),
        ),
      ),
    );
    const band = Math.round(h * BAND);
    const overlap = Math.round(h * BLEND);
    const widths = aspects.map((a) => Math.round(a * h));
    const width = widths.reduce((sum, w) => sum + w, 0) - overlap * (panels.length - 1);

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = h + band;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas is unavailable");
    ctx.fillStyle = "#15120e";
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // Each panel after the first fades in over the previous one across the overlap.
    const piece = document.createElement("canvas");
    piece.height = h;
    const pctx = piece.getContext("2d");
    if (!pctx) throw new Error("Canvas is unavailable");
    const centers: number[] = [];
    let x = 0;
    bitmaps.forEach((bitmap, i) => {
      const w = widths[i];
      piece.width = w;
      pctx.globalCompositeOperation = "source-over";
      pctx.drawImage(bitmap, 0, 0, w, h);
      if (i > 0) {
        // destination-in clears everything outside the filled rect, so the mask covers the whole panel.
        const fade = pctx.createLinearGradient(0, 0, w, 0);
        fade.addColorStop(0, "rgba(0,0,0,0)");
        fade.addColorStop(Math.min(1, overlap / w), "rgba(0,0,0,1)");
        fade.addColorStop(1, "rgba(0,0,0,1)");
        pctx.globalCompositeOperation = "destination-in";
        pctx.fillStyle = fade;
        pctx.fillRect(0, 0, w, h);
      }
      ctx.drawImage(piece, x, 0);
      centers.push(x + w / 2);
      x += w - overlap;
    });

    await drawTimeline(ctx, panels, centers, width, h, band, placeName);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.9));
    if (!blob) throw new Error("Could not encode the mural");
    return blob;
  } finally {
    for (const b of bitmaps) b.close();
  }
}

async function drawTimeline(
  ctx: CanvasRenderingContext2D,
  panels: MuralPanel[],
  centers: number[],
  width: number,
  top: number,
  band: number,
  placeName: string,
): Promise<void> {
  const root = getComputedStyle(document.documentElement);
  const displayFont = `${root.getPropertyValue("--font-display").trim() || "Georgia"}, Georgia, serif`;
  const uiFont = `${root.getPropertyValue("--font-ui").trim() || "Helvetica"}, Helvetica, sans-serif`;
  const yearPx = Math.round(band * 0.34);
  const labelPx = Math.round(band * 0.12);
  const yearFont = `600 ${yearPx}px ${displayFont}`;
  const labelFont = `600 ${labelPx}px ${uiFont}`;
  await Promise.all([document.fonts.load(yearFont), document.fonts.load(labelFont)]).catch(() => undefined);

  const lineY = top + Math.round(band * 0.16);
  ctx.strokeStyle = "rgba(246,227,192,0.45)";
  ctx.lineWidth = Math.max(1, Math.round(band * 0.012));
  ctx.beginPath();
  ctx.moveTo(0, lineY);
  ctx.lineTo(width, lineY);
  ctx.stroke();

  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  panels.forEach((panel, i) => {
    const cx = centers[i];
    const maxW = Math.max(40, (centers[i + 1] ?? cx + (cx - (centers[i - 1] ?? 0))) - cx) * 0.9;
    ctx.fillStyle = "#f6e3c0";
    ctx.beginPath();
    ctx.arc(cx, lineY, Math.max(3, band * 0.04), 0, Math.PI * 2);
    ctx.fill();
    ctx.font = yearFont;
    ctx.fillText(formatYear(panel.year), cx, lineY + yearPx * 1.25, maxW);
    ctx.font = labelFont;
    ctx.letterSpacing = `${(labelPx * 0.14).toFixed(1)}px`;
    ctx.fillStyle = "rgba(255,255,255,0.7)";
    ctx.fillText(panel.label.toUpperCase(), cx, lineY + yearPx * 1.25 + labelPx * 1.7, maxW);
    ctx.letterSpacing = "0px";
  });

  // Place name in the top-left corner of the images.
  const namePx = Math.round(band * 0.22);
  ctx.font = `600 ${namePx}px ${displayFont}`;
  ctx.textAlign = "left";
  ctx.shadowColor = "rgba(0,0,0,0.8)";
  ctx.shadowBlur = namePx * 0.4;
  ctx.fillStyle = "#fff";
  ctx.fillText(placeName, namePx * 0.8, namePx * 1.5, width - namePx * 1.6);
  ctx.shadowBlur = 0;
}

/** iOS share sheet ("Save Image") where available, otherwise a download. */
export async function shareOrDownload(file: File): Promise<void> {
  if (navigator.canShare?.({ files: [file] })) {
    await navigator.share({ files: [file] });
    return;
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement("a");
  a.href = url;
  a.download = file.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
