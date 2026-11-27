# Time Lens

Time Lens is a phone web app. You point your camera at a place and hold still, and the view fades into the same spot in an earlier year. Move the phone and it fades back to the live camera. You can also upload a photo instead of using the camera.

![Today and the past, side by side, for four places](docs/examples.jpg)

## How it works

1. The phone sends its GPS position and compass heading to the server.
2. The server looks up the place with OpenStreetMap (Nominatim) and nearby Wikipedia articles.
3. An LLM picks a few moments in that place's history and writes an image-edit prompt for each one. The prompt says what to change (buildings, roads, people, cars) and what to keep (camera angle, horizon, hills, water), plus a photo style that fits the year, such as wet plate in the 1860s or black-and-white film in the 1930s.
4. When you hold the phone still, the app grabs a frame and sends it to FLUX.2 klein 4B running on a RunPod serverless endpoint. It asks for a small, fast version first and then a sharper one, and fades each one in over the camera.
5. A dial lets you pick the year. Years after today show an imagined future.
6. You can save a "then and now" image and keep your places on a map.

The start screen fades between a present-day photo and its past version:

![The start screen in the present and in 1880](docs/start-screen.jpg)

These come straight from the app, with no hand edits: each photo went through the history step and Klein once. Each run takes about 10 to 15 seconds in total.

![Five photos and what the app made from each one](docs/app-results.jpg)

This is the smoke test's output: a Wikimedia photo of the Walnut Street Bridge in Chattanooga, and the same view in 1935.

![Walnut Street Bridge today and in 1935](docs/bridge-1935.jpg)

## Getting the era right

Klein paints every name it reads, and it keeps whatever the prompt tells it to keep. So the prompt rules in `lib/server/history.ts` treat a city skyline as something built, not as a horizon. The prompt describes the skyline of that year: how tall ordinary buildings were, which towers already stood, open sky around them, and the lamps and boats of the time. It never names a building that didn't exist yet. The server also picks the photo style for the year (sepia for the 1880s, black and white up to the 1930s, Kodachrome colour for the 1940s to 1960s).

## Running it

You need Node 20 or newer, an OpenAI API key, a RunPod API key, and a RunPod serverless endpoint running a FLUX.2 klein image-edit worker.

Create `.env.local`:

```
TIMELENS_OPENAI_API_KEY=...
RUNPOD_API_KEY=...
RUNPOD_ENDPOINT_ID=...
# optional: "low" (default) or "none", which is 2 to 3 seconds faster but gets more era details wrong
TIMELENS_REASONING=low
```

Then:

```
npm install
npm run build
npm start
```

Phones only allow camera and motion access over HTTPS. One way to get HTTPS is `tailscale serve`. To use `next dev` that way, set `DEV_ORIGIN` to your tailnet hostname.

`node scripts/smoke.mjs http://localhost:3000` checks the whole path: it asks for moments at the Walnut Street Bridge and runs two image sizes through Klein.

## The Klein worker

The app does not include the worker. Any RunPod serverless worker that takes this input will work:

```json
{ "input": { "prompt": "...", "image": "<base64 JPEG>", "width": 1024, "height": 768,
             "num_inference_steps": 4, "seed": 1 } }
```

It should return `{ "image_b64": "<base64 PNG>" }`. The app also sends `{ "input": { "warm": true } }` when you open the lens so a worker starts up early. See `lib/server/runpod.ts` and `PLAN.md` for the details.

## Photo credits

The example photos are from Wikimedia Commons. The past versions are made by the app from these photos.

- "San Francisco Ferry Building (cropped).jpg" by JaGa, CC BY-SA 4.0
- "Walnut Street Bridge, Chattanooga, Tennessee.JPG" by Snickersnack30, CC BY-SA 3.0
- "Walnut Street Bridge; Chattanooga, Tennessee; April 5, 2013.JPG" by Stephen Matthew Milligan, CC BY-SA 3.0
- "Pont de Brooklyn de nuit - Octobre 2008 edit.jpg" by Martin St-Amant (S23678), CC BY 3.0
- "Lower Manhattan from Brooklyn May 2015 panorama.jpg" by King of Hearts, CC BY-SA 3.0

`scripts/hero/*.json` lists the source file, author and license for every example image.
