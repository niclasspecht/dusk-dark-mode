import { formatColor } from '../color/convert.ts';
import { THEMES, type ThemeId } from './settings.ts';

export const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

export function formatSlider(key: string, v: number): string {
  if (key === 'imageDim') return v ? `${v}%` : 'Off';
  const d = v - 50;
  return d === 0 ? 'Default' : `${d > 0 ? '+' : ''}${d}`;
}

/** Theme picker buttons with a small preview swatch. */
export function buildThemeButtons(box: HTMLElement, onPick: (id: ThemeId) => void): void {
  for (const [id, t] of Object.entries(THEMES)) {
    const b = document.createElement('button');
    b.dataset.theme = id;
    b.setAttribute('role', 'radio');
    const sw = document.createElement('span');
    sw.className = t.adaptive ? 'swatch adaptive' : 'swatch';
    if (t.adaptive) b.title = "Grays tinted with each site's own brand color";
    sw.style.background = formatColor({ l: t.base, c: t.tint, h: t.hue, a: 1 });
    sw.style.setProperty('--sw-text', formatColor({ l: t.text, c: t.tint, h: t.hue, a: 1 }));
    b.append(sw, t.label);
    b.addEventListener('click', () => onPick(id as ThemeId));
    box.append(b);
  }
}

export function markChecked(box: HTMLElement, attr: string, value: string): void {
  for (const b of box.querySelectorAll<HTMLElement>(`[data-${attr}]`)) {
    b.setAttribute('aria-checked', String(b.dataset[attr] === value));
  }
}
