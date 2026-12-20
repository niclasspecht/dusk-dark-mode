import { classify, MAX_RECOLOR_PIXELS, recolorPixels, SIZE, type Measure } from '../color/pixels.ts';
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
  width: number;
  height: number;
}

export async function analyseImage(url: string): Promise<RemoteMeasure> {
  const bm = await bitmap(url);
  const scale = Math.min(SIZE / bm.width, SIZE / bm.height, 1);
  const w = Math.max(1, Math.round(bm.width * scale));
  const h = Math.max(1, Math.round(bm.height * scale));
  const ctx = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(bm, 0, 0, w, h);
  return { ...classify(ctx.getImageData(0, 0, w, h).data), width: bm.width, height: bm.height };
}

export async function recolorImage(url: string, palette: Palette, mapLight: boolean): Promise<string> {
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
