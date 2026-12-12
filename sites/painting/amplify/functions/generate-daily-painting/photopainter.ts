/**
 * Picture for the Waveshare ESP32-S3-PhotoPainter: a 7.3" Spectra 6 e-ink
 * panel, 800x480, six pigments.
 *
 * Two jobs. First the layout: a painting is shown whole (or very nearly), so
 * it is sized for whichever of the frame's two layouts shows more of it -
 * beside a label column, or above a caption band. The firmware draws the
 * label itself and tells the layouts apart by the picture's width, so the
 * boxes below must match include/display_config.h in daily-picture-frames
 * (photopainter).
 *
 * Then the colour: the insect site's spectra6.ts method with a lighter hand
 * on the tone. Dither against what the pigments really look like, write the
 * pure colour the firmware maps onto each pigment. See that file for the
 * reasoning.
 */
import { Jimp } from 'jimp';

type Rgb = readonly [number, number, number];

/**
 * What the PNG contains, in the order black, white, yellow, red, blue,
 * green. The firmware reads each channel as off or full, so these must stay
 * the pure primaries.
 */
export const PANEL_PALETTE: ReadonlyArray<Rgb> = [
  [0, 0, 0],
  [255, 255, 255],
  [255, 255, 0],
  [255, 0, 0],
  [0, 0, 255],
  [0, 255, 0],
];

/**
 * Approximate real colour of each Spectra 6 pigment on the glass, same
 * order. The values tuned by eye on the M5Stack Paper Color (same pigment
 * system); not yet checked against this larger panel.
 */
export const PIGMENTS_MEASURED: ReadonlyArray<Rgb> = [
  [2, 2, 2],
  [190, 200, 200],
  [205, 202, 0],
  [135, 19, 0],
  [5, 64, 158],
  [39, 102, 60],
];

export const PANEL_WIDTH = 800;
export const PANEL_HEIGHT = 480;

/** Picture beside a label column: ART_SIDE_WIDTH in the firmware. */
const SIDE_BOX = { width: 590, height: PANEL_HEIGHT };
/** Picture above a caption band: ART_BAND_HEIGHT in the firmware. */
const BAND_BOX = { width: PANEL_WIDTH, height: 420 };
/**
 * How far past "fits entirely" a picture may be enlarged, losing its edges,
 * to fill its box better. 1.08 trims at most about 7% of one dimension.
 */
const MAX_OVERFILL = 1.08;

// Gentler than the insect site's illustration settings (1.4 / 1.1): these
// are paintings, and the point is to recognise them.
const AUTOCONTRAST_CUTOFF = 0.5;
const SATURATION = 1.25;
const CONTRAST = 1.05;
const ERROR_LIMIT = 96;

export interface ArtSize {
  width: number;
  height: number;
}

function sizeInBox(width: number, height: number, box: ArtSize): ArtSize {
  const fit = Math.min(box.width / width, box.height / height);
  const cover = Math.max(box.width / width, box.height / height);
  const scale = Math.min(cover, fit * MAX_OVERFILL);
  return {
    width: Math.min(box.width, Math.round(width * scale)),
    height: Math.min(box.height, Math.round(height * scale)),
  };
}

/** The size a painting of the given shape is shown at on the frame. */
export function artSizeFor(width: number, height: number): ArtSize {
  const side = sizeInBox(width, height, SIDE_BOX);
  const band = sizeInBox(width, height, BAND_BOX);
  return side.width * side.height >= band.width * band.height ? side : band;
}

const clamp8 = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : v);

/** ITU-R 601 luma, as PIL's convert("L") computes it. */
const luma = (r: number, g: number, b: number): number =>
  (r * 19595 + g * 38470 + b * 7471 + 0x8000) >> 16;

/**
 * Stretch the tonal range so the darkest and lightest `cutoff` percent of
 * channel values clip to 0 and 255. One stretch for all three channels,
 * unlike spectra6.ts: stretching each channel separately shifts the colour
 * balance, and a painting's overall cast (a hazy blue Monet, a brown
 * Rembrandt) is part of the painting.
 */
function autocontrast(data: Buffer, cutoff: number): void {
  const histogram = new Uint32Array(256);
  for (let i = 0; i < data.length; i += 4) {
    histogram[data[i]!]!++;
    histogram[data[i + 1]!]!++;
    histogram[data[i + 2]!]!++;
  }
  const cut = Math.floor(((data.length / 4) * 3 * cutoff) / 100);

  let lo = 0;
  for (let seen = 0; lo < 255; lo++) {
    seen += histogram[lo]!;
    if (seen > cut) break;
  }
  let hi = 255;
  for (let seen = 0; hi > 0; hi--) {
    seen += histogram[hi]!;
    if (seen > cut) break;
  }
  if (hi <= lo) return; // flat picture: nothing to stretch

  const scale = 255 / (hi - lo);
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) lut[v] = clamp8(Math.round((v - lo) * scale));
  for (let i = 0; i < data.length; i += 4) {
    data[i] = lut[data[i]!]!;
    data[i + 1] = lut[data[i + 1]!]!;
    data[i + 2] = lut[data[i + 2]!]!;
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
  for (let i = 0; i < PIGMENTS_MEASURED.length; i++) {
    const [pr, pg, pb] = PIGMENTS_MEASURED[i]!;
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
  const black = PIGMENTS_MEASURED[0]!;
  const white = PIGMENTS_MEASURED[1]!;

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
      const pigment = PIGMENTS_MEASURED[chosen]!;
      const ideal = PANEL_PALETTE[chosen]!;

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
 * Convert a painting into the frame's picture: sized for its layout,
 * tone-fitted to what the glass can show, and dithered against the real
 * pigment colours. Returns PNG bytes containing only the six PANEL_PALETTE
 * colours, and the size chosen.
 */
export async function toPhotoPainterPng(input: Buffer): Promise<{ png: Buffer; size: ArtSize }> {
  const image = await Jimp.read(input);
  const size = artSizeFor(image.bitmap.width, image.bitmap.height);
  image.cover({ w: size.width, h: size.height });

  const { data, width, height } = image.bitmap;
  autocontrast(data, AUTOCONTRAST_CUTOFF);
  saturate(data, SATURATION);
  addContrast(data, CONTRAST);
  ditherToPigments(data, width, height, ERROR_LIMIT);

  // Encoder settings as in spectra6.ts: jimp's defaults are several times
  // larger on dithered data, and inputHasAlpha must not be set.
  const png = await image.getBuffer('image/png', {
    colorType: 2,
    filterType: 0,
    deflateLevel: 9,
    deflateStrategy: 0,
  });
  return { png, size };
}
