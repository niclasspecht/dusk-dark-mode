import { classify, coverGrid, MAX_RECOLOR_PIXELS, recolorPixels, SIZE, type Measure } from '../color/pixels.ts';
import type { Palette } from '../color/transform.ts';

/**
 * Image analysis and recoloring in the service worker: fetching, decoding
 * and touching every pixel all happen here, on the extension's own thread,
 * so pages don't stutter while their logos are processed.
 */

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_BITMAPS = 24;

/** Recently decoded images: a recolor request usually follows its analysis. */
const bitmaps = new Map<string, Promise<ImageBitmap>>();

function bitmap(url: string): Promise<ImageBitmap> {
  let b = bitmaps.get(url);
  if (b) {
    bitmaps.delete(url);
    bitmaps.set(url, b);
    return b;
  }
  b = (async () => {
    const { protocol } = new URL(url);
    if (protocol !== 'https:' && protocol !== 'http:') throw new Error('unsupported protocol');
    const res = await fetch(url, { credentials: 'omit', cache: 'force-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const type = (res.headers.get('content-type') ?? '').split(';')[0].trim();
    if (!type.startsWith('image/')) throw new Error('not an image');
    const blob = await res.blob();
    if (blob.size > MAX_IMAGE_BYTES) throw new Error('too large');
    return createImageBitmap(blob);
  })();
  b.catch(() => bitmaps.delete(url));
  bitmaps.set(url, b);
  while (bitmaps.size > MAX_BITMAPS) {
    const oldest = bitmaps.keys().next().value!;
    bitmaps.get(oldest)?.then((bm) => bm.close(), () => {});
    bitmaps.delete(oldest);
  }
  return b;
}

export interface RemoteMeasure extends Measure {
  /** Where the picture is light and where it is see-through (see coverGrid). */
  grid: string;
  width: number;
  height: number;
}

// --- Caches ----------------------------------------------------------------------
// Results outlive the page: the next visit (or another page of the same
// site) gets them without downloading and decoding the image again.
// Keyed by the exact image URL; sites that update an image almost always
// publish it under a new URL, and entries expire after a week anyway.

const TTL = 7 * 24 * 3600 * 1000;
const ANALYSIS_KEY = 'imageAnalysis3';
const MAX_ANALYSES = 3000;
const RECOLOR_CACHE = 'dusk-recolor-v1';

type Stored = RemoteMeasure & { t: number };
let analyses: Promise<Map<string, Stored>> | null = null;
let saveTimer: ReturnType<typeof setTimeout> | undefined;

function analysisCache(): Promise<Map<string, Stored>> {
  analyses ??= chrome.storage.session
    .get(ANALYSIS_KEY)
    .then((d) => new Map(Object.entries((d[ANALYSIS_KEY] as Record<string, Stored> | undefined) ?? {})))
    .catch(() => new Map());
  return analyses;
}

function saveAnalyses(map: Map<string, Stored>): void {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const now = Date.now();
    const entries = [...map].filter(([, v]) => now - v.t < TTL).slice(-MAX_ANALYSES);
    chrome.storage.session.set({ [ANALYSIS_KEY]: Object.fromEntries(entries) }).catch(() => {});
  }, 2000);
}

export async function analyseImage(url: string): Promise<RemoteMeasure> {
  const cache = await analysisCache();
  const hit = cache.get(url);
  if (hit && Date.now() - hit.t < TTL) {
    const { t: _t, ...m } = hit;
    return m;
  }
  const m = await measure(url);
  cache.delete(url);
  cache.set(url, { ...m, t: Date.now() });
  saveAnalyses(cache);
  return m;
}

/** Cache key for a recolored image: the source URL and the palette it was made for. */
function recolorKey(url: string, palette: Palette, mapLight: boolean): string {
  const p = [palette.base, palette.text, palette.hue, palette.tint].map((n) => Math.round(n * 1000)).join('-');
  return `https://dusk.invalid/recolor?m=${mapLight ? 1 : 0}&p=${p}&u=${encodeURIComponent(url)}`;
}

export async function recolorImage(url: string, palette: Palette, mapLight: boolean): Promise<string> {
  const key = recolorKey(url, palette, mapLight);
  const store = await caches.open(RECOLOR_CACHE).catch(() => null);
  const hit = await store?.match(key);
  if (hit && Date.now() - Number(hit.headers.get('x-dusk-time') ?? 0) < TTL) return hit.text();
  const dataUrl = await render(url, palette, mapLight);
  store?.put(key, new Response(dataUrl, { headers: { 'x-dusk-time': String(Date.now()) } })).catch(() => {});
  return dataUrl;
}

async function measure(url: string): Promise<RemoteMeasure> {
  const bm = await bitmap(url);
  const scale = Math.min(SIZE / bm.width, SIZE / bm.height, 1);
  const w = Math.max(1, Math.round(bm.width * scale));
  const h = Math.max(1, Math.round(bm.height * scale));
  const ctx = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(bm, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);
  return { ...classify(data, w), grid: coverGrid(data, w), width: bm.width, height: bm.height };
}

async function render(url: string, palette: Palette, mapLight: boolean): Promise<string> {
  const bm = await bitmap(url);
  if (bm.width * bm.height > MAX_RECOLOR_PIXELS) throw new Error('too large');
  const canvas = new OffscreenCanvas(bm.width, bm.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(bm, 0, 0);
  const data = ctx.getImageData(0, 0, bm.width, bm.height);
  recolorPixels(data.data, palette, mapLight);
  ctx.putImageData(data, 0, 0);
  const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:image/png;base64,${btoa(binary)}`;
}

/** Keep the recolor cache small: the oldest entries go first. Runs once per worker start. */
const MAX_RECOLORED = 400;
setTimeout(async () => {
  try {
    const store = await caches.open(RECOLOR_CACHE);
    const keys = await store.keys();
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX_RECOLORED))) await store.delete(k);
  } catch {
    /* no Cache API */
  }
}, 10_000);
