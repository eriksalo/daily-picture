/**
 * Spectra 6 conversion for the M5Stack Paper Color frame.
 *
 * The panel has six pigments, and they are much darker and duller than the
 * colours M5GFX names them with: its "white" is a light grey, its "blue" a
 * deep navy, its "red" a brick. Dithering against the idealised values picks
 * pigments for colours the glass cannot show and the picture comes out murky
 * with wrong hues. So this works in two palettes:
 *
 *   MEASURED  - roughly what each pigment looks like on the glass. All the
 *               colour decisions (tone fitting, nearest pigment, error
 *               diffusion) happen against these.
 *   IDEALISED - M5GFX's `Panel_ED2208` values. The PNG is written with these,
 *               because the firmware maps each one onto its pigment exactly.
 *
 * The method is a port of `m5papercolor/tools/make_demo_images.py` in the
 * daily-picture-frames repo, which was tuned by eye on the real panel. Keep
 * the two in step.
 *
 * Output is PNG, not JPEG. JPEG's chroma subsampling and ringing smear a
 * hard-dithered image into colours that are not on the palette, which the
 * device then re-quantises into mush.
 */
import { Jimp } from 'jimp';

type Rgb = readonly [number, number, number];

/**
 * What the PNG contains: exactly the palette in M5GFX `Panel_ED2208.cpp`, in
 * the order black, white, yellow, red, blue, green. Do not "improve" these;
 * the firmware must keep receiving exactly these six values.
 */
export const SPECTRA6_PALETTE: ReadonlyArray<Rgb> = [
  [0, 0, 0],        // black
  [255, 255, 255],  // white
  [255, 243, 56],   // yellow
  [191, 0, 0],      // red
  [100, 64, 255],   // blue
  [67, 138, 28],    // green
];

/**
 * Approximate real colour of each pigment on the glass, same order. Keep in
 * step with MEASURED in make_demo_images.py and PANEL_*_RGB in the firmware's
 * include/display_config.h.
 */
export const SPECTRA6_MEASURED: ReadonlyArray<Rgb> = [
  [2, 2, 2],        // black
  [190, 200, 200],  // white
  [205, 202, 0],    // yellow
  [135, 19, 0],     // red
  [5, 64, 158],     // blue
  [39, 102, 60],    // green
];

export interface Spectra6Options {
  width: number;
  height: number;
  /** Percent of pixels clipped at each end of each channel before stretching. */
  autocontrastCutoff: number;
  /** >1 pushes colours toward the pigments, which are all strongly saturated. */
  saturation: number;
  contrast: number;
  /** Largest error carried per channel; stops runaway streaks out of gamut. */
  errorLimit: number;
}

/** The values approved on the real panel (make_demo_images.py defaults). */
export const SPECTRA6_DEFAULTS: Spectra6Options = {
  width: 600,
  height: 338,
  autocontrastCutoff: 1,
  saturation: 1.4,
  contrast: 1.1,
  errorLimit: 96,
};

const clamp8 = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : v);

/** ITU-R 601 luma, as PIL's convert("L") computes it. */
const luma = (r: number, g: number, b: number): number =>
  (r * 19595 + g * 38470 + b * 7471 + 0x8000) >> 16;

/**
 * Stretch each channel so that its darkest and lightest `cutoff` percent of
 * pixels clip to 0 and 255. Same as PIL's ImageOps.autocontrast.
 */
function autocontrast(data: Buffer, cutoff: number): void {
  const pixels = data.length / 4;
  for (let c = 0; c < 3; c++) {
    const histogram = new Uint32Array(256);
    for (let i = c; i < data.length; i += 4) histogram[data[i]!]!++;

    const cut = Math.floor((pixels * cutoff) / 100);
    let remaining = cut;
    for (let v = 0; v < 256 && remaining > 0; v++) {
      const taken = Math.min(remaining, histogram[v]!);
      histogram[v]! -= taken;
      remaining -= taken;
    }
    remaining = cut;
    for (let v = 255; v >= 0 && remaining > 0; v--) {
      const taken = Math.min(remaining, histogram[v]!);
      histogram[v]! -= taken;
      remaining -= taken;
    }

    let lo = 0;
    while (lo < 256 && histogram[lo] === 0) lo++;
    let hi = 255;
    while (hi >= 0 && histogram[hi] === 0) hi--;
    if (hi <= lo) continue; // flat channel: nothing to stretch

    const scale = 255 / (hi - lo);
    const lut = new Uint8Array(256);
    for (let v = 0; v < 256; v++) lut[v] = clamp8(Math.floor((v - lo) * scale));
    for (let i = c; i < data.length; i += 4) data[i] = lut[data[i]!]!;
  }
}

/** Blend away from the grey version of each pixel. PIL ImageEnhance.Color. */
function saturate(data: Buffer, factor: number): void {
  for (let i = 0; i < data.length; i += 4) {
    const grey = luma(data[i]!, data[i + 1]!, data[i + 2]!);
    for (let c = 0; c < 3; c++) {
      data[i + c] = clamp8(Math.round(grey + (data[i + c]! - grey) * factor));
    }
  }
}

/** Blend away from the picture's mean grey. PIL ImageEnhance.Contrast. */
function addContrast(data: Buffer, factor: number): void {
  let total = 0;
  for (let i = 0; i < data.length; i += 4) {
    total += luma(data[i]!, data[i + 1]!, data[i + 2]!);
  }
  const mean = Math.floor(total / (data.length / 4) + 0.5);
  for (let i = 0; i < data.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      data[i + c] = clamp8(Math.round(mean + (data[i + c]! - mean) * factor));
    }
  }
}

function nearestPigment(r: number, g: number, b: number): number {
  let best = 0;
  let bestDistance = Infinity;
  for (let i = 0; i < SPECTRA6_MEASURED.length; i++) {
    const [pr, pg, pb] = SPECTRA6_MEASURED[i]!;
    const dr = r - pr, dg = g - pg, db = b - pb;
    const distance = dr * dr + dg * dg + db * db;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = i;
    }
  }
  return best;
}

/**
 * Squeeze the picture into the glass's black..white range, then serpentine
 * Floyd-Steinberg against the measured pigments. Writes the idealised colour
 * of each chosen pigment back into `data`.
 */
function ditherToPigments(data: Buffer, w: number, h: number, errorLimit: number): void {
  const black = SPECTRA6_MEASURED[0]!;
  const white = SPECTRA6_MEASURED[1]!;

  // Float working copy so diffused error is not truncated at each step.
  const work = new Float32Array(w * h * 3);
  for (let p = 0, i = 0; p < w * h; p++, i += 4) {
    for (let c = 0; c < 3; c++) {
      work[p * 3 + c] = black[c]! + (data[i + c]! * (white[c]! - black[c]!)) / 255;
    }
  }

  const limit = (error: number): number =>
    error < -errorLimit ? -errorLimit : error > errorLimit ? errorLimit : error;

  for (let y = 0; y < h; y++) {
    const step = y & 1 ? -1 : 1;
    const lastRow = y + 1 >= h;
    for (let n = 0, x = step === 1 ? 0 : w - 1; n < w; n++, x += step) {
      const p = (y * w + x) * 3;
      const r = work[p]!, g = work[p + 1]!, b = work[p + 2]!;
      const chosen = nearestPigment(r, g, b);
      const pigment = SPECTRA6_MEASURED[chosen]!;
      const ideal = SPECTRA6_PALETTE[chosen]!;

      const out = (y * w + x) * 4;
      data[out] = ideal[0];
      data[out + 1] = ideal[1];
      data[out + 2] = ideal[2];
      data[out + 3] = 255;

      const er = limit(r - pigment[0]);
      const eg = limit(g - pigment[1]);
      const eb = limit(b - pigment[2]);
      const ahead = x + step;
      const behind = x - step;
      const hasAhead = ahead >= 0 && ahead < w;
      const hasBehind = behind >= 0 && behind < w;

      const spread = (q: number, share: number): void => {
        work[q] = work[q]! + er * share;
        work[q + 1] = work[q + 1]! + eg * share;
        work[q + 2] = work[q + 2]! + eb * share;
      };
      if (hasAhead) spread(p + step * 3, 7 / 16);
      if (!lastRow) {
        const below = p + w * 3;
        if (hasBehind) spread(below - step * 3, 3 / 16);
        spread(below, 5 / 16);
        if (hasAhead) spread(below + step * 3, 1 / 16);
      }
    }
  }
}

/**
 * Convert a generated image into a Paper Color frame: cover-cropped and
 * resized to the panel's image area, tone-fitted to what the glass can show,
 * and dithered against the real pigment colours. Returns PNG bytes containing
 * only the six SPECTRA6_PALETTE colours.
 */
export async function toSpectra6Png(
  input: Buffer,
  overrides: Partial<Spectra6Options> = {},
): Promise<Buffer> {
  const opts: Spectra6Options = { ...SPECTRA6_DEFAULTS, ...overrides };

  const image = await Jimp.read(input);
  image.cover({ w: opts.width, h: opts.height });

  const { data, width, height } = image.bitmap;

  autocontrast(data, opts.autocontrastCutoff);
  saturate(data, opts.saturation);
  addContrast(data, opts.contrast);
  ditherToPigments(data, width, height, opts.errorLimit);

  // Encoder settings matter a lot here, and jimp's defaults are pessimal for
  // dithered data. Download time is battery on this frame.
  //   colorType 2       - store RGB; our alpha is a constant 255.
  //   filterType 0      - no per-row filtering; prediction only hurts on dither.
  //   deflateStrategy 0 - jimp defaults to 3 (Z_RLE), which is far worse here.
  // Do NOT set `inputHasAlpha: false`: that describes the *input* bitmap, which
  // is RGBA. Claiming otherwise makes pngjs read 3 bytes per pixel from a
  // 4-byte-per-pixel buffer, shifting every channel progressively across the
  // image and silently producing off-palette colours.
  return image.getBuffer('image/png', {
    colorType: 2,
    filterType: 0,
    deflateLevel: 9,
    deflateStrategy: 0,
  });
}
