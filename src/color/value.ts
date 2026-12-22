import { hslToSrgb, oklchToRgb255, srgbToOklch } from './convert.ts';
import { isColorFunction, isNamedColor, parseColor } from './parse.ts';
import { decodeSvgDataUrl, isDecoration, recolorSvg, svgDataUrl } from './svg.ts';
import { transformColorString, transformOklch, type Palette, type Role } from './transform.ts';

/**
 * Rewrites whole CSS property values: finds every color inside (also inside
 * gradients, shadows, color-mix() …) and maps it for its role, and points
 * var() references at role-specific copies of custom properties.
 *
 * Why role-specific copies: a design token like `--gray-900` may be used
 * for text in one place and for a dark footer background in another. Each
 * custom property that holds a color gets mirrored as `--dk-b-*` (bg),
 * `--dk-t-*` (text), `--dk-l-*` (lines/borders) and `--dk-s-*` (shadows),
 * and each usage is rewritten to the copy matching where it is used.
 */

const ROLE_PREFIX: Partial<Record<Role, string>> = {
  bg: '--dk-b-',
  raised: '--dk-b-',
  text: '--dk-t-',
  border: '--dk-l-',
  shadow: '--dk-s-',
  scrim: '--dk-s-',
};

export interface RewriteContext {
  palette: Palette;
  cache: Map<string, string>;
}

export function createContext(palette: Palette): RewriteContext {
  return { palette, cache: new Map() };
}

export function roleVarName(name: string, role: Role): string | null {
  const prefix = ROLE_PREFIX[role];
  return prefix ? prefix + name.slice(2) : null;
}

/** Index of the parenthesis closing the one opened right before `start`, or -1. */
function findClose(s: string, start: number): number {
  let depth = 1;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      const end = s.indexOf(ch, i + 1);
      if (end < 0) return -1;
      i = end;
    } else if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return i;
  }
  return -1;
}

/** Split at the first top-level comma. */
function splitFirstComma(s: string): [string, string | null] {
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) return [s.slice(0, i), s.slice(i + 1)];
  }
  return [s, null];
}

const IDENT = /[A-Za-z0-9_-]/;
const IDENT_START = /[A-Za-z_-]/;

function rewrite(value: string, role: Role, ctx: RewriteContext): string {
  let out = '';
  let i = 0;
  const n = value.length;
  while (i < n) {
    const ch = value[i];
    if (ch === '"' || ch === "'") {
      const end = value.indexOf(ch, i + 1);
      const stop = end < 0 ? n : end + 1;
      out += value.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === '#') {
      let j = i + 1;
      while (j < n && /[0-9a-fA-F]/.test(value[j])) j++;
      const hex = value.slice(i, j);
      const len = j - i - 1;
      const mapped = len === 3 || len === 4 || len === 6 || len === 8 ? transformColorString(hex, role, ctx.palette) : null;
      out += mapped ?? hex;
      i = j;
      continue;
    }
    // A letter right after a digit is a unit (10px), not an identifier.
    if (IDENT_START.test(ch) && !(i > 0 && /[0-9.]/.test(value[i - 1]))) {
      let j = i + 1;
      while (j < n && IDENT.test(value[j])) j++;
      const ident = value.slice(i, j);
      if (value[j] === '(') {
        const close = findClose(value, j + 1);
        if (close < 0) {
          out += value.slice(i);
          break;
        }
        out += rewriteFunction(ident, value.slice(j + 1, close), value.slice(i, close + 1), role, ctx);
        i = close + 1;
        continue;
      }
      out += (isNamedColor(ident) && transformColorString(ident, role, ctx.palette)) || ident;
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function rewriteFunction(name: string, inner: string, whole: string, role: Role, ctx: RewriteContext): string {
  const lower = name.toLowerCase();
  if (lower === 'url') return rewriteUrl(inner, whole, ctx);
  if (lower === 'var') {
    const [rawName, fallback] = splitFirstComma(inner);
    const varName = rawName.trim();
    const fb = fallback === null ? '' : `,${rewrite(fallback, role, ctx)}`;
    const roleName = varName.startsWith('--') ? roleVarName(varName, role) : null;
    return roleName ? `var(${roleName}, var(${varName}${fb}))` : `var(${varName}${fb})`;
  }
  // Dusk switches the page to the dark color scheme, where light-dark() picks
  // the site's dark value: that one isn't ours to map. Dusk's theme is made
  // from the light design (a site whose own dark values work gets those, in native mode).
  if (lower === 'light-dark') return rewrite(splitFirstComma(inner)[0].trim(), role, ctx);
  if (isColorFunction(lower)) {
    const mapped = transformColorString(whole, role, ctx.palette) ?? withVarAlpha(lower, inner, role, ctx);
    if (mapped) return mapped;
  }
  return `${name}(${rewrite(inner, role, ctx)})`;
}

/**
 * Tailwind 3 and similar write `rgb(255 255 255 / var(--tw-bg-opacity))`:
 * the channels are concrete, only the alpha is a variable. Map the
 * channels and keep the alpha expression.
 */
function withVarAlpha(name: string, inner: string, role: Role, ctx: RewriteContext): string | null {
  if (!inner.includes('var(')) return null;
  let channels: string;
  let alpha: string;
  const slash = topLevelIndex(inner, '/');
  if (slash >= 0) {
    channels = inner.slice(0, slash);
    alpha = inner.slice(slash + 1).trim();
  } else {
    const parts = splitTopLevel(inner, ',');
    if (parts.length !== 4) return null;
    channels = parts.slice(0, 3).join(',');
    alpha = parts[3].trim();
  }
  if (channels.includes('var(') || !alpha.includes('var(')) return null;
  const base = parseColor(`${name}(${channels})`);
  if (!base) return null;
  const [r, g, b] = oklchToRgb255(transformOklch(base, role, ctx.palette));
  return `rgb(${r} ${g} ${b} / ${rewrite(alpha, role, ctx)})`;
}

function topLevelIndex(s: string, ch: string): number {
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === ch && depth === 0) return i;
  }
  return -1;
}

function splitTopLevel(s: string, sep: string): string[] {
  const out: string[] = [];
  let rest = s;
  for (let i = topLevelIndex(rest, sep); i >= 0; i = topLevelIndex(rest, sep)) {
    out.push(rest.slice(0, i));
    rest = rest.slice(i + 1);
  }
  out.push(rest);
  return out;
}

/**
 * Inline SVG images in CSS (icons, chevrons, decorative shapes as
 * `url("data:image/svg+xml,…")`) get their colors mapped too, so a dark
 * icon doesn't vanish on the dark page. Other URLs stay untouched.
 */
function rewriteUrl(inner: string, whole: string, ctx: RewriteContext): string {
  let s = inner.trim();
  const q = s[0];
  if (q === '"' || q === "'") {
    if (s.length < 2 || s[s.length - 1] !== q) return whole;
    s = s.slice(1, -1).replace(/\\(.)/g, '$1');
  }
  const svg = decodeSvgDataUrl(s);
  if (!svg) return whole;
  const out = recolorSvg(svg, ctx.palette, { mapLight: isDecoration(svg) });
  return out === svg ? whole : `url("${svgDataUrl(out)}")`;
}

/** Map every color inside a property value for the given role. Cached. */
export function rewriteValue(value: string, role: Role, ctx: RewriteContext): string {
  const key = role + '|' + value;
  let out = ctx.cache.get(key);
  if (out === undefined) {
    if (ctx.cache.size > 50000) ctx.cache.clear();
    out = rewrite(value, role, ctx);
    ctx.cache.set(key, out);
  }
  return out;
}

// --- Channel triplets -------------------------------------------------------
// Many frameworks store bare channels in custom properties and wrap them at
// the usage site: Bootstrap `--bs-body-bg-rgb: 255,255,255`, Tailwind 3
// `--color: 31 35 40` with rgb(var(--color) / .5), shadcn/ui
// `--background: 0 0% 100%` with hsl(var(--background)).

const RGB_TRIPLET = /^\s*(\d{1,3}(?:\.\d+)?)(\s*,\s*|\s+)(\d{1,3}(?:\.\d+)?)\2(\d{1,3}(?:\.\d+)?)\s*$/;
const HSL_TRIPLET = /^\s*(-?\d+(?:\.\d+)?)(?:deg)?(\s*,\s*|\s+)(\d+(?:\.\d+)?)%\2(\d+(?:\.\d+)?)%\s*$/;

const round1 = (v: number) => Math.round(v * 10) / 10;

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h *= 60;
  return [h < 0 ? h + 360 : h, s, l];
}

function rewriteTriplet(value: string, role: Role, ctx: RewriteContext): string | null {
  const rgb = RGB_TRIPLET.exec(value);
  if (rgb) {
    const [r, g, b] = [rgb[1], rgb[3], rgb[4]].map(Number);
    if (r > 255 || g > 255 || b > 255) return null;
    const mapped = transformOklch(srgbToOklch(r / 255, g / 255, b / 255), role, ctx.palette);
    const sep = rgb[2].includes(',') ? ', ' : ' ';
    return oklchToRgb255(mapped).join(sep);
  }
  const hsl = HSL_TRIPLET.exec(value);
  if (hsl) {
    const [r, g, b] = hslToSrgb(Number(hsl[1]), Number(hsl[3]) / 100, Number(hsl[4]) / 100);
    const mapped = transformOklch(srgbToOklch(r, g, b), role, ctx.palette);
    const [R, G, B] = oklchToRgb255(mapped);
    const [h, s, l] = rgbToHsl(R / 255, G / 255, B / 255);
    const sep = hsl[2].includes(',') ? ', ' : ' ';
    return [round1(h), `${round1(s * 100)}%`, `${round1(l * 100)}%`].join(sep);
  }
  return null;
}

// --- Custom properties ------------------------------------------------------

const HINT_TEXT = /(^|[-_])(text|fg|foreground|font|ink|content|heading|title|label|copy|link|icon|on|placeholder)([-_]|$)/i;
const HINT_BORDER = /(^|[-_])(border|divider|separator|outline|line|stroke|ring|rule|hr)([-_]|$)/i;
const HINT_SHADOW = /shadow|glow/i;
const HINT_BG = /(^|[-_])(bg|background|backdrop|surface|canvas|base|paper|panel|card|layer|overlay|body|page|fill|well|sheet|popover|modal|dialog|menu|tooltip|elevation|scrim)([-_]|$)/i;

/** Guess the role of a custom property from its name; 'auto' if the name says nothing. */
export function roleFromName(name: string): Role {
  const n = name.slice(2);
  if (HINT_SHADOW.test(n)) return 'shadow';
  if (HINT_TEXT.test(n)) return 'text';
  if (HINT_BORDER.test(n)) return 'border';
  if (HINT_BG.test(n)) return 'bg';
  return 'auto';
}

function rewriteCustom(value: string, role: Role, ctx: RewriteContext): string {
  const key = 'c' + role + '|' + value;
  let out = ctx.cache.get(key);
  if (out === undefined) {
    out = rewriteTriplet(value, role, ctx) ?? rewrite(value, role, ctx);
    ctx.cache.set(key, out);
  }
  return out;
}

const CUSTOM_ROLES = [null, 'bg', 'text', 'border', 'shadow'] as const;

/**
 * Values without a color of their own that still take one away: an outline
 * button setting its fill variable to `transparent`. They must be repeated,
 * or the color they override would come back through the mirror.
 */
function clearsColor(name: string, value: string): boolean {
  const v = value.trim();
  if (/^(transparent|currentcolor)$/i.test(v) || parseColor(v)?.a === 0) return true;
  return /^(none|initial|inherit|unset|revert|0 0( 0){0,2}( #0000)?)$/i.test(v) && /colou?r|bg|background|fill|stroke|border|shadow|surface|text/i.test(name);
}

/** Does this custom property's value hold a color, or possibly pass one on? */
function isColorish(value: string, ctx: RewriteContext): boolean {
  // Vivid mid-tones (brand blues and reds) stay the same as a fill, but not as text.
  return value.includes('var(') || rewriteCustom(value, 'bg', ctx) !== value || rewriteCustom(value, 'text', ctx) !== value;
}

/** Shadow copies also serve translucent fills of modal backdrops (see mirror.ts). */
const SHADOWISH = /\d(px|rem|em)\b|shadow|backdrop|overlay|scrim|rgba|hsla|\/|#[0-9a-f]{8}\b/i;

/**
 * Mirror one custom property declaration. Returns the declarations to emit
 * (the property itself plus role copies), or null if it holds no color.
 */
export function mirrorCustomProperty(name: string, value: string, ctx: RewriteContext): [string, string][] | null {
  if (name.startsWith('--dk-')) return null;
  if (!isColorish(value, ctx)) return clearsColor(name, value) ? CUSTOM_ROLES.map((role) => [role ? roleVarName(name, role)! : name, value]) : null;
  const decls: [string, string][] = [
    [name, rewriteCustom(value, roleFromName(name), ctx)],
    [roleVarName(name, 'bg')!, rewriteCustom(value, 'bg', ctx)],
    [roleVarName(name, 'text')!, rewriteCustom(value, 'text', ctx)],
    [roleVarName(name, 'border')!, rewriteCustom(value, 'border', ctx)],
  ];
  if (SHADOWISH.test(name + value)) decls.push([roleVarName(name, 'shadow')!, rewriteCustom(value, 'shadow', ctx)]);
  return decls;
}

// --- Which copies are needed ---------------------------------------------------
// Design systems define thousands of tokens, most of them unused on any one
// page or used in a single role. Every custom property on the root element is
// inherited by, and resolved for, the whole page, so stylesheets only get the
// copies something refers to.

/** The kinds of a custom property's copies: '' is the property itself. */
export const COPIES = ['', 'b', 't', 'l', 's'] as const;
export type Copy = (typeof COPIES)[number];
const COPY_ROLES: Record<Exclude<Copy, ''>, Role> = { b: 'bg', t: 'text', l: 'border', s: 'shadow' };

export const copyName = (name: string, copy: Copy): string => (copy ? `--dk-${copy}-${name.slice(2)}` : name);

/** Which property and copy a variable name stands for. */
export function parseCopy(name: string): [name: string, copy: Copy] {
  const m = /^--dk-([btls])-/.exec(name);
  return m ? [`--${name.slice(7)}`, m[1] as Copy] : [name, ''];
}

/** The value of one copy of a custom property, or null if the property has nothing to do with colors. */
export function customCopy(name: string, value: string, copy: Copy, ctx: RewriteContext): string | null {
  if (name.startsWith('--dk-')) return null;
  if (!isColorish(value, ctx)) return clearsColor(name, value) ? value : null;
  // A plain color used in a shadow's place (a fixed bar's background) counts by the property's name.
  if (!copy || (copy === 's' && !SHADOWISH.test(name + value))) return rewriteCustom(value, roleFromName(name), ctx);
  return rewriteCustom(value, COPY_ROLES[copy], ctx);
}

const REFERENCE = /var\((?:(--dk-[btls]-[^,)\s]+), var\(--[^,)\s]+|(--[^,)\s]+))/g;

/** Variables a rewritten value depends on (a copy's fallback to the original doesn't count). */
export function references(text: string): string[] {
  if (!text.includes('var(')) return [];
  const out: string[] = [];
  for (const m of text.matchAll(REFERENCE)) out.push(m[1] ?? m[2]);
  return out;
}
