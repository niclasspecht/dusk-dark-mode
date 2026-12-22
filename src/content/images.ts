import { write } from './write.ts';
import { formatColor, oklchToRgb255 } from '../color/convert.ts';
import { classify, coverGrid, MAX_RECOLOR_PIXELS, recolorPixels, SIZE, type Measure } from '../color/pixels.ts';
import { parseColor } from '../color/parse.ts';
import { decodeSvgDataUrl, recolorSvg, svgDataUrl } from '../color/svg.ts';
import { transformArt, type Palette } from '../color/transform.ts';
import type { AnalyseImageResponse, FetchImageResponse, Message, RecolorImageResponse } from '../shared/messages.ts';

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
 * - Pale backdrops (a near-white gradient or texture with text on it) are
 *   turned dark like the plain white they stand in for. contrast.ts finds
 *   them, since it knows what text lies on.
 *
 * Each image is measured once in a small canvas (96 px). Recolored versions
 * are generated as data: URLs and shown with `content: url()` on the <img>,
 * so the page's DOM, src and srcset stay untouched. Images the page can't
 * read (cross-origin) are fetched once by the extension.
 */

export const IMAGE_ATTR = 'data-dusk-img';

export { classify, recolorPixels, type Kind, type Measure } from '../color/pixels.ts';

/** What a picture looks like, coarsely: its size and a lightness/opacity grid (see coverGrid). */
export interface Cover {
  width: number;
  height: number;
  grid: string;
}

interface Analysis extends Measure {
  cover?: Cover;
  /** SVG source, for crisp recoloring. */
  svg?: string;
  /** Drawable raster source with readable pixels. */
  raster?: CanvasImageSource & { width: number; height: number };
  /** Analysed (and recolored) by the service worker, by URL. */
  remote?: { url: string; width: number; height: number };
}

const MAX_IMAGES = 600;
const OPAQUE_FORMAT = /\.(jpe?g|avif)(\?|#|$)|^data:image\/(jpeg|avif)/i;
const SVG_URL = /\.svg(\?|#|$)|^data:image\/svg/i;

/** CSS for the marks set by ImageFixer and IconFixer. */
export function imageCss(p: Palette): string {
  const tile = formatColor({ l: Math.min(0.94, p.text + 0.01), c: p.tint, h: p.hue, a: 1 });
  const invert = 'filter:invert(.88) hue-rotate(180deg) saturate(1.2)!important';
  return (
    `[${IMAGE_ATTR}~=invert]{${invert}}` +
    `[${IMAGE_ATTR}~=invert-before]::before,[${IMAGE_ATTR}~=invert-after]::after{${invert}}` +
    `img[${IMAGE_ATTR}=paper]{filter:invert(${(1 - oklchToRgb255({ l: p.base, c: 0, h: 0, a: 1 })[0] / 255).toFixed(3)}) hue-rotate(180deg)!important}` +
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
    if (mark === img.getAttribute(IMAGE_ATTR)) return;
    write(() => {
      if (!this.active || img.currentSrc !== src) return;
      if (mark) img.setAttribute(IMAGE_ATTR, mark);
      else img.removeAttribute(IMAGE_ATTR);
    });
  }

  private async markFor(img: HTMLImageElement, src: string, a: Analysis): Promise<string | null> {
    switch (a.kind) {
      case 'invert':
        return 'invert';
      case 'tile':
        // Small ones are icons (a bell, a bag): a plate behind them looks like a glitch.
        if (img.clientWidth && Math.max(img.clientWidth, img.clientHeight) < 72) return null;
        if (!backdropWasLight(img, this.getPalette())) return null;
        // Logos (small or banner-shaped) look native recolored, like their
        // dark-mode variants; tiles are for product photos.
        if (isLogoSized(img)) return (await this.recolored(img, src, a, false)) ?? 'tile';
        return 'tile';
      case 'light':
        // A white logo was never meant for a white page: it sits on something
        // dark (often a neighbour laid under it, which the check below can't see).
        if (isLogoSized(img)) return null;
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
      const px = this.pixels(original, original.naturalWidth || SIZE, original.naturalHeight || SIZE);
      const m = classify(px.data, px.width);
      // Vector art is never a photo: shades of dark mean anti-aliased text, not a product shot.
      if (m.kind === 'tile') m.kind = 'recolor';
      const cover = { width: original.naturalWidth, height: original.naturalHeight, grid: coverGrid(px.data, px.width) };
      return { ...m, svg, cover };
    }
    if (/^https?:/.test(src)) {
      // Decoding and counting pixels happens in the service worker, off this thread.
      const res = (await chrome.runtime.sendMessage({ type: 'analyse-image', url: src } satisfies Message)) as AnalyseImageResponse;
      if (!res?.ok || !res.kind) return null;
      const width = res.width ?? 0;
      const height = res.height ?? 0;
      return { kind: res.kind, dark: res.dark ?? 0, light: res.light, remote: { url: src, width, height }, cover: { width, height, grid: res.grid ?? '' } };
    }
    if (img) {
      try {
        const px = this.pixels(img, img.naturalWidth, img.naturalHeight);
        const cover = { width: img.naturalWidth, height: img.naturalHeight, grid: coverGrid(px.data, px.width) };
        return { ...classify(px.data, px.width), raster: img, cover };
      } catch {
        // Tainted canvas (blob: from another origin): nothing more to do.
      }
    }
    return null;
  }

  private covers = new Map<string, Promise<Cover | null>>();

  /**
   * How light and how see-through a picture is, for text lying on it. A
   * picture the page can read itself is measured from its decoded pixels
   * (scaled down off the main thread), without downloading it again.
   */
  cover(src: string, img?: HTMLImageElement): Promise<Cover | null> {
    let c = this.covers.get(src);
    if (!c) {
      if (this.covers.size >= MAX_IMAGES) return Promise.resolve(null);
      c = this.measureCover(src, img).catch(() => null);
      this.covers.set(src, c);
    }
    return c;
  }

  private async measureCover(src: string, img?: HTMLImageElement): Promise<Cover | null> {
    if (img?.naturalWidth && !SVG_URL.test(src)) {
      try {
        const { naturalWidth: width, naturalHeight: height } = img;
        // Fetched from the browser's cache and decoded off this thread. A
        // picture from another server would be off limits anyway (unless it
        // allows it): those are measured by the service worker.
        if (!/^(blob|data):/.test(src) && new URL(src).origin !== location.origin && img.crossOrigin === null) throw 0;
        const blob = await (await fetch(src, { cache: 'force-cache', credentials: 'same-origin' })).blob();
        const scale = Math.min(1, 64 / Math.max(width, height));
        const w = Math.max(1, Math.round(width * scale));
        const h = Math.max(1, Math.round(height * scale));
        const bm = await createImageBitmap(blob, { resizeWidth: w, resizeHeight: h, resizeQuality: 'low' });
        const ctx = this.context(w, h);
        ctx.clearRect(0, 0, w, h);
        ctx.drawImage(bm, 0, 0);
        bm.close();
        return { width, height, grid: coverGrid(ctx.getImageData(0, 0, w, h).data, w) };
      } catch {
        /* the service worker can */
      }
    }
    const a = await this.analyse(src, img);
    return a?.cover?.grid ? a.cover : null;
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

  private context(w: number, h: number): CanvasRenderingContext2D {
    this.canvas ??= document.createElement('canvas');
    this.canvas.width = w;
    this.canvas.height = h;
    return this.canvas.getContext('2d', { willReadFrequently: true })!;
  }

  private pixels(source: CanvasImageSource, w: number, h: number): ImageData {
    // Keep the aspect ratio so thin wordmarks aren't smeared.
    const scale = Math.min(SIZE / w, SIZE / h, 1);
    const cw = Math.max(1, Math.round(w * scale));
    const ch = Math.max(1, Math.round(h * scale));
    const ctx = this.context(cw, ch);
    ctx.clearRect(0, 0, cw, ch);
    ctx.drawImage(source, 0, 0, cw, ch);
    return ctx.getImageData(0, 0, cw, ch);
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
    } else if (a.remote) {
      const { width, height } = a.remote;
      if (!width || !height || width * height > MAX_RECOLOR_PIXELS) return null;
      const res = (await chrome.runtime.sendMessage({
        type: 'recolor-image',
        url: a.remote.url,
        palette: p,
        mapLight,
      } satisfies Message)) as RecolorImageResponse;
      if (!res?.ok || !res.dataUrl) return null;
      url = res.dataUrl;
      if (img.naturalWidth) density = width / img.naturalWidth;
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

/** Small or wide-and-short images: logos and wordmarks rather than photos. */
function isLogoSized(img: HTMLImageElement): boolean {
  // As shown on the page (logos are often shipped several times larger).
  const w = img.clientWidth || img.naturalWidth;
  const h = img.clientHeight || img.naturalHeight;
  if (!w || !h) return false;
  return h <= 96 || (w / h >= 2.5 && h <= 160);
}
