import type { Palette } from '../color/transform.ts';

export type SiteMode = 'auto' | 'on' | 'off';
export type ThemeId = 'graphite' | 'dim' | 'midnight' | 'slate' | 'adaptive';
export type Schedule = 'always' | 'system' | 'time';

export interface Settings {
  enabled: boolean;
  theme: ThemeId;
  /** 0..100, 50 = theme default */
  brightness: number;
  /** 0..100, 50 = theme default */
  contrast: number;
  /** Percent to dim images and videos by, 0..40 */
  imageDim: number;
  /** 0..100: how bright a page must be before it gets darkened. Higher = darkens more pages. */
  sensitivity: number;
  /** Per-hostname overrides. Missing = auto. */
  sites: Record<string, SiteMode>;
  /** When Dusk is active: always, only while the OS is in dark mode, or between two times. */
  schedule: Schedule;
  /** "HH:MM", local time */
  scheduleFrom: string;
  scheduleTo: string;
  /** Show dark logos and formulas on transparent backgrounds inverted. */
  fixImages: boolean;
  /** Switch on a site's own dark mode toggle when it has one. */
  siteToggles: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  theme: 'graphite',
  brightness: 50,
  contrast: 50,
  imageDim: 0,
  sensitivity: 50,
  sites: {},
  schedule: 'always',
  scheduleFrom: '19:00',
  scheduleTo: '07:00',
  fixImages: true,
  siteToggles: true,
};

export interface ThemeDef {
  label: string;
  base: number;
  text: number;
  hue: number;
  tint: number;
  /** Tint grays with the site's own brand color instead of `hue`. */
  adaptive?: boolean;
}

/** Lightness values are OKLCH. Graphite matches the warm gray of the Claude apps (#262624). */
export const THEMES: Record<ThemeId, ThemeDef> = {
  graphite: { label: 'Graphite', base: 0.268, text: 0.925, hue: 100, tint: 0.004 },
  dim: { label: 'Dim', base: 0.32, text: 0.935, hue: 100, tint: 0.004 },
  midnight: { label: 'Midnight', base: 0.205, text: 0.915, hue: 262, tint: 0.012 },
  slate: { label: 'Slate', base: 0.262, text: 0.93, hue: 255, tint: 0.017 },
  adaptive: { label: 'Adaptive', base: 0.262, text: 0.928, hue: 100, tint: 0.016, adaptive: true },
};

/**
 * @param brandHue OKLCH hue of the site's accent color (theme-color, links,
 *   buttons), used by the Adaptive theme. Null = the site has none.
 */
export function buildPalette(s: Settings, anchor = 1, brandHue: number | null = null): Palette {
  const t = THEMES[s.theme] ?? THEMES.graphite;
  const own = t.adaptive && brandHue !== null;
  return {
    base: t.base + ((s.brightness - 50) / 50) * 0.07,
    text: Math.min(0.985, t.text + ((s.contrast - 50) / 50) * 0.05),
    hue: own ? brandHue : t.hue,
    // Without a brand color the Adaptive theme falls back to plain Graphite.
    tint: t.adaptive && !own ? THEMES.graphite.tint : t.tint,
    anchor: Math.min(1, Math.max(0.75, anchor)),
  };
}

/** Fraction of the viewport that must be bright for "auto" to darken a page. */
export function lightRatioThreshold(sensitivity: number): number {
  return 0.8 - (sensitivity / 100) * 0.45;
}

export function hostKey(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.protocol === 'file:') return 'file://';
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.hostname;
  } catch {
    return null;
  }
}

export async function loadSettings(): Promise<Settings> {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings as Partial<Settings> | undefined) };
}

export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const next = { ...(await loadSettings()), ...patch };
  await chrome.storage.local.set({ settings: next });
  return next;
}

export function siteModeFor(s: Settings, host: string | null): SiteMode {
  return (host && s.sites[host]) || 'auto';
}

const minutes = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
};

/**
 * Whether the schedule allows Dusk to run right now, and in how many
 * milliseconds that may change (null = only on an OS theme change).
 */
export function scheduleState(s: Settings, now = new Date(), systemDark = false): { active: boolean; nextChangeMs: number | null } {
  if (s.schedule === 'system') return { active: systemDark, nextChangeMs: null };
  if (s.schedule !== 'time') return { active: true, nextChangeMs: null };
  const from = minutes(s.scheduleFrom);
  const to = minutes(s.scheduleTo);
  const cur = now.getHours() * 60 + now.getMinutes();
  const active = from === to ? true : from < to ? cur >= from && cur < to : cur >= from || cur < to;
  const next = active ? to : from;
  const delta = (next - cur + 1440) % 1440 || 1440;
  const ms = delta * 60000 - now.getSeconds() * 1000 - now.getMilliseconds();
  return { active, nextChangeMs: Math.max(1000, ms) };
}
