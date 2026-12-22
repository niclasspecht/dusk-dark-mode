import { formatColor, maxChroma, type Oklch } from './convert.ts';
import { parseColor } from './parse.ts';

/**
 * What a color is used for. The same light gray needs to become a dark
 * surface when it is a background, but stays light when it is text.
 */
export type Role = 'bg' | 'raised' | 'scrim' | 'text' | 'border' | 'shadow' | 'accent' | 'auto';

export interface Palette {
  /** Lightness a white page background becomes. */
  base: number;
  /** Lightness of primary text (what black text becomes). */
  text: number;
  /** Hue and chroma used to tint neutral grays. */
  hue: number;
  tint: number;
  /**
   * Lightness of the page's own dominant background (1 = white). Colors are
   * mapped relative to it, so a gray page with white cards keeps its depth.
   */
  anchor: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const smoothstep = (e0: number, e1: number, x: number) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};

/** Below this chroma a color is treated as a gray and gets the palette tint. */
const NEUTRAL_CHROMA = 0.012;

/** How "colorful" a color is relative to the most saturated color possible at its lightness and hue. */
function vividness(c: Oklch): number {
  if (c.c < 0.03) return 0;
  const max = maxChroma(c.l, c.h);
  const rel = max > 0 ? c.c / max : 0;
  // The absolute chroma gate keeps pastels (light yellow notes, light blue
  // alerts) out: those read as tinted surfaces, not as accent colors.
  return smoothstep(0.3, 0.65, rel) * smoothstep(0.06, 0.12, c.c);
}

function chromaFor(c: Oklch, p: Palette, cap: number, weight: number): { c: number; h: number } {
  if (c.c < NEUTRAL_CHROMA) return { c: p.tint, h: p.hue };
  return { c: lerp(Math.min(c.c, cap), c.c, weight), h: c.h };
}

/**
 * Background lightness. Near-white surfaces become the base color; light
 * grays (buttons, code blocks, hover fills) become slightly lighter, like
 * raised surfaces in a native dark UI; dark surfaces (footers, nav bars)
 * stay dark instead of being flipped to light.
 */
export function bgLightness(l: number, p: Palette): number {
  const d = p.anchor - l;
  if (d <= 0) return p.base + Math.min(-d, 0.1) * 0.9;
  if (d <= 0.35) {
    const t = d / 0.35;
    return p.base + 0.16 * (1 - (1 - t) * (1 - t));
  }
  if (d <= 0.6) return lerp(p.base + 0.16, p.base - 0.04, (d - 0.35) / 0.25);
  return lerp(p.base - 0.04, p.base - 0.07, Math.min(1, (d - 0.6) / 0.4));
}

/**
 * Text lightness. Dark text becomes light (gray text a bit dimmer than
 * black text, so hierarchy survives); text that was already light stays
 * light, since it sits on a surface that stays dark or colorful.
 */
export function textLightness(l: number, p: Palette): number {
  const muted = p.text - 0.15;
  if (l <= 0.3) return p.text - (l / 0.3) * 0.025;
  if (l <= 0.55) return lerp(p.text - 0.025, muted, (l - 0.3) / 0.25);
  if (l <= 0.75) return muted - ((l - 0.55) / 0.2) * 0.05;
  return lerp(muted - 0.05, p.text, (l - 0.75) / 0.25);
}

function mapBg(c: Oklch, p: Palette): Oklch {
  const neutral = c.c < NEUTRAL_CHROMA;
  if (c.a < 1 && c.l < 0.5 && (neutral || c.c < 0.03)) {
    // Translucent black: subtle overlays (hover fills) become subtle light
    // overlays, strong ones (modal backdrops) stay dark.
    if (c.a <= 0.25) return { l: 1 - c.l, c: p.tint, h: p.hue, a: c.a };
    return { l: c.l, c: p.tint, h: p.hue, a: c.a };
  }
  const v = vividness(c);
  // Vivid fills (buttons, badges, banners) keep their punch; only the very
  // brightest (signal yellow) come down a little. Text on them is fixed up
  // per element where needed (content/contrast.ts).
  // Strongly saturated ones (a yellow buy button) may stay brighter: they read as color, not as glare.
  const cap = c.c >= 0.14 ? 0.85 : 0.8;
  const vividL = c.l <= cap ? c.l : cap - (c.l - cap) * 0.3;
  const l = lerp(bgLightness(c.l, p), vividL, v);
  return { l, ...chromaFor(c, p, 0.06, v), a: c.a };
}

/** How much lighter a raised surface (card, menu, sticky header with a drop shadow) is than the page. */
export const RAISE = 0.042;

/**
 * Surfaces that float above the page. On a light page a white card is set
 * apart by its shadow; on a dark one shadows barely show, so native dark
 * themes make raised surfaces a little lighter instead.
 */
function mapRaised(c: Oklch, p: Palette): Oklch {
  const m = mapBg(c, p);
  if (c.c >= 0.03 || c.a < 0.9 || c.l < p.anchor - 0.12) return m;
  return { ...m, l: m.l + RAISE };
}

function mapText(c: Oklch, p: Palette): Oklch {
  const w = smoothstep(0.04, 0.1, c.c);
  const l = lerp(textLightness(c.l, p), clamp(c.l, 0.75, 0.9), w);
  // Gray text gets only part of the theme tint, so it reads as white, not as a color.
  if (c.c < NEUTRAL_CHROMA) return { l, c: p.tint * 0.6, h: p.hue, a: c.a };
  return { l, ...chromaFor(c, p, 0.03, w), a: c.a };
}

function mapBorder(c: Oklch, p: Palette): Oklch {
  const w = smoothstep(0.04, 0.1, c.c);
  const neutralL = p.base + 0.06 + 0.2 * clamp(p.anchor - c.l, 0, 1);
  const l = lerp(neutralL, clamp(c.l, 0.55, 0.8), w);
  return { l, ...chromaFor(c, p, 0.04, w), a: c.a };
}

/**
 * Alpha of shadows and dimming layers: a little stronger, since the page is
 * dark already, but the strongest ones less so, or the page behind a dialog
 * would vanish in black.
 */
const dimmer = (a: number) => (a >= 0.95 ? a : Math.min(0.72, a * 1.25));

function mapShadow(c: Oklch, p: Palette): Oklch {
  // Dark shadows stay; so do translucent mid grays (dimming layers).
  if (c.l < 0.5 || (c.a < 1 && c.c < 0.03 && c.l < 0.7)) return { ...c, a: dimmer(c.a) };
  return mapBg(c, p);
}

/**
 * Dimming layers behind dialogs. On a white page a gray layer at half
 * opacity darkens the page; on a dark page it would lighten it, so grays
 * become near-black.
 */
function mapScrim(c: Oklch, p: Palette): Oklch {
  if (c.c < 0.03 && c.l < 0.75) return { l: Math.min(c.l, 0.12), c: p.tint, h: p.hue, a: dimmer(c.a) };
  return mapShadow(c, p);
}

function mapAccent(c: Oklch, p: Palette): Oklch {
  const w = smoothstep(0.04, 0.1, c.c);
  if (w === 0) return c.l >= 0.55 ? mapBg(c, p) : mapText(c, p);
  const neutral = c.l >= 0.55 ? mapBg(c, p) : mapText(c, p);
  const l = lerp(neutral.l, clamp(c.l, 0.5, 0.78), w);
  return { l, c: lerp(neutral.c, c.c, w), h: w > 0.5 ? c.h : neutral.h, a: c.a };
}

export function transformOklch(c: Oklch, role: Role, p: Palette): Oklch {
  if (c.a === 0) return c;
  switch (role) {
    case 'bg':
      return mapBg(c, p);
    case 'raised':
      return mapRaised(c, p);
    case 'text':
      return mapText(c, p);
    case 'border':
      return mapBorder(c, p);
    case 'shadow':
      return mapShadow(c, p);
    case 'scrim':
      return mapScrim(c, p);
    case 'accent':
    case 'auto':
      return mapAccent(c, p);
  }
}

/**
 * Colors inside artwork (SVG logos and icons, recolored images). Dark
 * neutrals become light like text, dark colors are lifted but keep their hue,
 * bright colors stay. Light neutrals (white shapes) become dark surfaces only
 * when `mapLight` is set: a white icon may sit on a colored button.
 */
export function transformArt(c: Oklch, p: Palette, mapLight: boolean): Oklch {
  if (c.a === 0) return c;
  const w = smoothstep(0.03, 0.08, c.c);
  if (w === 0) {
    // Neutral: dark ink becomes text-light, light shapes become surfaces.
    if (c.l >= 0.6) return mapLight ? mapBg(c, p) : c;
    return mapText(c, p);
  }
  // Colored: lift dark colors until they read on the dark page, keep the
  // hue; signal yellows and limes come down a touch, like vivid surfaces.
  const lifted = c.l > 0.84 ? 0.84 + (c.l - 0.84) * 0.3 : Math.max(c.l, 0.62 + c.l * 0.1);
  const neutral = c.l >= 0.6 ? (mapLight ? mapBg(c, p) : c) : mapText(c, p);
  return { l: lerp(neutral.l, lifted, w), c: lerp(neutral.c, c.c, w), h: w > 0.5 ? c.h : neutral.h, a: c.a };
}

/** Parses, transforms and serializes one color. Returns null if `input` is not a concrete color. */
export function transformColorString(input: string, role: Role, p: Palette): string | null {
  const parsed = parseColor(input);
  if (!parsed) return null;
  if (parsed.a === 0) return input;
  return formatColor(transformOklch(parsed, role, p));
}
