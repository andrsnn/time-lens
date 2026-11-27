// Builds landing-page before/after pairs: public-domain/CC0 Commons photo -> portrait crop -> context(with photo) -> tier 3.
import sharp from "sharp";
import fs from "node:fs";
const base = "http://localhost:3300";
const UA = { "User-Agent": "TimeLens/0.1 (+https://github.com/andrsnn/time-lens-public)" };
const places = [
  { id: "sf", q: "San Francisco Ferry Building Embarcadero street", lat: 37.7955, lon: -122.3937 },
  { id: "bridge", q: "Walnut Street Bridge Chattanooga", lat: 35.0586, lon: -85.3075 },
  { id: "nyc", q: "Brooklyn Bridge Manhattan skyline from Brooklyn", lat: 40.7033, lon: -73.9903 },
  { id: "main", q: "Market Street Chattanooga downtown street view", lat: 35.0456, lon: -85.3097 },
];
for (const p of places) {
  const url = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrlimit=30&gsrsearch=${encodeURIComponent(p.q + " filetype:bitmap")}&prop=imageinfo&iiprop=url|extmetadata|size&iiurlwidth=1600&format=json`;
  const j = await (await fetch(url, { headers: UA })).json();
  const pages = Object.values(j.query?.pages ?? {}).sort((a, b) => a.index - b.index);
  const ok = pages.filter((x) => {
    const ii = x.imageinfo?.[0]; if (!ii) return false;
    const lic = ii.extmetadata?.LicenseShortName?.value ?? "";
    const year = parseInt((ii.extmetadata?.DateTimeOriginal?.value ?? "").match(/(19|20)\d\d/)?.[0] ?? "0", 10);
    return /public domain|cc0|^pd|^cc by/i.test(lic) && ii.width >= 1200 && (year === 0 || year >= 2005) && /\.jpe?g$/i.test(x.title);
  }).slice(0, 2);
  console.log(`\n== ${p.id}: ${ok.length} usable of ${pages.length}`);
  let n = 0;
  for (const x of ok) {
    n++;
    const ii = x.imageinfo[0];
    console.log(x.title, "|", ii.extmetadata.LicenseShortName.value);
    const raw = Buffer.from(await (await fetch(ii.thumburl, { headers: UA })).arrayBuffer());
    const buf = await sharp(raw).resize(768, 1024, { fit: "cover" }).jpeg({ quality: 88 }).toBuffer();
    fs.writeFileSync(`scripts/hero/${p.id}${n}-now.jpg`, buf);
    const image = buf.toString("base64");
    for (let t = 0; t < 2; t++) {
      const ctx = await (await fetch(`${base}/api/context`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ lat: p.lat, lon: p.lon, heading: null, image }) })).json();
      if (ctx.error) { console.log("  context error", ctx.error.slice(0, 200)); continue; }
      const m = ctx.moments[0];
      const gen = await (await fetch(`${base}/api/generate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ image, width: 768, height: 1024, prompt: m.editPrompt, tier: 3, seed: 7 + t }) })).json();
      if (gen.error) { console.log("  generate error", gen.error.slice(0, 200)); continue; }
      fs.writeFileSync(`scripts/hero/${p.id}${n}-then${t}.jpg`, Buffer.from(gen.image.split(",")[1], "base64"));
      fs.writeFileSync(`scripts/hero/${p.id}${n}-then${t}.json`, JSON.stringify({ year: m.year, title: m.title, place: ctx.place, source: x.title, license: ii.extmetadata.LicenseShortName.value, artist: (ii.extmetadata.Artist?.value ?? "").replace(/<[^>]+>/g, "").trim().slice(0, 80) }));
      console.log(`  then${t}: ${m.year} ${m.title}`);
    }
  }
}
