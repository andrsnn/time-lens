// Smoke test: node scripts/smoke.mjs [baseUrl] [momentIndex]
// Hits the real /api/context (Claude) and /api/generate (RunPod Klein).
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const BASE = process.argv[2] ?? "http://localhost:3100";
const MOMENT_INDEX = Number(process.argv[3] ?? 0);
const SEED = 424242;
const here = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = path.join(here, "sample.jpg");
const OUT = path.join(here, "out");

// "Walnut Street Bridge, Chattanooga, Tennessee.JPG", Wikimedia Commons, CC BY-SA 3.0.
const SAMPLE_URL =
  "https://commons.wikimedia.org/wiki/Special:FilePath/Walnut_Street_Bridge,_Chattanooga,_Tennessee.JPG?width=1280";

const secs = (ms) => (ms / 1000).toFixed(1) + "s";

async function post(route, body) {
  const t0 = Date.now();
  const res = await fetch(BASE + route, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({ error: `non-JSON response, HTTP ${res.status}` }));
  if (!res.ok) throw new Error(`${route} HTTP ${res.status}: ${json.error}`);
  return { json, wallMs: Date.now() - t0 };
}

async function ensureSample() {
  try {
    await fs.access(SAMPLE);
  } catch {
    console.log("Downloading sample photo from Wikimedia Commons...");
    const res = await fetch(SAMPLE_URL, { headers: { "User-Agent": "TimeLens/0.1 (+https://github.com/andrsnn/time-lens-public)" } });
    if (!res.ok) throw new Error(`sample download HTTP ${res.status}`);
    const raw = Buffer.from(await res.arrayBuffer());
    const jpg = await sharp(raw)
      .rotate()
      .resize({ width: 1024, height: 1024, fit: "inside" })
      .jpeg({ quality: 85 })
      .toBuffer();
    await fs.writeFile(SAMPLE, jpg);
  }
  const buf = await fs.readFile(SAMPLE);
  const meta = await sharp(buf).metadata();
  return { b64: buf.toString("base64"), width: meta.width, height: meta.height };
}

async function generate(sample, prompt, tier, file) {
  const { json, wallMs } = await post("/api/generate", {
    image: sample.b64,
    width: sample.width,
    height: sample.height,
    prompt,
    tier,
    seed: SEED,
  });
  const buf = Buffer.from(json.image.replace(/^data:image\/jpeg;base64,/, ""), "base64");
  await fs.writeFile(path.join(OUT, file), buf);
  const meta = await sharp(buf).metadata();
  return { tier, file, wallMs, serverMs: json.ms, runpodMs: json.runpodMs, size: `${meta.width}x${meta.height}`, kb: Math.round(buf.length / 1024) };
}

function report(label, r) {
  console.log(
    `${label}: tier ${r.tier} ${r.size} ${r.kb}KB  wall ${secs(r.wallMs)}  server ${secs(r.serverMs)}  runpod exec ${secs(r.runpodMs)}  -> scripts/out/${r.file}`,
  );
}

await fs.mkdir(OUT, { recursive: true });
console.log(`Base URL: ${BASE}`);

await post("/api/warm");
console.log("warm: ok");

console.log("\n== /api/context (Walnut Street Bridge, heading 0) ==");
const ctx = await post("/api/context", { lat: 35.0586, lon: -85.3075, heading: 0 });
console.log(`place: ${ctx.json.place}  (${secs(ctx.wallMs)})`);
for (const m of ctx.json.moments) {
  console.log(`\n[${m.id}] ${m.year}  ${m.title}\n  caption: ${m.caption}\n  editPrompt (${m.editPrompt.split(/\s+/).length} words): ${m.editPrompt}`);
}
await fs.writeFile(path.join(OUT, "context.json"), JSON.stringify(ctx.json, null, 2));

const cached = await post("/api/context", { lat: 35.0586, lon: -85.3075, heading: 0 });
console.log(`\ncontext again (cache): ${secs(cached.wallMs)}`);

const moment = ctx.json.moments[MOMENT_INDEX] ?? ctx.json.moments[0];
const tag = MOMENT_INDEX ? `-m${MOMENT_INDEX + 1}` : "";
console.log(`\n== /api/generate with [${moment.id}] ${moment.year} ${moment.title} ==`);
const sample = await ensureSample();
console.log(`sample: ${sample.width}x${sample.height}`);

const [t1, t2] = await Promise.all([
  generate(sample, moment.editPrompt, 1, `tier1${tag}.jpg`),
  generate(sample, moment.editPrompt, 2, `tier2${tag}.jpg`),
]);
report("first (parallel)", t1);
report("first (parallel)", t2);

const warm1 = await generate(sample, moment.editPrompt, 1, `tier1${tag}-warm.jpg`);
report("warm", warm1);
