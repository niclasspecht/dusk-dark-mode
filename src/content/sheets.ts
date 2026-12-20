import type { RewriteContext } from '../color/value.ts';
import type { FetchCssResponse, Message } from '../shared/messages.ts';
import { mirrorSheet, type DeclResult, type SheetMirror } from './mirror.ts';

/**
 * Tracks every stylesheet of the document and keeps one constructed
 * "mirror" sheet per source sheet in document.adoptedStyleSheets, after all
 * page styles and in the same order as the sources. Nothing is inserted
 * into the page's DOM.
 */

export type SheetMode = 'transform' | 'native';

interface Source {
  sheet: CSSStyleSheet;
  /** Wrapping at-rules (from <link media>, @import media/layer). */
  wrappers: string[];
  /** Sheets whose rules can't be read (cross-origin) are fetched and re-parsed. */
  crossOrigin: boolean;
}

interface Entry {
  mirror: CSSStyleSheet;
  data: SheetMirror | null;
  applied: string | null;
  ruleCount: number;
}

/** Debug counters (read by the debug build only). */
export const stats = { computes: 0, computeMs: 0 };

const EMPTY: SheetMirror = { transform: '', native: '', nativeWeight: 0, full: true };

export class SheetManager {
  private entries = new Map<CSSStyleSheet, Entry>();
  private dirty = new Set<CSSStyleSheet>();
  private allDirty = true;
  private cache = new WeakMap<CSSRule, DeclResult>();
  private ours = new Set<CSSStyleSheet>();
  private order: CSSStyleSheet[] = [];
  private fetched = new Map<string, CSSStyleSheet[] | 'pending' | 'failed'>();
  readonly base = new CSSStyleSheet();
  mode: SheetMode | null = null;

  private getCtx: () => RewriteContext;
  private onAsyncUpdate: () => void;

  constructor(getCtx: () => RewriteContext, onAsyncUpdate: () => void) {
    this.getCtx = getCtx;
    this.onAsyncUpdate = onAsyncUpdate;
    this.ours.add(this.base);
  }

  /** Forget all mirrored output, e.g. after the palette changed. */
  invalidate(): void {
    this.cache = new WeakMap();
    this.allDirty = true;
  }

  markDirty(sheet: CSSStyleSheet | null): void {
    if (sheet) this.dirty.add(sheet);
    else this.allDirty = true;
  }

  isOurs(sheet: CSSStyleSheet): boolean {
    return this.ours.has(sheet);
  }

  /** Total dark-theme weight the page ships across all sheets. */
  nativeWeight(): number {
    let w = 0;
    for (const e of this.entries.values()) w += e.data?.nativeWeight ?? 0;
    return w;
  }

  setDisabled(disabled: boolean): void {
    this.base.disabled = disabled;
    for (const e of this.entries.values()) e.mirror.disabled = disabled;
  }

  private collect(): Source[] {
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
          if (Array.isArray(parsed)) parsed.forEach((p) => out.push({ sheet: p, wrappers: w, crossOrigin: true }));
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
      out.push({ sheet, wrappers: w, crossOrigin: false });
    };
    for (const sheet of Array.from(document.styleSheets)) add(sheet, [], 0);
    for (const sheet of document.adoptedStyleSheets) add(sheet, [], 0);
    return out;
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
      sheet.replaceSync(res.text.replace(/@import[^;]*;/g, ''));
      result.push(sheet);
      return result;
    };
    load(href, 0).then(
      (sheets) => {
        this.fetched.set(href, sheets);
        this.allDirty = true;
        this.onAsyncUpdate();
      },
      () => this.fetched.set(href, 'failed'),
    );
  }

  private compute(src: Source, entry: Entry): void {
    let rules: CSSRuleList;
    try {
      rules = src.sheet.cssRules;
    } catch {
      entry.data = EMPTY;
      return;
    }
    entry.ruleCount = rules.length;
    const t = performance.now();
    // Until a synthesized theme is actually needed, only collect the page's own dark theme.
    entry.data = mirrorSheet(rules, this.getCtx(), this.cache, src.wrappers, this.mode !== 'transform');
    stats.computeMs += performance.now() - t;
    stats.computes++;
  }

  /** Bring every mirror up to date and make sure they are adopted in order. */
  sync(): void {
    const sources = this.collect();
    const seen = new Set<CSSStyleSheet>();
    const order: CSSStyleSheet[] = [];
    for (const src of sources) {
      seen.add(src.sheet);
      let entry = this.entries.get(src.sheet);
      if (!entry) {
        entry = {
          mirror: new CSSStyleSheet({ baseURL: src.sheet.href ?? document.baseURI }),
          data: null,
          applied: null,
          ruleCount: -1,
        };
        this.ours.add(entry.mirror);
        this.entries.set(src.sheet, entry);
      }
      let count = -1;
      try {
        count = src.sheet.cssRules.length;
      } catch {
        /* unreadable */
      }
      const stale = !entry.data || (this.mode === 'transform' && !entry.data.full);
      if (stale || this.allDirty || this.dirty.has(src.sheet) || count !== entry.ruleCount) {
        this.compute(src, entry);
      }
      if (this.mode) {
        const text = this.mode === 'native' ? entry.data!.native : entry.data!.transform;
        if (text !== entry.applied) {
          try {
            entry.mirror.replaceSync(text);
          } catch {
            entry.mirror.replaceSync('');
          }
          entry.applied = text;
        }
        if (text) order.push(entry.mirror);
      }
    }
    for (const [sheet, entry] of this.entries) {
      if (!seen.has(sheet)) {
        this.entries.delete(sheet);
        this.ours.delete(entry.mirror);
      }
    }
    this.dirty.clear();
    this.allDirty = false;
    this.adopt(this.mode ? [this.base, ...order] : []);
  }

  private adopt(ours: CSSStyleSheet[]): void {
    const current = document.adoptedStyleSheets;
    const page = current.filter((s) => !this.ours.has(s) && !this.order.includes(s));
    const next = [...page, ...ours];
    if (next.length === current.length && next.every((s, i) => s === current[i])) {
      this.order = ours;
      return;
    }
    document.adoptedStyleSheets = next;
    this.order = ours;
  }

  /** Cheap check for changes the page made without us noticing. */
  needsSync(): boolean {
    if (!this.mode) return false;
    const current = document.adoptedStyleSheets;
    const tail = current.slice(current.length - this.order.length);
    if (this.order.some((s, i) => s !== tail[i])) return true;
    for (const sheet of Array.from(document.styleSheets)) {
      let length: number;
      try {
        length = sheet.cssRules.length;
      } catch {
        continue; // cross-origin: tracked via fetch
      }
      const entry = this.entries.get(sheet);
      if (!entry) {
        if (!sheet.disabled) return true;
      } else if (length !== entry.ruleCount) return true;
    }
    return false;
  }

  detach(): void {
    this.mode = null;
    this.adopt([]);
  }
}
