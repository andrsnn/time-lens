# Time Lens — plan

Phone web app. Point the rear camera at a scene, hold still, and the view fades into the same
view at a historical moment chosen for the current GPS location. Move the phone and it fades back
to live camera.

## Decisions (from research)

- D1. Model: a **FLUX.2 klein 4B** RunPod serverless endpoint (`RUNPOD_ENDPOINT_ID`).
  It accepts an arbitrary photo + instruction. 4 steps, no cfg,
  ~1-3 s warm at <=1024px.
- D2. Progressive effect = resolution ladder + client cross-fade, NOT denoise strength and NOT
  chained edits (both drift). Every tier is an edit of the ORIGINAL captured frame with the same
  prompt and seed.
  - Tier 0 (instant, client only): sepia/grain CSS filter ramps in over the live video.
  - Tier 1: long side 768, 4 steps. Fades in to ~60% opacity.
  - Tier 2: long side 1024, 4 steps. Cross-fades over tier 1 to 100%.
  - Tier 3: long side 1344, 8 steps. Only requested if the phone is still held when tier 2 lands.
  - Tiers 1 and 2 are launched in parallel at capture. All are aborted on motion.
- D3. History source: server route calls Nominatim reverse geocode + Wikipedia geosearch (no keys),
  then an LLM (originally Claude, now OpenAI, see `lib/server/history.ts`) returns 3-5 "moments" for this place and compass heading, each
  with a ready-to-use edit prompt. Prefetched at Start and refreshed when the user moves >150 m or
  turns >60 degrees, so it is ready before the first hold.
- D4. Two modes (toggle in the UI):
  - **Moment**: each hold picks one random moment for this place.
  - **Timeline**: a hold plays the moments newest to oldest, each generated from the original
    frame (tier 2 size only), cross-fading from one to the next while the phone stays still.
- D5. Stillness: gyro/accelerometer with hysteresis (still: <4 deg/s and <0.35 m/s^2 for 1500 ms,
  moved: >12 deg/s or >1.0 m/s^2 for 150 ms). Fallback and capture veto: 64x48 grayscale frame
  differencing at 8 Hz (still <4 mean abs diff, moved >10 on two consecutive frames).
- D6. iPhone testing over Tailscale: `tailscale serve --bg --https=8443 http://127.0.0.1:3000`,
  then set `DEV_ORIGIN` to the tailnet hostname so it lands in `allowedDevOrigins`.
- D7. Keys stay server-side in `.env.local` (`RUNPOD_API_KEY`, `RUNPOD_ENDPOINT_ID`, `TIMELENS_OPENAI_API_KEY`).

## API contract (the boundary between the two implementation agents)

### POST /api/context
Request: `{ lat: number, lon: number, accuracy?: number, heading?: number | null }`
Response 200:
```json
{
  "place": "Walnut Street Bridge, Chattanooga, Tennessee",
  "moments": [
    { "id": "m1", "year": 1863, "title": "Siege of Chattanooga",
      "caption": "One or two sentences shown to the user.",
      "editPrompt": "Full image-edit prompt." }
  ]
}
```
`moments` has 3-5 entries sorted newest to oldest. Errors: `{ "error": string }` with 4xx/5xx.
Server caches by lat/lon rounded to 3 decimals + heading octant.

### POST /api/generate
Request: `{ image: string (base64 JPEG, no data: prefix), width: number, height: number,
prompt: string, tier: 1 | 2 | 3, seed: number }` (`width`/`height` are the sent JPEG's pixels.)
Response 200: `{ "image": "data:image/jpeg;base64,...", "ms": number, "runpodMs": number, "tier": 1 }`
Server picks output size from tier (long side 768 / 1024 / 1344, same aspect as input, both
dimensions floored to multiples of 16), steps 4 / 4 / 8, re-encodes Klein's PNG to JPEG q85 with
sharp, and cancels the RunPod job (`POST /cancel/<id>`) when the request is aborted.
`export const runtime = 'nodejs'`, `export const maxDuration = 120`.

### POST /api/warm
No body. Fires `{input:{warm:true}}` at the endpoint and returns `{ ok: true }` immediately.
Client calls it when the Start button is tapped.

## RunPod call
- `POST https://api.runpod.ai/v2/$RUNPOD_ENDPOINT_ID/run`, body `{input:{prompt,image,width,height,
  num_inference_steps,seed}}`, header `Authorization: Bearer $RUNPOD_API_KEY`.
- `/run` may return `COMPLETED` directly. Otherwise poll `GET /status/<id>`: first after 700 ms,
  then every 700 ms. Fail on `FAILED|CANCELLED|TIMED_OUT`. Result is `output.image_b64` (PNG).
- Send the photo in `image` only (not image2-4). Set width/height to the photo's aspect or the
  worker letterboxes with gray bars.

## Edit prompt pattern (Claude writes one per moment)
Name what changes, then state what stays: "Re-render this exact view as it appeared in <year> in
<place> ... Keep the exact camera position, angle, framing, horizon line and terrain unchanged.
Replace all modern buildings, roads, vehicles, signs, power lines ... with <period specifics for
THIS place>. <Photographic look for the era>." Look by era: daguerreotype 1840s-50s, albumen/wet
plate 1860s-80s, gelatin silver 1900-30s, Kodachrome 1940s-60s, realistic colour otherwise
(including pre-photography).

## Client state machine
IDLE -> (tap Start: request motion + orientation permission, camera, geolocation; call /api/warm
and /api/context) -> LIVE -> STEADYING (first still sample, 1.5 s timer, tier 0 filter starts)
-> CAPTURED (frame diff veto passed; JPEG long side 1024, q0.85) -> GENERATING (tiers 1+2 in
flight) -> REVEALING (opacity ramps, tier 3 or timeline steps) -> LIVE on any "moved" (abort
fetches, overlay fades out in 300 ms).

## Work split
- **Server agent** owns: `lib/server/*`, `app/api/**`, `next.config.ts`, `scripts/smoke.mjs`.
- **Client agent** owns: `app/page.tsx`, `app/layout.tsx`, `app/globals.css`, `components/**`,
  `lib/client/*`, `public/**`.
- Shared types live in `lib/types.ts` (already written by the lead; do not change the shapes).

## Out of scope for v1
Qwen worker, image alignment (ECC), accounts, saving/sharing images, Vercel deploy.
