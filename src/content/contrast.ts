declare const __DEBUG__: boolean;
import { write } from './write.ts';
import { formatColor, oklchToLinearSrgb, type Oklch } from '../color/convert.ts';
import { parseColor } from '../color/parse.ts';
import type { Palette } from '../color/transform.ts';
import { coverAt, isPaper } from '../color/pixels.ts';
import { drawnRect, fillsBox, gradientColor, isSmallIcon, splitLayers, type ImageLayer } from './backdrop.ts';
import { IMAGE_ATTR, type Cover } from './images.ts';
import { ORIGINAL_COLOR, readOriginalColor } from './mirror.ts';

/** Text color when a page sets none: black. */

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
/** After turning dark, a page's own color transitions are over by then. */
const FADES_MS = 2500;
/** A color of the element's own, for data-dusk-ink=own. */
const INK_VAR = '--dk-ic';
/** On marked icons whose fill has to follow the mark. */
const FILL_ATTR = 'data-dusk-fill';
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
    `[${INK_ATTR}=own]:not(#_):not(#_){color:var(${INK_VAR})!important}` +
    // Icons with a fill of their own (same color as the text, but not inherited from it).
    `svg[${INK_ATTR}][${FILL_ATTR}]:not(#_):not(#_){fill:currentColor!important}` +
    `[${BUTTON_ATTR}=""]:not(#_):not(#_){background-color:${formatColor(k.button)}!important;border-color:${formatColor(k.buttonBorder)}!important;color:${formatColor(k.dark)}!important}` +
    `[${BUTTON_ATTR}=lift]:not(#_):not(#_){background-color:var(${LIFT_VAR})!important;border-color:var(${LIFT_VAR})!important}`
  );
}

function unmark(el: Element): void {
  if (el.getAttribute(INK_ATTR) === 'own') (el as HTMLElement).style?.removeProperty(INK_VAR);
  el.removeAttribute(INK_ATTR);
  el.removeAttribute(FILL_ATTR);
  if (el.getAttribute(BUTTON_ATTR) === 'lift') (el as HTMLElement).style?.removeProperty(LIFT_VAR);
  el.removeAttribute(BUTTON_ATTR);
}

/** What a piece of text is painted on. */
interface Surface {
  el: Element;
  color: Oklch;
  /** The page background (or something indistinguishable from it): nothing to check. */
  plain: boolean;
  /** An image painted on this element, over `color`. */
  layer?: ImageLayer;
  /** Painted with something no single color describes (a wide gradient): leave the text alone. */
  unknown?: boolean;
}

/** A picture under a piece of text: an <img>, <video> or <canvas>, or an element's background image. */
interface Picture {
  el: Element;
  layer?: ImageLayer;
  opaque: boolean;
}

interface OnPicture {
  el: Element;
  /** Topmost first. */
  pics: Picture[];
  surface: Surface;
}

/** From this opacity on, a picture decides what text on it looks like; below LOOKS_THROUGH it hardly shows. */
const COVERS = 0.85;
const LOOKS_THROUGH = 0.35;

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'OPTION', 'TITLE', 'title', 'desc', 'style']);
const OPAQUE = 0.9;
const SLICE_MS = 8;
/** Picture formats without transparency: whatever lies behind them doesn't show. */
const OPAQUE_PICTURE = /\.(jpe?g|avif)(\?|#|$)|^data:image\/(jpeg|avif)/i;
const BUTTON_TAGS = new Set(['BUTTON', 'A', 'INPUT', 'SUMMARY', 'LABEL']);

/** The element a text takes its color from: its slot, its parent, or the host when it sits right in a shadow root. */
function textParent(t: Text): Element | null {
  return t.assignedSlot ?? t.parentElement ?? ((t.parentNode as ShadowRoot | null)?.host || null);
}

/** Texts that take their color from this element directly. */
function textsOf(el: Element): Text[] {
  const own = el instanceof HTMLSlotElement ? el.assignedNodes() : [];
  const nodes = own.length ? own : [...el.childNodes, ...(el.shadowRoot?.childNodes ?? [])];
  return nodes.filter((n): n is Text => n.nodeType === 3 && textParent(n as Text) === el);
}

/** Where an element's text is. Slots and display:contents have no box of their own: ask the text. */
function textBox(el: Element): DOMRect {
  const r = el.getBoundingClientRect();
  if (r.width || r.height) return r;
  const range = document.createRange();
  for (const t of textsOf(el)) {
    if (!t.nodeValue?.trim()) continue;
    range.selectNodeContents(t);
    const box = range.getBoundingClientRect();
    if (box.width) return box;
  }
  return r;
}

/** Visible at all (carousels keep their other slides at opacity 0). */
const shows = (el: Element) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true });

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
  /**
   * Marks are written after each slice, not between reads: every write
   * would make the next style read recalculate the page's styles.
   */
  private writes: (() => void)[] = [];

  private flush(): void {
    const w = this.writes;
    if (!w.length) return;
    this.writes = [];
    const { epoch } = this;
    write(() => {
      if (this.active && epoch === this.epoch) for (const f of w) f();
    });
  }
  /** Counts resets: marks decided before one are void. */
  private epoch = 0;
  /** Text over pictures, handled together at the end of a scan (see settlePictures). */
  private overImages: OnPicture[] = [];
  /**
   * Text found on pictures, with the picture and the offset between them:
   * looked at again when new styles arrive or the two move apart.
   */
  private onPictures = new Map<Element, { pic: Element; dx: number; dy: number }>();
  /** How light and see-through a picture is. Set by the content script. */
  cover: ((src: string, img?: HTMLImageElement) => Promise<Cover | null>) | null = null;
  /** Pictures already measured, so a second look needs no waiting. */
  private covers = new Map<string, Cover | null>();

  constructor(getPalette: () => Palette) {
    this.getPalette = getPalette;
  }

  scan(node: Node): void {
    if (!this.active) return;
    this.darkSince ||= performance.now();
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
      if (this.overImages.length && (!this.pending.size || this.overImages.length >= 200)) {
        const list = this.overImages;
        this.overImages = [];
        void this.settlePictures(list);
      }
      if (this.pending.size && this.active) idle(run);
      else {
        this.scheduled = false;
        // Once the marks are on: they may start fades of their own.
        write(() => this.recheckAfterFades());
      }
    };
    idle(run);
  }

  /** Text was put into an existing element. (Its later changes, a ticking clock, need no new look.) */
  textAdded(text: Text): void {
    const el = textParent(text);
    if (el && text.parentNode && !this.checked.has(el) && text.nodeValue?.trim()) this.scan(text.parentNode);
  }

  /**
   * A host got its shadow root: its children are now slotted and painted
   * somewhere else, so look at them again.
   */
  rescan(host: Node): void {
    if (!this.active) return;
    if (host instanceof Text) {
      this.done.delete(host);
      const el = textParent(host);
      if (el) this.checked.delete(el);
      if (host.parentNode) this.scan(host.parentNode);
      return;
    }
    const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
    for (let t = walker.nextNode(); t; t = walker.nextNode()) {
      this.done.delete(t as Text);
      const el = textParent(t as Text);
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
    for (const el of this.onPictures.keys()) {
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
    for (const el of this.onPictures.keys()) {
      if (!el.isConnected) this.onPictures.delete(el);
      else again.push(el);
    }
    this.lookAgain(again);
  }

  /**
   * Text that no longer lies where it did on its picture: a see-through
   * header scrolling off the hero image, a layout that settled late.
   */
  recheckMoved(): void {
    if (!this.active || !this.onPictures.size) return;
    const moved: Element[] = [];
    for (const [el, was] of this.onPictures) {
      if (!el.isConnected) {
        this.onPictures.delete(el);
        continue;
      }
      const a = textBox(el);
      const b = was.pic.getBoundingClientRect();
      if (Math.abs(a.left - b.left - was.dx) > 8 || Math.abs(a.top - b.top - was.dy) > 8) moved.push(el);
    }
    this.lookAgain(moved);
  }

  private lookAgain(els: Element[]): void {
    for (const el of els) {
      this.checked.delete(el);
      // Slotted text, and text right in a shadow root, isn't among the element's children.
      const texts = textsOf(el);
      for (const t of texts) this.done.delete(t);
      this.scan(texts[0]?.parentNode ?? el);
    }
  }

  /**
   * A picture got its size or first frame only after the text on it was
   * looked at: look at that text again. Collected for a moment, since
   * pictures load in bunches.
   */
  pictureArrived(pic: Element): void {
    if (!this.active || !this.buttons) return;
    this.arrived.add(pic);
    if (this.arrived.size > 1) return;
    setTimeout(() => {
      const pics = [...this.arrived];
      this.arrived.clear();
      if (this.active) this.lookAgain(this.textOver(pics));
      // While the page loads, pictures keep coming: look less often.
    }, document.readyState === 'complete' ? 200 : 800);
  }
  private arrived = new Set<Element>();

  /** Once after loading: text over pictures whose arrival went unnoticed. */
  picturesArrived(pics: Iterable<Element>): void {
    if (this.active && this.buttons) this.lookAgain(this.textOver([...pics].slice(0, 150)).filter((el) => !this.onPictures.has(el)));
  }

  /** Text already checked whose center lies on one of these pictures. */
  private textOver(pics: Element[]): Element[] {
    const out = new Set<Element>();
    this.imageRects = null;
    let bars: Element[] | null = null;
    // Neighbouring pictures share their boxes: measure each text once.
    const centers = new Map<Element, { x: number; y: number }>();
    const hasText = new Map<Element, boolean>();
    for (const pic of pics) {
      const r = pic.getBoundingClientRect();
      if (r.width * r.height < 4000 || r.bottom < -innerHeight || r.top > innerHeight * 3) continue;
      const large = r.width * r.height >= innerWidth * innerHeight * 0.25;
      // Text laid over a picture is its sibling a few levels up, not its child:
      // look in the nearest box around it that holds text, and one further up.
      const boxes: Element[] = [];
      // Boxes hardly larger than the picture (a card and its background) don't count.
      for (let i = 0, further = 0, box = pic.parentElement; box && box !== document.body && i < 20 && further < 2; i++, box = box.parentElement) {
        let texty = hasText.get(box);
        if (texty === undefined) hasText.set(box, (texty = !!box.textContent?.trim()));
        if (!texty) continue;
        const b = box.getBoundingClientRect();
        if (b.width * b.height > r.width * r.height * 1.3) further++;
        boxes[0] = box; // holds the ones before it
      }
      // A see-through page header lies over the hero without being near it in the document.
      if (large) boxes.push(...(bars ??= [...document.querySelectorAll('header,nav,[role="banner"]')]));
      for (const box of boxes) {
        const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
        for (let t = walker.nextNode(), n = 0; t && n < (large ? 400 : 60); t = walker.nextNode()) {
          const el = t.parentElement;
          if (!el || out.has(el) || !t.nodeValue?.trim() || !this.checked.has(el)) continue;
          n++;
          let at = centers.get(el);
          if (!at) {
            const q = textBox(el);
            centers.set(el, (at = { x: q.left + q.width / 2, y: q.top + q.height / 2 }));
          }
          if (at.x >= r.left && at.x <= r.right && at.y >= r.top && at.y <= r.bottom) out.add(el);
        }
      }
    }
    return [...out];
  }

  /**
   * Turning a page dark plays its own color transitions (a header fading from
   * white to dark): marks made meanwhile were judged on colors in between.
   */
  private recheckAfterFades(): void {
    if (this.unsure.size && !this.unsureTimer)
      this.unsureTimer = setTimeout(() => {
        this.unsureTimer = undefined;
        const els = [...this.unsure];
        this.unsure.clear();
        for (const el of els) if (el.isConnected) this.rescan(el);
      }, 700);
    // Later on, nothing fades because of Dusk (and asking is not free).
    if (!this.active || this.fading || !this.marked.size || performance.now() - this.darkSince > FADES_MS) return this.marked.clear();
    const fades = document
      .getAnimations()
      .filter((a) => a instanceof CSSTransition && /color|background|^fill$/.test(a.transitionProperty) && a.playState === 'running');
    const els = [...this.marked];
    this.marked.clear();
    if (!fades.length) return;
    this.fading = true;
    const done = Promise.allSettled(fades.slice(0, 200).map((a) => a.finished));
    void Promise.race([done, new Promise((r) => setTimeout(r, 1500))]).then(() => {
      this.fading = false;
      if (!this.active) return;
      for (const el of els) {
        if (!el.isConnected) continue;
        if (el.hasAttribute(BUTTON_ATTR)) {
          // Its own fill is hidden under the mark: take it off to see it,
          // without playing the fade back.
          const { style } = el as HTMLElement;
          const mark = el.getAttribute(BUTTON_ATTR)!;
          const before = style.getPropertyValue('transition');
          const prio = style.getPropertyPriority('transition');
          style.setProperty('transition', 'none', 'important');
          el.removeAttribute(BUTTON_ATTR);
          const c = parseColor(getComputedStyle(el).backgroundColor);
          const still = !!c && (mark === 'lift' ? this.isDarkColored(c) : this.isDarkButton(c, this.getPalette()));
          if (still) el.setAttribute(BUTTON_ATTR, mark);
          else style.removeProperty(LIFT_VAR);
          void getComputedStyle(el).backgroundColor;
          if (before) style.setProperty('transition', before, prio);
          else style.removeProperty('transition');
          if (!still) this.rescan(el);
        } else this.lookAgain([el]);
      }
    });
  }
  private fading = false;
  private darkSince = 0;
  /** Buttons that fade their color and weren't marked: seen halfway, maybe. Looked at once more. */
  private unsure = new Set<Element>();
  private unsureSeen = new WeakSet<Element>();
  private unsureTimer: ReturnType<typeof setTimeout> | undefined;
  /** Elements marked in this scan. */
  private marked = new Set<Element>();

  /** Colors changed (theme, sliders): look at everything again. */
  reset(roots: Iterable<Document | ShadowRoot>): void {
    this.darkSince = 0;
    this.surfaces = new WeakMap();
    this.done = new WeakSet();
    this.checked = new WeakSet();
    this.far = [];
    this.farSet = new WeakSet();
    this.writes = [];
    this.epoch++;
    this.onPictures.clear();
    this.overImages = [];
    for (const root of roots) {
      root.querySelectorAll(`[${INK_ATTR}],[${BUTTON_ATTR}]`).forEach(unmark);
      this.scan(root);
    }
  }

  clear(roots: Iterable<Document | ShadowRoot>): void {
    this.darkSince = 0;
    this.active = false;
    this.pending.clear();
    this.surfaces = new WeakMap();
    this.done = new WeakSet();
    this.checked = new WeakSet();
    this.far = [];
    this.farSet = new WeakSet();
    this.writes = [];
    this.epoch++;
    this.onPictures.clear();
    this.overImages = [];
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
      const el = textParent(t as Text);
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
        this.recheckMoved();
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
    if (cs.fill === cs.color) this.filled.add(svg);
    this.check(svg, parent);
  }

  /** Icons whose fill is their text color. */
  private filled = new WeakSet<Element>();

  private setInk(el: Element, ink: string): void {
    this.writes.push(() => {
      el.setAttribute(INK_ATTR, ink);
      if (this.filled.has(el)) el.setAttribute(FILL_ATTR, '');
    });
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
    if (!surface || surface.unknown) return;
    // On a picture (background image, or an <img> under the text) the page
    // chose its text color for that picture: restore light vs dark from the original.
    // A filled button or label on a photo brings its own surface: its text isn't on the photo.
    const pics = surface.el === from ? [] : this.picturesUnder(el, surface.el);
    if (surface.layer) pics.push({ el: surface.el, layer: surface.layer, opaque: false });
    if (pics.length) {
      // Under the site's own dark theme, text on pictures is the site's design.
      if (this.buttons) this.overImages.push({ el, pics, surface });
      return;
    }
    this.checkOn(el, surface, early);
  }

  /** Text on a surface of a known color. */
  private checkOn(el: Element, surface: Surface, early?: CSSStyleDeclaration): void {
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
    let whiteOnVivid = vividSurface && text.c < 0.05 && text.l > 0.85;
    if (whiteOnVivid && ratio < 4.5 && this.buttons) {
      // Unless it was dark, and only Dusk made it light (black on Hacker News' orange).
      const { color: orig } = readOriginalColor(cs.getPropertyValue(ORIGINAL_COLOR), this.getPalette().base);
      if (orig && orig.l < 0.5) whiteOnVivid = false;
    }
    const needed = whiteOnVivid ? 2.3 : vividSurface ? (large ? 4.5 : 7) : large ? 3.5 : 5.5;
    if (ratio >= needed) return;
    const k = inks(this.getPalette());
    const ink = contrast(k.light, surface.color) >= contrast(k.dark, surface.color) ? 'light' : 'dark';
    if (el.getAttribute(INK_ATTR) !== ink) {
      this.setInk(el, ink);
      this.marked.add(el);
    }
    if (__DEBUG__) {
      const why = `${Math.round(performance.now())} ${surface.el.tagName}.${surface.el.className} ${formatColor(surface.color)} fg=${cs.color} r=${ratio.toFixed(2)}`;
      this.writes.push(() => el.setAttribute('data-dusk-inkwhy', why));
    }
  }

  /** Pictures painted under this element's text, between it and its surface, topmost first. */
  private picturesUnder(el: Element, surfaceEl: Element): Picture[] {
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
    if (!this.imageRects.length) return [];
    const rect = textBox(el);
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const under = this.imageRects.filter(({ r }) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom);
    if (!under.length) return [];
    let cur = flatParent(el);
    // Up to and including the surface: a hero video often sits right inside the tile behind the text.
    for (let depth = 0; cur && depth < 40; depth++, cur = cur === surfaceEl ? null : flatParent(cur)) {
      const c = cur;
      const hits = under.filter(({ el: img }) => c.contains(img) && shows(img));
      // Later in the document usually means painted on top.
      if (hits.length) return hits.reverse().slice(0, 4).map(({ el, opaque }) => ({ el, opaque }));
      // A mostly opaque veil (frosted caption bars on teaser photos) hides
      // whatever picture lies further back: the text sits on the veil.
      if (this.isVeil(cur)) return [];
    }
    return [];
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

  /** Pictures whose lightness has to be known before text on them can be judged. */
  private unmeasured({ pics }: OnPicture): Promise<void>[] {
    const out: Promise<void>[] = [];
    for (const pic of pics) {
      const src = pic.layer?.url ?? (pic.el as HTMLImageElement).currentSrc;
      if (pic.opaque || !src || !this.cover || this.covers.has(src)) continue;
      out.push(
        this.cover(src, pic.el instanceof HTMLImageElement ? pic.el : undefined).then((c) => {
          this.covers.set(src, c);
        }),
      );
    }
    return out;
  }

  private async settlePictures(list: OnPicture[]): Promise<void> {
    const waiting: OnPicture[] = [];
    const now: OnPicture[] = [];
    const jobs: Promise<void>[] = [];
    for (const item of list) {
      const open = this.unmeasured(item);
      jobs.push(...open);
      (open.length ? waiting : now).push(item);
    }
    this.judgePictures(now);
    if (!waiting.length) return;
    // Don't let one slow picture hold up the rest of the page for long.
    await Promise.race([Promise.all(jobs), new Promise((r) => setTimeout(r, 1500))]);
    if (this.active) this.judgePictures(waiting);
  }

  /** The picture that decides how this text looks, at the text's own spot; null if they are all see-through there. */
  private pictureAt(item: OnPicture, rect: DOMRect): { pic: Picture; l: number | null; a: number } | null {
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    for (const pic of item.pics) {
      if (pic.opaque) return { pic, l: null, a: 1 };
      const cover = this.covers.get(pic.layer?.url ?? (pic.el as HTMLImageElement).currentSrc);
      const box = pic.el.getBoundingClientRect();
      if (!box.width || !box.height) continue;
      if (!cover) return { pic, l: null, a: 1 }; // couldn't be read: treat as a picture
      let u = (x - box.left) / box.width;
      let v = (y - box.top) / box.height;
      if (pic.layer) {
        const at = drawnRect(pic.layer, { w: box.width, h: box.height }, cover);
        if (at) {
          u = (x - box.left - at.x) / at.w;
          v = (y - box.top - at.y) / at.h;
          if (u < 0 || u > 1 || v < 0 || v > 1) continue; // drawn beside the text
        }
      }
      const { l, a } = coverAt(cover.grid, u, v);
      if (a < LOOKS_THROUGH) continue;
      const veil = pic.layer ? this.pseudoVeil(pic.el) : null;
      // Where exactly a fade begins isn't known: count it by its average.
      if (veil) return { pic, l: l * (1 - veil.a) + veil.l * veil.a, a: Math.min(a, COVERS - 0.01) };
      return { pic, l, a };
    }
    return null;
  }

  /** A pale backdrop picture under text becomes dark like the white page it was made for. */
  private darkenPaper(pic: Element, surface: Surface): boolean {
    if (!(pic instanceof HTMLImageElement) || pic.hasAttribute(IMAGE_ATTR) || surface.color.l > 0.5) return false;
    if (!isPaper(this.covers.get(pic.currentSrc)?.grid ?? '')) return false;
    this.writes.push(() => pic.setAttribute(IMAGE_ATTR, 'paper'));
    return true;
  }

  private pseudoVeils = new WeakMap<Element, Oklch | null>();
  /**
   * A fade drawn over a background picture with ::before or ::after (from
   * see-through to the page's white). Dusk turned it dark, so the picture no
   * longer looks as it did when the page chose its text color.
   */
  private pseudoVeil(el: Element): Oklch | null {
    let veil = this.pseudoVeils.get(el);
    if (veil !== undefined) return veil;
    veil = null;
    for (const part of ['::before', '::after']) {
      const cs = getComputedStyle(el, part);
      if (cs.content === 'none' || cs.position !== 'absolute' || !cs.backgroundImage.includes('gradient(')) continue;
      const g = gradientColor(cs.backgroundImage);
      if (g && g.color.a >= 0.2 && g.color.l < 0.45) veil = g.color;
    }
    this.pseudoVeils.set(el, veil);
    return veil;
  }

  private judgePictures(list: OnPicture[]): void {
    // Read everything first, then write: interleaving would force a style
    // recalculation per element.
    interface Text {
      el: Element;
      now: Oklch;
      orig: Oklch | null;
      /** False: only whether it was light or dark is certain. */
      exact: boolean;
      l: number | null;
      a: number;
      under: Oklch;
    }
    const texts: Text[] = [];
    const { base } = this.getPalette();
    for (const { el, pics, surface } of list) {
      if (!el.isConnected) continue;
      const rect = textBox(el);
      const first = pics[0].el.getBoundingClientRect();
      if (this.onPictures.size < 1000) {
        this.onPictures.set(el, { pic: pics[0].el, dx: rect.left - first.left, dy: rect.top - first.top });
        this.hookScroll();
      }
      const at = this.pictureAt({ el, pics, surface }, rect);
      // See-through at this spot, or artwork Dusk recolored to fit the dark page: the text is on the page.
      const recolored = !!at && !at.pic.layer && (/^(rc|invert|paper)/.test(at.pic.el.getAttribute(IMAGE_ATTR) ?? '') || this.darkenPaper(at.pic.el, surface));
      if (!at || recolored) {
        this.checkOn(el, surface);
        continue;
      }
      const cs = getComputedStyle(el);
      const now = parseColor(cs.color);
      if (!now) continue;
      const { color: orig, exact } = readOriginalColor(cs.getPropertyValue(ORIGINAL_COLOR), base);
      texts.push({ el, now, orig, exact, l: at.l, a: at.a, under: surface.color });
    }
    const k = inks(this.getPalette());
    for (const t of texts) {
      const { el, now, orig } = t;
      const mark = (ink: string, why: string) => {
        if (el.getAttribute(INK_ATTR) === ink) return;
        this.setInk(el, ink);
        if (__DEBUG__) this.writes.push(() => el.setAttribute('data-dusk-inkwhy', `${why} l=${t.l?.toFixed(2)} a=${t.a.toFixed(2)} o=${orig && formatColor(orig)} cur=${formatColor(now)}`));
      };
      if (now.a === 0 || (orig && orig.a < 0.3)) continue;
      // The picture over whatever shows through it.
      const behind: Oklch | null = t.l === null ? null : { l: t.l * t.a + t.under.l * (1 - t.a), c: 0, h: 0, a: 1 };
      const reads = (c: Oklch) => (behind ? contrast(over(c, behind), behind) : 0);
      if (orig && t.a >= COVERS) {
        // The page chose this text's color for exactly this picture: give it back.
        if (Math.abs(orig.l - now.l) < 0.12) continue;
        // (Unless it doesn't read there: then something else lies between them.)
        if (behind && reads(orig) < 2 && reads(now) > reads(orig) * 1.5) continue;
        if (t.exact) mark('orig', 'picture');
        else if (orig.c >= 0.08) {
          // A brand color set through a variable.
          this.writes.push(() => (el as HTMLElement).style?.setProperty(INK_VAR, formatColor(orig)));
          mark('own', 'picture');
        }
        else mark(orig.l >= 0.6 ? 'light' : 'dark', 'picture');
        continue;
      }
      if (!behind || reads(now) >= 4) continue;
      if (orig && t.exact && reads(orig) >= 4) mark('orig', 'mixed');
      else if (Math.max(reads(k.light), reads(k.dark)) > reads(now) * 1.2) mark(reads(k.light) >= reads(k.dark) ? 'light' : 'dark', 'mixed');
    }
    this.flush();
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
      // (Pale page textures are dropped, see checkBackdrop in index.ts.)
      return { el, color: { l: p.base, c: p.tint, h: p.hue, a: 1 }, plain: true };
    }
    if (el.tagName === 'IMG' || el.tagName === 'VIDEO' || el.tagName === 'CANVAS' || el.tagName === 'svg') return null;
    const cs = getComputedStyle(el);
    if (cs.backgroundImage !== 'none') {
      const painted = this.paintedOn(el, cs);
      if (painted) return painted;
    }
    const c = parseColor(cs.backgroundColor);
    if (!c || c.a < OPAQUE || parseFloat(cs.opacity) < OPAQUE) return undefined;
    const p = this.getPalette();
    let color = c;
    if (this.buttons && this.isButtonLike(el, cs)) {
      if (this.isDarkButton(c, p) && this.standsOut(el, c)) {
        this.writes.push(() => el.setAttribute(BUTTON_ATTR, ''));
        this.marked.add(el);
        color = inks(p).button;
      } else if (this.isDarkColored(c) && this.blendsIn(el, c)) {
        // A navy or bordeaux button: too close to the dark page. Lift it, keeping its hue.
        color = { l: LIFT_L, c: Math.max(c.c, 0.08), h: c.h, a: 1 };
        const lift = formatColor(color);
        this.writes.push(() => {
          (el as HTMLElement).style?.setProperty(LIFT_VAR, lift);
          el.setAttribute(BUTTON_ATTR, 'lift');
        });
      } else if (
        performance.now() - this.darkSince < FADES_MS &&
        !this.unsureSeen.has(el) &&
        parseFloat(cs.transitionDuration) > 0 &&
        /background|all/.test(cs.transitionProperty)
      ) {
        this.unsureSeen.add(el);
        this.unsure.add(el);
      }
    }
    // A bar Dusk darkened inside a site's own dark theme: its text was never mapped, check it.
    const plain = Math.abs(color.l - p.base) < 0.07 && color.c < 0.04 && !el.hasAttribute(PATCH_ATTR);
    return { el, color, plain };
  }

  /** What an element's background images amount to, if they fill it. */
  private paintedOn(el: Element, cs: CSSStyleDeclaration): Surface | undefined {
    if (cs.backgroundClip.includes('text')) return undefined; // gradient lettering
    const p = this.getPalette();
    const sizes = splitLayers(cs.backgroundSize);
    const nth = (list: string[], i: number) => list[i % list.length];
    for (const [i, image] of splitLayers(cs.backgroundImage).entries()) {
      const size = nth(sizes, i);
      if (image.includes('gradient(')) {
        const g = fillsBox(size) ? gradientColor(image) : null;
        if (!g || g.color.a < OPAQUE) continue;
        const color = { ...g.color, a: 1 };
        const plain = Math.abs(color.l - p.base) < 0.07 && color.c < 0.04;
        return { el, color, plain, unknown: g.spread > 0.35 };
      }
      const url = /^url\("?(.*?)"?\)$/.exec(image)?.[1];
      if (!url) continue;
      const layer: ImageLayer = {
        url: url.replace(/\\(.)/g, '$1'),
        size,
        pos: nth(splitLayers(cs.backgroundPosition), i),
        repeat: nth(splitLayers(cs.backgroundRepeat), i),
      };
      if (isSmallIcon(layer)) continue;
      // What shows through it: the element's own color, else what lies behind.
      const c = parseColor(cs.backgroundColor);
      const parent = flatParent(el);
      const under: Surface | null = c && c.a >= OPAQUE ? { el, color: c, plain: false } : parent ? this.surfaceOf(parent) : null;
      const color = under?.color ?? { l: p.base, c: p.tint, h: p.hue, a: 1 };
      return { el, color, plain: Math.abs(color.l - p.base) < 0.07 && color.c < 0.04, layer };
    }
    return undefined;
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
