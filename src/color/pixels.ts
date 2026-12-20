import { oklchToRgb255, srgbToOklch } from './convert.ts';
import { transformArt, type Palette } from './transform.ts';

/**
 * Pixel work for images, shared by the content script (images it can read
 * itself) and the service worker (everything fetched by URL, analysed and
 * recolored off the page's main thread).
 */

export type Kind = 'invert' | 'recolor' | 'light' | 'tile' | 'keep';

export interface Measure {
  kind: Kind;
  /** Share of the ink that is dark (neutral or colored). */
  dark: number;
}

/** Images are measured at this size (longest side). */
export const SIZE = 96;
/** Recolor rasters up to this many pixels; larger ones aren't logos. */
export const MAX_RECOLOR_PIXELS = 1024 * 1024;

/** Recolor RGBA pixels in place with transformArt (alpha kept). */
export function recolorPixels(data: Uint8ClampedArray, p: Palette, mapLight: boolean): void {
  const cache = new Map<number, number>();
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] === 0) continue;
    const key = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
    let rgb = cache.get(key);
    if (rgb === undefined) {
      const c = srgbToOklch(data[i] / 255, data[i + 1] / 255, data[i + 2] / 255);
      const [r, g, b] = oklchToRgb255(transformArt(c, p, mapLight));
      rgb = (r << 16) | (g << 8) | b;
      cache.set(key, rgb);
    }
    data[i] = rgb >> 16;
    data[i + 1] = (rgb >> 8) & 255;
    data[i + 2] = rgb & 255;
  }
}

/**
 * Sort an image by what it shows. Pixels are weighted by opacity: thin
 * strokes downscaled to 96 px become half-transparent but still count.
 */
export function classify(data: Uint8ClampedArray): Measure {
  let transparent = 0;
  let ink = 0;
  let darkNeutral = 0;
  let darkColor = 0;
  let lightNeutral = 0;
  let opaque = 0;
  const buckets = new Map<number, number>();
  const total = data.length / 4;
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3];
    if (a < 26) {
      transparent++;
      continue;
    }
    const w = a / 255;
    ink += w;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const luma = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    const sat = (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
    if (sat < 0.15) {
      if (luma < 0.4) darkNeutral += w;
      else if (luma > 0.8) lightNeutral += w;
    } else if (luma < 0.3) darkColor += w;
    if (a > 230) {
      opaque++;
      const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      buckets.set(key, (buckets.get(key) ?? 0) + 1);
    }
  }
  const dark = ink > 0 ? (darkNeutral + darkColor) / ink : 0;
  if (ink < 8 || transparent / total < 0.12) return { kind: 'keep', dark };
  // Artwork is made of a few flat colors; photos of many shades.
  const top = [...buckets.values()].sort((x, y) => y - x).slice(0, 4).reduce((s, n) => s + n, 0);
  // Thin strokes (small text) have hardly any fully opaque pixels: that's artwork too.
  const flat = opaque < ink * 0.3 || top / opaque >= 0.6;
  if (flat) {
    if (darkNeutral / ink >= 0.85) return { kind: 'invert', dark };
    if (dark >= 0.2) return { kind: 'recolor', dark };
    if (lightNeutral / ink >= 0.6) return { kind: 'light', dark };
    return { kind: 'keep', dark };
  }
  return { kind: dark >= 0.4 ? 'tile' : 'keep', dark };
}

