import { formatColor } from '../color/convert.ts';
import { createContext, rewriteValue, type RewriteContext } from '../color/value.ts';
import { CSS_CHANGE_EVENT, SHADOW_EVENT, SHADOW_FLUSH_EVENT } from '../shared/events.ts';
import type { ActiveMode, Message, PageStatus, StatusReason } from '../shared/messages.ts';
import {
  buildPalette,
  DEFAULT_SETTINGS,
  hostKey,
  lightRatioThreshold,
  scheduleState,
  siteModeFor,
  THEMES,
  type Settings,
} from '../shared/settings.ts';
import { documentBright, sampleViewport, type Sample } from './detect.ts';
import { ContrastFixer, contrastCss } from './contrast.ts';
import { ICON_CSS, IconFixer } from './icons.ts';
import { imageCss, ImageFixer } from './images.ts';
import { INLINE_ATTRIBUTES, InlineStyler } from './inline.ts';
import { RootSwitch } from './root-switch.ts';
import { brightBars, brightDialogs } from './detect.ts';
import { PATCH_ATTR } from './contrast.ts';
import { parseColor } from '../color/parse.ts';
import { findDarkOption, findToggle, selectorFor } from './toggle.ts';
import { Scope, SheetRegistry, stats } from './sheets.ts';
import { MirrorStore, storageKey } from './persist.ts';

/**
 * Content script entry. Lifecycle:
 * 1. At document_start, read settings and the remembered decision for this
 *    site. If the site was dark-themed before, apply right away (no white flash).
 * 2. Once the DOM is ready, analyse the page with Dusk's styles disabled
 *    (all within one task, so nothing flickers) and decide:
 *    already dark → leave alone; bright with its own dark theme → switch that
 *    on; bright → synthesize a dark theme.
 * 3. Keep up with new styles, inline styles, web components and theme
 *    switches by the page.
 */

interface Decision {
  m: ActiveMode;
  p: number;
  r: StatusReason;
  /** Root class/attribute switch used for the site's own dark theme. */
  s?: string;
  /** Brand hue (Adaptive theme). */
  h?: number;
  /** The site's own dark mode toggle that worked (a selector), or '' if the one found didn't work. */
  t?: string;
  /** Native theme candidates that were tried and didn't make the page dark. */
  n?: string;
  /** When the decision was last confirmed by a full analysis (seconds since 1970). */
  v?: number;
  /** Pages of the site (hashed paths) the analysis confirmed this decision on. */
  c?: string[];
}

/** Pages remembered per site for trusting the decision on a revisit. */
const CONFIRMED_PAGES = 24;

/** A short hash of the current page's path. Different pages of a site can look different. */
function pageKey(): string {
  let h = 5381;
  const path = location.pathname;
  for (let i = 0; i < path.length; i++) h = ((h << 5) + h + path.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/** A remembered darkening is trusted this long before the next full analysis. */
const TRUST_SECONDS = 12 * 3600;

/** Minimum amount of dark-mode CSS before trying the page's own dark theme. */
const NATIVE_MIN_WEIGHT = 8;
/** Minimum number of selectors behind a class/attribute theme switch. */
const SWITCH_MIN_SELECTORS = 10;
/** With its own dark theme on, at most this share of the page may still be bright. */
const NATIVE_MAX_LIGHT = 0.3;
/** Sample points a native theme trial needs before its verdict counts. */
const NATIVE_MIN_POINTS = 6;
/** When Dusk last looked at the screen to confirm a native theme. */
let lastLook = -Infinity;
/** How often the page may undo our theme switch before we stop using it. */
const MAX_SWITCH_FIGHTS = 3;

const host = hostKey(location.href) ?? hostKey(location.ancestorOrigins?.[0]);
const isTop = window === window.top;
const cacheKey = host ? `d:${host}` : null;

let settings: Settings = DEFAULT_SETTINGS;
let mode: ActiveMode = 'off';
let reason: StatusReason = 'pending';
let lightRatio: number | null = null;
let anchor = 1;
let brand: number | null = null;
let ready = false;
let saved: Decision | undefined;
let nativeVerdict: { signature: string; theme: string | null | undefined } | null = null;
let switchFights = 0;
/** Native theme candidates that failed in this page's last trial (remembered per site). */
let nativeTried: string | undefined;
/** The site's own dark theme left large bright surfaces (header, footer, cards): use Dusk's instead. */
let nativePartial = false;
let partialChecked = false;
let unsettled = true;
let ctx: RewriteContext = createContext(buildPalette(settings, anchor, brand));

const getCtx = () => ctx;
const registry = new SheetRegistry(getCtx, () => {
  scheduleSync(null);
  cssArrived = true;
});
/** Stylesheets from other servers came in: they may hold the site's own dark theme. */
let cssArrived = false;
// Dark stylesheets from earlier visits (top frame: ads and widgets in frames would churn it).
const mirrorStore = isTop && host ? new MirrorStore(host) : null;
registry.store = mirrorStore;
/** Document-level base styles (color-scheme, page background). */
const base = new CSSStyleSheet();
/** Element-level fixes shared by the document and all shadow roots (links, SVG, icons, images). */
const art = new CSSStyleSheet();
const images = new ImageFixer(() => ctx.palette);
const icons = new IconFixer(images, () => ctx.palette.base);
const contrast = new ContrastFixer(() => ctx.palette);
contrast.cover = (src, img) => images.cover(src, img);
/** Dark backgrounds for parts a site's own dark theme forgot (see patchLeftovers). */
const patches = new CSSStyleSheet();
const docScope = new Scope(registry, document, [base, art, images.sheet, patches]);
const inline = new InlineStyler(getCtx, (text) => {
  if (registry.use(text)) scheduleSync(docScope);
});
const rootSwitch = new RootSwitch();

// --- Scopes (document + open shadow roots) ------------------------------------

const shadowScopes = new WeakMap<ShadowRoot, Scope>();
const shadowRefs = new Set<WeakRef<Scope>>();

function* scopes(): Generator<Scope> {
  yield docScope;
  for (const ref of shadowRefs) {
    const scope = ref.deref();
    if (scope) yield scope;
    else shadowRefs.delete(ref);
  }
}

function* roots(): Generator<Document | ShadowRoot> {
  for (const scope of scopes()) yield scope.root;
}

function scopeOf(node: Node): Scope {
  const root = node.getRootNode();
  return (root instanceof ShadowRoot && shadowScopes.get(root)) || docScope;
}

/** Widgets often use closed roots; those are only reachable through the extension API. */
function shadowOf(el: Element): ShadowRoot | null {
  return el.shadowRoot ?? (el instanceof HTMLElement ? (chrome.dom?.openOrClosedShadowRoot(el) ?? null) : null);
}

function registerShadow(root: ShadowRoot): void {
  if (shadowScopes.has(root)) return;
  const scope = new Scope(registry, root, [art, images.sheet, patches]);
  shadowScopes.set(root, scope);
  shadowRefs.add(new WeakRef(scope));
  observer.observe(root, OBSERVE);
  root.addEventListener('load', onAssetLoad, true); // load events stay inside their shadow root
  root.addEventListener('slotchange', (e) => {
    if (mode !== 'off' && e.target instanceof HTMLSlotElement) contrast.slotChanged(e.target);
  });
  if (mode !== 'off') {
    syncScope(scope);
    if (mode === 'transform') {
      inline.processTree(root);
      images.scan(root);
    }
    contrast.scan(root);
    contrast.rescan(root.host);
  }
  findShadows(root);
}

/** Rebuild a scope's mirrors and look for CSS icons its new rules draw. */
function syncScope(scope: Scope): void {
  // Styles that arrived late (a sheet loaded after the first check) can
  // change what marked text sits on.
  if (scope.sync() && mode === 'transform') contrast.revisit(scope.root);
  if (mode === 'transform') icons.update(scope.root, scope.iconSelectors());
}

/** Register open shadow roots in a subtree (hosts can be created before our hook sees them). */
function findShadows(root: ParentNode): void {
  if (root instanceof Element && root.shadowRoot) registerShadow(root.shadowRoot);
  for (const el of root.querySelectorAll('*')) if (el.shadowRoot) registerShadow(el.shadowRoot);
}

// --- Debug timing -------------------------------------------------------------

declare const __DEBUG__: boolean;
const perf = { sync: 0, syncs: 0, evaluate: 0, evaluates: 0, inline: 0, shadows: 0 };
function timed<T>(key: 'sync' | 'evaluate' | 'inline', fn: () => T): T {
  if (!__DEBUG__) return fn();
  const t = performance.now();
  try {
    return fn();
  } finally {
    perf[key] += performance.now() - t;
    if (key !== 'inline') perf[`${key}s` as 'syncs' | 'evaluates']++;
    perf.shadows = shadowRefs.size;
    const round = (_k: string, v: unknown) => (typeof v === 'number' ? Math.round(v * 10) / 10 : v);
    document.documentElement.dataset.duskPerf = JSON.stringify({ ...perf, ...stats }, round);
  }
}

// --- Scheduling ---------------------------------------------------------------

/** Scopes waiting for a sync; null in the set means "all of them". */
const pendingScopes = new Set<Scope | null>();
let syncQueued = false;

function scheduleSync(scope: Scope | null): void {
  if (mode === 'off') return;
  pendingScopes.add(scope);
  if (syncQueued) return;
  syncQueued = true;
  const run = () => {
    if (!syncQueued) return;
    syncQueued = false;
    const all = pendingScopes.has(null);
    const list = all ? [...scopes()] : ([...pendingScopes] as Scope[]);
    pendingScopes.clear();
    if (mode !== 'off') timed('sync', () => list.forEach(syncScope));
    if (cssArrived && !registry.fetching) {
      cssArrived = false;
      lookForNative();
    }
  };
  // rAF runs before the next paint; the timeout covers background tabs.
  requestAnimationFrame(run);
  setTimeout(run, 120);
}

let evaluateTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleEvaluate(delay: number): void {
  if (__DEBUG__) {
    const log = JSON.parse(document.documentElement.dataset.duskSched ?? '[]');
    log.push(`${Math.round(performance.now())} ${mode} ${(new Error().stack ?? '').split('\n').slice(2, 5).map((l) => l.trim().split(' ')[1]).join('<')}`);
    document.documentElement.dataset.duskSched = JSON.stringify(log);
  }
  // Something changed after loading (a theme switch, the system scheme):
  // look properly. Sites shuffle their theme attributes while loading; the
  // trusted check still verifies a native theme on screen then.
  if (document.readyState === 'complete') trustSaved = false;
  clearTimeout(evaluateTimer);
  evaluateTimer = setTimeout(evaluate, delay);
}

// --- Applying -----------------------------------------------------------------

function baseCss(): string {
  const p = ctx.palette;
  let css = ':root{color-scheme:dark!important}';
  if (mode === 'transform') {
    const bg = formatColor({ l: p.base, c: p.tint, h: p.hue, a: 1 });
    css += `:where(html){background-color:${bg};color:${rewriteValue('#000', 'text', ctx)}}`;
  }
  return css;
}

function artCss(): string {
  let css = '';
  if (mode === 'transform') {
    const text = rewriteValue('#000', 'text', ctx);
    css += `:where(a:link){color:${rewriteValue('#0000ee', 'text', ctx)}}`;
    css += `:where(a:visited){color:${rewriteValue('#551a8b', 'text', ctx)}}`;
    // SVG shapes without a fill are drawn black (e.g. icons from an external sprite via <use>).
    css += `:where(svg:not([fill])){fill:${text}}`;
    css += imageCss(ctx.palette) + ICON_CSS;
  }
  if (mode !== 'off') css += contrastCss(ctx.palette);
  if (settings.imageDim > 0) css += `:where(img,video){filter:brightness(${1 - settings.imageDim / 100})}`;
  return css;
}

function refreshBase(): void {
  base.replaceSync(baseCss());
  art.replaceSync(artCss());
}

function setSwitch(key: string | null): void {
  rootSwitch.apply(key);
  themeObserver.takeRecords();
}

function apply(next: ActiveMode, switchKey: string | null = null): void {
  const prev = mode;
  mode = next;
  registry.mode = next === 'off' ? null : next;
  setSwitch(next === 'native' ? switchKey : null);
  if (next === 'off') {
    for (const scope of scopes()) scope.detach();
    if (prev === 'transform') {
      inline.restoreAll(roots());
      images.clear(roots());
      icons.clear(roots());
    }
    contrast.clear(roots());
  } else {
    refreshBase();
    if (prev === 'off') findShadows(document);
    const entering = next === 'transform' && prev !== 'transform';
    if (entering) {
      images.active = settings.fixImages;
      icons.active = true;
    }
    for (const scope of scopes()) syncScope(scope);
    if (entering) {
      for (const root of roots()) {
        inline.processTree(root);
        images.scan(root);
      }
      registry.settle(); // copies of variables only inline styles use
    }
    if (next !== 'transform' && prev === 'transform') {
      inline.restoreAll(roots());
      images.clear(roots());
      icons.clear(roots());
    }
    // Readability pass in both modes; dark buttons are only turned light in
    // the synthesized theme (a site's own dark theme decides that itself).
    contrast.buttons = next === 'transform';
    if (!contrast.active) {
      contrast.active = true;
      for (const root of roots()) contrast.scan(root);
    } else if (next !== prev) contrast.reset(roots());
  }
  observer.takeRecords();
  updateObserving();
}

function refreshPalette(): void {
  ctx = createContext(buildPalette(settings, anchor, brand));
  registry.invalidate();
  if (mode === 'off') return;
  refreshBase();
  for (const scope of scopes()) syncScope(scope);
  if (mode === 'transform') {
    inline.refresh(roots());
    images.reset(roots());
  }
  contrast.reset(roots());
  observer.takeRecords();
}

// --- First visit -------------------------------------------------------------------
// Until the first analysis, the page background is painted in the theme's
// base color: the blank page while loading is dark instead of white. Taken
// off before the analysis looks at the page.

let firstVisit = false;
const provisional = new CSSStyleSheet();
registry.own(provisional);

function showProvisional(): void {
  const p = ctx.palette;
  provisional.replaceSync(`html{background-color:${formatColor({ l: p.base, c: p.tint, h: p.hue, a: 1 })}!important}`);
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, provisional];
}

function dropProvisional(): void {
  if (!document.adoptedStyleSheets.includes(provisional)) return;
  document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== provisional);
}

// --- Leftovers in a site's own dark theme -----------------------------------------
// Some dark themes forget a bar or two (MediaMarkt keeps a white strip
// under its header). Those get the page's own dark background.

function patchLeftovers(): void {
  clearPatches();
  if (mode !== 'native') return;
  const bars = [...new Set([...brightBars(), ...brightDialogs(shadowOf)])];
  if (__DEBUG__) document.documentElement.dataset.duskPatch = String(bars.length);
  if (!bars.length) return;
  let bg = '';
  for (const el of [document.body, document.documentElement]) {
    const c = el && parseColor(getComputedStyle(el).backgroundColor);
    if (c && c.a >= 0.9 && c.l < 0.4) {
      bg = getComputedStyle(el).backgroundColor;
      break;
    }
  }
  if (!bg) {
    // The site paints its dark background on inner containers: use Dusk's base color.
    const p = ctx.palette;
    bg = formatColor({ l: p.base, c: p.tint, h: p.hue, a: 1 });
  }
  patches.replaceSync(`[${PATCH_ATTR}]{background-color:${bg}!important}[${PATCH_ATTR}=flat]{background-image:none!important}`);
  for (const el of bars) {
    el.setAttribute(PATCH_ATTR, getComputedStyle(el).backgroundImage.includes('gradient(') ? 'flat' : '');
    contrast.rescan(el);
  }
}

/** Look for leftovers when the page is idle, once per entry into native mode and once after load. */
let patchQueued = false;
function schedulePatch(): void {
  if (patchQueued) return;
  patchQueued = true;
  idle(() => {
    patchQueued = false;
    patchLeftovers();
  });
}

function clearPatches(): void {
  for (const root of roots()) for (const el of root.querySelectorAll(`[${PATCH_ATTR}]`)) el.removeAttribute(PATCH_ATTR);
}

// --- Page backdrop ----------------------------------------------------------------
// Older sites put a pale texture image on <body> (paper, noise, light
// gradients). Darkened colors don't reach into a picture, so the page would
// stay white around the content. Pale backdrops are dropped in Dusk's theme.

const backdrop = new CSSStyleSheet();
registry.own(backdrop);
let backdropQueued = false;

function scheduleBackdrop(): void {
  if (backdropQueued || !isTop) return;
  backdropQueued = true;
  idle(() => {
    backdropQueued = false;
    void checkBackdrop();
  });
}

async function checkBackdrop(): Promise<void> {
  const rules: string[] = [];
  for (const el of [document.documentElement, document.body]) {
    const url = el && /url\("?([^")]+)"?\)/.exec(getComputedStyle(el).backgroundImage)?.[1];
    if (!url) continue;
    const a = await images.analyse(url);
    if (__DEBUG__) document.documentElement.dataset.duskBackdrop = `${url.slice(-40)} ${a?.kind} ${a?.light}`;
    if (a && (a.kind === 'light' || (a.light ?? 0) >= 0.8)) rules.push(`${el === document.body ? 'body' : 'html'}{background-image:none!important}`);
  }
  if (mode !== 'transform') return;
  backdrop.replaceSync(rules.join(''));
  if (rules.length && !document.adoptedStyleSheets.includes(backdrop))
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, backdrop];
}

function clearBackdrop(): void {
  if (backdrop.cssRules.length) backdrop.replaceSync('');
}

function setState(next: ActiveMode, why: StatusReason, measuredAnchor: number, switchKey: string | null = null): void {
  reason = why;
  if (__DEBUG__) document.documentElement.dataset.duskMode = `${next}/${why}`;
  if (next !== mode || (next === 'native' && switchKey !== rootSwitch.key)) apply(next, switchKey);
  if (next === 'native') schedulePatch();
  else clearPatches();
  if (next === 'transform') scheduleBackdrop();
  else clearBackdrop();
  // Only remember what the page analysis found, not temporary states like "paused".
  if (!isTop || !cacheKey || why === 'disabled' || why === 'site-off' || why === 'scheduled') return;
  const decision: Decision = { m: next, p: Math.round(measuredAnchor * 1000) / 1000, r: why };
  if (switchKey) decision.s = switchKey;
  if (brand !== null) decision.h = Math.round(brand);
  if (saved?.t !== undefined) decision.t = saved.t;
  const n = next === 'transform' ? (nativeTried ?? saved?.n) : undefined;
  if (n) decision.n = n;
  // Refresh the timestamp only when it's getting old: no storage write on every visit.
  const nowS = Math.round(Date.now() / 1000);
  decision.v = saved?.v && nowS - saved.v < TRUST_SECONDS / 2 ? saved.v : nowS;
  const page = pageKey();
  const confirmed = saved && saved.m === next && saved.s === decision.s ? (saved.c ?? []) : [];
  decision.c = confirmed.includes(page) ? confirmed : [page, ...confirmed].slice(0, CONFIRMED_PAGES);
  if (
    !saved ||
    saved.c?.join() !== decision.c.join() ||
    saved.n !== decision.n ||
    saved.v !== decision.v ||
    saved.m !== decision.m ||
    saved.r !== decision.r ||
    saved.s !== decision.s ||
    saved.h !== decision.h ||
    Math.abs(saved.p - decision.p) > 0.01
  ) {
    saved = decision;
    chrome.storage.local.set({ [cacheKey]: decision }).catch(() => {});
  }
}

// --- See-through frames ---------------------------------------------------------
// Chromium paints an opaque canvas behind an iframe whose color scheme
// differs from the page around it. A transparent frame (consent dialogs,
// widgets) that Dusk leaves alone keeps the light scheme, so on a darkened
// page it would get a white backdrop: a gray haze over the page. Inside a
// frame, prefers-color-scheme reports the scheme of the <iframe> element,
// so the frame can tell that its surroundings are dark and match them.

const parentScheme = new CSSStyleSheet();
parentScheme.replaceSync(':root{color-scheme:dark}');
registry.own(parentScheme);

function matchParentScheme(seeThrough: boolean): void {
  if (isTop) return;
  const on =
    seeThrough &&
    systemDark.matches &&
    !getComputedStyle(document.documentElement).colorScheme.includes('dark');
  const has = document.adoptedStyleSheets.includes(parentScheme);
  if (on && !has) document.adoptedStyleSheets = [...document.adoptedStyleSheets, parentScheme];
  else if (!on && has && (!seeThrough || !systemDark.matches)) {
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== parentScheme);
  }
}

const hueDistance = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);

// --- Analysis -----------------------------------------------------------------

/**
 * End the CSS transitions a style switch of Dusk's just started. Otherwise a
 * page that animates background-color reports the old color right after the
 * switch, and switching back would play a visible fade. (A stylesheet with
 * `* { transition: none }` would do too, but putting it on and taking it off
 * recalculates the style of the whole page twice.)
 */
function skipTransitions(): void {
  // An inherited color starts the next element's transition once the first one ended.
  for (let round = 0; round < 4; round++) {
    let ended = 0;
    let n = 0;
    for (const root of roots()) {
      if (++n > 200) break;
      for (const a of root.getAnimations()) {
        if (!(a instanceof CSSTransition) || (typeof a.currentTime === 'number' && a.currentTime > 0)) continue;
        a.cancel();
        ended++;
      }
    }
    if (!ended) return;
  }
}

/** Look at the page as it is without Dusk, all within this task (no flicker). */
function sampleOriginal(): Sample {
  return withoutDusk((background) => sampleViewport(background));
}

const originalBackground = (el: Element) => inline.originalBackground(el);

/**
 * Run `fn` with all of Dusk's styles off, within this task. It gets a
 * function that tells the page's own background color of an element, where
 * that isn't the computed one.
 */
function withoutDusk<T>(fn: (background: (el: Element) => string | null) => T): T {
  // Nothing of Dusk's is on the page yet (first analysis of a first visit):
  // the page is already original. It may be fading its own theme in, though:
  // what counts is where that ends.
  if (isTop && mode === 'off') {
    const ends = fadeTargets();
    return fn((el) => ends.get(el) ?? originalBackground(el));
  }
  return withoutDuskStyles(() => {
    skipTransitions();
    return fn(originalBackground);
  });
}

/** Elements whose background color is in transition, with the color they end up in. */
function fadeTargets(): Map<Element, string> {
  const out = new Map<Element, string>();
  for (const a of document.getAnimations()) {
    if (!(a instanceof CSSTransition) || a.transitionProperty !== 'background-color' || !(a.effect instanceof KeyframeEffect)) continue;
    const end = a.effect.getKeyframes().at(-1)?.backgroundColor;
    if (a.effect.target && !a.effect.pseudoElement && typeof end === 'string') out.set(a.effect.target, end);
  }
  return out;
}

function withoutDuskStyles<T>(fn: () => T): T {
  const restoreSwitch = rootSwitch.suspend();
  base.disabled = true;
  patches.disabled = true;
  backdrop.disabled = true;
  for (const scope of scopes()) scope.setDisabled(true);
  try {
    return fn();
  } finally {
    base.disabled = false;
    patches.disabled = false;
    backdrop.disabled = false;
    for (const scope of scopes()) scope.setDisabled(false);
    restoreSwitch();
    themeObserver.takeRecords();
    skipTransitions();
  }
}

/**
 * Did the site's own dark theme really take over? Mostly dark, enough of the
 * page measured, and no bright page background left showing: half-finished
 * dark themes darken their cards but leave the page white and the links in
 * their light-mode colors. Dusk's own theme does better there.
 */
function looksNativeDark(s: Sample): boolean {
  if (s.lightRatio > NATIVE_MAX_LIGHT || s.points < NATIVE_MIN_POINTS) return false;
  return !(s.canvas !== null && s.canvas >= BRIGHT_CANVAS && s.canvasSeen >= 0.04);
}

/** Ways to switch on the site's own dark theme: null = its prefers-color-scheme rules, else a root switch. */
function nativeCandidates(weight: number): (string | null)[] {
  const candidates: (string | null)[] = weight >= NATIVE_MIN_WEIGHT ? [null] : [];
  if (switchFights <= MAX_SWITCH_FIGHTS) {
    const switches = Object.entries(docScope.classThemes())
      .filter(([, n]) => n >= SWITCH_MIN_SELECTORS)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 2)
      .map(([k]) => k);
    candidates.push(...switches);
  }
  return candidates;
}

/**
 * All stylesheets are in now: does the site have a dark theme that wasn't
 * known when Dusk's was put on? Then look again and prefer the site's.
 */
function lookForNative(): void {
  if (mode !== 'transform' || nativePartial || toggling || siteModeFor(settings, host) === 'off') return;
  const tried = nativeCandidates(docScope.nativeWeight()).map(String).join(',');
  if (!tried || tried === nativeTried || tried === saved?.n || looksForNative >= 2) return;
  looksForNative++;
  trustSaved = false;
  if (!lastSample) return scheduleEvaluate(0);
  if (lastSample.points < NATIVE_MIN_POINTS) return;
  // That the page is bright is known from the first look: only try the theme.
  const why = reason;
  const theme = tryNative(lastSample);
  if (theme !== undefined) setState('native', why === 'site-on' ? why : 'native', anchor, theme);
  else setState('transform', why, anchor);
}
let looksForNative = 0;
/** What the last full look at the page without Dusk found. */
let lastSample: Sample | null = null;

/**
 * Try the page's own dark theme: first its prefers-color-scheme rules, then
 * root class/attribute switches. Returns the switch key that worked (null =
 * media rules alone), or undefined if nothing made the page dark.
 */
function tryNative(sample: Sample): string | null | undefined {
  const weight = docScope.nativeWeight() + (sample.supportsDarkScheme ? NATIVE_MIN_WEIGHT : 0);
  const candidates = nativeCandidates(weight);
  if (!candidates.length) return undefined;
  // Switching modes just to test is not free, so remember the answer.
  const signature = `${weight}|${candidates.join(',')}`;
  const tried = candidates.map(String).join(',');
  // The site's theme was seen to leave bright parts behind on this page.
  if (nativePartial || (__DEBUG__ && location.search.includes('dusknative=0'))) {
    nativeTried = tried;
    return undefined;
  }
  if (mode !== 'native' && nativeVerdict?.signature === signature) return nativeVerdict.theme;
  // Hardly anything but pictures on screen: a trial couldn't show a difference.
  if (sample.points < NATIVE_MIN_POINTS) {
    nativeTried = tried;
    return undefined;
  }
  // Tried on an earlier visit with the same candidates and none made the page dark.
  if (mode !== 'native' && saved?.n === tried) return undefined;
  // Already in the site's dark theme: just confirm it still looks dark.
  if (mode === 'native' && candidates.includes(rootSwitch.key)) {
    const now = sampleViewport(undefined, { brand: false, coarse: true });
    if (looksNativeDark(now)) return rootSwitch.key;
  }

  // (When none of them works, Dusk's own theme goes on next: going back to
  // the state before would only cost another style recalculation.)
  let theme: string | null | undefined;
  for (const candidate of candidates) {
    apply('native', candidate);
    skipTransitions();
    const trial = sampleViewport(undefined, { brand: false, coarse: true });
    if (__DEBUG__) {
      const log = JSON.parse(document.documentElement.dataset.duskTrials ?? '[]');
      log.push({ candidate, light: trial.lightRatio, themes: docScope.classThemes(), weight });
      document.documentElement.dataset.duskTrials = JSON.stringify(log);
    }
    // Too few judged points (a page made of images) can't prove anything.
    if (looksNativeDark(trial)) {
      theme = candidate;
      break;
    }
  }
  nativeVerdict = { signature, theme };
  nativeTried = theme === undefined ? tried : undefined;
  return theme;
}

/** Canvas lightness from which the page background itself counts as bright. */
const BRIGHT_CANVAS = 0.82;

/**
 * Does the page need darkening? Mostly a question of how much of the
 * viewport is bright. When the page background itself is white, dark
 * headers, hero banners and promo tiles on top of it don't make it a dark
 * site, so less bright area is needed. (Dark apps that leave the body white
 * cover it completely with a dark container and still measure near zero.)
 */
function isBright(sample: Sample): boolean {
  const threshold = lightRatioThreshold(settings.sensitivity);
  const canvasBright = sample.canvas !== null && sample.canvas >= BRIGHT_CANVAS;
  if (sample.lightRatio >= (canvasBright ? threshold * 0.55 : threshold)) return true;
  return canvasBright && brightBelow();
}

/** A dark first screen on a white page (shop hero banners): judge the whole page instead. */
function brightBelow(): boolean {
  if (document.documentElement.scrollHeight < innerHeight * 1.5) return false;
  const { share, viewports } = withoutDusk((background) => documentBright(background));
  if (__DEBUG__) document.documentElement.dataset.duskBelow = String(Math.round(share * 100) / 100);
  // Mostly bright, or a dark hero and footer around more than a screenful of white.
  return share >= 0.65 || (share >= 0.35 && viewports >= 1.25);
}

/** Run when the page is idle (but within a second): work that doesn't have to block loading. */
function idle(fn: () => void): void {
  if ('requestIdleCallback' in window) requestIdleCallback(fn, { timeout: 1000 });
  else setTimeout(fn, 200);
}

function evaluate(): void {
  timed('evaluate', evaluateNow);
}

let scheduleTimer: ReturnType<typeof setTimeout> | undefined;
const systemDark = matchMedia('(prefers-color-scheme: dark)');

/** Is Dusk allowed to run right now (global switch + schedule)? Re-arms the schedule timer. */
function allowedNow(): StatusReason | null {
  if (!settings.enabled) return 'disabled';
  const sch = scheduleState(settings, new Date(), systemDark.matches);
  clearTimeout(scheduleTimer);
  if (sch.nextChangeMs !== null) scheduleTimer = setTimeout(() => scheduleEvaluate(0), sch.nextChangeMs + 500);
  return sch.active ? null : 'scheduled';
}

let evaluated = false;
/** The first analysis of a revisit may trust the remembered decision (see TRUST_SECONDS). */
let trustSaved = false;

/**
 * The site's own dark theme was put on while the page was mostly empty, and
 * now there is content: if that is plainly dark, the full analysis (which
 * takes Dusk's styles off and on again) can be saved. Dusk's own theme makes
 * every page dark, so what the page was before can't be told that way.
 */
function stillNative(): boolean {
  const now = sampleViewport(undefined, { brand: false, coarse: true });
  if (now.canvasShare > 0.7 || !looksNativeDark(now)) return false;
  unsettled = false;
  return true;
}

function evaluateNow(): void {
  if (!ready) return;
  evaluated = true;
  dropProvisional();
  releaseHold();
  const siteMode = siteModeFor(settings, host);
  const blocked = allowedNow();
  if (blocked) return setState('off', blocked, anchor);
  if (siteMode === 'off') return setState('off', 'site-off', anchor);
  if (!document.body) return;

  if (toggling) return; // a site toggle is being tried; it re-evaluates when done
  if (__DEBUG__) {
    const log = JSON.parse(document.documentElement.dataset.duskWhy ?? '[]');
    log.push(`${Math.round(performance.now())} trust=${trustSaved} ${(new Error().stack ?? '').split('\n').slice(2, 6).map((l) => l.trim().split(' ')[1]).join('<')}`);
    document.documentElement.dataset.duskWhy = JSON.stringify(log);
  }
  if (trustSaved) {
    // Revisit with a recent decision: skip the full analysis (it needs two
    // style recalculations of the whole page). Theme changes, SPA rendering
    // and the daily re-check still go through the full path.
    if (mode === 'transform') {
      unsettled = false;
      scheduleBackdrop();
      return;
    }
    if (mode === 'native') {
      // Looking now, mid-load, would force an extra style and layout pass:
      // one look once the page has loaded confirms the theme (and falls
      // back to the full analysis if it doesn't hold).
      unsettled = false;
      if (document.readyState === 'complete') confirmNative(0);
      return;
    }
    trustSaved = false;
  }
  if (unsettled && siteMode === 'auto' && mode === 'native' && stillNative()) return;
  const sample = sampleOriginal();
  if (__DEBUG__) {
    const log = JSON.parse(document.documentElement.dataset.duskSamples ?? '[]');
    log.push({ t: Math.round(performance.now()), ...sample, mode, ready: document.readyState });
    document.documentElement.dataset.duskSamples = JSON.stringify(log);
  }
  lastSample = sample;
  lightRatio = sample.lightRatio;
  // Mostly bare page background: the app may still be rendering, look again later.
  unsettled = sample.canvasShare > 0.7;
  if (siteMode === 'auto' && !isBright(sample)) {
    // Dark because Dusk switched on the site's own toggle (now or on an earlier visit)?
    setState('off', saved?.t ? 'native' : 'dark', sample.anchor);
    matchParentScheme(sample.canvas === null);
    return;
  }
  matchParentScheme(false);
  const brandMoved = (sample.brandHue === null) !== (brand === null) || hueDistance(sample.brandHue ?? 0, brand ?? 0) > 8;
  if (brandMoved) brand = sample.brandHue;
  if (Math.abs(sample.anchor - anchor) > 0.01 || (brandMoved && THEMES[settings.theme]?.adaptive)) {
    anchor = sample.anchor;
    refreshPalette();
  }
  docScope.sync();
  const theme = tryNative(sample);
  if (theme !== undefined) setState('native', siteMode === 'on' ? 'site-on' : 'native', sample.anchor, theme);
  else {
    setState('transform', siteMode === 'on' ? 'site-on' : 'bright', sample.anchor);
    if (siteMode === 'auto') void trySiteToggle();
  }
}

// --- The site's own dark mode toggle ----------------------------------------------
// Some sites build their dark theme in JavaScript only, so no stylesheet
// reveals it. If such a site has a dark mode button, click it once (Dusk's
// own theme stays on meanwhile, so nothing flashes), check that the page
// really turned dark, and click it back if not. Sites usually remember the
// choice themselves; Dusk remembers which control worked.

let toggling = false;
let toggleTried = false;

// Timers, not animation frames: those never fire in a background tab.
const nextFrames = () => new Promise<void>((r) => setTimeout(r, 400));

function rememberToggle(t: string): void {
  if (!cacheKey || !saved) return;
  saved = { ...saved, t };
  chrome.storage.local.set({ [cacheKey]: saved }).catch(() => {});
}

async function trySiteToggle(): Promise<void> {
  if (!isTop || toggling || toggleTried || !settings.siteToggles || !cacheKey) return;
  if (saved?.t === '') return; // a toggle was tried on an earlier visit and didn't make the page dark
  toggleTried = true;
  const known = saved?.t;
  const el = (known ? document.querySelector<HTMLElement>(known) : null) ?? findToggle();
  // Nothing found: look again next time (cheap), the toggle may only exist on some pages.
  if (!el) return;
  toggling = true;
  const isDark = () => sampleOriginal().lightRatio <= NATIVE_MAX_LIGHT;
  let worked = false;
  try {
    el.click();
    await nextFrames();
    worked = isDark();
    if (!worked) {
      // A theme menu opened: pick its dark option.
      const option = findDarkOption(el);
      if (option) {
        option.click();
        await nextFrames();
        worked = isDark();
      } else {
        el.click(); // not a dark mode switch after all: put it back
      }
    }
  } catch {
    /* the page threw in its click handler */
  } finally {
    toggling = false;
  }
  if (__DEBUG__) document.documentElement.dataset.duskToggle = `${selectorFor(el)} → ${worked}`;
  rememberToggle(worked ? selectorFor(el) : '');
  evaluate();
}

// --- Observing the page ---------------------------------------------------------

const OBSERVE: MutationObserverInit = {
  subtree: true,
  childList: true,
  attributes: true,
  attributeFilter: [...INLINE_ATTRIBUTES, 'media', 'disabled', 'rel'],
};

const isStyleNode = (n: Node): n is HTMLStyleElement | HTMLLinkElement =>
  n instanceof HTMLStyleElement || (n instanceof HTMLLinkElement && /\bstylesheet\b/i.test(n.rel));

const moStats = { calls: 0, records: 0, attrs: 0, added: 0, ms: 0 };
const observer = new MutationObserver((records) => {
  const t0 = __DEBUG__ ? performance.now() : 0;
  if (__DEBUG__) {
    moStats.calls++;
    moStats.records += records.length;
    for (const r of records) {
      if (r.type === 'attributes') moStats.attrs++;
      else moStats.added += r.addedNodes.length;
    }
    queueMicrotask(() => {
      moStats.ms += performance.now() - t0;
      document.documentElement.dataset.duskMo = JSON.stringify(moStats, (_k, v) => (typeof v === 'number' ? Math.round(v) : v));
    });
  }
  const changed = new Set<Scope>();
  let inserted = false;
  const active = mode !== 'off';
  const transform = mode === 'transform';
  // While a page streams in, the parser adds a parent and then its children:
  // all in one batch. Work on the topmost of them covers the rest.
  const added = new Set<Node>();
  if (records.length > 1) for (const r of records) for (const n of r.addedNodes) added.add(n);
  for (const r of records) {
    if (r.type === 'childList') {
      if (r.target instanceof HTMLStyleElement) changed.add(scopeOf(r.target));
      for (const n of r.addedNodes) {
        if (!(n instanceof Element)) {
          // Text written into an element that was empty before (prices, counters).
          if (active && n instanceof Text && !added.has(r.target)) contrast.textAdded(n);
          continue;
        }
        if (n instanceof HTMLLinkElement && (transform || firstVisit)) registry.prefetch(n);
        if (n === document.body) {
          if (mode === 'native') rootSwitch.retarget();
          watchThemeSwitches();
        }
        if (isStyleNode(n)) changed.add(scopeOf(n));
        inserted = true;
        if (n.parentNode && added.has(n.parentNode)) continue;
        if (n.querySelector('style,link[rel~="stylesheet" i]')) changed.add(scopeOf(n));
        if (transform) {
          timed('inline', () => inline.processTree(n));
          images.scan(n);
          icons.scan(n);
        }
        if (active) contrast.scan(n);
      }
      for (const n of r.removedNodes) if (isStyleNode(n)) changed.add(scopeOf(r.target));
    } else if (r.attributeName === 'media' || r.attributeName === 'disabled' || r.attributeName === 'rel') {
      if (isStyleNode(r.target)) changed.add(scopeOf(r.target));
    } else if (transform) {
      inline.process(r.target as Element);
    }
  }
  // Drop the records our own inline rewrites just produced.
  // Shadow roots made by scripts are reported by the page hook, also those
  // attached before their host was inserted (now); declarative ones from
  // the parser are collected once it's done.
  if (inserted && active) document.dispatchEvent(new CustomEvent(SHADOW_FLUSH_EVENT));
  if (transform) observer.takeRecords();
  for (const scope of changed) scheduleSync(scope);
});

// While the parser streams a page in, every element is a mutation record
// (tens of thousands on a news front page). Only the synthesized theme needs
// to see each of them before it paints (inline styles, a first visit's
// stylesheet prefetch). Under a site's own dark theme, or with Dusk off, new
// stylesheets are noticed once per frame instead, and the rest is looked at
// in one pass when the document is complete.
const LEAN: MutationObserverInit = { subtree: true, attributes: true, attributeFilter: ['media', 'disabled', 'rel'] };
let lean = false;
let sheetCount = -1;
let linkCount = 0;
let bodySeen = false;

const headObserver = new MutationObserver((records) => {
  for (const r of records) for (const n of r.addedNodes) if (n instanceof HTMLLinkElement) registry.prefetch(n);
});

function updateObserving(): void {
  const wantLean = document.readyState === 'loading' && mode !== 'transform';
  if (wantLean === lean) return;
  lean = wantLean;
  observer.takeRecords();
  observer.observe(document, lean ? LEAN : OBSERVE);
  if (lean) {
    sheetCount = -1;
    requestAnimationFrame(pollSheets);
    return;
  }
  headObserver.disconnect();
  // Catch up on what the lean phase skipped.
  if (mode !== 'off') {
    scheduleSync(null);
    findShadows(document);
    contrast.scan(document);
  }
}

function pollSheets(): void {
  if (!lean) return;
  const n = document.styleSheets.length;
  if (n !== sheetCount) {
    sheetCount = n;
    if (mode !== 'off') scheduleSync(docScope);
  }
  if (firstVisit) {
    const links = document.getElementsByTagName('link').length;
    if (links !== linkCount) {
      linkCount = links;
      prefetchLinks();
    }
  }
  if (document.body && !bodySeen) {
    bodySeen = true;
    if (mode === 'native') rootSwitch.retarget();
    watchThemeSwitches();
  }
  if (document.readyState !== 'loading') updateObserving();
  else requestAnimationFrame(pollSheets);
}

updateObserving();

/** The page switching its own theme (class="dark", data-theme=…) triggers a fresh look. */
const THEME_WORD = /dark|light|night|theme|mode|scheme|color/i;

/**
 * Whether an attribute change on <html>/<body> could be a theme switch.
 * Pages toggle classes there all the time (scroll locks, menus open,
 * hydration flags); re-analysing for each would waste a style recalc.
 */
function maybeThemeChange(r: MutationRecord): boolean {
  const name = r.attributeName;
  if (!name || name === 'style' || name.startsWith('data-dusk-')) return false;
  if (name !== 'class') return THEME_WORD.test(name) || THEME_WORD.test((r.target as Element).getAttribute(name) ?? '');
  const before = new Set((r.oldValue ?? '').split(/\s+/));
  const after = new Set((r.target as Element).className.toString().split(/\s+/));
  for (const c of after) if (!before.has(c) && THEME_WORD.test(c)) return true;
  for (const c of before) if (!after.has(c) && THEME_WORD.test(c)) return true;
  return false;
}

const themeObserver = new MutationObserver((records) => {
  if (!records.some(maybeThemeChange)) return;
  if (mode === 'native' && rootSwitch.key && !rootSwitch.intact()) {
    // The page undid our switch (e.g. a framework re-rendering <html>). Put it
    // back before it paints, but stop after a few rounds instead of fighting.
    if (++switchFights <= MAX_SWITCH_FIGHTS) {
      setSwitch(rootSwitch.key);
      return;
    }
    nativeVerdict = null;
  } else if (mode === 'native' && (!rootSwitch.key || rootSwitch.intact())) {
    // Our switch still stands (sites shuffle their other theme attributes
    // around it): a quick look at the screen is enough.
    confirmNative(300);
    return;
  }
  scheduleEvaluate(300);
});

/**
 * Some sites ship a dark theme for only part of their components: the page
 * turns dark, but the header, the footer or whole sections keep white
 * backgrounds (the screen check can miss them when the first screen is
 * mostly pictures). Looked at once per page, over the whole document, once
 * it has loaded. Complete dark themes measure zero here.
 */
function leavesBrightParts(): boolean {
  if (partialChecked) return false;
  partialChecked = true;
  const t0 = __DEBUG__ ? performance.now() : 0;
  const { share, viewports } = documentBright(undefined, { skipFixed: true });
  if (__DEBUG__) document.documentElement.dataset.duskPartial = `${share.toFixed(3)} ${viewports.toFixed(2)}vp ${(performance.now() - t0).toFixed(1)}ms`;
  return share >= PARTIAL_SHARE && viewports >= PARTIAL_VIEWPORTS;
}
const PARTIAL_SHARE = 0.02;
const PARTIAL_VIEWPORTS = 0.25;

let confirmTimer: ReturnType<typeof setTimeout> | undefined;
/** The site's own theme should still be on: check the screen cheaply, analyse fully only if not. */
function confirmNative(delay: number): void {
  clearTimeout(confirmTimer);
  confirmTimer = setTimeout(
    () =>
      idle(() => {
        if (mode !== 'native') return;
        const now = sampleViewport(undefined, { brand: false, coarse: true });
        lastLook = performance.now();
        if (__DEBUG__) document.documentElement.dataset.duskConfirm = `${Math.round(performance.now())} light=${now.lightRatio.toFixed(2)} pts=${now.points} canvas=${now.canvas} seen=${now.canvasSeen.toFixed(2)}`;
        // Too little to see (a consent wall covers the page): no reason to doubt.
        if (now.points >= NATIVE_MIN_POINTS && !looksNativeDark(now)) scheduleEvaluate(0);
        else if (document.readyState === 'complete' && leavesBrightParts()) {
          nativePartial = true;
          scheduleEvaluate(0);
        } else schedulePatch();
      }),
    delay,
  );
}
const watchThemeSwitches = () => {
  for (const el of [document.documentElement, document.body]) {
    if (el) themeObserver.observe(el, { attributes: true, attributeOldValue: true });
  }
};

document.addEventListener(
  CSS_CHANGE_EVENT,
  (e) => {
    const t = e.composedPath()[0];
    if (t instanceof HTMLStyleElement || t instanceof HTMLLinkElement) {
      registry.markDirty(t.sheet);
      scheduleSync(scopeOf(t));
    } else if (t instanceof ShadowRoot) {
      scheduleSync(shadowScopes.get(t) ?? null);
    } else {
      // A constructed sheet changed; we can't tell which one or where it is adopted.
      registry.markDirty(null);
      scheduleSync(null);
    }
  },
  true,
);

document.addEventListener(
  SHADOW_EVENT,
  (e) => {
    const hostEl = e.composedPath()[0];
    const root = hostEl instanceof Element && shadowOf(hostEl);
    if (root) registerShadow(root);
  },
  true,
);

function onAssetLoad(e: Event): void {
  if (e.target instanceof HTMLLinkElement) scheduleSync(scopeOf(e.target));
  else if (e.target instanceof HTMLImageElement && mode === 'transform') {
    images.enqueue(e.target);
    contrast.pictureArrived(e.target);
  }
}
document.addEventListener('load', onAssetLoad, true);
document.addEventListener(
  'loadeddata',
  (e) => {
    if (e.target instanceof HTMLVideoElement && mode === 'transform') contrast.pictureArrived(e.target);
  },
  true,
);

systemDark.addEventListener('change', () => scheduleEvaluate(100));

setInterval(() => {
  if (mode === 'off' || document.hidden) return;
  for (const scope of scopes()) if (scope.needsSync()) scheduleSync(scope);
}, 2000);

chrome.runtime.onMessage.addListener((msg: Message, _sender, respond) => {
  if (msg.type === 'get-status' && isTop) {
    respond({ host, mode, reason, lightRatio, anchor } satisfies PageStatus);
  }
  return false;
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.settings || !ready) return;
  trustSaved = false;
  const prev = settings;
  settings = { ...DEFAULT_SETTINGS, ...(changes.settings.newValue as Partial<Settings>) };
  if (prev.theme !== settings.theme || prev.brightness !== settings.brightness || prev.contrast !== settings.contrast) {
    refreshPalette();
  } else if (prev.imageDim !== settings.imageDim && mode !== 'off') {
    refreshBase();
  }
  if (prev.fixImages !== settings.fixImages && mode === 'transform') {
    if (settings.fixImages) {
      images.active = true;
      for (const root of roots()) images.scan(root);
    } else images.clear(roots());
  }
  if (
    prev.enabled !== settings.enabled ||
    prev.sensitivity !== settings.sensitivity ||
    prev.schedule !== settings.schedule ||
    prev.scheduleFrom !== settings.scheduleFrom ||
    prev.scheduleTo !== settings.scheduleTo ||
    siteModeFor(prev, host) !== siteModeFor(settings, host)
  ) {
    evaluate();
  }
});

// --- Start ----------------------------------------------------------------------

// Reading the settings takes a few milliseconds, and fast pages paint
// their first frame in that time: on a site Dusk darkens, that frame would
// be white. Hold the page (dark canvas, content not yet shown) until the
// settings are in; never longer than HOLD_MAX_MS.
const HOLD_MAX_MS = 300;
const scriptStart = performance.now();
const hold = new CSSStyleSheet();
registry.own(hold);
if (isTop) {
  const p = buildPalette(DEFAULT_SETTINGS, 1, null);
  hold.replaceSync(
    `html{background-color:${formatColor({ l: p.base, c: p.tint, h: p.hue, a: 1 })}!important}body{opacity:0!important}`,
  );
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, hold];
  setTimeout(releaseHold, HOLD_MAX_MS);
}

/** From this many colors in its prefers-color-scheme rules, a dark theme is the site's own, not a widget's. */
const EAGER_NATIVE_WEIGHT = 30;
let eagerSheets = -1;
let eagerFetching = false;

/**
 * The stylesheets plainly bring a dark theme (prefers-color-scheme rules):
 * switch it on before the page is laid out for the first time, like the
 * browser would on a dark system. The analysis, which needs the page styled
 * twice, is replaced by one look once there is content (see stillNative).
 */
function eagerNative(): boolean {
  if (systemDark.matches || siteModeFor(settings, host) !== 'auto' || allowedNow()) return false;
  // Something new to read? (Sheets from other servers arrive on their own.)
  const n = document.styleSheets.length;
  if (n === eagerSheets && !eagerFetching) return false;
  eagerSheets = n;
  // Dark already, by its own switch? (Not utility classes like `dark:bg-black`.)
  const attrs = [document.documentElement, document.body].flatMap((el) => [...el.attributes]).filter((a) => !/dark/i.test(a.name));
  if (attrs.some((a) => a.value.split(/\s+/).some((v) => /^([\w-]*[-_])?(dark|night)([-_](mode|theme|scheme))?$/i.test(v)))) return false;
  docScope.sync(); // also starts fetching sheets it can't read
  eagerFetching = registry.fetching;
  if (docScope.nativeWeight() < EAGER_NATIVE_WEIGHT) return false;
  // A theme switch on the root decides instead, unless it says to follow the system.
  if (Object.values(docScope.classThemes()).some((c) => c >= SWITCH_MIN_SELECTORS) && !attrs.some((a) => /^(auto|system)$/i.test(a.value))) return false;
  evaluated = true;
  unsettled = true;
  dropProvisional();
  releaseHold();
  setState('native', 'native', anchor);
  return true;
}

let blankAt = 0;
/** Nothing but <html> and <body> to see yet. */
function isBlank(): boolean {
  // Finding out lays the page out: ask again only once clearly more has arrived.
  const n = document.body.getElementsByTagName('*').length;
  if (n < 5 || n < blankAt * 1.5) return true;
  blankAt = n;
  let seen = 0;
  for (const [fx, fy] of [[0.5, 0.05], [0.5, 0.3], [0.2, 0.5], [0.8, 0.5], [0.5, 0.8]]) {
    const el = document.elementFromPoint(innerWidth * fx, innerHeight * fy);
    if (el && el !== document.body && el !== document.documentElement) seen++;
  }
  return seen < 2; // a header alone doesn't tell either
}

/** Stylesheet links that arrived before the settings did. */
function prefetchLinks(): void {
  document.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet" i]').forEach((l) => registry.prefetch(l));
}

function releaseHold(): void {
  if (!document.adoptedStyleSheets.includes(hold)) return;
  document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== hold);
}

// Watch <html> from the start: some sites reset their theme attribute while
// loading, long before DOMContentLoaded.
watchThemeSwitches();

async function init(): Promise<void> {
  const keys = cacheKey ? ['settings', cacheKey] : ['settings'];
  if (mirrorStore) keys.push(storageKey(host!));
  let data: Record<string, unknown> = {};
  try {
    data = await chrome.storage.local.get(keys);
    // A few milliseconds, while the page is held back anyway: the first
    // mirrors can come from it.
    if (mirrorStore) await mirrorStore.load(data[storageKey(host!)]);
  } catch {
    /* extension context gone (reloaded): run with defaults */
  } finally {
    // Released below in the same task as the first apply(), so no frame shows the page in between.
    queueMicrotask(releaseHold);
    if (__DEBUG__) document.documentElement.dataset.duskInit = `${Math.round(scriptStart)}→${Math.round(performance.now())}`;
  }
  settings = { ...DEFAULT_SETTINGS, ...(data.settings as Partial<Settings> | undefined) };
  saved = cacheKey ? (data[cacheKey] as Decision | undefined) : undefined;
  if (saved?.p) anchor = saved.p;
  if (saved?.h !== undefined) brand = saved.h;
  ctx = createContext(buildPalette(settings, anchor, brand));
  ready = true;

  const siteMode = siteModeFor(settings, host);
  const blocked = allowedNow();
  if (blocked) reason = blocked;
  else if (siteMode === 'off') reason = 'site-off';
  else if (siteMode === 'on') {
    reason = 'site-on';
    apply(saved?.m === 'native' ? 'native' : 'transform', saved?.s ?? null);
  } else if (saved && saved.m !== 'off') {
    // Seen this site before and it needed darkening: apply before first paint.
    reason = saved.r;
    apply(saved.m, saved.s ?? null);
    if (saved.m === 'transform') prefetchLinks();
    trustSaved =
      siteMode === 'auto' && !!saved.v && Date.now() / 1000 - saved.v < TRUST_SECONDS && !!saved.c?.includes(pageKey());
  } else if (!saved && isTop) {
    // First visit: paint the empty page dark instead of white while it
    // loads, and decide at the very first frame instead of waiting for
    // DOMContentLoaded (most pages start painting long before that).
    firstVisit = true;
    updateObserving();
    // There are no frames while stylesheets block rendering, and that is when
    // those of other servers have to be requested, to be there for the first one.
    if (lean && document.head) headObserver.observe(document.head, { childList: true });
    showProvisional();
    // Deferred scripts run after readyState turns "interactive" but before
    // DOMContentLoaded, and the page already paints meanwhile.
    const early = () => {
      if (evaluated) return;
      if (document.body && eagerNative()) return;
      // An empty page (dark for now, see above) says nothing yet: wait for
      // the frame that brings content, and decide before it is painted.
      if (!document.body || (document.readyState === 'loading' && isBlank())) return requestAnimationFrame(early);
      evaluate();
    };
    requestAnimationFrame(early);
    prefetchLinks();
  }

  const onReady = () => {
    updateObserving();
    watchThemeSwitches();
    if (mode !== 'off') findShadows(document); // declarative shadow roots from the parser
    // Decided at the first frame on a page that already showed content:
    // nothing to confirm. A remembered decision is confirmed (cheaply) when
    // the page is idle; a page that was still blank is looked at again.
    if (!evaluated && !saved) evaluate();
    else if (!evaluated || unsettled)
      // Checked again when idle: the load event may have looked meanwhile.
      idle(() => {
        if (!evaluated || unsettled) evaluate();
      });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', onReady, { once: true });
  else onReady();
  // Single-page apps often render their real UI late. Re-check only while
  // the last analysis mostly saw bare page background.
  // The site's own dark theme can also be undone by its scripts without
  // touching anything Dusk watches (a framework re-rendering with its
  // stored light theme): a quick look at the screen catches that.
  const recheck = () => {
    if (mode === 'transform') {
      contrast.revisitPictures();
      if (!registry.fetching) lookForNative();
    }
    if (unsettled) evaluate();
    else if (mode === 'native') {
      // Looked a moment ago (a remembered theme confirmed while loading): only patch late bars.
      if (performance.now() - lastLook < 2000) schedulePatch();
      else confirmNative(0); // also patches bars that only appeared while loading
    }
  };
  const onLoad = () => {
    recheck();
    // Late layout (fonts, images, a header sliding in) moves text off or onto pictures.
    let settle: ReturnType<typeof setTimeout> | undefined;
    try {
      new PerformanceObserver(() => {
        clearTimeout(settle);
        settle = setTimeout(() => mode === 'transform' && contrast.recheckMoved(), 300);
      }).observe({ type: 'layout-shift', buffered: false });
    } catch {
      /* not supported */
    }
    setTimeout(() => mode === 'transform' && contrast.recheckMoved(), 1000);
    setTimeout(recheck, 4000);
    setTimeout(() => mode === 'transform' && idle(() => contrast.picturesArrived(document.images)), 4000);
    // Embedded forms and widgets fetch their content after loading.
    if (!isTop) for (const t of [1000, 2200, 8000]) setTimeout(() => unsettled && evaluate(), t);
    // Remember the dark stylesheets for the next visit, when the page is quiet.
    // Early, for readers who move on quickly, and again for what came late.
    // What scrolling and menus needed on top is kept when the tab is left.
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && mode !== 'off') void mirrorStore?.save().catch(() => {});
    });
    if (mirrorStore) for (const t of [1200, 6000]) setTimeout(() => idle(() => mode !== 'off' && void mirrorStore.save().catch(() => {})), t);
  };
  if (document.readyState !== 'complete') addEventListener('load', onLoad, { once: true });
  else onLoad();
}

init();
