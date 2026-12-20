import { formatColor, oklchToRgb255, srgbToOklch } from '../color/convert.ts';
import { parseColor } from '../color/parse.ts';
import { decodeSvgDataUrl, recolorSvg, svgDataUrl } from '../color/svg.ts';
import { transformArt, type Palette } from '../color/transform.ts';
import type { FetchImageResponse, Message } from '../shared/messages.ts';

/**
 * Makes images fit a dark page without touching photos:
 *
 * - Dark artwork on a transparent background (logos, wordmarks, formulas,
 *   line diagrams) is recolored: dark neutral ink turns light, dark brand
 *   colors are lifted, bright colors stay. Pure black-and-transparent art
 *   just gets a CSS invert filter, which costs nothing.
 * - White artwork on a transparent background that sat on a light surface
 *   (decorative shapes) is turned dark like the surface around it.
 * - Cut-out product photos with a dark subject (a black cable, a black
 *   speaker) get a soft light tile behind them, like shops do in their own
 *   dark themes, instead of vanishing into the page.
 *
 * Each image is measured once in a small canvas (96 px). Recolored versions
 * are generated as data: URLs and shown with `content: url()` on the <img>,
 * so the page's DOM, src and srcset stay untouched. Images the page can't
 * read (cross-origin) are fetched once by the extension.
 */

export const IMAGE_ATTR = 'data-dusk-img';

export type Kind = 'invert' | 'recolor' | 'light' | 'tile' | 'keep';

export interface Measure {
  kind: Kind;
  /** Share of the ink that is dark (neutral or colored). */
  dark: number;
}

interface Analysis extends Measure {
  /** SVG source, for crisp recoloring. */
  svg?: string;
  /** Drawable raster source with readable pixels. */
  raster?: CanvasImageSource & { width: number; height: number };
}

const SIZE = 96;
const MAX_IMAGES = 600;
/** Recolor rasters up to this many pixels; larger ones aren't logos. */
const MAX_RECOLOR_PIXELS = 1024 * 1024;
const OPAQUE_FORMAT = /\.(jpe?g|avif)(\?|#|$)|^data:image\/(jpeg|avif)/i;
const SVG_URL = /\.svg(\?|#|$)|^data:image\/svg/i;

/** CSS for the marks set by ImageFixer and IconFixer. */
export function imageCss(p: Palette): string {
  const tile = formatColor({ l: Math.min(0.94, p.text + 0.01), c: p.tint, h: p.hue, a: 1 });
  const invert = 'filter:invert(.88) hue-rotate(180deg) saturate(1.2)!important';
  return (
    `[${IMAGE_ATTR}~=invert]{${invert}}` +
    `[${IMAGE_ATTR}~=invert-before]::before,[${IMAGE_ATTR}~=invert-after]::after{${invert}}` +
    `img[${IMAGE_ATTR}=tile]{background-color:${tile}!important;border-radius:6px}`
  );
}

export class ImageFixer {
  /** Recolored image rules; adopted by every scope. */
  readonly sheet = new CSSStyleSheet();
  active = false;

  private getPalette: () => Palette;
  private analyses = new Map<string, Promise<Analysis | null>>();
  private outputs = new Map<string, Promise<string | null>>();
  private queue = new Set<HTMLImageElement>();
  private scheduled = false;
  private canvas: HTMLCanvasElement | null = null;
  private nextId = 0;
  /** External SVG sprites (<use href="sprite.svg#id">) already looked at. */
  private sprites = new Set<string>();
  /** Custom properties with color fallbacks inside those sprites: name → fallback color. */
  private spriteVars = new Map<string, string>();

  constructor(getPalette: () => Palette) {
    this.getPalette = getPalette;
  }

  /** Queue an image (or every image in a subtree). */
  scan(root: ParentNode): void {
    if (!this.active) return;
    if (root instanceof HTMLImageElement) this.enqueue(root);
    root.querySelectorAll?.('img').forEach((img) => this.enqueue(img));
  }

  enqueue(img: HTMLImageElement): void {
    if (!this.active || !img.complete || !img.currentSrc) return;
    this.queue.add(img);
    if (this.scheduled) return;
    this.scheduled = true;
    const run = () => {
      this.scheduled = false;
      const batch = [...this.queue];
      this.queue.clear();
      for (const el of batch) this.process(el);
    };
    if ('requestIdleCallback' in window) requestIdleCallback(run, { timeout: 500 });
    else setTimeout(run, 50);
  }

  /**
   * Shapes inside an external sprite can't be styled from the page, but
   * custom properties inherit into them. Sprites like
   * `fill="var(--logo-text, black)"` get those properties defined with
   * dark-mode colors.
   */
  async sprite(href: string): Promise<void> {
    const url = href.split('#')[0];
    if (!url || this.sprites.has(url) || this.sprites.size > 50) return;
    this.sprites.add(url);
    const svg = await this.fetchText(url).catch(() => null);
    if (!svg) return;
    let found = false;
    for (const m of svg.matchAll(/var\(\s*(--[\w-]+)\s*,\s*(#[0-9a-f]{3,8}|[a-z]+|(?:rgba?|hsla?)\([^)]*\))\s*\)/gi)) {
      if (!parseColor(m[2]) || this.spriteVars.has(m[1])) continue;
      this.spriteVars.set(m[1], m[2]);
      found = true;
    }
    if (found) this.writeSpriteVars();
  }

  private writeSpriteVars(): void {
    const p = this.getPalette();
    let decls = '';
    for (const [name, value] of this.spriteVars) decls += `${name}:${formatColor(transformArt(parseColor(value)!, p, false))};`;
    const rules = this.sheet.cssRules;
    for (let i = rules.length - 1; i >= 0; i--) {
      if ((rules[i] as CSSStyleRule).selectorText === ':where(svg use)') this.sheet.deleteRule(i);
    }
    this.sheet.insertRule(`:where(svg use){${decls}}`, 0);
  }

  /** The palette changed: recolored versions must be generated again. */
  reset(roots: Iterable<Document | ShadowRoot>): void {
    this.outputs.clear();
    this.sheet.replaceSync('');
    if (this.spriteVars.size) this.writeSpriteVars();
    for (const root of roots) {
      root.querySelectorAll<HTMLImageElement>(`img[${IMAGE_ATTR}^=rc]`).forEach((img) => {
        img.removeAttribute(IMAGE_ATTR);
        this.enqueue(img);
      });
    }
  }

  /** Remove all marks (dark mode off). */
  clear(roots: Iterable<Document | ShadowRoot>): void {
    this.active = false;
    this.queue.clear();
    for (const root of roots) root.querySelectorAll(`[${IMAGE_ATTR}]`).forEach((el) => el.removeAttribute(IMAGE_ATTR));
  }

  private async process(img: HTMLImageElement): Promise<void> {
    const src = img.currentSrc;
    if (!src || OPAQUE_FORMAT.test(src)) return;
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    // Huge images are photos or screenshots.
    if (!w || !h || w > 2400 || h > 2400) return;
    const a = await this.analyse(src, img);
    if (!this.active || img.currentSrc !== src) return;
    const mark = a ? await this.markFor(img, src, a) : null;
    if (!this.active || img.currentSrc !== src) return;
    if (mark) img.setAttribute(IMAGE_ATTR, mark);
    else if (img.hasAttribute(IMAGE_ATTR)) img.removeAttribute(IMAGE_ATTR);
  }

  private async markFor(img: HTMLImageElement, src: string, a: Analysis): Promise<string | null> {
    switch (a.kind) {
      case 'invert':
        return 'invert';
      case 'tile':
        return backdropWasLight(img, this.getPalette()) ? 'tile' : null;
      case 'light':
        if (!backdropWasLight(img, this.getPalette())) return null;
        return this.recolored(img, src, a, true);
      case 'recolor':
        return (await this.recolored(img, src, a, false)) ?? (a.dark >= 0.6 ? 'invert' : null);
      default:
        return null;
    }
  }

  /** Measure an image once per URL. Also used for CSS background icons. */
  analyse(src: string, img?: HTMLImageElement): Promise<Analysis | null> {
    let result = this.analyses.get(src);
    if (!result) {
      if (this.analyses.size >= MAX_IMAGES) return Promise.resolve(null);
      result = this.load(src, img).catch(() => null);
      this.analyses.set(src, result);
    }
    return result;
  }

  private async load(src: string, img?: HTMLImageElement): Promise<Analysis | null> {
    if (SVG_URL.test(src)) {
      const svg = decodeSvgDataUrl(src) ?? (await this.fetchText(src));
      if (!svg) return null;
      // Measure the original rendering (also proves the page allows data: images).
      const original = await decode(svgDataUrl(svg));
      const m = classify(this.pixels(original, original.naturalWidth || SIZE, original.naturalHeight || SIZE));
      // Vector art is never a photo: shades of dark mean anti-aliased text, not a product shot.
      if (m.kind === 'tile') m.kind = 'recolor';
      return { ...m, svg };
    }
    if (img) {
      try {
        return { ...classify(this.pixels(img, img.naturalWidth, img.naturalHeight)), raster: img };
      } catch {
        // Tainted canvas: cross-origin image. Fetch the bytes through the extension.
      }
    }
    const bitmap = await this.fetchBitmap(src);
    if (!bitmap) return null;
    return { ...classify(this.pixels(bitmap, bitmap.width, bitmap.height)), raster: bitmap };
  }

  private async fetchData(src: string): Promise<string | null> {
    if (!/^https?:/.test(src)) return null;
    const res = (await chrome.runtime.sendMessage({ type: 'fetch-image', url: src } satisfies Message)) as FetchImageResponse;
    return res?.ok && res.dataUrl ? res.dataUrl : null;
  }

  private async fetchText(src: string): Promise<string | null> {
    const data = await this.fetchData(src);
    return data ? decodeSvgDataUrl(data) : null;
  }

  private async fetchBitmap(src: string): Promise<ImageBitmap | null> {
    const data = await this.fetchData(src);
    if (!data) return null;
    const comma = data.indexOf(',');
    const bin = atob(data.slice(comma + 1));
    const type = data.slice(5, data.indexOf(';'));
    // A Blob decodes without any network request, so the page's CSP can't block it.
    return createImageBitmap(new Blob([Uint8Array.from(bin, (c) => c.charCodeAt(0))], { type }));
  }

  private context(w: number, h: number): CanvasRenderingContext2D {
    this.canvas ??= document.createElement('canvas');
    this.canvas.width = w;
    this.canvas.height = h;
    return this.canvas.getContext('2d', { willReadFrequently: true })!;
  }

  private pixels(source: CanvasImageSource, w: number, h: number): Uint8ClampedArray {
    // Keep the aspect ratio so thin wordmarks aren't smeared.
    const scale = Math.min(SIZE / w, SIZE / h, 1);
    const cw = Math.max(1, Math.round(w * scale));
    const ch = Math.max(1, Math.round(h * scale));
    const ctx = this.context(cw, ch);
    ctx.clearRect(0, 0, cw, ch);
    ctx.drawImage(source, 0, 0, cw, ch);
    return ctx.getImageData(0, 0, cw, ch).data;
  }

  /** Generate (once per palette) a recolored copy and a CSS rule showing it. Returns the mark. */
  private recolored(img: HTMLImageElement, src: string, a: Analysis, mapLight: boolean): Promise<string | null> {
    const key = `${mapLight ? 'L' : 'D'}|${src}`;
    let out = this.outputs.get(key);
    if (!out) {
      out = this.render(img, a, mapLight).catch(() => null);
      this.outputs.set(key, out);
    }
    return out;
  }

  private async render(img: HTMLImageElement, a: Analysis, mapLight: boolean): Promise<string | null> {
    const p = this.getPalette();
    let url: string;
    let density = 1;
    if (a.svg) {
      url = svgDataUrl(recolorSvg(a.svg, p, { mapLight }));
    } else if (a.raster) {
      const r = a.raster;
      const w = r instanceof HTMLImageElement ? r.naturalWidth : r.width;
      const h = r instanceof HTMLImageElement ? r.naturalHeight : r.height;
      if (!w || !h || w * h > MAX_RECOLOR_PIXELS) return null;
      const ctx = this.context(w, h);
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(r, 0, 0, w, h);
      const data = ctx.getImageData(0, 0, w, h);
      recolorPixels(data.data, p, mapLight);
      ctx.putImageData(data, 0, 0);
      url = this.canvas!.toDataURL('image/png');
      // Keep the intrinsic size the page sees (srcset 2x images report half their pixels).
      if (img.naturalWidth) density = w / img.naturalWidth;
    } else return null;
    // A page whose CSP forbids data: images would show a broken image: test first.
    await decode(url);
    const id = `rc${this.nextId++}`;
    const image = Math.abs(density - 1) < 0.01 ? `url("${url}")` : `image-set(url("${url}") ${density.toFixed(3)}x)`;
    this.sheet.insertRule(`img[${IMAGE_ATTR}="${id}"]{content:${image}!important}`, this.sheet.cssRules.length);
    return id;
  }
}

function decode(url: string): Promise<HTMLImageElement> {
  const img = new Image();
  img.src = url;
  return img.decode().then(() => img);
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
 * Was the surface behind an element light before Dusk darkened it? Light
 * surfaces end up at or above the palette base, while surfaces that were
 * dark (footers, hero banners) stay below it. Background images count as
 * "not light": a white logo on a photo is meant to stay white.
 */
export function backdropWasLight(el: Element, p: Palette): boolean {
  let node: Element | null = el.parentElement;
  for (let depth = 0; node && depth < 25; depth++) {
    const cs = getComputedStyle(node);
    if (cs.backgroundImage !== 'none' && cs.backgroundImage.includes('url(')) return false;
    const c = parseColor(cs.backgroundColor);
    if (c && c.a >= 0.9) return c.l >= p.base - 0.015 && c.c < 0.06;
    node = node.parentElement ?? ((node.getRootNode() as ShadowRoot).host || null);
  }
  return true;
}

/**
 * Sort an image by what it shows. Pixels are weighted by opacity: thin
 * strokes downscaled to 96 px become half-transparent but still count.
 */
export function classify(data: Uint8ClampedArray): Measure {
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
    } else if (luma < 0.3) darkColor += w;
    if (a > 230) {
      opaque++;
      const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      buckets.set(key, (buckets.get(key) ?? 0) + 1);
    }
  }
  const dark = ink > 0 ? (darkNeutral + darkColor) / ink : 0;
  if (ink < 8 || transparent / total < 0.12) return { kind: 'keep', dark };
  // Artwork is made of a few flat colors; photos of many shades.
  const top = [...buckets.values()].sort((x, y) => y - x).slice(0, 4).reduce((s, n) => s + n, 0);
  // Thin strokes (small text) have hardly any fully opaque pixels: that's artwork too.
  const flat = opaque < ink * 0.3 || top / opaque >= 0.6;
  if (flat) {
    if (darkNeutral / ink >= 0.85) return { kind: 'invert', dark };
    if (dark >= 0.2) return { kind: 'recolor', dark };
    if (lightNeutral / ink >= 0.6) return { kind: 'light', dark };
    return { kind: 'keep', dark };
  }
  return { kind: dark >= 0.4 ? 'tile' : 'keep', dark };
}
