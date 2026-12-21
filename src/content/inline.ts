import { parseColor } from '../color/parse.ts';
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
  ['svg [fill]', 'fill', 'fill', 'text'],
  ['svg [stroke]', 'stroke', 'stroke', 'text'],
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

export class InlineStyler {
  private saved = new WeakMap<Styled, Map<string, Saved>>();

  private getCtx: () => RewriteContext;

  constructor(getCtx: () => RewriteContext) {
    this.getCtx = getCtx;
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
      try {
        const box = (first as SVGGraphicsElement).getBBox();
        const vb = svg.viewBox.baseVal;
        const w = vb?.width || svg.width.baseVal.value;
        const h = vb?.height || svg.height.baseVal.value;
        if (w > 0 && h > 0 && box.width * box.height >= 0.7 * w * h) plate = c.c >= 0.1 ? first : true;
      } catch {
        /* not rendered */
      }
    }
    this.plates.set(svg, plate);
    return plate;
  }

  private set(el: Styled, saved: Map<string, Saved>, prop: string, value: string, orig: string, prio: string) {
    el.style.setProperty(prop, value, prio);
    saved.set(prop, { orig, prio, mine: el.style.getPropertyValue(prop) });
  }

  /** Keep the original text color readable (see ORIGINAL_COLOR). */
  private setOriginalColor(el: Styled, saved: Map<string, Saved>, orig: string, prio: string) {
    this.set(el, saved, ORIGINAL_COLOR, originalColorValue(orig), '', prio);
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
        if (prop === 'color' && style.getPropertyValue(ORIGINAL_COLOR) !== originalColorValue(value)) {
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
