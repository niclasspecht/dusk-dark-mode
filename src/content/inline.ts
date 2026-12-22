import { parseColor } from '../color/parse.ts';
import { shapeArea } from '../color/svg.ts';
import type { Role } from '../color/transform.ts';
import { mirrorCustomProperty, rewriteValue, type RewriteContext } from '../color/value.ts';
import { ORIGINAL_COLOR, originalColorValue } from './mirror.ts';
import { backgroundRole, PROP_ROLES } from './mirror.ts';

/**
 * Inline styles (style="background: #fff") and legacy color attributes
 * (bgcolor, <font color>, SVG fill) beat any stylesheet, so they are
 * rewritten on the element itself. The original values are remembered so
 * everything can be restored exactly when dark mode is switched off.
 */

interface Saved {
  orig: string;
  prio: string;
  mine: string;
}

type Styled = HTMLElement | SVGElement;

const ATTRS: [selector: string, attr: string, prop: string, role: Role][] = [
  ['[bgcolor]', 'bgcolor', 'background-color', 'bg'],
  ['font[color]', 'color', 'color', 'text'],
  ['body[text]', 'text', 'color', 'text'],
  ['svg[fill],svg [fill]', 'fill', 'fill', 'text'],
  ['svg[stroke],svg [stroke]', 'stroke', 'stroke', 'text'],
  ['[stop-color]', 'stop-color', 'stop-color', 'bg'],
];

export const INLINE_SELECTOR = ['[style]', ...ATTRS.map((a) => a[0])].join(',');
export const INLINE_ATTRIBUTES = ['style', ...new Set(ATTRS.map((a) => a[1]))];

const SHORTHANDS: [string, Role][] = [
  ['background', 'bg'],
  ['border', 'border'],
  ['border-color', 'border'],
  ['outline', 'border'],
];

/** Does a shape cover (nearly) the whole drawing? */
function fillsSvg(svg: SVGSVGElement, shape: Element): boolean {
  const vb = svg.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number);
  const w = vb?.[2] || parseFloat(svg.getAttribute('width') ?? '');
  const h = vb?.[3] || parseFloat(svg.getAttribute('height') ?? '');
  // Measured from its attributes: getBBox() would force a layout per icon while the page loads.
  const area = shapeArea(shape);
  return area === Infinity || area >= 0.7 * w * h;
}

export class InlineStyler {
  private saved = new WeakMap<Styled, Map<string, Saved>>();

  private getCtx: () => RewriteContext;
  /** Told about rewritten values that refer to variables: stylesheets only define the copies in use. */
  private onUse: (text: string) => void;

  constructor(getCtx: () => RewriteContext, onUse: (text: string) => void) {
    this.getCtx = getCtx;
    this.onUse = onUse;
  }

  processTree(root: Node): void {
    // One native selector match per element instead of looking at each attribute.
    if (root instanceof Element) {
      if (root.matches(INLINE_SELECTOR)) this.process(root);
      if (!root.firstElementChild) return;
    }
    if (root instanceof Element || root instanceof Document || root instanceof DocumentFragment) {
      root.querySelectorAll(INLINE_SELECTOR).forEach((el) => this.process(el));
    }
  }

  /** Per inline SVG: its background plate (true when it should stay untouched), or null. */
  private plates = new WeakMap<SVGSVGElement, Element | true | null>();

  private plateOf(svg: SVGSVGElement): Element | true | null {
    let plate = this.plates.get(svg);
    if (plate !== undefined) return plate;
    plate = null;
    // Shapes are painted in document order: a plate comes first.
    const first = svg.querySelector('[fill]:not([fill="none"])');
    const c = first instanceof SVGGraphicsElement ? parseColor(first.getAttribute('fill') ?? '') : null;
    if (first && c && c.a >= 0.9 && (c.l >= 0.6 || c.c >= 0.1)) {
      // A group, or the only shape there is, is the artwork itself (a navy wordmark).
      const alone = first.tagName === 'g' || svg.querySelectorAll('path,circle,rect,ellipse,polygon,use,text,image').length < 2;
      if (!alone && fillsSvg(svg, first)) plate = c.c >= 0.1 ? first : true;
    }
    this.plates.set(svg, plate);
    return plate;
  }

  /**
   * Two-tone art: a white face with black lines on it (Notion's cube), a white
   * glyph in a black circle. The dark ink turns light, so the white shapes
   * under or inside it must turn dark, or both would end up light. Looked at
   * when idle: it needs the whole icon and its geometry.
   */
  private twoTone = new Set<SVGSVGElement>();
  /** White shapes turned dark by fixTwoTone. */
  private inverted = new WeakSet<Element>();
  private queueTwoTone(svg: SVGSVGElement): void {
    this.twoTone.add(svg);
    if (this.twoTone.size > 1) return;
    requestIdleCallback(
      () => {
        const list = [...this.twoTone];
        this.twoTone.clear();
        for (const s of list) if (s.isConnected) this.fixTwoTone(s);
      },
      { timeout: 800 },
    );
  }

  private fixTwoTone(svg: SVGSVGElement): void {
    const shapes = svg.querySelectorAll<SVGGraphicsElement>('path,circle,rect,ellipse,polygon');
    if (shapes.length > 60) return;
    const light: SVGGraphicsElement[] = [];
    const dark: SVGGraphicsElement[] = [];
    for (const el of shapes) {
      if (el.closest('defs,mask,clipPath,symbol')) continue;
      const fill = el.closest('[fill]')?.getAttribute('fill') ?? '';
      if (fill === 'none' || fill.startsWith('url(')) continue;
      const c = fill === '' ? null : parseColor(fill);
      if (!c) dark.push(el); // currentColor or the default, black
      else if (c.a >= 0.9 && c.c < 0.04) {
        if (c.l >= 0.9) light.push(el);
        else if (c.l <= 0.4) dark.push(el);
      }
    }
    if (!light.length || !dark.length) return;
    // A white icon text next to dark shapes sits on some dark surface: only
    // shapes lying on each other belong to a two-tone drawing.
    const box = (el: SVGGraphicsElement) => el.getBBox();
    const inside = (a: DOMRect, b: DOMRect) => {
      const x = a.x + a.width / 2;
      const y = a.y + a.height / 2;
      return x >= b.x && x <= b.x + b.width && y >= b.y && y <= b.y + b.height;
    };
    try {
      const d = dark.map(box);
      const ctx = this.getCtx();
      for (const el of light) {
        const l = box(el);
        if (!d.some((b) => inside(b, l) || inside(l, b))) continue;
        const value = el.getAttribute('fill');
        if (!value) continue;
        const saved = this.saved.get(el) ?? new Map<string, Saved>();
        this.set(el, saved, 'fill', rewriteValue(value, 'bg', ctx), '', '');
        this.saved.set(el, saved);
        this.inverted.add(el);
      }
    } catch {
      /* not rendered */
    }
  }

  private set(el: Styled, saved: Map<string, Saved>, prop: string, value: string, orig: string, prio: string) {
    el.style.setProperty(prop, value, prio);
    if (value.includes('var(')) this.onUse(value);
    saved.set(prop, { orig, prio, mine: el.style.getPropertyValue(prop) });
  }

  /** Keep the original text color readable (see ORIGINAL_COLOR). */
  private setOriginalColor(el: Styled, saved: Map<string, Saved>, orig: string, prio: string) {
    this.set(el, saved, ORIGINAL_COLOR, originalColorValue(orig, this.getCtx()), '', prio);
  }

  process(el: Element): void {
    if (!(el instanceof HTMLElement || el instanceof SVGElement)) return;
    const ctx = this.getCtx();
    const style = el.style;
    let saved = this.saved.get(el);

    for (const [selector, attr, prop, role] of ATTRS) {
      const value = el.getAttribute(attr);
      if (value === null || !el.matches(selector)) continue;
      const current = style.getPropertyValue(prop);
      const prev = saved?.get(prop);
      const fromAttr = prev && prev.orig === '' && prev.mine === current;
      if (current && !fromAttr) continue; // an inline style wins over the attribute
      const v = value.trim();
      if (!v || v === 'none' || v.startsWith('url(') || /^currentcolor$/i.test(v)) continue;
      let r = role;
      const svg = attr === 'fill' || attr === 'stroke' ? (el as SVGElement).ownerSVGElement : null;
      if (svg) {
        // A logo drawn on its own plate (web.de's yellow square) is complete
        // as designed: the dark mark must stay dark on it. Only a glaring
        // plate is toned down like other vivid surfaces.
        const plate = this.plateOf(svg);
        if (plate) {
          if (plate === true || el !== plate || attr !== 'fill') continue;
          r = 'bg';
        }
      }
      if (svg && attr === 'fill') {
        const c = parseColor(v);
        if (c && c.l >= 0.9 && c.c < 0.04) {
          if (this.inverted.has(el)) r = 'bg';
          else this.queueTwoTone(svg);
        }
      }
      // A full-size rectangle in a theme color is the drawing's background (a button drawn as SVG).
      if (svg && attr === 'fill' && el.tagName === 'rect' && v.includes('var(') && fillsSvg(svg, el)) r = 'bg';
      const mapped = rewriteValue(v, r, ctx);
      if (mapped === v) continue;
      saved ??= new Map();
      this.set(el, saved, prop, mapped, '', '');
      if (prop === 'color') this.setOriginalColor(el, saved, v, '');
    }

    if (style.length) {
      const props = Array.from({ length: style.length }, (_, i) => style[i]);
      let pendingShorthand = false;
      for (const prop of props) {
        if (prop.startsWith('--dk-')) continue;
        const value = style.getPropertyValue(prop);
        const prio = style.getPropertyPriority(prop);
        const prev = saved?.get(prop);
        if (prev && prev.mine === value) continue;
        if (prop.startsWith('--')) {
          const decls = mirrorCustomProperty(prop, value, ctx);
          if (!decls) continue;
          saved ??= new Map();
          for (const [name, v] of decls) {
            if (name === prop) this.set(el, saved, prop, v, value, prio);
            else this.set(el, saved, name, v, '', prio);
          }
          continue;
        }
        let role = PROP_ROLES.get(prop);
        if (!role) continue;
        if (role === 'bg' && prop.startsWith('background')) role = backgroundRole(style);
        if (!value) {
          pendingShorthand = true;
          continue;
        }
        const mapped = rewriteValue(value, role, ctx);
        if (prop === 'color' && style.getPropertyValue(ORIGINAL_COLOR) !== originalColorValue(value, ctx)) {
          saved ??= new Map();
          this.setOriginalColor(el, saved, value, prio);
        }
        if (mapped === value) continue;
        saved ??= new Map();
        this.set(el, saved, prop, mapped, value, prio);
      }
      if (pendingShorthand) {
        for (const [prop, role] of SHORTHANDS) {
          const value = style.getPropertyValue(prop);
          const prev = saved?.get(prop);
          if (!value.includes('var(') || (prev && prev.mine === value)) continue;
          saved ??= new Map();
          this.set(el, saved, prop, rewriteValue(value, role, ctx), value, style.getPropertyPriority(prop));
        }
      }
    }
    if (saved?.size) this.saved.set(el, saved);
  }

  /** The page's own background color of an element we rewrote, or null if we didn't touch it. */
  originalBackground(el: Element): string | null {
    const s = this.saved.get(el as Styled)?.get('background-color');
    if (!s) return null;
    return s.orig || el.getAttribute('bgcolor');
  }

  /** Put every original inline value back. */
  restoreAll(roots: Iterable<Document | ShadowRoot> = [document]): void {
    for (const root of roots) this.restore(root);
  }

  private restore(root: Document | ShadowRoot): void {
    root.querySelectorAll(INLINE_SELECTOR).forEach((el) => {
      const saved = this.saved.get(el as Styled);
      if (!saved) return;
      const style = (el as Styled).style;
      for (const [prop, s] of saved) {
        if (style.getPropertyValue(prop) !== s.mine) continue;
        if (s.orig) style.setProperty(prop, s.orig, s.prio);
        else style.removeProperty(prop);
      }
      this.saved.delete(el as Styled);
    });
  }

  /** Re-apply with a new palette. */
  refresh(roots: Iterable<Document | ShadowRoot> = [document]): void {
    for (const root of roots) {
      this.restore(root);
      this.processTree(root);
    }
  }
}
