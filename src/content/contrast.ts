declare const __DEBUG__: boolean;
import { formatColor, oklchToLinearSrgb, type Oklch } from '../color/convert.ts';
import { parseColor } from '../color/parse.ts';
import type { Palette } from '../color/transform.ts';
import { ORIGINAL_COLOR } from './mirror.ts';

/** Text color when a page sets none: black. */
const DEFAULT_TEXT: Oklch = { l: 0, c: 0, h: 0, a: 1 };

/**
 * Last line of defense for readability. Stylesheet mirroring maps every
 * color on its own; it can't know that a light text color ends up on a
 * bright yellow button, or that a link sits on a dark red banner. This pass
 * looks at text where it is actually painted: for each piece of text it
 * finds the surface behind it and, if text and surface don't contrast
 * enough, switches the text to light or dark ink.
 *
 * It also turns dark buttons light: a black button on a white page is the
 * most prominent control; kept black on a dark page it would disappear.
 *
 * Most text sits directly on the page background, where the mapping already
 * guarantees contrast; those are skipped after a few cached style reads.
 * Work runs at idle time in small slices.
 */

export const INK_ATTR = 'data-dusk-ink';
/** Bright leftovers in a site's own dark theme that Dusk darkened (see index.ts). */
export const PATCH_ATTR = 'data-dusk-patch';

/** Debug counters (read by the debug build only). */
export const contrastStats = { contrastMs: 0, checks: 0, far: 0, nearCalls: 0, zero: 0 };
export const BUTTON_ATTR = 'data-dusk-btn';
/** Inline custom property with the lifted color of a dark colored button. */
const LIFT_VAR = '--dk-btn';
/** Dark colored buttons (navy, bordeaux) are lifted to this lightness, keeping their hue. */
const LIFT_L = 0.52;

/** WCAG relative luminance. */
export function luminance(c: Oklch): number {
  const [r, g, b] = oklchToLinearSrgb(c).map((v) => Math.min(1, Math.max(0, v)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: Oklch, b: Oklch): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Text over a translucent color: blend it onto the surface first. */
function over(fg: Oklch, bg: Oklch): Oklch {
  if (fg.a >= 0.99) return fg;
  // Blending in OKLab is close enough for a contrast estimate.
  const a = fg.a;
  const toLab = (c: Oklch) => [c.l, c.c * Math.cos((c.h * Math.PI) / 180), c.c * Math.sin((c.h * Math.PI) / 180)];
  const [l1, a1, b1] = toLab(fg);
  const [l2, a2, b2] = toLab(bg);
  const L = l1 * a + l2 * (1 - a);
  const A = a1 * a + a2 * (1 - a);
  const B = b1 * a + b2 * (1 - a);
  return { l: L, c: Math.hypot(A, B), h: ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360, a: 1 };
}

export interface Inks {
  light: Oklch;
  dark: Oklch;
  button: Oklch;
  buttonBorder: Oklch;
}

export function inks(p: Palette): Inks {
  return {
    light: { l: p.text, c: p.tint * 0.6, h: p.hue, a: 1 },
    dark: { l: 0.2, c: p.tint, h: p.hue, a: 1 },
    button: { l: Math.min(0.9, p.text - 0.04), c: p.tint, h: p.hue, a: 1 },
    buttonBorder: { l: Math.min(0.9, p.text - 0.04), c: p.tint, h: p.hue, a: 1 },
  };
}

export function contrastCss(p: Palette): string {
  const k = inks(p);
  return (
    // Two never-matching ids lift the rules over sites' own !important colors.
    `[${INK_ATTR}=light]:not(#_):not(#_){color:${formatColor(k.light)}!important}` +
    `[${INK_ATTR}=dark]:not(#_):not(#_){color:${formatColor(k.dark)}!important}` +
    `[${INK_ATTR}=orig]:not(#_):not(#_){color:var(${ORIGINAL_COLOR},#000)!important}` +
    `[${BUTTON_ATTR}=""]:not(#_):not(#_){background-color:${formatColor(k.button)}!important;border-color:${formatColor(k.buttonBorder)}!important;color:${formatColor(k.dark)}!important}` +
    `[${BUTTON_ATTR}=lift]:not(#_):not(#_){background-color:var(${LIFT_VAR})!important;border-color:var(${LIFT_VAR})!important}`
  );
}

function unmark(el: Element): void {
  el.removeAttribute(INK_ATTR);
  if (el.getAttribute(BUTTON_ATTR) === 'lift') (el as HTMLElement).style?.removeProperty(LIFT_VAR);
  el.removeAttribute(BUTTON_ATTR);
}

/** What a piece of text is painted on. */
interface Surface {
  el: Element;
  color: Oklch;
  /** The page background (or something indistinguishable from it): nothing to check. */
  plain: boolean;
}

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'OPTION', 'TITLE', 'title', 'desc', 'style']);
const OPAQUE = 0.9;
const SLICE_MS = 8;
/** Picture formats without transparency: whatever lies behind them doesn't show. */
const OPAQUE_PICTURE = /\.(jpe?g|avif)(\?|#|$)|^data:image\/(jpeg|avif)/i;
const BUTTON_TAGS = new Set(['BUTTON', 'A', 'INPUT', 'SUMMARY', 'LABEL']);

/** Parent in the rendered (flat) tree: slots and shadow hosts included. */
function flatParent(el: Element): Element | null {
  return el.assignedSlot ?? el.parentElement ?? ((el.getRootNode() as ShadowRoot).host || null);
}

export class ContrastFixer {
  active = false;
  /** Turn dark buttons light (synthesized theme only). */
  buttons = true;
  private getPalette: () => Palette;
  private pending = new Set<Node>();
  private scheduled = false;
  /** Surface behind each element (null = image or unknown: leave alone). */
  private surfaces = new WeakMap<Element, Surface | null>();
  /** Text nodes already looked at. */
  private done = new WeakSet<Text>();
  /** Large pictures on the page, measured once per slice (see overImage). */
  private imageRects: { el: Element; r: DOMRect; opaque: boolean }[] | null = null;
  /** Set by overImage: the picture found is fully opaque (a video, a JPEG). */
  private opaquePicture = false;
  /**
   * Marks are written after each slice, not between reads: every write
   * would make the next style read recalculate the page's styles.
   */
  private writes: (() => void)[] = [];

  private flush(): void {
    const w = this.writes;
    if (!w.length) return;
    this.writes = [];
    for (const f of w) f();
  }
  /** Text over images, waiting for its original color (see readOriginal). */
  private overImages: Element[] = [];
  /** Text in overImages lying on a fully opaque picture. */
  private onOpaque = new WeakSet<Element>();
  /** Text found on pictures, looked at again when new styles arrive (see revisit). */
  private onPictures = new Set<Element>();
  /**
   * Reads the page's own text colors with Dusk's styles off (one batch, in
   * a single task). Set by the content script.
   */
  readOriginal: ((els: Element[]) => (string | null)[]) | null = null;

  constructor(getPalette: () => Palette) {
    this.getPalette = getPalette;
  }

  scan(node: Node): void {
    if (!this.active) return;
    this.pending.add(node);
    if (this.scheduled) return;
    this.scheduled = true;
    const idle = (fn: (d?: IdleDeadline) => void) =>
      'requestIdleCallback' in window ? requestIdleCallback(fn, { timeout: 600 }) : setTimeout(fn, 60);
    const run = (deadline?: IdleDeadline) => {
      // Memoized surfaces are only trusted within one slice: components
      // hydrate and pages restyle in between.
      this.surfaces = new WeakMap();
      this.imageRects = null;
      this.veils = new WeakMap();
      this.inBand = new WeakSet();
      const end = performance.now() + Math.max(SLICE_MS, deadline?.timeRemaining() ?? 0);
      for (const node of this.pending) {
        this.pending.delete(node);
        let finished = true;
        const t0 = performance.now();
        try {
          finished = this.process(node, end);
        } catch (e) {
          if (__DEBUG__) console.error('dusk contrast', e);
        }
        if (__DEBUG__) {
          contrastStats.contrastMs += performance.now() - t0;
          document.documentElement.dataset.duskContrast = JSON.stringify(contrastStats, (_k, v) => (typeof v === 'number' ? Math.round(v) : v));
        }
        if (!finished) {
          // Out of time: put the rest of this subtree back for the next slice.
          this.pending.add(node);
          break;
        }
      }
      this.flush();
      // Reading original colors costs a style recalc with Dusk off and on
      // again: do it once at the end of a scan, not per slice.
      if (this.overImages.length && (!this.pending.size || this.overImages.length >= 200)) this.fixOverImages();
      if (this.pending.size && this.active) idle(run);
      else this.scheduled = false;
    };
    idle(run);
  }

  /**
   * A host got its shadow root: its children are now slotted and painted
   * somewhere else, so look at them again.
   */
  rescan(host: Node): void {
    if (!this.active) return;
    if (host instanceof Text) {
      this.done.delete(host);
      if (host.parentElement) this.checked.delete(host.parentElement);
      if (host.parentNode) this.scan(host.parentNode);
      return;
    }
    const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
    for (let t = walker.nextNode(); t; t = walker.nextNode()) {
      this.done.delete(t as Text);
      const el = (t as Text).assignedSlot ?? t.parentElement;
      if (el) this.checked.delete(el);
    }
    this.scan(host);
  }

  /** Content moved into a slot (components render their template after attaching). */
  slotChanged(slot: HTMLSlotElement): void {
    for (const n of slot.assignedNodes({ flatten: true })) this.rescan(n);
  }

  /**
   * New styles arrived: look again at text Dusk recolored. The marks stay
   * on meanwhile (no flash); a check against the new surfaces replaces them
   * if they're wrong now.
   */
  revisit(root: Document | ShadowRoot): void {
    if (__DEBUG__) document.documentElement.dataset.duskRevisit = (document.documentElement.dataset.duskRevisit ?? '') + ` ${Math.round(performance.now())}:${this.active}`;
    if (!this.active) return;
    // Marked text, and text on pictures: its color may have been checked
    // before the stylesheet that recolors it was there.
    const again = [...root.querySelectorAll(`[${INK_ATTR}]`)];
    for (const el of this.onPictures) {
      if (!el.isConnected) this.onPictures.delete(el);
      else if (el.getRootNode() === root && !el.hasAttribute(INK_ATTR)) again.push(el);
    }
    this.lookAgain(again);
  }

  /**
   * Text on pictures, once more: when the page has loaded, its last
   * stylesheets may have recolored it after it was looked at.
   */
  revisitPictures(): void {
    if (!this.active || !this.buttons) return;
    const again: Element[] = [];
    for (const el of this.onPictures) {
      if (!el.isConnected) this.onPictures.delete(el);
      else again.push(el);
    }
    this.lookAgain(again);
  }

  private lookAgain(els: Element[]): void {
    for (const el of els) {
      this.checked.delete(el);
      for (let n = el.firstChild; n; n = n.nextSibling) if (n.nodeType === 3) this.done.delete(n as Text);
      this.scan(el);
    }
  }

  /**
   * A large picture (a hero video, a banner) got its size or first frame
   * only after the text on it was looked at: look at that text again.
   */
  pictureArrived(pic: Element): void {
    if (!this.active || !this.buttons) return;
    const r = pic.getBoundingClientRect();
    if (r.width * r.height < innerWidth * innerHeight * 0.1) return;
    this.imageRects = null;
    // Text laid over a picture is its sibling a few levels up, not its child.
    let box: Element = pic;
    for (let i = 0; i < 4 && box.parentElement && box.parentElement !== document.body; i++) box = box.parentElement;
    this.rescan(box);
  }

  /** Colors changed (theme, sliders): look at everything again. */
  reset(roots: Iterable<Document | ShadowRoot>): void {
    this.surfaces = new WeakMap();
    this.done = new WeakSet();
    this.checked = new WeakSet();
    this.far = [];
    this.farSet = new WeakSet();
    this.writes = [];
    this.onPictures.clear();
    for (const root of roots) {
      root.querySelectorAll(`[${INK_ATTR}],[${BUTTON_ATTR}]`).forEach(unmark);
      this.scan(root);
    }
  }

  clear(roots: Iterable<Document | ShadowRoot>): void {
    this.active = false;
    this.pending.clear();
    this.surfaces = new WeakMap();
    this.done = new WeakSet();
    this.checked = new WeakSet();
    this.far = [];
    this.farSet = new WeakSet();
    this.writes = [];
    this.onPictures.clear();
    for (const root of roots) {
      root.querySelectorAll(`[${INK_ATTR}],[${BUTTON_ATTR}]`).forEach(unmark);
    }
  }

  /** Returns false when the time slice ran out before the subtree was done. */
  private process(node: Node, end: number): boolean {
    if (!this.active || !node.isConnected) return true;
    // Whole parts of the page far from the viewport are skipped in one step
    // (and remembered for when the reader scrolls there). Positions are only
    // measured along the edge of the visible band: inside an element that
    // lies completely within it, everything does too.
    const inBand = this.inBand;
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => {
        if (n.nodeType !== 1) return NodeFilter.FILTER_ACCEPT;
        const el = n as Element;
        if (SKIP_TAGS.has(el.tagName) || this.farSet.has(el)) return NodeFilter.FILTER_REJECT;
        const parent = el.parentNode;
        const near = (parent && inBand.has(parent as Element)) || this.near(el);
        if (!near) return NodeFilter.FILTER_REJECT;
        if (parent && inBand.has(parent as Element)) inBand.add(el);
        // Icons drawn in the text color (a magnifier on a yellow search
        // button) need the same care as text. Their insides need nothing.
        if (el.tagName === 'svg') {
          this.checkIcon(el);
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_SKIP;
      },
    });
    let count = 0;
    for (let t = walker.nextNode(); t; t = walker.nextNode()) {
      // Slotted text inherits from (and is painted inside) its slot.
      const el = (t as Text).assignedSlot ?? t.parentElement;
      if (!el || this.done.has(t as Text)) continue;
      this.done.add(t as Text);
      if (this.checked.has(el) || !t.nodeValue || !t.nodeValue.trim()) continue;
      this.checked.add(el);
      this.check(el);
      if (++count % 32 === 0 && performance.now() > end) return false;
    }
    return true;
  }

  /** Elements lying completely within the band around the viewport (this slice). */
  private inBand = new WeakSet<Node>();

  // --- Lazy checking ---------------------------------------------------------
  // Text more than a screen or two away from the viewport waits. Scrolling
  // (of the page or of any scroll container) brings it in.

  /** Elements already checked (several text nodes share one parent). */
  private checked = new WeakSet<Element>();
  /** Waiting elements, with their position on the page when they were seen. */
  private far: { el: Element; y: number }[] = [];
  private farSet = new WeakSet<Element>();
  private scrollHooked = false;
  private scrollTimer: ReturnType<typeof setTimeout> | undefined;
  private innerScrolled = false;

  private near(el: Element): boolean {
    const r = el.getBoundingClientRect();
    if (__DEBUG__) {
      contrastStats.nearCalls++;
      if (r.width === 0 && r.height === 0) contrastStats.zero++;
      contrastStats.far = this.far.length;
    }
    // Hidden (menus, tabs) or display:contents: no position to wait for.
    if (r.width === 0 && r.height === 0) return true;
    const top = -innerHeight;
    const bottom = innerHeight * 2;
    if (r.top < bottom && r.bottom > top) {
      // Fixed and sticky things can leave their box; only plain flow is trusted.
      if (r.top >= top && r.bottom <= bottom) this.inBand.add(el);
      return true;
    }
    if (!this.farSet.has(el)) {
      this.farSet.add(el);
      this.far.push({ el, y: r.top + scrollY });
      this.hookScroll();
    }
    return false;
  }

  private hookScroll(): void {
    if (this.scrollHooked) return;
    this.scrollHooked = true;
    const onScroll = (e: Event) => {
      if (e.target !== document && e.target !== window) this.innerScrolled = true;
      if (this.scrollTimer !== undefined) return;
      this.scrollTimer = setTimeout(() => {
        this.scrollTimer = undefined;
        this.bringNear();
      }, 150);
    };
    addEventListener('scroll', onScroll, { capture: true, passive: true });
    addEventListener('resize', onScroll, { passive: true });
  }

  private bringNear(): void {
    if (!this.active || !this.far.length) return;
    const top = scrollY - innerHeight;
    const bottom = scrollY + innerHeight * 2;
    const inner = this.innerScrolled;
    this.innerScrolled = false;
    const keep: { el: Element; y: number }[] = [];
    for (const entry of this.far) {
      let { y } = entry;
      // Inside a scroll container the remembered page position says nothing: measure.
      if (inner) {
        const r = entry.el.getBoundingClientRect();
        y = r.top + scrollY;
      }
      if (!entry.el.isConnected) this.farSet.delete(entry.el);
      else if (y < bottom && y > top - innerHeight * 4) {
        this.farSet.delete(entry.el);
        this.scan(entry.el);
      } else keep.push(entry);
    }
    this.far = keep;
  }

  private checkIcon(svg: Element): void {
    if (this.checked.has(svg)) return;
    this.checked.add(svg);
    const parent = flatParent(svg);
    if (!parent) return;
    const cs = getComputedStyle(svg);
    // Only icons painted with currentColor follow an ink change; small ones only (not illustrations).
    if (cs.fill !== cs.color && cs.stroke !== cs.color) return;
    const r = svg.getBoundingClientRect();
    if (!r.width || r.width > 64 || r.height > 64) return;
    this.check(svg, parent);
  }

  private check(el: Element, from: Element = el): void {
    if (__DEBUG__) contrastStats.checks++;
    // Under a site's own dark theme only dark text can have been forgotten
    // (it was drawn for the light design): light text needs no look at all.
    let early: CSSStyleDeclaration | undefined;
    if (!this.buttons) {
      early = getComputedStyle(el);
      const fg = parseColor(early.color);
      if (!fg || fg.a === 0 || fg.l >= 0.6) return;
    }
    const surface = this.surfaceOf(from);
    // On a picture (background image, or an <img> under the text) the page
    // chose its text color for that picture: restore light vs dark from the original.
    if (!surface || (surface.plain && this.overImage(el, surface.el))) {
      // Under the site's own dark theme, text on pictures is the site's design.
      if (this.buttons) {
        this.overImages.push(el);
        if (this.onPictures.size < 1000) this.onPictures.add(el);
        if (surface && this.opaquePicture) this.onOpaque.add(el);
        this.opaquePicture = false;
      }
      return;
    }
    // On Dusk's own background, Dusk's text colors apply and are fine. Under a
    // site's own dark theme they don't: widgets the theme forgot (consent
    // dialogs) keep dark text on the now dark surfaces.
    if (surface.plain && this.buttons) {
      // Marked against a surface that has since been themed (a late stylesheet).
      if (el.hasAttribute(INK_ATTR)) this.writes.push(() => el.removeAttribute(INK_ATTR));
      return;
    }
    const cs = early ?? getComputedStyle(el);
    const fg = parseColor(cs.color);
    if (!fg || fg.a === 0) return;
    const text = over(fg, surface.color);
    const ratio = contrast(text, surface.color);
    const size = parseFloat(cs.fontSize) || 16;
    const large = size >= 24 || (size >= 18.6 && parseInt(cs.fontWeight) >= 600);
    // White text on a vivid button is the designer's choice; keep it unless
    // it really can't be read. Colored text on colored surfaces needs more.
    const vividSurface = surface.color.c >= 0.08;
    // A bit above the WCAG minimum (4.5): pale text on tinted bars passes
    // the formula but still reads poorly on a dark screen.
    // On saturated surfaces anything but (near) white text reads worse than
    // the numbers say, so those need more.
    const whiteOnVivid = vividSurface && text.c < 0.05 && text.l > 0.85;
    const needed = whiteOnVivid ? 2.3 : vividSurface ? (large ? 4.5 : 7) : large ? 3.5 : 5.5;
    if (ratio >= needed) return;
    const k = inks(this.getPalette());
    const ink = contrast(k.light, surface.color) >= contrast(k.dark, surface.color) ? 'light' : 'dark';
    if (el.getAttribute(INK_ATTR) !== ink) this.writes.push(() => el.setAttribute(INK_ATTR, ink));
    if (__DEBUG__) {
      const why = `${Math.round(performance.now())} ${surface.el.tagName}.${surface.el.className} ${formatColor(surface.color)} fg=${cs.color} r=${ratio.toFixed(2)}`;
      this.writes.push(() => el.setAttribute('data-dusk-inkwhy', why));
    }
  }

  /** Is an image painted under this element's text (between it and its surface)? */
  private overImage(el: Element, surfaceEl: Element): boolean {
    // All large pictures are measured once per slice (instead of searching
    // every ancestor's subtree); only text whose center lies on one of them
    // looks further.
    if (!this.imageRects) {
      this.imageRects = [];
      const pics = [...Array.from(document.images), ...Array.from(document.getElementsByTagName('video'))];
      for (let i = 0; i < pics.length && this.imageRects.length < 400; i++) {
        const r = pics[i].getBoundingClientRect();
        if (r.width * r.height >= 4000 && r.bottom > -innerHeight && r.top < innerHeight * 3)
          this.imageRects.push({ el: pics[i], r, opaque: pics[i] instanceof HTMLVideoElement || OPAQUE_PICTURE.test((pics[i] as HTMLImageElement).currentSrc) });
      }
    }
    if (!this.imageRects.length) return false;
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const under = this.imageRects.filter(({ r }) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom);
    if (!under.length) return false;
    let cur = flatParent(el);
    // Up to and including the surface: a hero video often sits right inside the tile behind the text.
    for (let depth = 0; cur && depth < 8; depth++, cur = cur === surfaceEl ? null : flatParent(cur)) {
      const c = cur;
      const hit = under.find(({ el: img }) => c.contains(img));
      if (hit) {
        this.opaquePicture = hit.opaque;
        return true;
      }
      // A mostly opaque veil (frosted caption bars on teaser photos) hides
      // whatever picture lies further back: the text sits on the veil.
      if (this.isVeil(cur)) return false;
    }
    return false;
  }

  private veils = new WeakMap<Element, boolean>();
  private isVeil(el: Element): boolean {
    let v = this.veils.get(el);
    if (v === undefined) {
      const bg = parseColor(getComputedStyle(el).backgroundColor);
      v = !!bg && bg.a >= 0.6;
      this.veils.set(el, v);
    }
    return v;
  }

  private fixOverImages(): void {
    const els = this.overImages;
    this.overImages = [];
    // The original color comes along in a custom property (ORIGINAL_COLOR):
    // one ordinary style read, no switching Dusk off. Read everything first,
    // then write: interleaving would force a style recalc per element.
    const now: (Oklch | null)[] = [];
    const orig: (Oklch | null)[] = [];
    const unknown: number[] = [];
    els.forEach((el, i) => {
      if (!el.isConnected) {
        now.push(null);
        orig.push(null);
        return;
      }
      const cs = getComputedStyle(el);
      now.push(parseColor(cs.color));
      const value = cs.getPropertyValue(ORIGINAL_COLOR).trim();
      // Nothing set anywhere up the tree: the browser default, black.
      const c = value ? parseColor(value) : DEFAULT_TEXT;
      orig.push(c);
      if (!c) unknown.push(i);
    });
    // Colors the custom property can't express (color-mix() …): the slow way, rarely.
    if (unknown.length && this.readOriginal) {
      const read = this.readOriginal(unknown.map((i) => els[i]));
      unknown.forEach((i, k) => (orig[i] = read[k] ? parseColor(read[k]!) : null));
    }
    els.forEach((el, i) => {
      const o = orig[i];
      const cur = now[i];
      if (!o || !cur || o.a < 0.3) return;
      // Colored text (links, brand accents) in mid tones keeps its hue light in
      // Dusk's theme, which reads on pictures too; only clearly dark ink flips.
      // On a fully opaque picture (a video, a photo) the page's own colors were
      // chosen for exactly that picture: give the text its original color back.
      if (this.onOpaque.has(el) && !unknown.includes(i)) {
        // Still (or again) in its own color: nothing to do.
        if (Math.abs(o.l - cur.l) < 0.12) return;
        el.setAttribute(INK_ATTR, 'orig');
        if (__DEBUG__) el.setAttribute('data-dusk-inkwhy', `opaque image o=${formatColor(o)} cur=${formatColor(cur)}`);
        return;
      }
      const wantLight = o.l >= (o.c >= 0.08 ? 0.5 : 0.6);
      if (wantLight !== cur.l >= 0.6) {
        el.setAttribute(INK_ATTR, wantLight ? 'light' : 'dark');
        if (__DEBUG__) el.setAttribute('data-dusk-inkwhy', `image o=${formatColor(o)} cur=${formatColor(cur)}`);
      }
    });
  }

  /** The nearest opaque background behind an element, memoized along the way. */
  private surfaceOf(el: Element): Surface | null {
    const chain: Element[] = [];
    let cur: Element | null = el;
    let found: Surface | null | undefined;
    while (cur) {
      const memo = this.surfaces.get(cur);
      if (memo !== undefined) {
        found = memo;
        break;
      }
      chain.push(cur);
      const own = this.ownSurface(cur);
      if (own !== undefined) {
        found = own;
        break;
      }
      cur = flatParent(cur);
    }
    if (found === undefined) found = null;
    for (const c of chain) this.surfaces.set(c, found);
    return found;
  }

  /** undefined = transparent (look further up), null = image/unknown. */
  private ownSurface(el: Element): Surface | null | undefined {
    if (el === document.documentElement || el === document.body) {
      const p = this.getPalette();
      return { el, color: { l: p.base, c: p.tint, h: p.hue, a: 1 }, plain: true };
    }
    if (el.tagName === 'IMG' || el.tagName === 'VIDEO' || el.tagName === 'CANVAS' || el.tagName === 'svg') return null;
    const cs = getComputedStyle(el);
    if (cs.backgroundImage !== 'none' && cs.backgroundImage.includes('url(')) return null;
    const c = parseColor(cs.backgroundColor);
    if (!c || c.a < OPAQUE || parseFloat(cs.opacity) < OPAQUE) return undefined;
    const p = this.getPalette();
    let color = c;
    if (this.buttons && this.isButtonLike(el, cs)) {
      if (this.isDarkButton(c, p) && this.standsOut(el, c)) {
        this.writes.push(() => el.setAttribute(BUTTON_ATTR, ''));
        color = inks(p).button;
      } else if (this.isDarkColored(c) && this.blendsIn(el, c)) {
        // A navy or bordeaux button: too close to the dark page. Lift it, keeping its hue.
        color = { l: LIFT_L, c: Math.max(c.c, 0.08), h: c.h, a: 1 };
        const lift = formatColor(color);
        this.writes.push(() => {
          (el as HTMLElement).style?.setProperty(LIFT_VAR, lift);
          el.setAttribute(BUTTON_ATTR, 'lift');
        });
      }
    }
    // A bar Dusk darkened inside a site's own dark theme: its text was never mapped, check it.
    const plain = Math.abs(color.l - p.base) < 0.07 && color.c < 0.04 && !el.hasAttribute(PATCH_ATTR);
    return { el, color, plain };
  }

  /** Darker than what it sits on (not a dark control inside a dark header bar). */
  private standsOut(el: Element, c: Oklch): boolean {
    const parent = flatParent(el);
    const behind = parent ? this.surfaceOf(parent) : null;
    return !!behind && behind.color.l - c.l >= 0.03;
  }

  /**
   * A small clickable box that ended up darker than the page: it was a
   * dark (often black) button on the light page. Native dark themes show
   * those as light buttons.
   */
  private isDarkButton(c: Oklch, p: Palette): boolean {
    return c.c < 0.04 && c.l <= p.base - 0.02;
  }

  private isDarkColored(c: Oklch): boolean {
    return c.c >= 0.05 && c.l < LIFT_L - 0.08;
  }

  /** Hardly lighter or darker than what it sits on. */
  private blendsIn(el: Element, c: Oklch): boolean {
    const parent = flatParent(el);
    const behind = parent ? this.surfaceOf(parent) : null;
    return !!behind && Math.abs(behind.color.l - c.l) < 0.15;
  }

  /** A small clickable box. */
  private isButtonLike(el: Element, cs: CSSStyleDeclaration): boolean {
    const clickable = BUTTON_TAGS.has(el.tagName) || el.getAttribute('role') === 'button' || cs.cursor === 'pointer';
    if (!clickable) return false;
    const r = el.getBoundingClientRect();
    return r.height > 0 && r.height <= 72 && r.width <= 480;
  }
}
