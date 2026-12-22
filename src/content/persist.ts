import { references } from '../color/value.ts';
import type { SheetMirror } from './mirror.ts';

declare const __DEBUG__: boolean;
function debug(msg: string): void {
  if (__DEBUG__) document.documentElement.dataset.duskStore = (document.documentElement.dataset.duskStore ?? '') + ` ${Math.round(performance.now())}:${msg}`;
}

/**
 * Remembers the mirrored (dark) versions of a site's stylesheets between
 * visits, so opening a page again doesn't recompute them.
 *
 * Stored per site in chrome.storage.local as one gzip-compressed blob (CSS
 * shrinks about 8×). All sites together stay under BUDGET bytes: the least
 * recently used site goes first, and nothing is kept longer than MAX_AGE.
 * Every entry is keyed by what the mirror depends on (the stylesheet's
 * address or text, its shape, the palette, Dusk's version), so a changed
 * stylesheet or palette simply misses.
 */

const PREFIX = 'm:';
const INDEX = 'mIndex';
/** Total compressed size of all sites' blobs. */
const BUDGET = 4_000_000;
/** A single site may not take more than this (compressed). */
const SITE_MAX = 600_000;
const MAX_AGE = 7 * 24 * 3600;
/** Entries a site keeps (shared by all its pages). */
const SITE_ENTRIES = 80;

type Packed = [string, string, number, 0 | 1, Record<string, number>, string[], string[], refs: string, omitted: string];

interface Stored {
  /** Dusk version + palette the mirrors were made for. */
  k: string;
  /** Saved at (seconds). */
  t: number;
  e: Record<string, Packed>;
}

type Index = Record<string, [savedAt: number, bytes: number]>;

export function storageKey(host: string): string {
  return PREFIX + host;
}

/** djb2 over a string: fast, good enough to tell stylesheet texts apart (together with their length). */
export function hash(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/** Property names grouped by which of their copies are missing. */
function packOmitted(omitted: Map<string, number>): string {
  const groups = new Map<number, string[]>();
  for (const [name, bits] of omitted) {
    const g = groups.get(bits);
    if (g) g.push(name);
    else groups.set(bits, [name]);
  }
  return [...groups].map(([bits, names]) => `${bits} ${names.join(' ')}`).join('|');
}

function unpackOmitted(text: string): Map<string, number> {
  const out = new Map<string, number>();
  if (text)
    for (const group of text.split('|')) {
      const [bits, ...names] = group.split(' ');
      for (const n of names) out.set(n, Number(bits));
    }
  return out;
}

function pack(m: SheetMirror): Packed {
  return [m.transform, m.native, m.nativeWeight, m.full ? 1 : 0, m.classThemes, m.maskIcons, m.imageIcons, [...new Set(references(m.transform))].join(' '), packOmitted(m.omitted)];
}

function unpack(p: Packed): SheetMirror {
  return { tree: null, refs: p[7] ? p[7].split(' ') : [], omitted: unpackOmitted(p[8]), transform: p[0], native: p[1], nativeWeight: p[2], full: p[3] === 1, classThemes: p[4], maskIcons: p[5], imageIcons: p[6] };
}

async function gzip(text: string): Promise<string> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

async function gunzip(b64: string): Promise<string> {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).text();
}

export class MirrorStore {
  /** Mirrors from the last visits, once decompressed. */
  private loaded = new Map<string, SheetMirror>();
  private loadedKey = '';
  /** Mirrors computed during this visit (keys not found in the store). */
  private fresh = new Map<string, SheetMirror>();
  /** Keys this page used, found or fresh. */
  private used = new Set<string>();
  private host: string;
  private version = chrome.runtime.getManifest().version;

  constructor(host: string) {
    this.host = host;
  }

  /** Unpacks a stored blob (read together with the settings at start). */
  async load(b64: unknown): Promise<void> {
    if (typeof b64 !== 'string') return;
    try {
      const blob = JSON.parse(await gunzip(b64)) as Stored;
      if (Date.now() / 1000 - blob.t > MAX_AGE) return;
      // Mirrors made meanwhile for another palette win.
      if (this.loadedKey && this.loadedKey !== blob.k) return;
      this.loadedKey = blob.k;
      for (const [k, p] of Object.entries(blob.e)) if (!this.loaded.has(k)) this.loaded.set(k, unpack(p));
      debug(`loaded ${this.loaded.size} ${b64.length}B`);
    } catch {
      /* corrupt or old format: start over */
    }
  }

  private contextKey(paletteKey: string): string {
    return `${this.version}|${paletteKey}`;
  }

  get(key: string, paletteKey: string, full: boolean): SheetMirror | null {
    if (this.loadedKey !== this.contextKey(paletteKey)) {
      if (__DEBUG__ && this.loaded.size) debug(`ctx-miss ${this.loadedKey} vs ${this.contextKey(paletteKey)}`);
      return null;
    }
    const m = this.fresh.get(key) ?? this.loaded.get(key);
    if (!m || (full && !m.full)) return null;
    this.used.add(key);
    return m;
  }

  put(key: string, mirror: SheetMirror, paletteKey: string): void {
    const ctx = this.contextKey(paletteKey);
    if (this.loadedKey !== ctx) {
      // The palette changed (or nothing was stored yet): old mirrors are no use.
      this.loaded.clear();
      this.loadedKey = ctx;
    }
    this.fresh.set(key, mirror);
    this.used.add(key);
  }

  /** Writes this site's blob if this visit computed anything new. Runs at idle time. */
  async save(): Promise<void> {
    debug(`save fresh=${this.fresh.size} used=${this.used.size}`);
    if (!this.fresh.size) return;
    const entries: Record<string, Packed> = {};
    let n = 0;
    // What this page used first, then what other pages of the site used before.
    for (const k of this.used) {
      const m = this.fresh.get(k) ?? this.loaded.get(k);
      if (m && n++ < SITE_ENTRIES) entries[k] = pack(m);
    }
    for (const [k, m] of this.loaded) if (!(k in entries) && n++ < SITE_ENTRIES) entries[k] = pack(m);
    for (const [k, m] of this.fresh) this.loaded.set(k, m);
    this.fresh.clear();
    const now = Math.round(Date.now() / 1000);
    const b64 = await gzip(JSON.stringify({ k: this.loadedKey, t: now, e: entries } satisfies Stored));
    const key = storageKey(this.host);
    const index = ((await chrome.storage.local.get(INDEX))[INDEX] ?? {}) as Index;
    if (b64.length > SITE_MAX) {
      delete index[this.host];
      await chrome.storage.local.remove(key);
      await chrome.storage.local.set({ [INDEX]: index });
      return;
    }
    index[this.host] = [now, b64.length];
    // Oldest sites go first until everything fits.
    const hosts = Object.entries(index).sort((a, b) => b[1][0] - a[1][0]);
    let total = 0;
    const drop: string[] = [];
    for (const [h, [t, bytes]] of hosts) {
      total += bytes;
      if (h !== this.host && (total > BUDGET || now - t > MAX_AGE)) {
        drop.push(storageKey(h));
        delete index[h];
        total -= bytes;
      }
    }
    if (drop.length) await chrome.storage.local.remove(drop);
    await chrome.storage.local.set({ [key]: b64, [INDEX]: index });
    debug(`saved ${b64.length}B`);
  }
}
