import { parseColor } from '../color/parse.ts';
import { IMAGE_ATTR, type ImageFixer } from './images.ts';
import { isSmallIcon } from './backdrop.ts';
import { MASK_SHADE } from './mirror.ts';
import { write } from './write.ts';

/**
 * Icons drawn by CSS instead of <img>:
 *
 * - Mask icons (`mask-image: url(icon.svg)` painted with `background-color`)
 *   take their color from a rule we can't tie to the mask, so a dark icon
 *   color would be mapped like a dark surface and stay dark. Masked elements
 *   whose paint ends up dark get `background-color: currentColor`, the color
 *   of the text around them.
 * - Small background-image icons (sprites, legacy icon sets) are measured
 *   like images and inverted when they are dark artwork.
 *
 * The mirror reports which selectors draw icons; only matching elements are
 * looked at, during idle time.
 */

export const ICON_ATTR = 'data-dusk-icon';

export const ICON_CSS =
  `[${ICON_ATTR}~=self]{background-color:currentColor!important}` +
  `[${ICON_ATTR}~=before]::before{background-color:currentColor!important}` +
  `[${ICON_ATTR}~=after]::after{background-color:currentColor!important}` +
  `[${ICON_ATTR}~=shade]{background-color:var(${MASK_SHADE})!important}` +
  `[${ICON_ATTR}~=shade-before]::before{background-color:var(${MASK_SHADE})!important}` +
  `[${ICON_ATTR}~=shade-after]::after{background-color:var(${MASK_SHADE})!important}`;

type Part = 'self' | 'before' | 'after';

/** Element selectors per part, as forgiving :is() lists. */
type Groups = Partial<Record<Part, string>>;

interface RootState {
  key: string;
  mask: Groups;
  image: Groups;
}

/** Icons are small; anything larger is a picture or a banner. */
const MAX_ICON = 64;
const PSEUDO = /::?(before|after)\b/i;

/** Split a selector list at top-level commas. */
export function splitSelectors(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < list.length; i++) {
    const ch = list[i];
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth--;
    else if (ch === ',' && depth === 0) {
      out.push(list.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(list.slice(start).trim());
  return out.filter(Boolean);
}

/** Group selectors by the part they style; pseudo-elements are stripped so the host can be queried. */
export function groupSelectors(selectors: string[]): Groups {
  const parts: Record<Part, string[]> = { self: [], before: [], after: [] };
  for (const list of selectors) {
    for (const sel of splitSelectors(list)) {
      if (sel.includes('&')) continue;
      const m = PSEUDO.exec(sel);
      const part: Part = m ? (m[1].toLowerCase() as Part) : 'self';
      const host = m ? sel.replace(PSEUDO, '').replace(/::[\w-]+(\([^)]*\))?/g, '') || '*' : sel;
      if (!m && sel.includes('::')) continue;
      parts[part].push(host);
    }
  }
  const out: Groups = {};
  for (const part of ['self', 'before', 'after'] as Part[]) {
    // :is() is forgiving: one selector this browser can't parse doesn't break the rest.
    if (parts[part].length) out[part] = `:is(${[...new Set(parts[part])].join(',')})`;
  }
  return out;
}

export class IconFixer {
  active = false;
  private images: ImageFixer;
  private state = new WeakMap<Document | ShadowRoot, RootState>();
  private pending = new Set<ParentNode>();
  private scheduled = false;

  private pageL: () => number;

  /** @param pageL lightness of the dark page background (light surfaces end up at or above it) */
  constructor(images: ImageFixer, pageL: () => number) {
    this.images = images;
    this.pageL = pageL;
  }

  /** New icon selectors for a root (after its mirrors were rebuilt). Rescans if they changed. */
  update(root: Document | ShadowRoot, sel: { mask: string[]; image: string[] }): void {
    if (!this.active) return;
    const key = sel.mask.length + '|' + sel.image.length + '|' + sel.mask.join() + sel.image.join();
    const prev = this.state.get(root);
    if (prev?.key === key) return;
    this.state.set(root, { key, mask: groupSelectors(sel.mask), image: groupSelectors(sel.image) });
    this.scan(root);
  }

  /** Look at icons in a subtree, soon. */
  scan(node: ParentNode): void {
    if (!this.active) return;
    this.pending.add(node);
    if (this.scheduled) return;
    this.scheduled = true;
    const run = () => {
      this.scheduled = false;
      let batch = [...this.pending];
      this.pending.clear();
      // Many small additions (a page streaming in): one pass per document or
      // shadow root is far cheaper than a dozen selector queries per node.
      if (batch.length > 24) batch = [...new Set(batch.map((n) => (n as Node).getRootNode() as unknown as ParentNode))];
      for (const n of batch) this.process(n);
    };
    if ('requestIdleCallback' in window) requestIdleCallback(run, { timeout: 400 });
    else setTimeout(run, 50);
  }

  clear(roots: Iterable<Document | ShadowRoot>): void {
    this.active = false;
    this.pending.clear();
    this.state = new WeakMap();
    this.seen = new WeakMap();
    for (const root of roots) root.querySelectorAll(`[${ICON_ATTR}]`).forEach((el) => el.removeAttribute(ICON_ATTR));
  }

  private process(node: ParentNode): void {
    if (!this.active || !(node as Node).isConnected) return;
    const root = (node as Node).getRootNode() as Document | ShadowRoot;
    const state = this.state.get(root);
    if (!state) return;
    for (const [part, sel] of Object.entries(state.mask) as [Part, string][]) {
      for (const el of query(node, sel)) this.fixMask(el, part);
    }
    for (const [part, sel] of Object.entries(state.image) as [Part, string][]) {
      for (const el of query(node, sel)) this.fixImage(el, part);
    }
    for (const use of query(node, 'svg use')) {
      const href = use.getAttribute('href') ?? use.getAttribute('xlink:href');
      if (href && !href.startsWith('#')) this.images.sprite(new URL(href, use.baseURI).href);
    }
  }

  /** Elements (and pseudo-element parts) already looked at. */
  private seen = new WeakMap<Element, string>();
  private firstLook(el: Element, key: string): boolean {
    const had = this.seen.get(el) ?? '';
    if (had.includes(key)) return false;
    this.seen.set(el, had + key);
    return true;
  }

  private fixMask(el: Element, part: Part): void {
    if (!this.firstLook(el, `m${part}|`)) return;
    const cs = getComputedStyle(el, part === 'self' ? null : `::${part}`);
    const mask = cs.maskImage || cs.webkitMaskImage;
    if (!mask || mask === 'none') return;
    const c = parseColor(cs.backgroundColor);
    if (!c || c.a < 0.3) return;
    if (parseFloat(cs.width) >= 200 && parseFloat(cs.height) >= 120) {
      // Not an icon: a pale shape in the background of a section.
      const shade = parseColor(cs.getPropertyValue(MASK_SHADE).trim());
      if (shade && shade.l >= this.pageL() - 0.01 && c.l >= 0.6 && c.c < 0.08) addToken(el, ICON_ATTR, part === 'self' ? 'shade' : `shade-${part}`);
      return;
    }
    if (c.l >= 0.5 || c.c >= 0.08) return;
    addToken(el, ICON_ATTR, part);
  }

  private fixImage(el: Element, part: Part): void {
    if (!this.firstLook(el, `i${part}|`)) return;
    if (!this.images.active || el instanceof HTMLImageElement) return;
    // The filter would also hit text drawn on top of the icon.
    if (part === 'self' && el.textContent?.trim()) return;
    const cs = getComputedStyle(el, part === 'self' ? null : `::${part}`);
    if (part !== 'self' && /[^\s"']/.test(cs.content.replace(/^(normal|none)$/, ''))) return;
    const url = /url\(\s*["']?([^"')]+)["']?\s*\)/.exec(cs.backgroundImage)?.[1];
    if (!url || url.startsWith('data:image/svg')) return;
    const w = parseFloat(cs.width) || (el as HTMLElement).offsetWidth;
    const h = parseFloat(cs.height) || (el as HTMLElement).offsetHeight;
    // An icon may sit in a taller box (a list row), drawn once at its own size.
    const icon = isSmallIcon({ url, size: cs.backgroundSize, pos: '', repeat: cs.backgroundRepeat });
    if (!w || !h || ((w > MAX_ICON || h > MAX_ICON) && !icon)) return;
    this.images.analyse(new URL(url, document.baseURI).href).then((a) => {
      if (!this.active || !a) return;
      if (a.kind === 'invert' || (a.kind === 'recolor' && a.dark >= 0.6)) {
        addToken(el, IMAGE_ATTR, part === 'self' ? 'invert' : `invert-${part}`);
      }
    });
  }
}

function query(node: ParentNode, sel: string): Element[] {
  try {
    const found = Array.from(node.querySelectorAll(sel));
    if (node instanceof Element && node.matches(sel)) found.push(node);
    return found.length > 2000 ? found.slice(0, 2000) : found;
  } catch {
    return [];
  }
}

function addToken(el: Element, attr: string, token: string): void {
  write(() => {
    const value = el.getAttribute(attr);
    if (!value) el.setAttribute(attr, token);
    else if (!value.split(' ').includes(token)) el.setAttribute(attr, `${value} ${token}`);
  });
}
