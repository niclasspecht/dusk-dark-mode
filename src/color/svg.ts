import { formatColor } from './convert.ts';
import { parseColor } from './parse.ts';
import { transformArt, type Palette } from './transform.ts';

/**
 * Recolors SVG source text for a dark page: every color in presentation
 * attributes, style attributes and <style> blocks goes through
 * transformArt(). The root gets a light default fill and color, because
 * shapes without a fill are drawn black.
 *
 * Works on the text with regular expressions instead of a DOM parser, so it
 * also runs where there is no DOM and stays cheap for small icons.
 */

const PROPS = 'fill|stroke|stop-color|flood-color|lighting-color|color';
const ATTR = new RegExp(`(\\s(?:${PROPS}))(\\s*=\\s*)(["'])([^"']*)\\3`, 'g');
const DECL = new RegExp(`((?:^|[\\s;{"'])(?:${PROPS}))(\\s*:\\s*)([^;"'}<>!]+)`, 'g');
const ROOT = /<svg\b[^>]*>/i;

export interface SvgOptions {
  /** Also turn light neutral shapes dark (decorations on a light page). */
  mapLight: boolean;
}

export function recolorSvg(svg: string, p: Palette, opts: SvgOptions): string {
  const cache = new Map<string, string>();
  const map = (value: string): string => {
    let out = cache.get(value);
    if (out === undefined) {
      const c = parseColor(value.trim());
      out = c && c.a > 0 ? formatColor(transformArt(c, p, opts.mapLight)) : value;
      cache.set(value, out);
    }
    return out;
  };
  let out = svg
    .replace(ATTR, (_m, name: string, eq: string, q: string, v: string) => `${name}${eq}${q}${map(v)}${q}`)
    .replace(DECL, (_m, name: string, colon: string, v: string) => `${name}${colon}${map(v)}`);
  out = out.replace(ROOT, (tag) => {
    const black = map('#000');
    let t = tag;
    if (!/\sfill\s*=/.test(t)) t = t.replace(/^<svg\b/i, `<svg fill="${black}"`);
    if (!/\scolor\s*=/.test(t)) t = t.replace(/^<svg\b/i, `<svg color="${black}"`);
    return t;
  });
  return out;
}

/** Larger of the root's width/height (or viewBox size); 0 if unknown. */
export function svgSize(svg: string): number {
  return Math.max(...svgBox(svg));
}

/**
 * Large in both directions: a decorative shape, whose white parts may be
 * darkened. A wide, low one is a wordmark: white there means it was made for
 * a dark or colored header.
 */
export function isDecoration(svg: string): boolean {
  const [w, h] = svgBox(svg);
  return Math.max(w, h) >= DECORATION_SIZE && Math.min(w, h) >= DECORATION_SIZE * 0.6 && Math.max(w, h) < Math.min(w, h) * 2.5;
}

function svgBox(svg: string): [number, number] {
  const tag = ROOT.exec(svg)?.[0];
  if (!tag) return [0, 0];
  const num = (name: string) => parseFloat(new RegExp(`\\s${name}\\s*=\\s*["']?([\\d.]+)`).exec(tag)?.[1] ?? '');
  const w = num('width');
  const h = num('height');
  if (w > 0 || h > 0) return [w || h, h || w];
  const vb = /viewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(tag);
  return vb ? [Number(vb[1]), Number(vb[2])] : [0, 0];
}

/** Decorations from this size on may have their white shapes darkened. */
export const DECORATION_SIZE = 120;

/** Decode the SVG text of a data: URL, or null. */
export function decodeSvgDataUrl(url: string): string | null {
  if (!/^data:image\/svg\+xml/i.test(url)) return null;
  const comma = url.indexOf(',');
  if (comma < 0) return null;
  const meta = url.slice(0, comma);
  const body = url.slice(comma + 1);
  try {
    if (/;base64/i.test(meta)) {
      const bin = atob(body);
      return new TextDecoder().decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0)));
    }
    return decodeURIComponent(body);
  } catch {
    return /;base64/i.test(meta) ? null : body;
  }
}

export function svgDataUrl(svg: string): string {
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

/** Area of the box around a simple SVG shape, from its attributes; 0 if it can't be told cheaply. */
export function shapeArea(el: Pick<Element, 'tagName' | 'getAttribute'>): number {
  const n = (name: string) => parseFloat(el.getAttribute(name) ?? '') || 0;
  switch (el.tagName) {
    case 'rect':
      return el.getAttribute('width')?.trim() === '100%' ? Infinity : n('width') * n('height');
    case 'circle':
      return 4 * n('r') ** 2;
    case 'ellipse':
      return 4 * n('rx') * n('ry');
    case 'path':
      return pathArea(el.getAttribute('d') ?? '');
    case 'polygon':
      return pathArea(`M${el.getAttribute('points') ?? ''}`);
    default:
      return 0;
  }
}

const PARAMS: Record<string, number> = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 };

/** Box of a short path, by its end points (long paths are lettering or drawings, not plates). */
function pathArea(d: string): number {
  if (d.length > 700) return 0;
  let x = 0, y = 0, sx = 0, sy = 0;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [, letter, rest] of d.matchAll(/([a-z])([^a-df-z]*)/gi)) {
    const cmd = letter.toUpperCase();
    const count = PARAMS[cmd];
    if (count === undefined) return 0;
    if (!count) {
      x = sx;
      y = sy;
      continue;
    }
    const rel = letter !== cmd;
    // Arc flags may be glued to the next number ("0 01.5 2").
    const text = cmd === 'A' ? rest.replace(/((?:-?[\d.]+[\s,]*){3}?)([01])[\s,]*([01])[\s,]*(?=[-\d.])/g, '$1 $2 $3 ') : rest;
    const v = (text.match(/-?(?:\d*\.\d+|\d+\.?)(?:e-?\d+)?/gi) ?? []).map(Number);
    for (let i = 0; i + count <= v.length; i += count) {
      const end = i + count;
      if (cmd === 'H') x = v[i] + (rel ? x : 0);
      else if (cmd === 'V') y = v[i] + (rel ? y : 0);
      else {
        x = v[end - 2] + (rel ? x : 0);
        y = v[end - 1] + (rel ? y : 0);
      }
      if (cmd === 'M' && i === 0) {
        sx = x;
        sy = y;
      }
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x);
      y1 = Math.max(y1, y);
    }
  }
  return x1 > x0 && y1 > y0 ? (x1 - x0) * (y1 - y0) : 0;
}
