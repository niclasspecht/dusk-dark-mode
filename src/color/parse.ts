import {
  displayP3ToLinearSrgb,
  hslToSrgb,
  hwbToSrgb,
  labToLinearSrgb,
  linearSrgbToOklch,
  oklabToOklch,
  srgbToOklch,
  xyz50ToLinearSrgb,
  xyz65ToLinearSrgb,
  type Oklch,
} from './convert.ts';
import { NAMED_COLORS } from './named.ts';

const COLOR_FUNCTIONS = new Set([
  'rgb',
  'rgba',
  'hsl',
  'hsla',
  'hwb',
  'lab',
  'lch',
  'oklab',
  'oklch',
  'color',
]);

export function isColorFunction(name: string): boolean {
  return COLOR_FUNCTIONS.has(name);
}

export function isNamedColor(ident: string): boolean {
  return NAMED_COLORS.has(ident.toLowerCase());
}

function parseHex(hex: string): Oklch | null {
  if (!/^[0-9a-f]+$/i.test(hex)) return null;
  let r: number, g: number, b: number, a = 255;
  if (hex.length === 3 || hex.length === 4) {
    [r, g, b] = [0, 1, 2].map((i) => parseInt(hex[i] + hex[i], 16));
    if (hex.length === 4) a = parseInt(hex[3] + hex[3], 16);
  } else if (hex.length === 6 || hex.length === 8) {
    [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
    if (hex.length === 8) a = parseInt(hex.slice(6, 8), 16);
  } else {
    return null;
  }
  return srgbToOklch(r / 255, g / 255, b / 255, a / 255);
}

/** Parse one numeric argument. `pct` is what 100% maps to. Returns NaN on failure. */
function num(token: string, pct: number): number {
  if (token === 'none') return 0;
  if (token.endsWith('%')) return (parseFloat(token) / 100) * pct;
  const v = Number(token);
  return token === '' ? NaN : v;
}

function hue(token: string): number {
  if (token === 'none') return 0;
  const v = parseFloat(token);
  if (token.endsWith('grad')) return v * 0.9;
  if (token.endsWith('rad')) return (v * 180) / Math.PI;
  if (token.endsWith('turn')) return v * 360;
  return v;
}

function alpha(token: string | undefined): number {
  if (token === undefined) return 1;
  const v = num(token, 1);
  return Math.min(1, Math.max(0, v));
}

/**
 * Split function arguments into channel tokens and an optional alpha,
 * accepting both legacy (`a, b, c, d`) and modern (`a b c / d`) syntax.
 */
function splitArgs(inner: string): { channels: string[]; alpha?: string } | null {
  const [main, slashAlpha, extra] = inner.split('/');
  if (extra !== undefined) return null;
  const parts = main
    .trim()
    .split(/\s*,\s*|\s+/)
    .filter(Boolean)
    .map((p) => p.toLowerCase());
  if (slashAlpha !== undefined) return { channels: parts, alpha: slashAlpha.trim().toLowerCase() };
  // color(<space> x y z) carries a leading identifier and no legacy alpha.
  if (/^[a-z]/.test(parts[0] ?? '') && parts[0] !== 'none') return { channels: parts };
  if (parts.length > 4) return null;
  return { channels: parts.slice(0, 3), alpha: parts[3] };
}

function parseFunction(name: string, inner: string): Oklch | null {
  if (/var\(|calc\(|env\(|attr\(|\bfrom\b/i.test(inner)) return null;
  const args = splitArgs(inner);
  if (!args) return null;
  const c = args.channels;
  const a = alpha(args.alpha);
  let result: Oklch | null = null;

  switch (name) {
    case 'rgb':
    case 'rgba': {
      if (c.length !== 3) return null;
      const [r, g, b] = c.map((t) => num(t, 255) / 255);
      result = srgbToOklch(r, g, b, a);
      break;
    }
    case 'hsl':
    case 'hsla': {
      if (c.length !== 3) return null;
      const s = c[1].endsWith('%') ? num(c[1], 1) : num(c[1], 1) / 100;
      const l = c[2].endsWith('%') ? num(c[2], 1) : num(c[2], 1) / 100;
      const [r, g, b] = hslToSrgb(hue(c[0]), s, l);
      result = srgbToOklch(r, g, b, a);
      break;
    }
    case 'hwb': {
      if (c.length !== 3) return null;
      const w = c[1].endsWith('%') ? num(c[1], 1) : num(c[1], 1) / 100;
      const bl = c[2].endsWith('%') ? num(c[2], 1) : num(c[2], 1) / 100;
      const [r, g, b] = hwbToSrgb(hue(c[0]), w, bl);
      result = srgbToOklch(r, g, b, a);
      break;
    }
    case 'oklab': {
      if (c.length !== 3) return null;
      result = oklabToOklch(num(c[0], 1), num(c[1], 0.4), num(c[2], 0.4), a);
      break;
    }
    case 'oklch': {
      if (c.length !== 3) return null;
      result = { l: num(c[0], 1), c: Math.max(0, num(c[1], 0.4)), h: hue(c[2]), a };
      break;
    }
    case 'lab': {
      if (c.length !== 3) return null;
      result = linearSrgbToOklch(labToLinearSrgb(num(c[0], 100), num(c[1], 125), num(c[2], 125)), a);
      break;
    }
    case 'lch': {
      if (c.length !== 3) return null;
      const L = num(c[0], 100);
      const C = num(c[1], 150);
      const h = (hue(c[2]) * Math.PI) / 180;
      result = linearSrgbToOklch(labToLinearSrgb(L, C * Math.cos(h), C * Math.sin(h)), a);
      break;
    }
    case 'color': {
      if (c.length !== 4) return null;
      const [space, ...rest] = c;
      const [x, y, z] = rest.map((t) => num(t, 1));
      if (space === 'srgb') result = srgbToOklch(x, y, z, a);
      else if (space === 'srgb-linear') result = linearSrgbToOklch([x, y, z], a);
      else if (space === 'display-p3') result = linearSrgbToOklch(displayP3ToLinearSrgb(x, y, z), a);
      else if (space === 'xyz' || space === 'xyz-d65') result = linearSrgbToOklch(xyz65ToLinearSrgb([x, y, z]), a);
      else if (space === 'xyz-d50') result = linearSrgbToOklch(xyz50ToLinearSrgb([x, y, z]), a);
      else return null;
      break;
    }
  }
  if (!result || [result.l, result.c, result.h, result.a].some((v) => !Number.isFinite(v))) return null;
  return result;
}

/**
 * Parse a single CSS color into OKLCH. Returns null for anything that is not
 * a concrete color (keywords like `currentcolor`, `var()`, system colors…).
 */
export function parseColor(input: string): Oklch | null {
  const s = input.trim();
  if (s[0] === '#') return parseHex(s.slice(1));
  const open = s.indexOf('(');
  if (open > 0 && s.endsWith(')')) {
    const name = s.slice(0, open).toLowerCase();
    if (!COLOR_FUNCTIONS.has(name)) return null;
    return parseFunction(name, s.slice(open + 1, -1));
  }
  const lower = s.toLowerCase();
  if (lower === 'transparent') return { l: 0, c: 0, h: 0, a: 0 };
  const hex = NAMED_COLORS.get(lower);
  return hex ? parseHex(hex) : null;
}
