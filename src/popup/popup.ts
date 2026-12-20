import { formatColor } from '../color/convert.ts';
import type { Message, PageStatus } from '../shared/messages.ts';
import {
  hostKey,
  loadSettings,
  saveSettings,
  siteModeFor,
  THEMES,
  type Settings,
  type SiteMode,
  type ThemeId,
} from '../shared/settings.ts';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const STATUS_TEXT: Record<PageStatus['reason'], [text: string, tone: string]> = {
  bright: ['Darkened because this page is bright', 'on'],
  native: ["Using the site's own dark theme", 'native'],
  dark: ['Left alone: this page is already dark', 'calm'],
  'site-on': ['Always dark on this site', 'on'],
  'site-off': ['Off for this site', 'off'],
  disabled: ['Dusk is paused everywhere', 'off'],
  pending: ['Checking this page…', 'off'],
};

let settings: Settings;
let host: string | null = null;
let tabId: number | undefined;

function setStatus(text: string, tone = 'off') {
  const el = $('status');
  el.dataset.tone = tone;
  el.querySelector('span')!.textContent = text;
}

async function refreshStatus() {
  if (tabId === undefined || !host) {
    setStatus("Dusk can't run on this page");
    return;
  }
  try {
    const status: PageStatus = await chrome.tabs.sendMessage(tabId, { type: 'get-status' } satisfies Message, {
      frameId: 0,
    });
    const [text, tone] = STATUS_TEXT[status.reason];
    setStatus(text, tone);
  } catch {
    setStatus('Reload the page to let Dusk analyse it');
  }
}

function render() {
  document.body.classList.toggle('paused', !settings.enabled);
  $<HTMLInputElement>('enabled').checked = settings.enabled;
  const mode = siteModeFor(settings, host);
  for (const b of $('site-mode').querySelectorAll('button')) {
    b.setAttribute('aria-checked', String(b.dataset.mode === mode));
    b.disabled = !host;
  }
  for (const b of $('themes').querySelectorAll('button')) {
    b.setAttribute('aria-checked', String(b.dataset.theme === settings.theme));
  }
  for (const key of ['brightness', 'contrast', 'imageDim', 'sensitivity'] as const) {
    $<HTMLInputElement>(key).value = String(settings[key]);
    $(`${key}-out`).textContent = formatSlider(key, settings[key]);
  }
}

function formatSlider(key: string, v: number): string {
  if (key === 'imageDim') return v ? `${v}%` : 'Off';
  const d = v - 50;
  return d === 0 ? 'Default' : `${d > 0 ? '+' : ''}${d}`;
}

function buildThemes() {
  const box = $('themes');
  for (const [id, t] of Object.entries(THEMES)) {
    const b = document.createElement('button');
    b.dataset.theme = id;
    b.setAttribute('role', 'radio');
    const sw = document.createElement('span');
    sw.className = 'swatch';
    sw.style.background = formatColor({ l: t.base, c: t.tint, h: t.hue, a: 1 });
    sw.style.setProperty('--sw-text', formatColor({ l: t.text, c: t.tint, h: t.hue, a: 1 }));
    b.append(sw, t.label);
    b.addEventListener('click', () => update({ theme: id as ThemeId }));
    box.append(b);
  }
}

let statusTimer: ReturnType<typeof setTimeout> | undefined;
async function update(patch: Partial<Settings>) {
  settings = { ...settings, ...patch };
  render();
  await saveSettings(patch);
  clearTimeout(statusTimer);
  statusTimer = setTimeout(refreshStatus, 350);
}

async function main() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab?.id;
  host = hostKey(tab?.url);
  settings = await loadSettings();
  $('host').textContent = host === 'file://' ? 'Local file' : host ?? 'This page';
  $('version').textContent = `v${chrome.runtime.getManifest().version}`;
  buildThemes();
  render();
  refreshStatus();

  $<HTMLInputElement>('enabled').addEventListener('change', (e) =>
    update({ enabled: (e.target as HTMLInputElement).checked }),
  );
  for (const b of $('site-mode').querySelectorAll('button')) {
    b.addEventListener('click', () => {
      if (!host) return;
      const mode = b.dataset.mode as SiteMode;
      const sites = { ...settings.sites };
      if (mode === 'auto') delete sites[host];
      else sites[host] = mode;
      update({ sites });
    });
  }
  for (const key of ['brightness', 'contrast', 'imageDim', 'sensitivity'] as const) {
    const input = $<HTMLInputElement>(key);
    let timer: ReturnType<typeof setTimeout> | undefined;
    input.addEventListener('input', () => {
      const v = Number(input.value);
      $(`${key}-out`).textContent = formatSlider(key, v);
      clearTimeout(timer);
      timer = setTimeout(() => update({ [key]: v }), 120);
    });
  }
}

main();
