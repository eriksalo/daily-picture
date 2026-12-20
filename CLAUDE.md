# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

**Daily Picture** is a monorepo of sister sites that each generate an AI image once a day and serve it to physical displays. Each site has its own theme, its own Amplify Gen 2 backend, its own frontend, and its own domain.

| Site | Theme | Domain |
|------|-------|--------|
| `sites/daily` | Historical event "the moment just before" — viewer knows what comes next | daily.salo.cloud |
| `sites/insect` | Insect / arthropod of the day | (TBD) |
| `sites/dog` | Dog breed / dog moment of the day | (TBD) |
| `sites/nerd` | Historically significant person in technology | nerd.salo.cloud |
| `sites/painting` | A famous public-domain painting a day (no AI) | (none yet) |

Each site generates image variants per day:
- **Grayscale 960x540** for the M5Stack PaperS3 (e-ink) and Waveshare ESP32-S3 PhotoPainter
- **Color 1280x800** for Frameo digital photo frames
- **Spectra 6 600x338 PNG** for the M5Stack Paper Color e-ink frame (`sites/insect` only so far)

## Related Repos (frame firmware lives separately)

| Repo | Purpose | Tech |
|------|---------|------|
| **daily_picture** (this repo) | Sites: daily / insect / dog / nerd / painting backends + frontends | Amplify Gen 2, Gemini 3, Vite |
| **[daily-picture-frames](https://github.com/eriksalo/daily-picture-frames)** | Hardware: M5Stack PaperS3 firmware, Frameo tooling, planned Waveshare PhotoPainter firmware | PlatformIO, ADB scripts |

**Frame ↔ site pairing**: Each frame chooses a site via config (`SITE=daily|insect|dog|nerd`). Same firmware binary, different runtime config.

**Physical displays**:
- 1× M5Stack PaperS3 (e-ink, grayscale)
- 1× M5Stack Paper Color (e-ink, 6-colour Spectra 6) — paired with `insect`
- 2× Frameo (color LCD)
- 1× Waveshare ESP32-S3 PhotoPainter (planned)

## Repo Layout

```
sites/
  daily/
    amplify/       # backend (CDK + Lambdas)
    frontend/      # Vite app
  insect/
  dog/
  nerd/
packages/
  shared/          # (planned) shared prompt framework, display-api helpers, jimp helpers
amplify.yml        # Amplify Hosting monorepo config (one app per site)
package.json       # root convenience scripts (dev:daily, sandbox:insect, etc.)
```

## Commands

All `dev:*`, `build:*`, `sandbox:*`, `install:*` scripts are at root and target a specific site, e.g.:

```bash
npm run install:daily     # Install deps for daily site (amplify + frontend)
npm run dev:daily         # Vite dev server for daily site
npm run build:daily       # Production build for daily site -> sites/daily/frontend/dist/
npm run sandbox:daily     # Deploy daily backend to personal sandbox
```

Replace `daily` with `insect`, `dog`, `nerd`, or `painting` for the other sites.

### Direct (per-site) commands
From `sites/<site>/` -- the directory that *contains* `amplify/`, NOT `amplify/`
itself. Run from inside `amplify/` and ampx prints its usage text plus
`[PathNotFoundError] ./amplify does not exist` **and still exits 0**, so a
scripted deploy looks like it succeeded when nothing was deployed.
```bash
npx ampx sandbox                           # Deploy backend to personal sandbox
npx ampx sandbox --once                    # Deploy once without watching
npx ampx sandbox secret set GOOGLE_API_KEY # Set Google AI secret (pipe value via stdin)
```
Prefer the root scripts (`npm run sandbox:once:insect`), which set the working
directory correctly.

### Frameo WiFi Setup
Tooling lives in [daily-picture-frames](https://github.com/eriksalo/daily-picture-frames) under `frameo/scripts/frameo-wifi.ps1`. Connect the frame via USB and run the script from a checkout of that repo.

### Deploy
Push to GitHub triggers Amplify Hosting builds. `amplify.yml` uses the `applications:` monorepo format — each site is a separate Amplify Hosting app in the AWS console (one app per appRoot under `sites/`). Backend deploys via `npm run sandbox:once:<site>` from the repo root (equivalently `npx ampx sandbox --once` from `sites/<site>/`, not from `sites/<site>/amplify/`).

## Architecture (per site)

**Pull-based flow**: Lambda generates images daily at 3AM MST -> stores JPEG variants + metadata.json in S3 -> devices pull via API.

**API Gateway v2 (HTTP API)** — public, no auth:
- `GET /api/display` — returns e-ink image URL + event metadata (display-api Lambda)
- `GET /api/display?device=frameo` — returns Frameo color image URL
- `GET /api/display?device=papercolor` — returns the Spectra 6 PNG for the M5Stack Paper Color (insect site; falls back to the default image if the variant is missing)
- `POST /api/generate` — triggers image generation with optional `{"style":"art_deco"}` body

**Image pipeline**: Gemini 3 Flash Preview selects the day's subject (JSON mode with responseSchema) -> Nano Banana 2 (`gemini-3.1-flash-image-preview`) generates grayscale 16:9 image -> jimp resizes to 960x540 -> then generates color 16:9 -> jimp resizes to 1280x800 -> both to S3. Text overlay (date + title) is baked into the image by the AI model via prompt.

**Since 2026-12-06 (cost cut after the Gemini prepaid credits ran out):** every site that still generates makes ONE render a day on `gemini-3.1-flash-lite-image`, and the pipeline described above is history.

- `dog`, `nerd`: one colour render with the caption baked in. `image-frameo.jpg` (1280x800) and `image.jpg` (960x540) are both jimp resizes of it.
- `insect`: one text-free Spectra 6 render for the M5Stack Paper Color, the only display on that site. `image-papercolor.png` is the dithered panel image; `image.jpg` is the same render undithered. No grayscale and no Frameo variant.
- `daily`: one grayscale render with the date and title baked in, for the M5Paper, the only display on that site. `image.jpg` only; no Frameo variant. `sites/daily` deploys to the `dailysite` sandbox stack (API `xx8d9x5rwh`). The older `dailypicture` stack (API `wets9esbwj`) and `dailybugframeo` have no source here and their schedules are DISABLED.

Frames: M5Paper reads `daily`, Paper Color reads `insect`, PhotoPainter reads `painting`. Nothing reads `dog` or `nerd` from this repo's frames; they serve the Frameo kiosks.

**S3 layout** (each site has its own bucket):
```
images/YYYY-MM-DD/image.jpg              # 960x540 grayscale (e-ink)
images/YYYY-MM-DD/image-frameo.jpg       # 1280x800 color (Frameo)
images/YYYY-MM-DD/image-papercolor.png   # 600x338 Spectra 6 (M5 Paper Color; insect only)
images/YYYY-MM-DD/metadata.json          # includes frameo_image_key, papercolor_image_key
```

**Styles**: art_deco, woodcut, ink_wash, noir, sketch — each with grayscale and color variants, defined in `prompts.ts`.

**Frontend pages**:
- `index.html` — main page showing both image variants, style selector, generate button
- `frame.html` — fullscreen kiosk page for Frameo WebView, auto-refreshes hourly (Chrome 44 / ES5 compatible)

## Spectra 6 variant (M5Stack Paper Color)

`sites/insect/amplify/functions/generate-daily-insect/spectra6.ts` converts a
generated image for the Paper Color frame. Points that are easy to get wrong:

- **The prompt asks for a normal vivid illustration, and the code does the
  reduction to six colours.** `getSpectra6ImagePrompt()` wants a large, sharply
  lit subject on a plain contrasting background, with no blur or fine
  background texture (those dither into speckle). Until 2026-12-12 it demanded
  flat poster art in the six palette colours; that fed the dither colours the
  panel does not have and came out murky.
- **The variant carries no baked-in text**, unlike the grayscale and Frameo
  prompts. The firmware draws its own caption band (common name, scientific
  name, battery) in the bottom 62px of the 600x400 panel, so the artwork is the
  top 600x338 only and must be full-bleed. Baked-in text would be cropped
  mid-sentence and then covered by a second caption.
- **Two palettes: dither against the measured pigments, write the idealised
  ones.** The real pigments are far darker and duller than M5GFX's names for
  them (white is about (190,200,200), blue (5,64,158), red (135,19,0)). All
  colour decisions use `SPECTRA6_MEASURED`: autocontrast 1%, saturation x1.4,
  contrast x1.1, squeeze into the glass's black..white range, then serpentine
  Floyd-Steinberg with the error clamped to +-96. The PNG is then written with
  `SPECTRA6_PALETTE`, the exact `Panel_ED2208.cpp` values, which the firmware
  maps one-to-one onto pigments. Never write measured colours into the PNG. So
  the PNG looks garish on a monitor; to judge it, substitute the measured
  colours. The method is a port of `m5papercolor/tools/make_demo_images.py` in
  daily-picture-frames, tuned by eye on the panel - keep the two in step.
- **PNG, not JPEG.** JPEG chroma subsampling and ringing smear a hard-dithered
  image back off-palette. Encoder settings matter: `colorType: 2`,
  `filterType: 0`, `deflateStrategy: 0` produce ~50 KB, where jimp's defaults
  produce ~344 KB for identical pixels. Do **not** pass `inputHasAlpha: false` -
  that describes the input bitmap, which is RGBA, and making pngjs read 3 bytes
  per pixel from a 4-byte buffer shifts every channel across the image and
  silently yields off-palette colours.
- Runs in ~200ms for 600x338, well inside the Lambda budget. Failure is caught
  and logged; the day's other variants still publish.

## Painting site (Waveshare PhotoPainter)

`sites/painting` is the odd one out: **it generates nothing and has no Gemini
key.** Each day `generate-daily-painting` picks a painting from
`paintings.json`, downloads it from Wikimedia Commons and publishes:

- `image-photopainter.png` - for the PhotoPainter frame (`?device=photopainter`)
- `image.jpg` - the undithered painting, at most 1280x800, for the website
- `metadata.json` - `title`, `artist`, `year`, `source_url`, `generated_at`

Points that are easy to get wrong:

- **`paintings.json` is built, not edited.** `tools/build_paintings.py` asks
  Wikidata for works by painters who died before 1955 (public domain), ranks
  them by how many Wikipedia editions cover the work, and keeps only
  landscape shapes the frame can fill (aspect 1.19 to 2.3). Since 2026-12-20
  it draws on three `SOURCES`, each with its own fame bar and quota: Japan
  (prints included; at most 30 per artist so Hokusai's and Hiroshige's series
  do not fill it), the rest of the world outside Europe and North America (at
  most 6 per artist), and the western canon. 640 entries: 80 / 40 / 520. It
  starts from painters because ranking every painting times the query service
  out, and the service still fails often, so each source's result is cached in
  `tools/.cache/` (gitignored; `--refresh` asks again). The non-western
  sources do not constrain the item type, so things that are not a picture
  come back (temples, a tea bowl, calligraphy): read the list after a rebuild
  and add them to `EXCLUDED_ITEMS`. Title fixes go in `TITLE_FIXES`.
- **Captions are ASCII.** The frame's fonts are 7-bit, so the script folds
  accents when it builds the catalogue.
- **A painting is shown whole, alone on the screen.** `photopainter.ts`
  sizes it as large as fits in 800x480, trimming at most about 11% of one
  dimension (`MAX_OVERFILL`), and the firmware centres it on white. There is
  no caption on the frame; `title` / `artist` / `year` are for the website.
- **Only paintings that fill the frame are picked** (`MIN_PANEL_COVERAGE` in
  `handler.ts`, 80% of the panel; since the 2026-12-20 rebuild every catalogue entry does). The
  frame stands in landscape; in its first week half the picks were portraits
  that covered half the screen.
- **The conversion works in linear light** (since 2026-12-20). Scaling down
  and spreading dither error both stand for light adding up, so they are done
  on linear values; the first version did them on sRGB numbers, which made
  mid-tones too light and the darks hazy. Colours outside what the six
  pigments can mix are eased toward grey at the same brightness before
  dithering (`compressToGamut`), and the nearest pigment is chosen in Oklab.
  `ERROR_LIMIT` must stay loose: a tight one blows skin tones out to white.
  The insect site's `spectra6.ts` still uses the older method.
- **To judge the panel against a known picture**, `tools/show_test_picture.py`
  swaps a ready-made six-colour PNG in for today's painting (`--restore` puts
  the painting back); press KEY on the frame to fetch it. Waveshare's own
  demo pictures and split-screen comparisons live in `tools/test-pictures/`
  (gitignored), made from `02_SDCARD` in `waveshareteam/ESP32-S3-PhotoPainter`.
- **The PNG holds the six pure primaries** (`PANEL_PALETTE`), because the
  firmware reads each channel as off or full. The dither itself is the
  insect site's method against the same measured pigment colours, which have
  not been checked on this larger panel.
- **No repeats until the catalogue runs out**: `state/used-paintings.json`.
- `POST /api/generate` picks another painting for today; a body of
  `{"id":"Q12418"}` asks for one catalogue entry by Wikidata id.
- Wikimedia wants a `User-Agent` that says what the client is. Keep it.
- There is no Amplify Hosting app or domain for this site yet; `amplify.yml`
  has its entry ready. `frontend/src/app.ts` holds the API URL.

## Key Technical Constraints

- **API Gateway timeout**: 30 seconds max for synchronous calls. Generation Lambda has 120s timeout (invoked async by schedule, sync via POST).
- **Amplify Gen 2 secrets**: `secret('GOOGLE_API_KEY')` sets a placeholder in Lambda env vars. After setting the secret via CLI, you must redeploy (change handler code to force CloudFormation update).
- **Gemini JSON output**: Use `responseMimeType: 'application/json'` with `responseSchema` for structured output. Set `thinkingConfig: { thinkingBudget: 0 }` when JSON output is needed.
- **Gemini image generation**: Nano Banana 2 supports native 16:9 via `imageConfig: { aspectRatio: '16:9' }`. Returns base64 PNG in `response.candidates[0].content.parts[].inlineData`.
- **Lambda font files**: jimp bitmap fonts are NOT available in Lambda (esbuild bundles JS only). Use prompt-based text overlay instead.
- **Frameo WebView**: Chrome 44 on Android 6 — no `fetch`, no ES6 modules. `frame.html` uses `XMLHttpRequest`.
- **Frontend API URL**: Uses absolute API Gateway URL (not relative), because Amplify Hosting returns HTML for unknown paths. URL is hardcoded in each site's `frontend/src/app.ts`.
- **Git Bash path conversion**: AWS CLI paths starting with `/aws` get mangled. Use `python -c` subprocess with `shell=True` and `aws.cmd`.
- **Frameo kiosk**: Frames run `uk.nktnet.webviewkiosk` (WebviewKiosk) as default launcher on Android 6.0.1. To change WiFi, use the `frameo-wifi.ps1` tool from the `daily-picture-frames` repo via USB ADB. ADB over network: port 5555.

## File Layout (per site — example: `sites/daily/`)

- `amplify/backend.ts` — CDK: HTTP API routes, CORS, Lambda integrations
- `amplify/functions/generate-daily-image/handler.ts` — Core generation: Gemini 3 Flash -> Nano Banana 2 -> jimp -> S3 (grayscale + color)
- `amplify/functions/generate-daily-image/prompts.ts` — Subject selection + image prompt templates with grayscale/color style system
- `amplify/functions/generate-daily-image/resource.ts` — Lambda config: schedule (10:00 UTC), 120s timeout, 1024MB, GOOGLE_API_KEY secret
- `amplify/functions/display-api/handler.ts` — Device API: pre-signed URL + metadata, `?device=frameo` routing, yesterday fallback
- `amplify/storage/resource.ts` — S3 bucket, access grants (Lambda read/write, guest read)
- `frontend/src/app.ts` — Fetch display data, style selector, generate button
- `frontend/src/frame.html` — Fullscreen kiosk page for Frameo frames (Chrome 44 compatible)
- `frontend/src/index.html` — Main page with dual image display
