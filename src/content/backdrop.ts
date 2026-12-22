import { parseColor } from '../color/parse.ts';
import type { Oklch } from '../color/convert.ts';

/**
 * Reading what an element's CSS background paints: which layers there are,
 * where an image layer lies, and what color a gradient amounts to.
 */

export interface ImageLayer {
  url: string;
  size: string;
  pos: string;
  repeat: string;
}

/** Split a computed value at top-level commas (url() contents may hold quotes and commas). */
export function splitLayers(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = '';
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) {
      out.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(value.slice(start).trim());
  return out;
}

const COLOR = /(?:rgba?|hsla?|color|oklch|oklab|lab|lch)\([^()]*\)/g;

/** The color a gradient amounts to, and how far its lightness ranges. Null if it has no colors we can read. */
export function gradientColor(layer: string): { color: Oklch; spread: number } | null {
  let lo = 1, hi = 0, l = 0, a = 0, b = 0, alpha = 0, w = 0, n = 0;
  for (const m of layer.match(COLOR) ?? []) {
    const c = parseColor(m);
    if (!c) continue;
    n++;
    alpha += c.a;
    if (c.a === 0) continue;
    lo = Math.min(lo, c.l);
    hi = Math.max(hi, c.l);
    l += c.l * c.a;
    a += c.c * Math.cos((c.h * Math.PI) / 180) * c.a;
    b += c.c * Math.sin((c.h * Math.PI) / 180) * c.a;
    w += c.a;
  }
  if (!n || !w) return null;
  a /= w;
  b /= w;
  const h = ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
  return { color: { l: l / w, c: Math.hypot(a, b), h, a: alpha / n }, spread: hi - lo };
}

/** Does this gradient layer fill the box (not an underline or a corner drawn with a gradient)? */
export const fillsBox = (size: string) => size === 'auto' || size === 'cover' || /^100%( 100%| auto)?$/.test(size);

/** Icons painted as a small unrepeated background (an arrow before a link) aren't what the text lies on. */
export function isSmallIcon(layer: ImageLayer): boolean {
  if (!layer.repeat.includes('no-repeat')) return false;
  const px = [...layer.size.matchAll(/([\d.]+)px/g)].map((m) => Number(m[1]));
  return px.length > 0 && Math.max(...px) <= 64;
}

/** A length, percentage or `calc(100% - 20px)` of a computed value, in px (percentages of `whole`). */
function lengthOf(token: string, whole: number): number {
  let v = 0;
  for (const m of token.replace(/^calc\(|\)$/g, '').matchAll(/([+-]?)\s*(-?[\d.]+)(px|%)/g)) {
    const x = m[3] === '%' ? (Number(m[2]) / 100) * whole : Number(m[2]);
    v += m[1] === '-' ? -x : x;
  }
  return v;
}

/** Split "calc(100% - 40px) 50%" into its two parts. */
const pair = (s: string): string[] => s.match(/calc\([^)]*\)|[^\s]+/g) ?? [];

/**
 * Where a background image is drawn within a box of the given size, in px;
 * null when it covers the box anyway (repeated).
 */
export function drawnRect(layer: ImageLayer, box: { w: number; h: number }, img: { width: number; height: number }) {
  if (!layer.repeat.includes('no-repeat')) return null;
  const { width: iw, height: ih } = img;
  if (!iw || !ih) return null;
  let w = iw;
  let h = ih;
  if (layer.size === 'cover' || layer.size === 'contain') {
    const s = Math[layer.size === 'cover' ? 'max' : 'min'](box.w / iw, box.h / ih);
    w = iw * s;
    h = ih * s;
  } else if (layer.size !== 'auto') {
    const [sw, sh = 'auto'] = pair(layer.size);
    if (sw !== 'auto') w = lengthOf(sw, box.w);
    if (sh !== 'auto') h = lengthOf(sh, box.h);
    if (sw === 'auto') w = (iw * h) / ih;
    else if (sh === 'auto') h = (ih * w) / iw;
  }
  const [px = '0%', py = '50%'] = pair(layer.pos);
  // Percentages align the same point of image and box: they refer to the space left over.
  return { x: lengthOf(px, box.w - w), y: lengthOf(py, box.h - h), w, h };
}
