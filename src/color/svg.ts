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
  const tag = ROOT.exec(svg)?.[0];
  if (!tag) return 0;
  const num = (name: string) => parseFloat(new RegExp(`\\s${name}\\s*=\\s*["']?([\\d.]+)`).exec(tag)?.[1] ?? '');
  const w = num('width');
  const h = num('height');
  if (w > 0 || h > 0) return Math.max(w || 0, h || 0);
  const vb = /viewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(tag);
  return vb ? Math.max(Number(vb[1]), Number(vb[2])) : 0;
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
