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
  /** Typical lightness (OKLCH) of the bright background, used as the mapping anchor. */
  anchor: number;
  /** Number of points that could be judged. */
  points: number;
  /** Share of points with no content at all, only <html>/<body> (page may not be rendered yet). */
  canvasShare: number;
  /** The page declares `color-scheme: light dark`, i.e. it has a dark variant for light-dark(). */
  supportsDarkScheme: boolean;
}

/** OKLCH lightness from which a background counts as bright (#c4c4c4 ≈ 0.82). */
const BRIGHT = 0.82;
const COLS = 7;
const ROWS = 6;

type Hit = { l: number } | 'media' | null;

const MEDIA_TAGS = new Set(['IMG', 'VIDEO', 'CANVAS', 'IFRAME', 'EMBED', 'OBJECT', 'PICTURE']);

function canvasLightness(): number {
  const root = document.documentElement;
  const body = document.body;
  for (const el of [root, body]) {
    if (!el) continue;
    const c = parseColor(getComputedStyle(el).backgroundColor);
    if (c && c.a >= 0.5) return c.l;
  }
  // Nothing set: the browser paints its default canvas.
  const scheme = getComputedStyle(root).colorScheme;
  const prefersDark = matchMedia('(prefers-color-scheme: dark)').matches;
  const dark = scheme.includes('dark') && (!scheme.includes('light') || prefersDark);
  return dark ? 0.2 : 1;
}

/**
 * @param originalBackground returns an element's background color from
 *   before Dusk touched its inline style, so analysis sees the page's own colors.
 */
/**
 * The page's main background: the most common bright lightness. The canvas
 * (html/body background) gets extra weight because it is what everything
 * else sits on, even when cards and banners cover most of the viewport.
 */
function dominant(bright: number[], canvas: number): number {
  if (!bright.length) return 1;
  const counts = new Map<number, number>();
  for (const l of bright) {
    const key = Math.round(l * 100);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  if (canvas >= BRIGHT) {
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
  const exact = [...bright, canvas].find((l) => Math.round(l * 100) === best);
  return exact ?? best / 100;
}

export function sampleViewport(originalBackground?: (el: Element) => string | null): Sample {
  const width = innerWidth;
  const height = innerHeight;
  const memo = new Map<Element, Hit>();

  const hitFor = (el: Element): Hit => {
    let hit = memo.get(el);
    if (hit !== undefined) return hit;
    hit = null;
    if (MEDIA_TAGS.has(el.tagName)) hit = 'media';
    else if (el !== document.documentElement && el !== document.body) {
      const cs = getComputedStyle(el);
      const c = parseColor(originalBackground?.(el) ?? cs.backgroundColor);
      if (c && c.a >= 0.5) hit = { l: c.l };
      else if (cs.backgroundImage.includes('url(')) hit = 'media';
    }
    memo.set(el, hit);
    return hit;
  };

  const canvas = canvasLightness();
  const scheme = getComputedStyle(document.documentElement).colorScheme;
  const values: number[] = [];
  let canvasHits = 0;
  if (width > 0 && height > 0) {
    for (let r = 0; r < ROWS; r++) {
      for (let c = 0; c < COLS; c++) {
        const x = ((c + 0.5) / COLS) * width;
        const y = ((r + 0.5) / ROWS) * height;
        let l = canvas;
        let media = false;
        const stack = document.elementsFromPoint(x, y);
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
            break;
          }
        }
        if (!media) values.push(l);
        if (bare) canvasHits++;
      }
    }
  }
  if (values.length < 5) values.push(canvas);

  const bright = values.filter((l) => l >= BRIGHT);
  return {
    lightRatio: bright.length / values.length,
    anchor: dominant(bright, canvas),
    points: values.length,
    canvasShare: canvasHits / values.length,
    supportsDarkScheme: /\blight\b/.test(scheme) && /\bdark\b/.test(scheme),
  };
}
