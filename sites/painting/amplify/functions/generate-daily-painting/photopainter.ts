/**
 * Picture for the Waveshare ESP32-S3-PhotoPainter: a 7.3" Spectra 6 e-ink
 * panel, 800x480, six pigments.
 *
 * Two jobs. First the size: a painting is shown whole (or very nearly) and
 * as large as the panel allows, with nothing else on the screen. The firmware
 * centres whatever it is sent, so a painting that is not the panel's shape
 * gets white margins rather than a heavy crop.
 *
 * Then the colour. The panel can only put one of six pigments on each pixel,
 * and the eye blends neighbouring pixels by adding their light. So all the
 * arithmetic that stands for that blending (scaling down, spreading the
 * dither error) is done on linear light, not on sRGB numbers: done on sRGB
 * numbers, as the first version did, mid-tones come out lighter than asked
 * for and the picture looks washed out. Colours the six pigments cannot mix
 * are pulled in toward grey at the same brightness before dithering, rather
 * than left for the dither to chase and smear.
 *
 * The PNG holds the pure colour the firmware maps onto each pigment.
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

/**
 * How far past "fits entirely" a picture may be enlarged, losing its edges,
 * to fill the panel better. 1.12 trims at most about 11% of one dimension.
 */
const MAX_OVERFILL = 1.12;

// Tone, applied on sRGB-encoded values before the picture is fitted to the
// glass. Paintings, not illustrations: the point is to recognise them.
const AUTOCONTRAST_CUTOFF = 0.5;
/**
 * How much of the way to a full black-to-white stretch to go. A full stretch
 * turns a deliberately hazy, low-contrast painting into a harsh one.
 */
const AUTOCONTRAST_STRENGTH = 0.7;
const SATURATION = 1.15;
const CONTRAST = 1.08;
/** Unsharp mask strength. Dithering softens edges; this puts some back. */
const SHARPEN = 0.5;

/**
 * Colours are left alone until they are this fraction of the way from grey
 * to the edge of what the pigments can mix; beyond it they are eased in so
 * that nothing ends up outside.
 */
const GAMUT_KNEE = 0.7;
/**
 * Largest dither error carried forward, in linear light. White is about 0.55,
 * so this only stops a runaway; a tight limit here throws away the very
 * error that makes a mid-tone out of white and dark pixels.
 */
const ERROR_LIMIT = 0.6;

export interface ArtSize {
  width: number;
  height: number;
}

/** The size a painting of the given shape is shown at on the frame. */
export function artSizeFor(width: number, height: number): ArtSize {
  const fit = Math.min(PANEL_WIDTH / width, PANEL_HEIGHT / height);
  const cover = Math.max(PANEL_WIDTH / width, PANEL_HEIGHT / height);
  const scale = Math.min(cover, fit * MAX_OVERFILL);
  return {
    width: Math.min(PANEL_WIDTH, Math.round(width * scale)),
    height: Math.min(PANEL_HEIGHT, Math.round(height * scale)),
  };
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

const toLinear = (encoded: number): number =>
  encoded <= 0.04045 ? encoded / 12.92 : Math.pow((encoded + 0.055) / 1.055, 2.4);

const LINEAR_FROM_BYTE = Float32Array.from({ length: 256 }, (_, v) => toLinear(v / 255));

const toEncoded = (linear: number): number =>
  linear <= 0.0031308 ? linear * 12.92 : 1.055 * Math.pow(linear, 1 / 2.4) - 0.055;

/** Relative luminance of a linear-light colour. */
const luminance = (r: number, g: number, b: number): number =>
  0.2126 * r + 0.7152 * g + 0.0722 * b;

/** The pigments in linear light. */
const PIGMENTS_LINEAR: ReadonlyArray<Rgb> = PIGMENTS_MEASURED.map(
  ([r, g, b]) => [LINEAR_FROM_BYTE[r]!, LINEAR_FROM_BYTE[g]!, LINEAR_FROM_BYTE[b]!] as const,
);

/** Linear light to Oklab, where equal distances look about equally different. */
function toOklab(r: number, g: number, b: number): [number, number, number] {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

const PIGMENTS_OKLAB = PIGMENTS_LINEAR.map(([r, g, b]) => toOklab(r, g, b));

/**
 * Scale the centre of the picture down to w x h by averaging every source
 * pixel that falls under each output pixel, in linear light. Returns
 * sRGB-encoded floats (0..1), three per pixel. Jimp's own resize samples a
 * few pixels and leaves a 2-3x reduction speckled.
 */
function scaleToCover(src: Buffer, sw: number, sh: number, w: number, h: number): Float32Array {
  const scale = Math.min(sw / w, sh / h);
  const left = (sw - w * scale) / 2;
  const top = (sh - h * scale) / 2;
  const out = new Float32Array(w * h * 3);

  for (let y = 0; y < h; y++) {
    const y0 = top + y * scale;
    const y1 = y0 + scale;
    for (let x = 0; x < w; x++) {
      const x0 = left + x * scale;
      const x1 = x0 + scale;
      let r = 0, g = 0, b = 0, area = 0;
      for (let sy = Math.floor(y0); sy < y1 && sy < sh; sy++) {
        const coverY = Math.min(sy + 1, y1) - Math.max(sy, y0);
        for (let sx = Math.floor(x0); sx < x1 && sx < sw; sx++) {
          const cover = coverY * (Math.min(sx + 1, x1) - Math.max(sx, x0));
          const i = (sy * sw + sx) * 4;
          r += LINEAR_FROM_BYTE[src[i]!]! * cover;
          g += LINEAR_FROM_BYTE[src[i + 1]!]! * cover;
          b += LINEAR_FROM_BYTE[src[i + 2]!]! * cover;
          area += cover;
        }
      }
      const o = (y * w + x) * 3;
      out[o] = toEncoded(r / area);
      out[o + 1] = toEncoded(g / area);
      out[o + 2] = toEncoded(b / area);
    }
  }
  return out;
}

/**
 * Stretch the tonal range so the darkest and lightest `cutoff` percent of
 * channel values clip to 0 and 1. One stretch for all three channels:
 * stretching each separately shifts the colour balance, and a painting's
 * overall cast (a hazy blue Monet, a brown Rembrandt) is part of the
 * painting.
 */
function autocontrast(px: Float32Array, cutoff: number): void {
  const histogram = new Uint32Array(256);
  for (let i = 0; i < px.length; i++) histogram[Math.round(clamp01(px[i]!) * 255)]!++;
  const cut = Math.floor((px.length * cutoff) / 100);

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

  const low = (lo / 255) * AUTOCONTRAST_STRENGTH;
  const high = 1 - (1 - hi / 255) * AUTOCONTRAST_STRENGTH;
  const range = high - low;
  for (let i = 0; i < px.length; i++) px[i] = clamp01((px[i]! - low) / range);
}

const encodedLuma = (r: number, g: number, b: number): number =>
  0.299 * r + 0.587 * g + 0.114 * b;

/** Blend away from the grey version of each pixel. */
function saturate(px: Float32Array, factor: number): void {
  for (let i = 0; i < px.length; i += 3) {
    const grey = encodedLuma(px[i]!, px[i + 1]!, px[i + 2]!);
    for (let c = 0; c < 3; c++) px[i + c] = clamp01(grey + (px[i + c]! - grey) * factor);
  }
}

/** Blend away from the picture's mean grey. */
function addContrast(px: Float32Array, factor: number): void {
  let total = 0;
  for (let i = 0; i < px.length; i += 3) total += encodedLuma(px[i]!, px[i + 1]!, px[i + 2]!);
  const mean = total / (px.length / 3);
  for (let i = 0; i < px.length; i++) px[i] = clamp01(mean + (px[i]! - mean) * factor);
}

/** Unsharp mask with a 3x3 blur: adds `amount` of the detail the blur removes. */
function sharpen(px: Float32Array, w: number, h: number, amount: number): void {
  const blurred = new Float32Array(px.length);
  const weights = [1, 2, 1];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      for (let c = 0; c < 3; c++) {
        let sum = 0, weight = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= w) continue;
            const k = weights[dy + 1]! * weights[dx + 1]!;
            sum += px[(yy * w + xx) * 3 + c]! * k;
            weight += k;
          }
        }
        blurred[(y * w + x) * 3 + c] = sum / weight;
      }
    }
  }
  for (let i = 0; i < px.length; i++) px[i] = clamp01(px[i]! + (px[i]! - blurred[i]!) * amount);
}

/**
 * Fit the picture to the glass: its black becomes the black pigment and its
 * white the white pigment (which is a light grey; the eye takes it for
 * white). Converts `px` from sRGB-encoded to linear light, in place.
 */
function fitToGlass(px: Float32Array): void {
  const black = PIGMENTS_MEASURED[0]!;
  const white = PIGMENTS_MEASURED[1]!;
  for (let i = 0; i < px.length; i += 3) {
    for (let c = 0; c < 3; c++) {
      px[i + c] = toLinear((black[c]! + px[i + c]! * (white[c]! - black[c]!)) / 255);
    }
  }
}

interface Plane {
  normal: Rgb;
  offset: number;
}

/**
 * The faces of the solid the six pigments span in linear light: every colour
 * some mixture of pigments can show lies inside it. Each face is a plane
 * through three pigments with all the others on one side; a point is inside
 * when normal . point + offset >= 0 for every face.
 */
function gamutFaces(): Plane[] {
  const points = PIGMENTS_LINEAR;
  const faces: Plane[] = [];
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      for (let k = j + 1; k < points.length; k++) {
        const a = points[i]!, b = points[j]!, c = points[k]!;
        const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
        const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
        let n = [u[1]! * v[2]! - u[2]! * v[1]!, u[2]! * v[0]! - u[0]! * v[2]!, u[0]! * v[1]! - u[1]! * v[0]!];
        const length = Math.hypot(n[0]!, n[1]!, n[2]!);
        if (length < 1e-9) continue;
        n = n.map((value) => value / length);
        let offset = -(n[0]! * a[0] + n[1]! * a[1] + n[2]! * a[2]);

        const sides = points
          .filter((_, index) => index !== i && index !== j && index !== k)
          .map((p) => n[0]! * p[0] + n[1]! * p[1] + n[2]! * p[2] + offset);
        const allInside = sides.every((side) => side >= -1e-6);
        const allOutside = sides.every((side) => side <= 1e-6);
        if (!allInside && !allOutside) continue;
        if (allOutside) {
          n = n.map((value) => -value);
          offset = -offset;
        }
        faces.push({ normal: [n[0]!, n[1]!, n[2]!], offset });
      }
    }
  }
  return faces;
}

const GAMUT_FACES = gamutFaces();

/**
 * Pull colours the pigments cannot mix in toward the grey of the same
 * brightness. Brightness carries a painting's drawing, so that is what is
 * kept; saturation is what gives. Colours well inside are untouched.
 */
function compressToGamut(px: Float32Array, knee: number): void {
  const black = PIGMENTS_LINEAR[0]!;
  const white = PIGMENTS_LINEAR[1]!;
  const blackY = luminance(black[0], black[1], black[2]);
  const whiteY = luminance(white[0], white[1], white[2]);

  for (let i = 0; i < px.length; i += 3) {
    const r = px[i]!, g = px[i + 1]!, b = px[i + 2]!;
    const along = clamp01((luminance(r, g, b) - blackY) / (whiteY - blackY));
    const greyR = black[0] + along * (white[0] - black[0]);
    const greyG = black[1] + along * (white[1] - black[1]);
    const greyB = black[2] + along * (white[2] - black[2]);
    const dr = r - greyR, dg = g - greyG, db = b - greyB;

    // How far along grey -> colour the edge of the gamut is (1 = at the colour).
    let reach = Infinity;
    for (const { normal, offset } of GAMUT_FACES) {
      const fall = normal[0] * dr + normal[1] * dg + normal[2] * db;
      if (fall >= -1e-12) continue;
      const room = Math.max(0, normal[0] * greyR + normal[1] * greyG + normal[2] * greyB + offset);
      reach = Math.min(reach, room / -fall);
    }
    if (!Number.isFinite(reach)) continue;

    const depth = 1 / Math.max(reach, 1e-6); // 1 = on the edge, more = outside
    if (depth <= knee) continue;
    const eased = knee + (1 - knee) * (1 - Math.exp(-(depth - knee) / (1 - knee)));
    const keep = eased / depth;
    px[i] = greyR + dr * keep;
    px[i + 1] = greyG + dg * keep;
    px[i + 2] = greyB + db * keep;
  }
}

/** The pigment that looks closest to a linear-light colour. */
function nearestPigment(r: number, g: number, b: number): number {
  const [L, A, B] = toOklab(r, g, b);
  let best = 0;
  let bestDistance = Infinity;
  for (let i = 0; i < PIGMENTS_OKLAB.length; i++) {
    const pigment = PIGMENTS_OKLAB[i]!;
    const dL = L - pigment[0], dA = A - pigment[1], dB = B - pigment[2];
    const distance = dL * dL + dA * dA + dB * dB;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = i;
    }
  }
  return best;
}

/**
 * Serpentine Floyd-Steinberg over linear light. Returns the index of the
 * pigment chosen for each pixel. `px` is used as the working buffer.
 */
function ditherToPigments(px: Float32Array, w: number, h: number, errorLimit: number): Uint8Array {
  const chosen = new Uint8Array(w * h);
  const limit = (error: number): number =>
    error < -errorLimit ? -errorLimit : error > errorLimit ? errorLimit : error;

  for (let y = 0; y < h; y++) {
    const step = y & 1 ? -1 : 1;
    const lastRow = y + 1 >= h;
    for (let n = 0, x = step === 1 ? 0 : w - 1; n < w; n++, x += step) {
      const p = (y * w + x) * 3;
      const r = px[p]!, g = px[p + 1]!, b = px[p + 2]!;
      const index = nearestPigment(r, g, b);
      chosen[y * w + x] = index;
      const pigment = PIGMENTS_LINEAR[index]!;

      const er = limit(r - pigment[0]);
      const eg = limit(g - pigment[1]);
      const eb = limit(b - pigment[2]);
      const ahead = x + step;
      const behind = x - step;
      const hasAhead = ahead >= 0 && ahead < w;
      const hasBehind = behind >= 0 && behind < w;

      const spread = (q: number, share: number): void => {
        px[q] = px[q]! + er * share;
        px[q + 1] = px[q + 1]! + eg * share;
        px[q + 2] = px[q + 2]! + eb * share;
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
  return chosen;
}

/**
 * Convert a painting into the frame's picture: sized for the panel,
 * tone-fitted to what the glass can show, and dithered against the real
 * pigment colours. Returns PNG bytes containing only the six PANEL_PALETTE
 * colours, and the size chosen.
 */
export async function toPhotoPainterPng(input: Buffer): Promise<{ png: Buffer; size: ArtSize }> {
  const source = await Jimp.read(input);
  const size = artSizeFor(source.bitmap.width, source.bitmap.height);
  const { width, height } = size;

  const px = scaleToCover(source.bitmap.data, source.bitmap.width, source.bitmap.height, width, height);
  autocontrast(px, AUTOCONTRAST_CUTOFF);
  saturate(px, SATURATION);
  addContrast(px, CONTRAST);
  sharpen(px, width, height, SHARPEN);
  fitToGlass(px);
  compressToGamut(px, GAMUT_KNEE);
  const chosen = ditherToPigments(px, width, height, ERROR_LIMIT);

  const image = new Jimp({ width, height });
  const data = image.bitmap.data;
  for (let p = 0, i = 0; p < chosen.length; p++, i += 4) {
    const colour = PANEL_PALETTE[chosen[p]!]!;
    data[i] = colour[0];
    data[i + 1] = colour[1];
    data[i + 2] = colour[2];
    data[i + 3] = 255;
  }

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
