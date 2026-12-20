import type { Palette } from '../color/transform.ts';

export type SiteMode = 'auto' | 'on' | 'off';
export type ThemeId = 'graphite' | 'dim' | 'midnight';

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
}

export const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  theme: 'graphite',
  brightness: 50,
  contrast: 50,
  imageDim: 0,
  sensitivity: 50,
  sites: {},
};

export interface ThemeDef {
  label: string;
  base: number;
  text: number;
  hue: number;
  tint: number;
}

/** Lightness values are OKLCH. Graphite matches the warm gray of the Claude apps (#262624). */
export const THEMES: Record<ThemeId, ThemeDef> = {
  graphite: { label: 'Graphite', base: 0.268, text: 0.925, hue: 100, tint: 0.004 },
  dim: { label: 'Dim', base: 0.32, text: 0.935, hue: 100, tint: 0.004 },
  midnight: { label: 'Midnight', base: 0.205, text: 0.915, hue: 262, tint: 0.012 },
};

export function buildPalette(s: Settings, anchor = 1): Palette {
  const t = THEMES[s.theme] ?? THEMES.graphite;
  return {
    base: t.base + ((s.brightness - 50) / 50) * 0.07,
    text: Math.min(0.985, t.text + ((s.contrast - 50) / 50) * 0.05),
    hue: t.hue,
    tint: t.tint,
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
