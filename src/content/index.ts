import { formatColor } from '../color/convert.ts';
import { createContext, rewriteValue, type RewriteContext } from '../color/value.ts';
import { CSS_CHANGE_EVENT } from '../shared/events.ts';
import type { ActiveMode, Message, PageStatus, StatusReason } from '../shared/messages.ts';
import {
  buildPalette,
  DEFAULT_SETTINGS,
  hostKey,
  lightRatioThreshold,
  siteModeFor,
  type Settings,
} from '../shared/settings.ts';
import { sampleViewport } from './detect.ts';
import { INLINE_ATTRIBUTES, InlineStyler } from './inline.ts';
import { SheetManager, stats } from './sheets.ts';

/**
 * Content script entry. Lifecycle:
 * 1. At document_start, read settings and the remembered decision for this
 *    site. If the site was dark-themed before, apply right away (no white flash).
 * 2. Once the DOM is ready, analyse the page with Dusk's styles disabled
 *    (all within one task, so nothing flickers) and decide:
 *    already dark → leave alone; bright with its own dark theme → switch that
 *    on; bright → synthesize a dark theme.
 * 3. Keep up with new styles, inline styles and theme switches by the page.
 */

interface Decision {
  m: ActiveMode;
  p: number;
  r: StatusReason;
}

/** Minimum amount of dark-mode CSS before trying the page's own dark theme. */
const NATIVE_MIN_WEIGHT = 8;
/** With its own dark theme on, at most this share of the page may still be bright. */
const NATIVE_MAX_LIGHT = 0.3;

const host = hostKey(location.href) ?? hostKey(location.ancestorOrigins?.[0]);
const isTop = window === window.top;
const cacheKey = host ? `d:${host}` : null;

let settings: Settings = DEFAULT_SETTINGS;
let mode: ActiveMode = 'off';
let reason: StatusReason = 'pending';
let lightRatio: number | null = null;
let anchor = 1;
let ready = false;
let saved: Decision | undefined;
let nativeVerdict: { weight: number; ok: boolean } | null = null;
let unsettled = true;
let ctx: RewriteContext = createContext(buildPalette(settings, anchor));

const getCtx = () => ctx;
const sheets = new SheetManager(getCtx, () => scheduleSync());
const inline = new InlineStyler(getCtx);

declare const __DEBUG__: boolean;
const perf = { sync: 0, syncs: 0, evaluate: 0, evaluates: 0, inline: 0 };
function timed<T>(key: 'sync' | 'evaluate' | 'inline', fn: () => T): T {
  if (!__DEBUG__) return fn();
  const t = performance.now();
  try {
    return fn();
  } finally {
    perf[key] += performance.now() - t;
    if (key !== 'inline') perf[`${key}s` as 'syncs' | 'evaluates']++;
    document.documentElement.dataset.duskPerf = JSON.stringify({ ...perf, ...stats }, (_k, v) => (typeof v === 'number' ? Math.round(v * 10) / 10 : v));
  }
}

// --- Scheduling -------------------------------------------------------------

let syncQueued = false;
function scheduleSync(): void {
  if (syncQueued || mode === 'off') return;
  syncQueued = true;
  const run = () => {
    if (!syncQueued) return;
    syncQueued = false;
    if (mode !== 'off') timed('sync', () => sheets.sync());
  };
  // rAF runs before the next paint; the timeout covers background tabs.
  requestAnimationFrame(run);
  setTimeout(run, 120);
}

let evaluateTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleEvaluate(delay: number): void {
  clearTimeout(evaluateTimer);
  evaluateTimer = setTimeout(evaluate, delay);
}

// --- Applying ---------------------------------------------------------------

function baseCss(): string {
  const p = ctx.palette;
  let css = ':root{color-scheme:dark!important}';
  if (mode === 'transform') {
    const bg = formatColor({ l: p.base, c: p.tint, h: p.hue, a: 1 });
    css += `:where(html){background-color:${bg};color:${rewriteValue('#000', 'text', ctx)}}`;
    css += `:where(a:link){color:${rewriteValue('#0000ee', 'text', ctx)}}`;
    css += `:where(a:visited){color:${rewriteValue('#551a8b', 'text', ctx)}}`;
  }
  if (settings.imageDim > 0) css += `:where(img,video){filter:brightness(${1 - settings.imageDim / 100})}`;
  return css;
}

function apply(next: ActiveMode): void {
  const prev = mode;
  mode = next;
  if (next === 'off') {
    sheets.detach();
    if (prev === 'transform') inline.restoreAll();
  } else {
    sheets.mode = next;
    sheets.base.replaceSync(baseCss());
    sheets.sync();
    if (next === 'transform' && prev !== 'transform') inline.processTree(document);
    if (next !== 'transform' && prev === 'transform') inline.restoreAll();
  }
  observer.takeRecords();
}

function refreshPalette(): void {
  ctx = createContext(buildPalette(settings, anchor));
  sheets.invalidate();
  if (mode === 'off') return;
  sheets.base.replaceSync(baseCss());
  sheets.sync();
  if (mode === 'transform') inline.refresh();
  observer.takeRecords();
}

function setState(next: ActiveMode, why: StatusReason, measuredAnchor: number): void {
  reason = why;
  if (next !== mode) apply(next);
  if (!isTop || !cacheKey) return;
  const decision: Decision = { m: next, p: Math.round(measuredAnchor * 1000) / 1000, r: why };
  if (!saved || saved.m !== decision.m || saved.r !== decision.r || Math.abs(saved.p - decision.p) > 0.01) {
    saved = decision;
    chrome.storage.local.set({ [cacheKey]: decision }).catch(() => {});
  }
}

// --- Analysis ---------------------------------------------------------------

function sampleOriginal() {
  sheets.setDisabled(true);
  try {
    return sampleViewport((el) => inline.originalBackground(el));
  } finally {
    sheets.setDisabled(false);
  }
}

/** Switch on the page's own dark theme and check that it really makes the page dark. */
function tryNative(supportsDarkScheme: boolean): boolean {
  const weight = sheets.nativeWeight() + (supportsDarkScheme ? NATIVE_MIN_WEIGHT : 0);
  if (weight < NATIVE_MIN_WEIGHT) return false;
  // Switching modes just to test is not free, so remember the answer.
  if (mode !== 'native' && nativeVerdict?.weight === weight) return nativeVerdict.ok;
  const prev = mode;
  if (prev !== 'native') apply('native');
  const ok = sampleViewport().lightRatio <= NATIVE_MAX_LIGHT;
  nativeVerdict = { weight, ok };
  if (!ok && prev !== 'native') apply(prev);
  return ok;
}

function evaluate(): void {
  timed('evaluate', evaluateNow);
}

function evaluateNow(): void {
  if (!ready) return;
  const siteMode = siteModeFor(settings, host);
  if (!settings.enabled) return setState('off', 'disabled', anchor);
  if (siteMode === 'off') return setState('off', 'site-off', anchor);
  if (!document.body) return;

  const sample = sampleOriginal();
  lightRatio = sample.lightRatio;
  // Mostly bare page background: the app may still be rendering, look again later.
  unsettled = sample.canvasShare > 0.7;
  if (siteMode === 'auto' && sample.lightRatio < lightRatioThreshold(settings.sensitivity)) {
    return setState('off', 'dark', sample.anchor);
  }
  if (Math.abs(sample.anchor - anchor) > 0.01) {
    anchor = sample.anchor;
    refreshPalette();
  }
  sheets.sync();
  const native = tryNative(sample.supportsDarkScheme);
  const next: ActiveMode = native ? 'native' : 'transform';
  setState(next, siteMode === 'on' ? 'site-on' : native ? 'native' : 'bright', sample.anchor);
}

// --- Observing the page -------------------------------------------------------

const isStyleNode = (n: Node): n is HTMLStyleElement | HTMLLinkElement =>
  n instanceof HTMLStyleElement || (n instanceof HTMLLinkElement && /\bstylesheet\b/i.test(n.rel));

const observer = new MutationObserver((records) => {
  let sheetsChanged = false;
  const transform = mode === 'transform';
  for (const r of records) {
    if (r.type === 'childList') {
      if (r.target instanceof HTMLStyleElement) sheetsChanged = true;
      for (const n of r.addedNodes) {
        if (!(n instanceof Element)) continue;
        if (isStyleNode(n) || n.querySelector('style,link[rel~="stylesheet" i]')) sheetsChanged = true;
        if (transform) timed('inline', () => inline.processTree(n));
      }
      for (const n of r.removedNodes) if (isStyleNode(n)) sheetsChanged = true;
    } else if (r.attributeName === 'media' || r.attributeName === 'disabled' || r.attributeName === 'rel') {
      if (isStyleNode(r.target)) sheetsChanged = true;
    } else if (transform) {
      inline.process(r.target as Element);
    }
  }
  // Drop the records our own inline rewrites just produced.
  if (transform) observer.takeRecords();
  if (sheetsChanged) scheduleSync();
});

observer.observe(document, {
  subtree: true,
  childList: true,
  attributes: true,
  attributeFilter: [...INLINE_ATTRIBUTES, 'media', 'disabled', 'rel'],
});

/** The page switching its own theme (class="dark", data-theme=…) triggers a fresh look. */
const themeObserver = new MutationObserver((records) => {
  if (records.some((r) => r.attributeName !== 'style' && r.attributeName !== 'data-dusk-perf')) scheduleEvaluate(300);
});
const watchThemeSwitches = () => {
  for (const el of [document.documentElement, document.body]) {
    if (el) themeObserver.observe(el, { attributes: true });
  }
};

document.addEventListener(
  CSS_CHANGE_EVENT,
  (e) => {
    const t = e.target;
    sheets.markDirty(t instanceof HTMLStyleElement || t instanceof HTMLLinkElement ? t.sheet : null);
    scheduleSync();
  },
  true,
);

document.addEventListener(
  'load',
  (e) => {
    if (e.target instanceof HTMLLinkElement) scheduleSync();
  },
  true,
);

matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => scheduleEvaluate(100));

setInterval(() => {
  if (mode !== 'off' && !document.hidden && sheets.needsSync()) scheduleSync();
}, 2000);

chrome.runtime.onMessage.addListener((msg: Message, _sender, respond) => {
  if (msg.type === 'get-status' && isTop) {
    respond({ host, mode, reason, lightRatio, anchor } satisfies PageStatus);
  }
  return false;
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.settings || !ready) return;
  const prev = settings;
  settings = { ...DEFAULT_SETTINGS, ...(changes.settings.newValue as Partial<Settings>) };
  if (prev.theme !== settings.theme || prev.brightness !== settings.brightness || prev.contrast !== settings.contrast) {
    refreshPalette();
  } else if (prev.imageDim !== settings.imageDim && mode !== 'off') {
    sheets.base.replaceSync(baseCss());
  }
  if (
    prev.enabled !== settings.enabled ||
    prev.sensitivity !== settings.sensitivity ||
    siteModeFor(prev, host) !== siteModeFor(settings, host)
  ) {
    evaluate();
  }
});

// --- Start --------------------------------------------------------------------

async function init(): Promise<void> {
  const keys = cacheKey ? ['settings', cacheKey] : ['settings'];
  const data = await chrome.storage.local.get(keys);
  settings = { ...DEFAULT_SETTINGS, ...(data.settings as Partial<Settings> | undefined) };
  saved = cacheKey ? (data[cacheKey] as Decision | undefined) : undefined;
  if (saved?.p) anchor = saved.p;
  ctx = createContext(buildPalette(settings, anchor));
  ready = true;

  const siteMode = siteModeFor(settings, host);
  if (!settings.enabled) reason = 'disabled';
  else if (siteMode === 'off') reason = 'site-off';
  else if (siteMode === 'on') {
    reason = 'site-on';
    apply(saved?.m === 'native' ? 'native' : 'transform');
  } else if (saved && saved.m !== 'off') {
    // Seen this site before and it needed darkening: apply before first paint.
    reason = saved.r;
    apply(saved.m);
  }

  const onReady = () => {
    watchThemeSwitches();
    evaluate();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', onReady, { once: true });
  else onReady();
  // Single-page apps often render their real UI late. Re-check only while
  // the last analysis mostly saw bare page background.
  const recheck = () => {
    if (unsettled) evaluate();
  };
  const onLoad = () => {
    recheck();
    setTimeout(recheck, 1500);
    setTimeout(recheck, 4000);
  };
  if (document.readyState !== 'complete') addEventListener('load', onLoad, { once: true });
  else onLoad();
}

init();
