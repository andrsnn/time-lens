// Checks lib/client/exif.ts against JPEGs with and without GPS tags.
import sharp from "sharp";
import ts from "typescript";
import fs from "node:fs";
import { pathToFileURL } from "node:url";

const src = fs.readFileSync("lib/client/exif.ts", "utf8");
const js = ts.transpileModule(src, { compilerOptions: { module: "ESNext", target: "ES2022" } }).outputText;
fs.mkdirSync("scripts/out", { recursive: true });
fs.writeFileSync("scripts/out/exif.tmp.mjs", js);
const { readGpsFromJpeg } = await import(pathToFileURL("scripts/out/exif.tmp.mjs").href);

const withGps = await sharp("scripts/sample.jpg")
  .withExif({ IFD3: { GPSLatitudeRef: "N", GPSLatitude: "37/1 47/1 4380/100", GPSLongitudeRef: "W", GPSLongitude: "122/1 23/1 3732/100" } })
  .jpeg()
  .toBuffer();
console.log("with GPS    ->", await readGpsFromJpeg(new Blob([withGps])), "(expected 37.7955, -122.3937)");
console.log("without GPS ->", await readGpsFromJpeg(new Blob([fs.readFileSync("scripts/sample.jpg")])));
console.log("not a jpeg  ->", await readGpsFromJpeg(new Blob([Buffer.from("hello world")])));
fs.unlinkSync("scripts/out/exif.tmp.mjs");
