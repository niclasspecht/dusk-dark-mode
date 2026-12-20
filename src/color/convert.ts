/**
 * Color space conversions. Everything is converted to OKLCH, the space the
 * theme engine works in, because it keeps hue stable while lightness changes
 * (an orange stays orange when it gets darker or lighter).
 */

export interface Oklch {
  /** Perceptual lightness, 0..1 */
  l: number;
  /** Chroma, 0..~0.4 */
  c: number;
  /** Hue in degrees, 0..360 */
  h: number;
  /** Alpha, 0..1 */
  a: number;
}

/** Linear-light sRGB triple. Values may be outside 0..1 for wide-gamut input. */
export type Vec3 = [number, number, number];

export function srgbToLinear(v: number): number {
  const s = Math.abs(v);
  const lin = s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  return v < 0 ? -lin : lin;
}

export function linearToSrgb(v: number): number {
  const s = Math.abs(v);
  const enc = s <= 0.0031308 ? s * 12.92 : 1.055 * Math.pow(s, 1 / 2.4) - 0.055;
  return v < 0 ? -enc : enc;
}

export function linearSrgbToOklch(rgb: Vec3, alpha = 1): Oklch {
  const [r, g, b] = rgb;
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return oklabToOklch(L, A, B, alpha);
}

export function oklabToOklch(L: number, A: number, B: number, alpha = 1): Oklch {
  const c = Math.sqrt(A * A + B * B);
  let h = (Math.atan2(B, A) * 180) / Math.PI;
  if (h < 0) h += 360;
  return { l: L, c, h: c < 1e-6 ? 0 : h, a: alpha };
}

export function oklchToLinearSrgb(color: Oklch): Vec3 {
  const hr = (color.h * Math.PI) / 180;
  const A = color.c * Math.cos(hr);
  const B = color.c * Math.sin(hr);
  const l = (color.l + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m = (color.l - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s = (color.l - 0.0894841775 * A - 1.291485548 * B) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

export function srgbToOklch(r: number, g: number, b: number, alpha = 1): Oklch {
  return linearSrgbToOklch([srgbToLinear(r), srgbToLinear(g), srgbToLinear(b)], alpha);
}

function mul(m: number[], v: Vec3): Vec3 {
  return [
    m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
    m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
    m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
  ];
}

const XYZ65_TO_LSRGB = [
  3.2409699419045226, -1.537383177570094, -0.4986107602930034, -0.9692436362808796, 1.8759675015077202,
  0.04155505740717559, 0.05563007969699366, -0.20397695888897652, 1.0569715142428786,
];
const LP3_TO_XYZ65 = [
  0.4865709486482162, 0.26566769316909306, 0.1982172852343625, 0.2289745640697488, 0.6917385218365064,
  0.079286914093745, 0, 0.04511338185890264, 1.043944368900976,
];
const XYZ50_TO_XYZ65 = [
  0.9554734527042182, -0.023098536874261423, 0.0632593086610217, -0.028369706963208136, 1.0099954580058226,
  0.021041398966943008, 0.012314001688319899, -0.020507696433477912, 1.3303659366080753,
];

export function xyz65ToLinearSrgb(xyz: Vec3): Vec3 {
  return mul(XYZ65_TO_LSRGB, xyz);
}

export function xyz50ToLinearSrgb(xyz: Vec3): Vec3 {
  return mul(XYZ65_TO_LSRGB, mul(XYZ50_TO_XYZ65, xyz));
}

export function displayP3ToLinearSrgb(r: number, g: number, b: number): Vec3 {
  return xyz65ToLinearSrgb(mul(LP3_TO_XYZ65, [srgbToLinear(r), srgbToLinear(g), srgbToLinear(b)]));
}

/** CIE Lab (D50) to linear sRGB. */
export function labToLinearSrgb(L: number, a: number, b: number): Vec3 {
  const k = 24389 / 27;
  const e = 216 / 24389;
  const fy = (L + 16) / 116;
  const fx = a / 500 + fy;
  const fz = fy - b / 200;
  const x = fx ** 3 > e ? fx ** 3 : (116 * fx - 16) / k;
  const y = L > k * e ? fy ** 3 : L / k;
  const z = fz ** 3 > e ? fz ** 3 : (116 * fz - 16) / k;
  return xyz50ToLinearSrgb([x * 0.3457 / 0.3585, y, z * (1 - 0.3457 - 0.3585) / 0.3585]);
}

export function hslToSrgb(h: number, s: number, l: number): Vec3 {
  h = ((h % 360) + 360) % 360;
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    const a = s * Math.min(l, 1 - l);
    return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [f(0), f(8), f(4)];
}

export function hwbToSrgb(h: number, w: number, bl: number): Vec3 {
  if (w + bl >= 1) {
    const gray = w / (w + bl);
    return [gray, gray, gray];
  }
  const rgb = hslToSrgb(h, 1, 0.5);
  return rgb.map((v) => v * (1 - w - bl) + w) as Vec3;
}

function inGamut(rgb: Vec3): boolean {
  const eps = 1e-4;
  return rgb.every((v) => v >= -eps && v <= 1 + eps);
}

/**
 * Bring an OKLCH color into the sRGB gamut by reducing chroma while keeping
 * lightness and hue, so the result still looks like the same color.
 */
export function gamutMap(color: Oklch): Oklch {
  const l = Math.min(1, Math.max(0, color.l));
  if (l <= 0 || l >= 1) return { l, c: 0, h: color.h, a: color.a };
  let mapped = { ...color, l };
  if (inGamut(oklchToLinearSrgb(mapped))) return mapped;
  let lo = 0;
  let hi = color.c;
  for (let i = 0; i < 18; i++) {
    const mid = (lo + hi) / 2;
    if (inGamut(oklchToLinearSrgb({ ...mapped, c: mid }))) lo = mid;
    else hi = mid;
  }
  return { ...mapped, c: lo };
}

/** Largest chroma that fits in sRGB for a given lightness and hue. */
export function maxChroma(l: number, h: number): number {
  return gamutMap({ l, c: 0.5, h, a: 1 }).c;
}

const clamp255 = (v: number) => Math.round(Math.min(1, Math.max(0, linearToSrgb(v))) * 255);
const hex2 = (n: number) => n.toString(16).padStart(2, '0');

export function oklchToRgb255(color: Oklch): [number, number, number] {
  const [r, g, b] = oklchToLinearSrgb(gamutMap(color));
  return [clamp255(r), clamp255(g), clamp255(b)];
}

/** Serialize to the most compact CSS form: #rrggbb or rgb(r g b / a). */
export function formatColor(color: Oklch): string {
  const [r, g, b] = oklchToRgb255(color);
  const a = Math.round(Math.min(1, Math.max(0, color.a)) * 1000) / 1000;
  if (a >= 1) return `#${hex2(r)}${hex2(g)}${hex2(b)}`;
  return `rgb(${r} ${g} ${b} / ${a})`;
}
