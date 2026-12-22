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
  /** Share of the ink that is pale (near white, little color). */
  light?: number;
}

/** Images are measured at this size (longest side). */
export const SIZE = 96;
/** Recolor rasters up to this many pixels; larger ones aren't logos. */
export const MAX_RECOLOR_PIXELS = 1024 * 1024;

/** A picture is summarized as GRID × GRID cells: how light and how opaque it is where. */
export const GRID = 8;

/** Two hex digits per cell, row by row: lightness (OKLCH) and opacity, 0–f each. */
export function coverGrid(data: Uint8ClampedArray, width: number): string {
  const height = Math.floor(data.length / 4 / width);
  let out = '';
  for (let gy = 0; gy < GRID; gy++) {
    const y0 = Math.floor((gy * height) / GRID);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * height) / GRID));
    for (let gx = 0; gx < GRID; gx++) {
      const x0 = Math.floor((gx * width) / GRID);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * width) / GRID));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let y = y0; y < y1 && y < height; y++) {
        for (let x = x0; x < x1 && x < width; x++) {
          const i = (y * width + x) * 4;
          const w = data[i + 3] / 255;
          r += data[i] * w;
          g += data[i + 1] * w;
          b += data[i + 2] * w;
          a += w;
          n++;
        }
      }
      const l = a > 0 ? srgbToOklch(r / a / 255, g / a / 255, b / a / 255).l : 0;
      out += Math.round(Math.min(1, l) * 15).toString(16) + Math.round((n ? a / n : 0) * 15).toString(16);
    }
  }
  return out;
}

/** Lightness and opacity of a picture at a spot (0–1 from its top left corner). */
export function coverAt(grid: string, u: number, v: number): { l: number; a: number } {
  const cell = (t: number) => Math.min(GRID - 1, Math.max(0, Math.floor(t * GRID)));
  const i = (cell(v) * GRID + cell(u)) * 2;
  return { l: parseInt(grid[i], 16) / 15, a: parseInt(grid[i + 1], 16) / 15 };
}

/** Pale and opaque all over: a backdrop (soft gradient, paper texture), not a picture of something. */
export function isPaper(grid: string): boolean {
  if (!grid) return false;
  for (let i = 0; i < grid.length; i += 2) if (parseInt(grid[i], 16) < 13 || parseInt(grid[i + 1], 16) < 14) return false;
  return true;
}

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
export function classify(data: Uint8ClampedArray, width = Math.round(Math.sqrt(data.length / 4))): Measure {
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
    } else if (luma < 0.3 && srgbToOklch(r / 255, g / 255, b / 255).l < 0.5) {
      // Luma underrates saturated reds and blues: #df0000 is a bright brand red, not a dark color.
      darkColor += w;
    }
    if (a > 230) {
      opaque++;
      const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      buckets.set(key, (buckets.get(key) ?? 0) + 1);
    }
  }
  const dark = ink > 0 ? (darkNeutral + darkColor) / ink : 0;
  const light = ink > 0 ? lightNeutral / ink : 0;
  if (ink < 8 || transparent / total < 0.12) return { kind: 'keep', dark, light };
  // Artwork is made of a few flat colors; photos of many shades.
  const top = [...buckets.values()].sort((x, y) => y - x).slice(0, 4).reduce((s, n) => s + n, 0);
  // Thin strokes (small text) have hardly any fully opaque pixels: that's artwork too.
  const flat = opaque < ink * 0.3 || top / opaque >= 0.6;
  if (flat) {
    // A badge (white lettering on a red or black plate) brings its own contrast: keep it.
    if (lightNeutral / ink >= 0.06) {
      const badge = badgeMetrics(data, width);
      if (badge.enclosed >= 0.04 && badge.solid >= 0.7) return { kind: 'keep', dark, light };
    }
    if (darkNeutral / ink >= 0.85) return { kind: 'invert', dark, light };
    if (dark >= 0.2) return { kind: 'recolor', dark, light };
    if (lightNeutral / ink >= 0.6) return { kind: 'light', dark, light };
    return { kind: 'keep', dark, light };
  }
  // A light tile is for cut-out photos of dark products (a black cable, a
  // speaker): mostly dark neutral. Dark colored renders (a navy 3D
  // illustration with a glow) are made for colored backgrounds and sit fine
  // on a dark page.
  return { kind: dark >= 0.4 && darkNeutral / ink >= 0.25 ? 'tile' : 'keep', dark, light };
}


/**
 * Does the artwork look like a badge: white lettering on solid colored or
 * black plates (a store logo), which brings its own contrast? Two signs:
 * a good part of the ink is light and sits inside an opaque shape (the
 * lettering), and the dark/colored ink is mostly solid area rather than
 * thin strokes. A black wordmark next to a round icon with a white glyph
 * fails the second test, so its text is still made light.
 */
export function badgeMetrics(data: Uint8ClampedArray, w: number): { enclosed: number; solid: number } {
  const h = Math.floor(data.length / 4 / w);
  const d = Math.max(2, Math.round(Math.min(w, h) / 24));
  // Far enough to cross a letter, not so far that it jumps over a gap between shapes.
  const reach = Math.max(d * 4, Math.round(Math.min(w, h) / 2));
  const opaque = (x: number, y: number) => x >= 0 && y >= 0 && x < w && y < h && data[(y * w + x) * 4 + 3] >= 200;
  const isLight = (i: number) => {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    return data[i + 3] >= 26 && Math.max(r, g, b) - Math.min(r, g, b) < 38 && 0.2126 * r + 0.7152 * g + 0.0722 * b > 204;
  };
  const reachesPlate = (x: number, y: number, dx: number, dy: number) => {
    for (let k = d; k <= reach; k += d) {
      const nx = x + dx * k;
      const ny = y + dy * k;
      if (!opaque(nx, ny)) return false;
      if (!isLight((ny * w + nx) * 4)) return true;
    }
    return false;
  };
  let ink = 0;
  let enclosed = 0;
  let plate = 0;
  let solid = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      if (data[i + 3] < 26) continue;
      ink++;
      if (isLight(i)) {
        if (reachesPlate(x, y, 1, 0) && reachesPlate(x, y, -1, 0) && reachesPlate(x, y, 0, 1) && reachesPlate(x, y, 0, -1)) enclosed++;
      } else if (data[i + 3] >= 200) {
        plate++;
        if (opaque(x + d, y) && opaque(x - d, y) && opaque(x, y + d) && opaque(x, y - d)) solid++;
      }
    }
  }
  return { enclosed: ink ? enclosed / ink : 0, solid: plate ? solid / plate : 0 };
}
