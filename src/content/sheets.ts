import { COPIES, copyName, customCopy, parseCopy, references, type RewriteContext } from '../color/value.ts';
import type { FetchCssResponse, Message } from '../shared/messages.ts';
import { aliasesIn, mirrorSheet, renderTree, type DeclResult, type SheetMirror } from './mirror.ts';
import { hash, type MirrorStore } from './persist.ts';

/**
 * Keeps one constructed "mirror" sheet per page stylesheet and adopts the
 * mirrors after the page's own styles, in the same order as their sources.
 * Nothing is inserted into the page's DOM.
 *
 * A Scope is a styling boundary: the document or a shadow root of a web
 * component. Mirrors live in a shared SheetRegistry, so a stylesheet that
 * many components share (common with Lit) is processed once and its mirror
 * is adopted by all of them.
 */

export type SheetMode = 'transform' | 'native';
type StyleRoot = Document | ShadowRoot;

interface Source {
  sheet: CSSStyleSheet;
  /** Wrapping at-rules (from <link media>, @import media/layer). */
  wrappers: string[];
}

interface Entry {
  mirror: CSSStyleSheet;
  data: SheetMirror | null;
  applied: string | null;
  ruleCount: number;
  generation: number;
  loose: number;
  /** Used by several identical component stylesheets. */
  shared?: boolean;
  /** URL of the source sheet, when its relative url()s don't resolve against the document. */
  base: string | null;
  /** Where the mirror comes from, to read it again. */
  source: WeakRef<CSSStyleSheet>;
  wrappers: string[];
  /** Its key in the mirror store. */
  key: string | null;
  /** How much of the list of needed copies it has been checked against. */
  checked: number;
  ref: WeakRef<Entry> | null;
}

/** Debug counters (read by the debug build only). */
export const stats = { computes: 0, computeMs: 0, hits: 0 };

declare const __DEBUG__: boolean;

const EMPTY: SheetMirror = { tree: null, refs: [], omitted: new Map(), transform: '', native: '', nativeWeight: 0, full: true, classThemes: {}, maskIcons: [], imageIcons: [] };

/** A cheap fingerprint of one rule (cssText would serialize a whole @layer). */
function ruleShape(r: CSSRule): string {
  if (r instanceof CSSStyleRule) return `${r.selectorText.length}:${r.style.length}`;
  if ('cssRules' in r) return `g${(r as CSSGroupingRule).cssRules.length}`;
  return `${r.type}`;
}

export class SheetRegistry {
  private entries = new WeakMap<CSSStyleSheet, Entry>();
  private dirty = new WeakSet<CSSStyleSheet>();
  private generation = 0;
  /** Changes to constructed sheets nobody can attribute to one of them. */
  private loose = 0;
  private cache = new WeakMap<CSSRule, DeclResult>();
  private ours = new WeakSet<CSSStyleSheet>();
  private fetched = new Map<string, CSSStyleSheet[] | 'pending' | 'failed'>();
  /** Entries of component <style> elements, shared by identical text (see shareKey). */
  private shared = new Map<string, Entry>();
  private unshared = new WeakSet<CSSStyleSheet>();
  mode: SheetMode | null = null;
  /** Mirrors remembered from earlier visits (top frame only). */
  store: MirrorStore | null = null;
  /** Sheets changed through the CSSOM (CSS-in-JS): their text says nothing. */
  private mutated = new WeakSet<CSSStyleSheet>();
  private paletteKeyFor: { ctx: RewriteContext; key: string } | null = null;

  private paletteKey(): string {
    const ctx = this.getCtx();
    if (this.paletteKeyFor?.ctx !== ctx) {
      const p = ctx.palette;
      this.paletteKeyFor = { ctx, key: [p.base, p.text, p.hue, p.tint, p.anchor].map((v) => v.toFixed(4)).join(',') };
    }
    return this.paletteKeyFor.key;
  }

  /**
   * What a sheet's mirror depends on, or null if it can't be told cheaply.
   */
  private persistKey(src: Source, rules: CSSRuleList): string | null {
    const sheet = src.sheet;
    const n = rules.length;
    // Rule count says little: one @layer or @media rule can hold a whole framework.
    if (!n || this.mutated.has(sheet)) return null;
    const owner = sheet.ownerNode;
    let id: string | null;
    if (owner instanceof HTMLStyleElement) {
      const text = owner.textContent ?? '';
      // Rules added by scripts aren't in the text.
      if (text.length < n * 8 || text.length > 3_000_000) return null;
      id = `s${text.length}:${hash(text)}`;
    } else {
      id = this.base.get(sheet) ?? sheet.href;
    }
    if (!id) return null;
    // Same address, new file (a deploy): the size and the ends of the sheet tell.
    return `${id}|${n}|${ruleShape(rules[0])}.${ruleShape(rules[n - 1])}|${src.wrappers.join(';')}`;
  }

  private getCtx: () => RewriteContext;
  private onAsyncUpdate: () => void;

  constructor(getCtx: () => RewriteContext, onAsyncUpdate: () => void) {
    this.getCtx = getCtx;
    this.onAsyncUpdate = onAsyncUpdate;
  }

  /** Forget all mirrored output, e.g. after the palette changed. */
  invalidate(): void {
    this.cache = new WeakMap();
    this.generation++;
  }

  /**
   * Web components usually stamp the same <style> into every instance's
   * shadow root (hundreds on some shops). Those get one shared mirror.
   */
  private shareKey(src: Source): string | null {
    const owner = src.sheet.ownerNode;
    if (!(owner instanceof HTMLStyleElement) || this.unshared.has(src.sheet)) return null;
    if (!(owner.getRootNode() instanceof ShadowRoot)) return null;
    const text = owner.textContent ?? '';
    if (!text || text.length > 200_000) return null;
    return src.wrappers.join('|') + '\u0000' + text;
  }

  /** Where fetched copies of cross-origin sheets came from. */
  private base = new WeakMap<CSSStyleSheet, string>();

  private newEntry(src: Source): Entry {
    const entry: Entry = {
      mirror: new CSSStyleSheet(),
      base: this.base.get(src.sheet) ?? src.sheet.href ?? null,
      data: null,
      applied: null,
      ruleCount: -1,
      generation: -1,
      loose: this.loose,
      source: new WeakRef(src.sheet),
      wrappers: src.wrappers,
      key: null,
      checked: 0,
      ref: null,
    };
    this.ours.add(entry.mirror);
    return entry;
  }

  /** A sheet changed; null = some sheet changed, we don't know which. */
  markDirty(sheet: CSSStyleSheet | null): void {
    if (sheet) {
      this.dirty.add(sheet);
      this.mutated.add(sheet);
    }
    else this.loose++;
  }

  own(sheet: CSSStyleSheet): void {
    this.ours.add(sheet);
  }

  isOurs(sheet: CSSStyleSheet): boolean {
    return this.ours.has(sheet);
  }

  collect(root: StyleRoot): Source[] {
    const out: Source[] = [];
    const add = (sheet: CSSStyleSheet, wrappers: string[], depth: number) => {
      if (sheet.disabled || this.ours.has(sheet)) return;
      const media = sheet.media?.mediaText;
      const w = media && media !== 'all' ? [...wrappers, `@media ${media}`] : wrappers;
      let rules: CSSRuleList | null = null;
      try {
        rules = sheet.cssRules;
      } catch {
        // Cross-origin without CORS: rules are unreadable.
      }
      if (!rules) {
        if (sheet.href) {
          const parsed = this.fetched.get(sheet.href);
          if (Array.isArray(parsed)) parsed.forEach((p) => out.push({ sheet: p, wrappers: w }));
          else if (!parsed) this.fetch(sheet.href);
        }
        return;
      }
      if (depth < 4) {
        for (let i = 0; i < rules.length; i++) {
          const r = rules[i];
          if (!(r instanceof CSSImportRule)) break;
          if (!r.styleSheet) continue;
          const iw = [...w];
          if (r.layerName !== null && r.layerName !== undefined) iw.push(`@layer ${r.layerName}`);
          if (r.media.mediaText && r.media.mediaText !== 'all') iw.push(`@media ${r.media.mediaText}`);
          add(r.styleSheet, iw, depth + 1);
        }
      }
      out.push({ sheet, wrappers: w });
    };
    for (const sheet of Array.from(root.styleSheets)) add(sheet, [], 0);
    for (const sheet of root.adoptedStyleSheets) add(sheet, [], 0);
    return out;
  }

  /**
   * Start fetching a cross-origin stylesheet as soon as its <link> appears,
   * in parallel with the page's own download, so the dark mirror is ready
   * when the sheet applies instead of a moment later (a white flash).
   */
  prefetch(link: HTMLLinkElement): void {
    if (link.crossOrigin !== null || !/\bstylesheet\b/i.test(link.rel)) return; // CORS sheets are readable
    const href = link.href;
    if (!href || this.fetched.has(href)) return;
    try {
      if (new URL(href).origin === location.origin) return;
    } catch {
      return;
    }
    this.fetch(href);
  }

  private fetch(href: string): void {
    this.fetched.set(href, 'pending');
    const load = async (url: string, depth: number): Promise<CSSStyleSheet[]> => {
      const res = (await chrome.runtime.sendMessage({ type: 'fetch-css', url } satisfies Message)) as FetchCssResponse;
      if (!res?.ok || res.text === undefined) throw new Error('fetch failed');
      const result: CSSStyleSheet[] = [];
      if (depth < 3) {
        // Constructed sheets drop @import, so resolve imports by hand.
        const imports = res.text.matchAll(/@import\s+(?:url\(\s*)?(['"]?)([^'")\s;]+)\1\s*\)?[^;]*;/g);
        for (const m of imports) {
          try {
            result.push(...(await load(new URL(m[2], url).href, depth + 1)));
          } catch {
            /* skip broken imports */
          }
        }
      }
      const sheet = new CSSStyleSheet({ baseURL: url });
      this.base.set(sheet, url); // constructed sheets have no href
      sheet.replaceSync(colorOnlyBackgrounds(res.text.replace(/@import[^;]*;/g, '')));
      result.push(sheet);
      return result;
    };
    load(href, 0).then(
      (sheets) => {
        this.fetched.set(href, sheets);
        this.onAsyncUpdate();
      },
      () => {
        this.fetched.set(href, 'failed');
        this.onAsyncUpdate();
      },
    );
  }

  /** Stylesheets still on their way from other servers. */
  get fetching(): boolean {
    for (const v of this.fetched.values()) if (v === 'pending') return true;
    return false;
  }

  /** Counts mirror sheets rewritten (styles that arrived or changed). */
  rewrites = 0;

  /** Mirror entry for a source, recomputed only when the source changed. */
  entryFor(src: Source): Entry {
    let entry = this.entries.get(src.sheet);
    let rules: CSSRuleList | null = null;
    try {
      rules = src.sheet.cssRules;
    } catch {
      /* unreadable */
    }
    if (
      entry?.shared &&
      (this.dirty.has(src.sheet) || (entry.generation === this.generation && (rules?.length ?? -1) !== entry.ruleCount))
    ) {
      // This copy was changed through the CSSOM: it no longer matches its text.
      this.unshared.add(src.sheet);
      entry = undefined;
    }
    if (!entry) {
      const key = this.shareKey(src);
      entry = key ? this.shared.get(key) : undefined;
      if (!entry) {
        entry = this.newEntry(src);
        if (key) {
          entry.shared = true;
          if (this.shared.size > 2000) this.shared.clear();
          this.shared.set(key, entry);
        }
      }
      this.entries.set(src.sheet, entry);
    }
    const stale =
      !entry.data ||
      entry.generation !== this.generation ||
      (entry.loose !== this.loose && !src.sheet.ownerNode && !entry.base) ||
      this.dirty.has(src.sheet) ||
      (rules?.length ?? -1) !== entry.ruleCount ||
      (this.mode === 'transform' && !entry.data.full);
    if (stale) {
      this.dirty.delete(src.sheet);
      entry.generation = this.generation;
      if (entry.loose !== this.loose) this.mutated.add(src.sheet);
      entry.loose = this.loose;
      entry.ruleCount = rules?.length ?? -1;
      if (!rules) entry.data = EMPTY;
      else {
        const full = this.mode === 'transform';
        const key = this.store ? this.persistKey(src, rules) : null;
        const hit = key ? this.store!.get(key, this.paletteKey(), full) : null;
        if (hit) {
          entry.data = hit;
          if (__DEBUG__) stats.hits++;
        } else {
          const t = performance.now();
          // Until a synthesized theme is actually needed, only collect the page's own dark theme.
          entry.data = mirrorSheet(rules, this.getCtx(), this.cache, src.wrappers, !full);
          stats.computeMs += performance.now() - t;
          stats.computes++;
          if (__DEBUG__) {
            const owner = src.sheet.ownerNode;
            const why = key ? 'miss' : !rules.length ? 'empty' : this.mutated.has(src.sheet) ? 'mutated' : owner instanceof HTMLStyleElement ? 'style' : 'nohref';
            const ms = performance.now() - t;
            if (ms > 0.5) document.documentElement.dataset.duskMiss = (document.documentElement.dataset.duskMiss ?? '') + ` ${why}:${rules.length}:${ms.toFixed(1)}:${(src.sheet.href ?? owner?.nodeName ?? 'adopted').slice(-30)}`;
          }
        }
        entry.key = key;
        if (full) this.track(entry);
        else if (key && !hit) this.store!.put(key, entry.data, this.paletteKey());
      }
    }
    if (this.mode) this.touched.add(entry);
    return entry;
  }

  // --- Needed variable copies -------------------------------------------------

  /** Copies of custom properties something refers to, in the order they came up. */
  private live = new Set<string>();
  private liveList: string[] = [];
  /** Properties defined through other variables, with those definitions. */
  private aliases = new Map<string, Set<string>>();
  /** Entries whose mirrors left copies out. */
  private tracked = new Set<WeakRef<Entry>>();
  /** Entries to (re)write in the next settle(). */
  private unrendered = new Set<Entry>();
  private touched = new Set<Entry>();

  /** Something on the page refers to these variables (inline styles). True if that takes new copies. */
  use(text: string): boolean {
    const before = this.liveList.length;
    for (const r of references(text)) this.need(r);
    return this.liveList.length > before;
  }

  private need(name: string): void {
    if (this.live.has(name)) return;
    this.live.add(name);
    this.liveList.push(name);
    const [prop, copy] = parseCopy(name);
    const defs = this.aliases.get(prop);
    if (defs) for (const value of defs) for (const r of references(customCopy(prop, value, copy, this.getCtx()) ?? '')) this.need(r);
  }

  /** A sheet's mirror was made or found: note what it needs and defines. */
  private track(entry: Entry): void {
    const data = entry.data!;
    if (data.tree) {
      const ctx = this.getCtx();
      aliasesIn(data.tree, (name, value) => {
        let defs = this.aliases.get(name);
        if (!defs) this.aliases.set(name, (defs = new Set()));
        if (defs.has(value)) return;
        defs.add(value);
        for (const c of COPIES) if (this.live.has(copyName(name, c))) for (const r of references(customCopy(name, value, c, ctx) ?? '')) this.need(r);
      });
      this.unrendered.add(entry);
    }
    for (const r of data.refs) this.need(r);
    entry.checked = 0;
    entry.ref ??= new WeakRef(entry);
    this.tracked.add(entry.ref);
  }

  /** Is a copy this mirror left out needed by now? */
  private lacks(entry: Entry): boolean {
    const { omitted } = entry.data!;
    const from = entry.checked;
    const list = this.liveList;
    entry.checked = list.length;
    if (!omitted.size || from === list.length) return false;
    if (list.length - from > omitted.size) {
      for (const [name, bits] of omitted) {
        for (let i = 0; i < COPIES.length; i++) if (bits & (1 << i) && this.live.has(copyName(name, COPIES[i]))) return true;
      }
      return false;
    }
    for (let i = from; i < list.length; i++) {
      const [prop, copy] = parseCopy(list[i]);
      if ((omitted.get(prop) ?? 0) & (1 << COPIES.indexOf(copy))) return true;
    }
    return false;
  }

  /** Write the mirrors that are new or lack a copy that is needed by now, and apply them. */
  settle(): void {
    if (this.mode === 'transform') {
      const ctx = this.getCtx();
      for (;;) {
        for (const ref of this.tracked) {
          const e = ref.deref();
          if (!e) this.tracked.delete(ref);
          else if (e.data?.full && !this.unrendered.has(e) && this.lacks(e)) this.unrendered.add(e);
        }
        if (!this.unrendered.size) break;
        const list = [...this.unrendered];
        this.unrendered.clear();
        for (const e of list) {
          if (!e.data!.tree) {
            // Remembered from an earlier visit, where less was needed: read the sheet itself.
            const sheet = e.source.deref();
            try {
              if (sheet) e.data = mirrorSheet(sheet.cssRules, ctx, this.cache, e.wrappers);
            } catch {
              /* unreadable by now */
            }
            if (e.data!.tree) this.track(e);
            continue;
          }
          const { text, omitted } = renderTree(e.data!.tree, this.live, ctx);
          e.data!.transform = text;
          e.data!.omitted = omitted;
          e.checked = this.liveList.length;
          if (e.key) this.store?.put(e.key, e.data!, this.paletteKey());
          this.touched.add(e);
        }
      }
    }
    if (!this.mode) return;
    for (const e of this.touched) this.applyText(e);
    this.touched.clear();
  }

  private applyText(entry: Entry): void {
    let text = this.mode === 'native' ? entry.data!.native : entry.data!.transform;
    if (entry.base && text.includes('url(')) text = absoluteUrls(text, entry.base);
    if (text === entry.applied) return;
    try {
      entry.mirror.replaceSync(text);
    } catch {
      entry.mirror.replaceSync('');
    }
    entry.applied = text;
    this.rewrites++;
  }

  /** Cheap check whether a source changed since its mirror was computed. */
  changed(sheet: CSSStyleSheet): boolean {
    const entry = this.entries.get(sheet);
    if (!entry) return !sheet.disabled;
    try {
      return sheet.cssRules.length !== entry.ruleCount;
    } catch {
      return false; // cross-origin: tracked via fetch
    }
  }
}

export class Scope {
  readonly root: StyleRoot;
  private registry: SheetRegistry;
  /** Our own sheets that go before the mirrors (base styles, image fixes). */
  private bases: CSSStyleSheet[];
  /** Our sheets currently adopted into the root, in order. */
  private order: CSSStyleSheet[] = [];
  private data: SheetMirror[] = [];

  constructor(registry: SheetRegistry, root: StyleRoot, bases: CSSStyleSheet[] = []) {
    this.registry = registry;
    this.root = root;
    this.bases = bases;
    for (const b of bases) registry.own(b);
  }

  /** Bring every mirror up to date and make sure they are adopted in order. */
  /** Returns true when the applied styles changed. */
  sync(): boolean {
    const mode = this.registry.mode;
    const rewrites = this.registry.rewrites;
    const order: CSSStyleSheet[] = [];
    const data: SheetMirror[] = [];
    const sources = this.registry.collect(this.root);
    const entries = sources.map((src) => this.registry.entryFor(src));
    this.registry.settle();
    for (const entry of entries) {
      data.push(entry.data!);
      if (mode && (entry.applied || entry.data!.omitted.size)) order.push(entry.mirror);
    }
    this.data = data;
    // A component that has no styles yet may be about to add its own, and
    // some only do so while adoptedStyleSheets is empty. Stay out until then.
    const unstyled = this.root instanceof ShadowRoot && !sources.length;
    const adopted = this.adopt(mode && !unstyled ? [...this.bases, ...order] : []);
    return adopted || this.registry.rewrites !== rewrites;
  }

  private adopt(ours: CSSStyleSheet[]): boolean {
    const current = this.root.adoptedStyleSheets;
    // Keep everything we didn't put here ourselves (page sheets, temporary helpers).
    const page = current.filter((s) => !this.order.includes(s) && !ours.includes(s));
    const next = [...page, ...ours];
    this.order = ours;
    if (next.length === current.length && next.every((s, i) => s === current[i])) return false;
    this.root.adoptedStyleSheets = next;
    return true;
  }

  detach(): void {
    this.adopt([]);
  }

  setDisabled(disabled: boolean): void {
    for (const s of this.order) s.disabled = disabled;
  }

  /** What the page ships as its own dark theme, summed over this scope's sheets. */
  nativeWeight(): number {
    return this.data.reduce((w, d) => w + d.nativeWeight, 0);
  }

  /** Selector counts of class/attribute based dark themes (see mirror.ts). */
  classThemes(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const d of this.data) {
      for (const [k, n] of Object.entries(d.classThemes)) out[k] = (out[k] ?? 0) + n;
    }
    return out;
  }

  /** Selectors of icon rules (see mirror.ts), over this scope's sheets. */
  iconSelectors(): { mask: string[]; image: string[] } {
    const mask: string[] = [];
    const image: string[] = [];
    for (const d of this.data) {
      mask.push(...d.maskIcons);
      image.push(...d.imageIcons);
    }
    return { mask, image };
  }

  /** Cheap check for changes the page made without us noticing. */
  needsSync(): boolean {
    if (!this.registry.mode) return false;
    const current = this.root.adoptedStyleSheets;
    const tail = current.slice(current.length - this.order.length);
    if (this.order.some((s, i) => s !== tail[i])) return true;
    return Array.from(this.root.styleSheets).some((s) => !this.registry.isOurs(s) && this.registry.changed(s));
  }
}

/**
 * `background: var(--token, #fff); background-image: url(…)` leaves the
 * color unreadable through the CSSOM: a shorthand holding var() can only be
 * read back as a whole, and the later longhand breaks that up. When the
 * shorthand is nothing but a variable with a plain color fallback, it only
 * sets a color, so write it as `background-color` (same result) and the
 * color can be mapped like any other.
 */
export function colorOnlyBackgrounds(css: string): string {
  return css.replace(
    /([{;]\s*)background\s*:\s*(var\(\s*--[\w-]+\s*,\s*(?:#[0-9a-f]{3,8}|[a-z]+|rgba?\([^()]*\)|hsla?\([^()]*\))\s*\))\s*(!important\s*)?(?=[;}])/gi,
    (_, pre, value, imp) => `${pre}background-color:${value}${imp ? ' !important' : ''}`,
  );
}

/**
 * Chromium resolves url()s in constructed sheets against the document, not
 * the sheet's baseURL. Declarations copied from a sheet elsewhere (a CDN)
 * would point at the wrong server, so make relative ones absolute.
 */
export function absoluteUrls(css: string, base: string): string {
  return css.replace(/url\(\s*(["']?)([^"')]*)\1\s*\)/g, (whole, _q, ref: string) => {
    if (!ref || /^(data:|[a-z][\w+.-]*:|#|\/\/)/i.test(ref)) return whole;
    try {
      return `url("${new URL(ref, base).href}")`;
    } catch {
      return whole;
    }
  });
}
