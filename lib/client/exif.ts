// Reads the GPS position and capture time out of a JPEG's EXIF block, so an uploaded photo gets the history
// of where it was taken and its saved copy is stamped with when and where it was taken.

export type ExifPosition = { lat: number; lon: number };
export type ExifInfo = { position: ExifPosition | null; takenAt: Date | null };

const APP1 = 0xffe1;
const GPS_IFD_POINTER = 0x8825;
const EXIF_IFD_POINTER = 0x8769;
const DATE_TIME_ORIGINAL = 0x9003;
const DATE_TIME = 0x0132;
const NONE: ExifInfo = { position: null, takenAt: null };

export async function readExifFromJpeg(file: Blob): Promise<ExifInfo> {
  try {
    // EXIF sits at the start of the file. 256 KB is far more than any header needs.
    const view = new DataView(await file.slice(0, 262144).arrayBuffer());
    if (view.byteLength < 4 || view.getUint16(0) !== 0xffd8) return NONE;

    let offset = 2;
    while (offset + 4 <= view.byteLength) {
      const marker = view.getUint16(offset);
      const size = view.getUint16(offset + 2);
      if (marker === APP1 && view.getUint32(offset + 4) === 0x45786966) return parseTiff(view, offset + 10);
      if ((marker & 0xff00) !== 0xff00) return NONE;
      offset += 2 + size;
    }
    return NONE;
  } catch {
    return NONE;
  }
}

function parseTiff(view: DataView, tiff: number): ExifInfo {
  const little = view.getUint16(tiff) === 0x4949;
  const u16 = (o: number): number => view.getUint16(o, little);
  const u32 = (o: number): number => view.getUint32(o, little);

  const findTag = (ifd: number, tag: number): number | null => {
    const count = u16(ifd);
    for (let i = 0; i < count; i++) {
      const entry = ifd + 2 + i * 12;
      if (u16(entry) === tag) return entry;
    }
    return null;
  };

  const ifd0 = tiff + u32(tiff + 4);
  return { position: safe(() => readPosition(ifd0)), takenAt: safe(() => readTakenAt(ifd0)) };

  function safe<T>(read: () => T | null): T | null {
    try {
      return read();
    } catch {
      return null;
    }
  }

  // "YYYY:MM:DD HH:MM:SS" in the camera's local time.
  function readTakenAt(ifd: number): Date | null {
    const ascii = (dir: number, tag: number): string | null => {
      const entry = findTag(dir, tag);
      if (entry === null) return null;
      const count = u32(entry + 4);
      const at = count > 4 ? tiff + u32(entry + 8) : entry + 8;
      let text = "";
      for (let i = 0; i < count; i++) {
        const c = view.getUint8(at + i);
        if (c === 0) break;
        text += String.fromCharCode(c);
      }
      return text;
    };
    const exifPointer = findTag(ifd, EXIF_IFD_POINTER);
    const raw = (exifPointer !== null ? ascii(tiff + u32(exifPointer + 8), DATE_TIME_ORIGINAL) : null) ?? ascii(ifd, DATE_TIME);
    const m = raw?.match(/^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/);
    if (!m) return null;
    const date = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
    return Number.isNaN(date.getTime()) || +m[1] < 1900 ? null : date;
  }

  function readPosition(ifd: number): ExifPosition | null {
    const pointer = findTag(ifd, GPS_IFD_POINTER);
    if (pointer === null) return null;
    const gps = tiff + u32(pointer + 8);

    const ref = (tag: number): string | null => {
      const entry = findTag(gps, tag);
      return entry === null ? null : String.fromCharCode(view.getUint8(entry + 8));
    };
    const degrees = (tag: number): number | null => {
      const entry = findTag(gps, tag);
      if (entry === null) return null;
      const at = tiff + u32(entry + 8);
      const part = (i: number): number => u32(at + i * 8) / (u32(at + i * 8 + 4) || 1);
      return part(0) + part(1) / 60 + part(2) / 3600;
    };

    const lat = degrees(2);
    const lon = degrees(4);
    if (lat === null || lon === null || (lat === 0 && lon === 0)) return null;
    const signedLat = ref(1) === "S" ? -lat : lat;
    const signedLon = ref(3) === "W" ? -lon : lon;
    if (Math.abs(signedLat) > 90 || Math.abs(signedLon) > 180) return null;
    return { lat: signedLat, lon: signedLon };
  }
}
