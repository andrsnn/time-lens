import type { ContextResponse, Moment } from "@/lib/types";

const USER_AGENT = "TimeLens/0.1 (+https://github.com/andrsnn/time-lens)";
const MODEL = "gpt-5.6-luna";
const FETCH_TIMEOUT_MS = 8000;

const COMPASS = ["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"] as const;

export class HistoryError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.name = "HistoryError";
    this.status = status;
  }
}

type GeoInfo = {
  displayName: string;
  category?: string;
  type?: string;
  address: Record<string, string>;
  extratags: Record<string, string>;
};

type WikiPage = {
  title: string;
  description?: string;
  extract?: string;
  distanceM?: number;
  bearing?: string;
};

const inflight = new Map<string, Promise<ContextResponse>>();

export function headingOctant(heading: number | null | undefined): number | null {
  if (heading == null || !Number.isFinite(heading)) return null;
  return Math.round((((heading % 360) + 360) % 360) / 45) % 8;
}

function toRad(d: number) {
  return (d * Math.PI) / 180;
}

function distanceM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371000 * 2 * Math.asin(Math.sqrt(a));
}

function bearingTo(lat1: number, lon1: number, lat2: number, lon2: number): string {
  const y = Math.sin(toRad(lon2 - lon1)) * Math.cos(toRad(lat2));
  const x =
    Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
    Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(toRad(lon2 - lon1));
  const deg = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  return COMPASS[Math.round(deg / 45) % 8];
}

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).hostname}`);
  return res.json();
}

async function reverseGeocode(lat: number, lon: number): Promise<GeoInfo> {
  const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lon}&zoom=18&addressdetails=1&extratags=1`;
  const j = (await getJson(url)) as {
    display_name?: string;
    category?: string;
    type?: string;
    address?: Record<string, string>;
    extratags?: Record<string, string> | null;
    error?: string;
  };
  if (j.error || !j.display_name) throw new Error(`Nominatim: ${j.error ?? "no result"}`);
  return {
    displayName: j.display_name,
    category: j.category,
    type: j.type,
    address: j.address ?? {},
    extratags: j.extratags ?? {},
  };
}

async function wikiNearby(lat: number, lon: number): Promise<WikiPage[]> {
  const url =
    `https://en.wikipedia.org/w/api.php?action=query&generator=geosearch&ggscoord=${lat}%7C${lon}` +
    `&ggsradius=2000&ggslimit=20&prop=extracts%7Ccoordinates%7Cdescription&exintro=1&explaintext=1&exlimit=20&format=json`;
  const j = (await getJson(url)) as {
    query?: {
      pages?: Record<
        string,
        { title: string; description?: string; extract?: string; coordinates?: { lat: number; lon: number }[] }
      >;
    };
  };
  const pages = Object.values(j.query?.pages ?? {}).map((p): WikiPage => {
    const c = p.coordinates?.[0];
    return {
      title: p.title,
      description: p.description,
      extract: p.extract?.replace(/\s+/g, " ").slice(0, 700),
      distanceM: c ? Math.round(distanceM(lat, lon, c.lat, c.lon)) : undefined,
      bearing: c ? bearingTo(lat, lon, c.lat, c.lon) : undefined,
    };
  });
  pages.sort((a, b) => (a.distanceM ?? 1e9) - (b.distanceM ?? 1e9));
  return pages;
}

const SYSTEM = `You are the historian and prompt writer for Time Lens, a phone app. The user points their camera at a real outdoor scene; an image-editing model (FLUX.2 klein) then re-renders that exact photo as the same view at a moment in the past. You choose the moments and write the edit prompts.

You know the GPS position, the compass direction the camera faces, the reverse-geocoded address and nearby Wikipedia articles. When the user's photo is attached, LOOK at it first and build the prompt around what is actually in it. The result must stay recognisably the same place (same horizon feature, same slope of the ground, same sky) while the era change is obvious at a glance and the picture makes someone curious about the history of the spot. When no photo is attached, write a prompt that works on whatever is in frame.

Return ONLY a JSON object, no prose and no code fences:
{"visible": string[], "place": string, "moments": [{"id": "m1", "year": number, "title": string, "caption": string, "editPrompt": string}]}

visible: write this FIRST. When a photo is attached, list the 4 to 10 main things actually visible in it, in plain nouns. Be thorough about man-made things, including small ones: houses, fences, raised garden beds, mown lawn, bare graded dirt, driveways, tools, furniture, poles, cars (e.g. "oak trees", "wooded hillside", "raised garden bed", "mown lawn", "wooden fence", "table with tools", "sky"). Do NOT list the deck, porch, railing or roof the camera is standing on or under. With no photo, use []. Everything in editPrompt must be consistent with this list.

place: short human label, e.g. "Walnut Street Bridge, Chattanooga, Tennessee".

moments: exactly ONE entry, id "m1". The user message names a period. Pick the single most interesting event or condition at or near this place in or close to that period. For early periods name the specific peoples of this place, not generic "Native Americans".
- Be specific to THIS place and, when a camera direction is given, to what lay in that direction at the time (river, ridge, rail yard, farmland, fort, forest). Prefer events and conditions that changed how the place LOOKED. If the spot is residential or has no notable article nearby, use the history of the neighbourhood, town and region: what this ground was then (farm field, forest, wagon road, mill village).
- Choose moments about how the place looked and how people lived and worked here. Wars and disasters are fine. Do not build a moment around a lynching, murder or execution of an individual.
- year: a single integer. Negative for BCE. For broad pre-contact periods pick one representative year.
- title: at most 6 words. caption: one or two plain factual sentences shown to the user, about the people and activity the picture shows. Do not invent precise facts. If you are unsure of a detail, stay general.

editPrompt rules. The edit model (FLUX.2 klein) has no negative prompts: it paints every noun it reads. NEVER write "no", "without", "remove", "free of" or a list of things that should be absent. Say what IS there instead. 80 to 140 words, plain sentences, in this order:

1. Replacement instruction, first sentence. Name the man-made things from the visible list and what stood on that ground in that year: "Replace the two houses, the picket fence, the driveway and the utility pole in this photo with <what was there>, keeping the same camera position, the same <ridge line / shoreline / river / horizon feature from the visible list> and the same slope of the ground." Only name things from the visible list. Leave the deck, porch, railing or window the camera is looking from unmentioned. A city skyline is man-made: never keep it. Replace it with the skyline of that year (see rule 7).

2. "The result is a <photographic look> of this exact view in <year>:" then a positive description of the whole scene, laid out with the photo's own geometry: what stands "where the houses were", what covers the ground "where the driveway was", what is "in the foreground", "in the middle distance", "on the horizon". Buildings that existed then but looked different get their period form in the same position (materials, roof, porch, paint, chimney). For a large landmark that existed, say it stands in the same position and how its surface looked then.

3. Keep the view open. Also keep the three or four most recognisable features of the photo that already existed in that year in exactly the same place, shape and size (the biggest trees, the ridge line, a bend in the river, the shoreline, a large rock, a bridge or landmark that was already built), and say so by naming them, so the past version reads as the same photo with its history restored, not a different picture. The foreground stays open ground of the period (meadow, field, clearing, mud flat, dirt street, beach, marsh) so the same horizon feature stays clearly visible. Put tall trees only where trees already are in the photo or where the buildings were. Never fill the foreground with tree trunks.

4. One focal historical subject, always. A photo of empty woodland or an empty lot is a failure: the picture has to make someone curious about what happened here. Put ONE specific, true-to-period subject in the middle distance, small enough to fit the scene and in a place where it could really be (on the ground, on the water, on the road). Pick what fits the moment, for example: people of the named nation at work near their dwellings; a farm family and a mule team; soldiers' tents and a picket line; a road or railroad crew grading and laying track; a steam tug, a lumber schooner or a ferry on the water; a streetcar and people in period dress; a wagon and team at a store front. When the city or neighbourhood did not exist yet, show that plainly (open land, dunes, marsh, forest edge) AND show the human activity that was there at that time.

5. Historical accuracy is mandatory. Use what is documented for this place and year: the right nation or community by name, their real dwellings, clothing, tools, boats, crops and animals; the right building materials, vehicles, uniforms and rail or ship technology for that year. Examples of the care expected: 18th-century Cherokee and Muscogee towns in the Southeast had rectangular wattle-and-daub or log houses with bark or thatch roofs, corn fields and dugout canoes, and people wore trade-cloth shirts, leggings and moccasins (never tipis, never Plains feather headdresses); Ohlone people on San Francisco Bay built domed tule houses and tule reed boats; 1860s armies used white canvas wall tents and wedge tents. Nothing may appear that did not exist yet in that year and place (check bridges, towers, rail lines, vehicles, power lines, lamp types). If you are unsure of a detail, use the general well-documented form, never an invented specific. When the user message gives an exact year, describe who actually lived and worked on this ground in THAT year: check it against removals, wars, founding dates and the arrival of roads and railroads (for example the Cherokee were forced out of the Chattanooga area in 1838, so 1850 there is a young river and railroad town, not Native hunting country).

6. The photographic look is named in sentence 2 and nowhere else:
   - 1840s-1850s: "daguerreotype, silvery monochrome with soft edges"
   - 1860s-1880s: "albumen wet-plate photograph in warm sepia"
   - 1890s-1930s: "gelatin silver black-and-white photograph with fine grain"
   - 1940s-1960s: "Kodachrome colour slide with saturated reds and blues"
   - 1970s or later, and everything before photography (pre-1840): "realistic natural colour photograph in natural daylight". Never sepia or monochrome for pre-photography eras.

7. Cities and skylines. When the photo shows a city skyline or tall buildings, describe the skyline as it really stood in that year, in positive terms:
   - The typical height of ordinary buildings then, in storeys. Get the era right: big US downtowns had three- to six-storey brick buildings until the 1880s, steel-frame office buildings of ten to twenty storeys from the 1890s, and Lower Manhattan already had towers of twenty to forty-seven storeys by 1910 (Park Row Building 1899, Singer Building 1908). A city that had a skyline in that year keeps a skyline in the picture, at that year's height.
   - By name, the few tallest buildings that had already been built by that year and can be seen from this direction, with their real shape and material (for Lower Manhattan in 1935: the gothic spire of the Woolworth Building, the pyramid top of 40 Wall Street, the stepped tower of 70 Pine Street). Name only buildings completed by that year, and only ones that really stand in this part of the view.
   - How much open sky there is around them: say "open sky surrounds the towers" when the skyline was lower and thinner than today's.
   - Period lighting at night: dim yellow windows here and there, gas or early electric street lamps, small lamps along a bridge roadway, bridge cables as thin dark lines. Strings of lights along cables, floodlit tops and glass curtain walls are modern.
   - Waterfronts of the time: wooden piers, pier sheds, warehouses, steamships, tugboats, barges, ferries.
   - Never write the name of a building, bridge or landmark that did not exist yet in that year, anywhere in editPrompt, not even to replace it or to say it was not built yet: the edit model paints every name it reads. Call modern buildings in sentence 1 only "the modern towers" or "the modern buildings".
   - In rule 3, never list the skyline, the skyline silhouette or the city's towers among the features kept in the same place, shape and size. Keep the water, the shoreline and any bridge that already stood.

Example (a street of houses below a wooded ridge, moment 1776, Cherokee): "Replace the two houses, the picket fence, the driveway and the utility pole in this photo with a small Cherokee settlement, keeping the same camera position, the same Lookout Mountain ridge line and the same slope of the ground. The result is a realistic natural colour photograph in natural daylight of this exact view in 1776: two rectangular wattle-and-daub houses with bark roofs stand where the houses were, beside a field of young corn and beans where the street was. A woman in a trade-cloth skirt tends a cooking fire and a man in a linen shirt and leggings carries a deer hide past a rack of drying corn. Open grass and a worn footpath cover the foreground where the driveway was. Oak and hickory forest rises behind the houses to the same wooded ridge under the same sky."

Do not mention GPS, the app, or the user. No lists and no quotation marks inside the prompt.`;

const PERIODS = [
  "1960s to 1980s",
  "1920s to 1950s",
  "1890s to 1910s",
  "1860s to 1880s",
  "1800 to 1850",
  "the 1700s",
  "before 1600",
];

/** Future years skip the historian prompt and the lookups: the model is told the place and the year and nothing else. */
const FUTURE_SYSTEM =
  'Reply with only this JSON object: {"place": string, "moments": [{"id": "m1", "year": number, "title": string, "caption": string, "editPrompt": string}]}. ' +
  'place: short name of the place. title: at most 6 words. caption: one or two sentences, the first starting with "Imagined:". ' +
  "editPrompt: the FLUX.2 image prompt. FLUX.2 edits the attached photo, so write it as an edit of that photo.";

function futureMessage(place: string, year: number, direction?: string): string {
  const lines = [
    `This is ${place}, look it up. Make a prediction about its future in ${year}. Write a FLUX.2 image prompt reimagining ${place} in ${year}. Be bold and surprising, and occasionally jarring.`,
  ];
  if (direction) lines.push("", `Follow this direction above everything else: ${direction}`);
  return lines.join("\n");
}

/** X in the future prompt: the Wikipedia article the camera stands at, if any, then the area. */
function placeName(geo: GeoInfo | null, wiki: WikiPage[] | null, lat: number, lon: number): string {
  const landmark = wiki?.find((p) => p.distanceM !== undefined && p.distanceM <= 150)?.title;
  const a = geo?.address ?? {};
  const area = [a.neighbourhood ?? a.suburb, a.city ?? a.town ?? a.village ?? a.county, a.state, a.country].filter(Boolean).join(", ");
  return [landmark, area].filter(Boolean).join(", ") || geo?.displayName || `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
}

/** The hidden custom prompt. It outranks every other rule so it shows strongly in the picture. */
function overrideRules(direction: string): string {
  return [
    `USER OVERRIDE, HIGHEST PRIORITY: "${direction}"`,
    "This direction wins over every other rule above, including historical accuracy, the prediction for this place and how much of the photo is kept. Keep only the year and the camera position unless the direction changes those too.",
    "Build the whole moment around it: it must be the dominant, unmistakable thing in the picture, named in sentence 1 of editPrompt and described large and in detail in sentence 2. The title and caption describe it too.",
  ].join("\n");
}

/** Rule 6 of SYSTEM, worked out here so the model cannot pick the wrong look for an exact year. */
function photoLook(year: number): string {
  if (year >= 1840 && year < 1860) return "daguerreotype, silvery monochrome with soft edges";
  if (year >= 1860 && year < 1890) return "albumen wet-plate photograph in warm sepia";
  if (year >= 1890 && year < 1940) return "gelatin silver black-and-white photograph with fine grain";
  if (year >= 1940 && year < 1970) return "Kodachrome colour slide with saturated reds and blues";
  return "realistic natural colour photograph in natural daylight";
}

function buildUserMessage(
  lat: number,
  lon: number,
  heading: number | null | undefined,
  geo: GeoInfo | null,
  wiki: WikiPage[] | null,
  period?: string,
): string {
  const lines: string[] = [];
  lines.push(`Coordinates: ${lat.toFixed(5)}, ${lon.toFixed(5)}`);
  const oct = headingOctant(heading);
  lines.push(
    oct == null
      ? "Camera direction: unknown. Do not mention a direction."
      : `Camera direction: facing ${COMPASS[oct]} (${Math.round(heading as number)} degrees).`,
  );
  if (geo) {
    lines.push(`Reverse geocode: ${geo.displayName}`);
    if (geo.category || geo.type) lines.push(`OSM feature: ${geo.category ?? ""}/${geo.type ?? ""}`);
    const tags = Object.entries(geo.extratags)
      .filter(([k]) => /wikipedia|wikidata|start_date|heritage|historic|description/.test(k))
      .map(([k, v]) => `${k}=${v}`);
    if (tags.length) lines.push(`OSM tags: ${tags.join("; ")}`);
  } else {
    lines.push("Reverse geocode: unavailable. Infer the place from the coordinates.");
  }
  if (wiki && wiki.length) {
    lines.push("", "Nearby Wikipedia articles (distance and direction from the camera):");
    for (const p of wiki) {
      const where = p.distanceM != null ? `${p.distanceM} m ${p.bearing}` : "nearby";
      lines.push(`- ${p.title} [${where}]${p.description ? ` (${p.description})` : ""}: ${p.extract ?? ""}`);
    }
  } else {
    lines.push("", "Nearby Wikipedia articles: none found. Use the history of the town and region.");
  }
  // The hidden custom prompt rides after a marker in the period text (engine.goToYear).
  const [periodText, direction] = (period ?? "").split(" ||DIRECTION|| ");
  lines.push("", `Period to pick from: ${periodText || PERIODS[Math.floor(Math.random() * PERIODS.length)]}.`);
  const exactYear = Number(periodText?.match(/year (-?\d+)/)?.[1]);
  if (Number.isFinite(exactYear) && periodText) {
    lines.push(`Photographic look for ${exactYear} (rule 6), use exactly these words: "${photoLook(exactYear)}".`);
  }
  if (direction?.trim()) lines.push("", overrideRules(direction.trim()));
  lines.push("", "Return the JSON object now.");
  return lines.join("\n");
}

// Tolerates code fences and prose around the object.
export function parseJsonLoose(text: string): unknown {
  let t = text.trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  try {
    return JSON.parse(t);
  } catch {
    const start = t.indexOf("{");
    const end = t.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(t.slice(start, end + 1));
    throw new Error("no JSON object found");
  }
}

function normalize(raw: unknown, fallbackPlace: string): ContextResponse {
  const obj = (raw ?? {}) as { place?: unknown; moments?: unknown };
  const list = Array.isArray(obj.moments) ? obj.moments : [];
  const moments: Moment[] = [];
  for (const m of list as Record<string, unknown>[]) {
    const year = typeof m?.year === "number" ? m.year : parseInt(String(m?.year), 10);
    const editPrompt = typeof m?.editPrompt === "string" ? m.editPrompt.trim() : "";
    const title = typeof m?.title === "string" ? m.title.trim() : "";
    if (!Number.isFinite(year) || !editPrompt || !title) continue;
    moments.push({
      id: "",
      year: Math.round(year),
      title,
      caption: typeof m.caption === "string" ? m.caption.trim() : "",
      editPrompt,
    });
  }
  moments.sort((a, b) => b.year - a.year);
  const trimmed = moments.slice(0, 5).map((m, i) => ({ ...m, id: `m${i + 1}` }));
  if (trimmed.length < 1) throw new HistoryError("Claude returned no usable moment");
  const place = typeof obj.place === "string" && obj.place.trim() ? obj.place.trim() : fallbackPlace;
  return { place, moments: trimmed };
}

async function askModel(userMessage: string, image?: string, system = SYSTEM): Promise<string> {
  const key = process.env.TIMELENS_OPENAI_API_KEY;
  if (!key) throw new HistoryError("TIMELENS_OPENAI_API_KEY is not set", 500);
  let res: Response;
  try {
    res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: MODEL,
        messages: [
          { role: "system", content: system },
          {
            role: "user",
            content: image
              ? [
                  { type: "text", text: userMessage },
                  { type: "image_url", image_url: { url: `data:image/jpeg;base64,${image}`, detail: "low" } },
                ]
              : userMessage,
          },
        ],
        reasoning_effort: process.env.TIMELENS_REASONING ?? "low", // "low" (default) gets era details right, such as skyline heights; "none" is 2-3 s faster
        response_format: { type: "json_object" },
      }),
      signal: AbortSignal.timeout(60_000),
    });
  } catch (e) {
    throw new HistoryError(`OpenAI call failed: ${(e as Error).message}`);
  }
  const body = await res.text();
  if (!res.ok) throw new HistoryError(`OpenAI API error ${res.status}: ${body.slice(0, 300)}`, res.status === 429 ? 429 : 502);
  const data = JSON.parse(body) as { choices?: { message?: { content?: string } }[] };
  const text = data.choices?.[0]?.message?.content;
  if (!text) throw new HistoryError(`OpenAI returned no text: ${body.slice(0, 300)}`);
  return text;
}

async function build(
  lat: number,
  lon: number,
  heading: number | null | undefined,
  image?: string,
  period?: string,
): Promise<ContextResponse> {
  const t0 = Date.now();
  const [geoR, wikiR] = await Promise.allSettled([reverseGeocode(lat, lon), wikiNearby(lat, lon)]);
  const geo = geoR.status === "fulfilled" ? geoR.value : null;
  const wiki = wikiR.status === "fulfilled" ? wikiR.value : null;
  if (geoR.status === "rejected") console.warn("[context] nominatim failed:", (geoR.reason as Error).message);
  if (wikiR.status === "rejected") console.warn("[context] wikipedia failed:", (wikiR.reason as Error).message);
  const t1 = Date.now();

  // A future year gets only the place and the year (futureMessage), not the history prompt.
  const [periodText, direction] = (period ?? "").split(" ||DIRECTION|| ");
  const asked = Number(periodText.match(/year (-?\d+)/)?.[1]);
  const text =
    asked > new Date().getFullYear()
      ? await askModel(futureMessage(placeName(geo, wiki, lat, lon), asked, direction?.trim() || undefined), image, FUTURE_SYSTEM)
      : await askModel(
          buildUserMessage(lat, lon, heading, geo, wiki, period) + (image ? "\nThe photo of the current view is attached." : ""),
          image,
        );
  let parsed: unknown;
  try {
    parsed = parseJsonLoose(text);
  } catch (e) {
    throw new HistoryError(`Could not parse Claude JSON (${(e as Error).message}): ${text.slice(0, 200)}`);
  }
  const fallbackPlace = geo?.displayName.split(",").slice(0, 3).join(",").trim() ?? `${lat.toFixed(3)}, ${lon.toFixed(3)}`;
  const result = normalize(parsed, fallbackPlace);
  console.log(
    `[context] ${result.place}: ${result.moments.length} moments, lookups ${t1 - t0}ms, model ${Date.now() - t1}ms, wiki ${wiki?.length ?? "fail"}`,
  );
  console.log(`[context] prompt: ${result.moments[0]?.editPrompt}`);
  return result;
}

export async function getContext(
  lat: number,
  lon: number,
  heading: number | null | undefined,
  image?: string,
  period?: string,
): Promise<ContextResponse> {
  if (image || period) return build(lat, lon, heading, image, period);
  const key = `${lat.toFixed(3)},${lon.toFixed(3)},${headingOctant(heading) ?? "x"}`;
  // No result cache: every request picks a fresh random moment.
  const pending = inflight.get(key);
  if (pending) return pending;

  const p = build(lat, lon, heading)
    .finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}
