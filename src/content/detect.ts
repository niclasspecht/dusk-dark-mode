import { gradientColor } from './backdrop.ts';
import { parseColor } from '../color/parse.ts';

/**
 * Decides whether a page is bright by looking at what is actually painted:
 * a grid of points across the viewport, each resolved to the background
 * color visible at that spot. Images and videos are skipped, they say
 * nothing about the theme.
 */

export interface Sample {
  /** Share of sampled points with a bright background, 0..1 */
  lightRatio: number;
  /** Share of measured points where the page canvas (html/body background) shows through. */
  canvasSeen: number;
  /** Typical lightness (OKLCH) of the bright background, used as the mapping anchor. */
  anchor: number;
  /** Number of points that could be judged. */
  points: number;
  /** Share of points with no content at all, only <html>/<body> (page may not be rendered yet). */
  canvasShare: number;
  /** The page declares `color-scheme: light dark`, i.e. it has a dark variant for light-dark(). */
  supportsDarkScheme: boolean;
  /** Lightness of the page background (html/body), null if see-through. */
  canvas: number | null;
  /** OKLCH hue of the site's accent color, null if it has none. */
  brandHue: number | null;
}

/** OKLCH lightness from which a background counts as bright (#c4c4c4 ≈ 0.82). */
const BRIGHT = 0.82;
/** Light-ish surfaces (pale brand blues, light grays) count partly towards a bright page. */
const MEDIUM = 0.66;

/** How much a surface of this lightness counts as bright: 0 below MEDIUM, 1 from BRIGHT. */
export function brightness(l: number): number {
  return l >= BRIGHT ? 1 : l <= MEDIUM ? 0 : (l - MEDIUM) / (BRIGHT - MEDIUM);
}
const GRID_COLS = 7;
const GRID_ROWS = 6;

type Hit = { l: number } | 'media' | null;

const MEDIA_TAGS = new Set(['IMG', 'VIDEO', 'CANVAS', 'IFRAME', 'EMBED', 'OBJECT', 'PICTURE']);

/** Below this alpha a layer is treated as see-through (modal backdrops, frosted headers). */
const OPAQUE = 0.9;

/**
 * Lightness of the page background, or null when it is see-through: an
 * iframe without a background shows whatever is behind it.
 */
function canvasLightness(): number | null {
  const root = document.documentElement;
  const body = document.body;
  for (const el of [root, body]) {
    if (!el) continue;
    const c = parseColor(getComputedStyle(el).backgroundColor);
    if (c && c.a >= OPAQUE) return c.l;
  }
  if (window !== window.top) return null;
  // Nothing set: the browser paints its default canvas.
  const scheme = getComputedStyle(root).colorScheme;
  const prefersDark = matchMedia('(prefers-color-scheme: dark)').matches;
  const dark = scheme.includes('dark') && (!scheme.includes('light') || prefersDark);
  return dark ? 0.2 : 1;
}

/**
 * The page's main background: the most common bright lightness. The canvas
 * (html/body background) gets extra weight because it is what everything
 * else sits on, even when cards and banners cover most of the viewport.
 */
function dominant(bright: number[], canvas: number | null): number {
  if (!bright.length) return 1;
  const counts = new Map<number, number>();
  for (const l of bright) {
    const key = Math.round(l * 100);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  if (canvas !== null && canvas >= BRIGHT) {
    const key = Math.round(canvas * 100);
    counts.set(key, (counts.get(key) ?? 0) + 4);
  }
  let best = 100;
  let bestCount = -1;
  for (const [key, count] of counts) {
    if (count > bestCount || (count === bestCount && key > best)) {
      best = key;
      bestCount = count;
    }
  }
  // Use the exact value of a sample in that bucket rather than the rounded key.
  const exact = bright.find((l) => Math.round(l * 100) === best);
  return exact ?? best / 100;
}

/**
 * @param originalBackground returns an element's background color from
 *   before Dusk touched its inline style, so analysis sees the page's own colors.
 */
export interface SampleOptions {
  /** Also find the site's brand hue (80 style reads): only the full analysis needs it. */
  brand?: boolean;
  /** A 4×3 grid instead of 7×6: enough to confirm a known state. */
  coarse?: boolean;
}

export function sampleViewport(originalBackground?: (el: Element) => string | null, opts: SampleOptions = {}): Sample {
  const COLS = opts.coarse ? 4 : GRID_COLS;
  const ROWS = opts.coarse ? 3 : GRID_ROWS;
  const width = innerWidth;
  const height = innerHeight;
  const memo = new Map<Element, Hit>();
  const opacityMemo = new Map<Element, number>();

  /** Effective opacity including ancestors (opacity:0 menus and dimmed overlays are see-through). */
  const opacityOf = (el: Element | null): number => {
    if (!el || el === document.documentElement) return 1;
    let o = opacityMemo.get(el);
    if (o === undefined) {
      o = parseFloat(getComputedStyle(el).opacity) * opacityOf(el.parentElement);
      opacityMemo.set(el, o);
    }
    return o;
  };

  const hitFor = (el: Element): Hit => {
    let hit = memo.get(el);
    if (hit !== undefined) return hit;
    hit = null;
    if (MEDIA_TAGS.has(el.tagName)) hit = 'media';
    else if (el !== document.documentElement && el !== document.body) {
      const cs = getComputedStyle(el);
      const c = parseColor(originalBackground?.(el) ?? cs.backgroundColor);
      if (c && c.a >= OPAQUE && c.a * opacityOf(el) >= OPAQUE) hit = { l: c.l };
      else if (cs.backgroundImage.includes('url(')) hit = 'media';
    }
    memo.set(el, hit);
    return hit;
  };

  const canvas = canvasLightness();
  const scheme = getComputedStyle(document.documentElement).colorScheme;
  const values: number[] = [];
  let canvasHits = 0;
  let canvasSeen = 0;
  if (width > 0 && height > 0) {
    for (let r = 0; r < ROWS; r++) {
      for (let c = 0; c < COLS; c++) {
        const x = ((c + 0.5) / COLS) * width;
        const y = ((r + 0.5) / ROWS) * height;
        let l: number | null = canvas;
        let fromCanvas = true;
        let media = false;
        // The topmost element mostly settles it; the whole stack costs a full hit test.
        const top = document.elementFromPoint(x, y);
        const stack = top && hitFor(top) ? [top] : document.elementsFromPoint(x, y);
        // Nothing but <html>/<body> at this spot: no content rendered here (yet).
        const bare = !stack[0] || stack[0] === document.documentElement || stack[0] === document.body;
        for (const el of stack) {
          const hit = hitFor(el);
          if (hit === 'media') {
            media = true;
            break;
          }
          if (hit) {
            l = hit.l;
            fromCanvas = false;
            break;
          }
        }
        if (bare) canvasHits++;
        if (!media && l !== null) {
          values.push(l);
          if (fromCanvas) canvasSeen++;
        }
      }
    }
  }
  if (values.length < 5 && canvas !== null) values.push(canvas);

  const bright = values.filter((l) => l >= BRIGHT);
  const total = COLS * ROWS;
  return {
    canvas,
    brandHue: opts.brand === false ? null : brandHue(),
    lightRatio: values.length ? values.reduce((sum, l) => sum + brightness(l), 0) / values.length : 0,
    anchor: dominant(bright, canvas),
    points: values.length,
    canvasShare: canvasHits / total,
    canvasSeen: values.length ? canvasSeen / values.length : 0,
    supportsDarkScheme: /\blight\b/.test(scheme) && /\bdark\b/.test(scheme),
  };
}

/** Minimum chroma for a color to count as a brand color rather than a tinted gray. */
const BRAND_CHROMA = 0.07;
const HUE_BUCKETS = 12;

/**
 * The site's accent hue: its theme-color meta tag, else the most common
 * vivid color of links and buttons near the top of the page.
 */
export function brandHue(): number | null {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color" i]:not([media*="dark"])');
  const declared = meta && parseColor(meta.content.trim());
  if (declared && declared.c >= BRAND_CHROMA && declared.l > 0.25 && declared.l < 0.9) return declared.h;

  const weights = new Array<number>(HUE_BUCKETS).fill(0);
  const sums = Array.from({ length: HUE_BUCKETS }, () => [0, 0] as [number, number]);
  const add = (value: string, w: number) => {
    const c = parseColor(value);
    if (!c || c.a < 0.5 || c.c < BRAND_CHROMA) return;
    const b = Math.floor(((c.h % 360) + 360) % 360 / (360 / HUE_BUCKETS)) % HUE_BUCKETS;
    const weight = w * c.c;
    weights[b] += weight;
    sums[b][0] += Math.cos((c.h * Math.PI) / 180) * weight;
    sums[b][1] += Math.sin((c.h * Math.PI) / 180) * weight;
  };
  const els = document.querySelectorAll('a[href], button, [role="button"], header, nav');
  const limit = Math.min(els.length, 80);
  let total = 0;
  for (let i = 0; i < limit; i++) {
    const cs = getComputedStyle(els[i]);
    add(cs.color, 1);
    add(cs.backgroundColor, 2);
    total++;
  }
  let best = -1;
  for (let b = 0; b < HUE_BUCKETS; b++) if (best < 0 || weights[b] > weights[best]) best = b;
  // Needs a real signal: a few vivid elements, not one stray colored link.
  if (best < 0 || weights[best] < Math.max(0.4, total * 0.01)) return null;
  const [x, y] = sums[best];
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/**
 * Share of the whole document (not just the viewport) that sits on a bright
 * background, weighted by area, plus the bright area in viewports. Used when
 * the first screen is a dark hero banner but the page below is white. Images
 * are left out. With skipFixed, fixed layers (consent banners, sticky
 * headers, chat bubbles) are left out.
 */
export function documentBright(
  originalBackground?: (el: Element) => string | null,
  opts: { skipFixed?: boolean } = {},
): { share: number; viewports: number } {
  const body = document.body;
  if (!body) return { share: 0, viewports: 0 };
  const viewport = innerWidth * innerHeight;
  const minArea = viewport * 0.04;
  let bright = 0;
  let total = 0;
  let visited = 0;
  const visit = (el: Element, inherited: number | null, depth: number): number => {
    if (visited > 400) return 0;
    const r = el.getBoundingClientRect();
    const area = r.width * r.height;
    if (area < minArea) {
      // Wrappers without a box of their own (display: contents, or holding
      // only positioned children) still contain the page: look inside.
      if (area === 0 && depth < 7 && ++visited <= 400) for (const child of el.children) visit(child, inherited, depth + 1);
      return 0;
    }
    visited++;
    let own = inherited;
    if (MEDIA_TAGS.has(el.tagName)) own = null;
    else if (el !== body) {
      const cs = getComputedStyle(el);
      if (opts.skipFixed && cs.position === 'fixed') return 0;
      const c = parseColor(originalBackground?.(el) ?? cs.backgroundColor);
      if (c && c.a >= OPAQUE) own = c.l;
      else if (cs.backgroundImage.includes('url(')) own = null;
    }
    let covered = 0;
    if (depth < 7) for (const child of el.children) covered += visit(child, own, depth + 1);
    const rest = Math.max(0, area - covered);
    if (own !== null) {
      total += rest;
      if (own >= BRIGHT) bright += rest;
    }
    return area;
  };
  visit(body, canvasLightness(), 0);
  return { share: total ? bright / total : 0, viewports: bright / viewport };
}

/**
 * Wide bright bars left over in a site's own dark theme (a white strip
 * under the header that the site forgot to theme). Only full-width-ish,
 * low surfaces count: big bright areas would have failed the dark check.
 */
export function brightBars(): HTMLElement[] {
  const found = new Set<HTMLElement>();
  // Neighbouring points mostly land on the same elements: each is judged once.
  const seen = new Set<Element>();
  const w = innerWidth;
  const h = innerHeight;
  // Rows 20 px apart, so thin bars can't slip between them, over the upper
  // half of the screen where headers, nav strips and promo bars live.
  const rows = Math.ceil((h * 0.5) / 20);
  for (let row = 0; row < rows; row++) {
    const y = (row + 0.5) * 20;
    // Anything at least half as wide as the window crosses its middle.
    let el = document.elementFromPoint(w * 0.5, y);
    for (let depth = 0; el && depth < 6; depth++, el = el.parentElement) {
      if (MEDIA_TAGS.has(el.tagName) || el === document.body || el === document.documentElement || seen.has(el)) break;
      seen.add(el);
      const c = parseColor(getComputedStyle(el).backgroundColor);
      if (!c || c.a < OPAQUE) continue;
      if (c.l >= 0.88 && c.c < 0.05 && el instanceof HTMLElement) {
        const r = el.getBoundingClientRect();
        if (r.width >= w * 0.5 && r.height <= h * 0.2) found.add(el);
      }
      break;
    }
  }
  return [...found];
}

/** Where dialogs, consent bars and chat bubbles sit. */
const FLOAT_SPOTS = [
  [0.5, 0.5],
  [0.5, 0.95],
  [0.1, 0.9],
  [0.9, 0.9],
  [0.96, 0.94],
  [0.5, 0.05],
  [0.9, 0.12],
];

/**
 * Bright boxes floating over a site's own dark theme: consent dialogs and
 * chat bubbles usually come from another vendor who never heard of the
 * theme. Returns the box and every neutral bright surface inside it.
 */
export function brightDialogs(shadowOf: (el: Element) => ShadowRoot | null): HTMLElement[] {
  const found = new Set<HTMLElement>();
  const seen = new Set<Element>();
  const isBright = (el: Element) => {
    const cs = getComputedStyle(el);
    // Soft gradients count by their average color.
    const c = cs.backgroundImage.includes('gradient(') ? gradientColor(cs.backgroundImage)?.color : parseColor(cs.backgroundColor);
    return !!c && c.a >= OPAQUE && c.l >= 0.88 && c.c < 0.05;
  };
  for (const [fx, fy] of FLOAT_SPOTS) {
    let outer: HTMLElement | null = null;
    let floats = false;
    const x = innerWidth * fx;
    const y = innerHeight * fy;
    let el = document.elementFromPoint(x, y);
    // Consent tools hide in shadow roots.
    for (let inner = el; inner; ) {
      inner = shadowOf(inner)?.elementFromPoint(x, y) ?? null;
      if (!inner || inner === el) break;
      el = inner;
    }
    for (; el && el !== document.body; el = el.parentElement ?? ((el.getRootNode() as ShadowRoot).host || null)) {
      if (seen.has(el)) break;
      seen.add(el);
      if (el instanceof HTMLElement && !MEDIA_TAGS.has(el.tagName) && isBright(el)) outer = el;
      const { position } = getComputedStyle(el);
      if (position === 'fixed' || el.getAttribute('role') === 'dialog' || el.tagName === 'DIALOG') {
        floats = true;
        break;
      }
    }
    if (!outer || !floats || found.has(outer)) continue;
    const inside = outer.querySelectorAll<HTMLElement>('div,section,header,footer,main,ul,li,p,form,label,button,input,select,textarea,a');
    if (inside.length > 600) continue;
    found.add(outer);
    for (const el of inside) if (isBright(el)) found.add(el);
  }
  return [...found];
}
