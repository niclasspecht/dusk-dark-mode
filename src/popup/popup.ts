import type { Message, PageStatus } from '../shared/messages.ts';
import {
  hostKey,
  loadSettings,
  saveSettings,
  siteModeFor,
  type Settings,
  type SiteMode,
} from '../shared/settings.ts';
import { $, buildThemeButtons, formatSlider, markChecked } from '../shared/ui.ts';

const STATUS_TEXT: Record<PageStatus['reason'], [text: string, tone: string]> = {
  bright: ['Darkened because this page is bright', 'on'],
  native: ["Using the site's own dark theme", 'native'],
  dark: ['Left alone: this page is already dark', 'calm'],
  'site-on': ['Always dark on this site', 'on'],
  'site-off': ['Off for this site', 'off'],
  disabled: ['Dusk is paused everywhere', 'off'],
  scheduled: ['Paused by your schedule', 'off'],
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
  markChecked($('themes'), 'theme', settings.theme);
  for (const key of ['brightness', 'contrast', 'imageDim', 'sensitivity'] as const) {
    $<HTMLInputElement>(key).value = String(settings[key]);
    $(`${key}-out`).textContent = formatSlider(key, settings[key]);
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
  $('settings').addEventListener('click', () => chrome.runtime.openOptionsPage());
  buildThemeButtons($('themes'), (theme) => update({ theme }));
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
