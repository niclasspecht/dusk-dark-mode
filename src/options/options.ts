import {
  DEFAULT_SETTINGS,
  hostKey,
  loadSettings,
  saveSettings,
  type Schedule,
  type Settings,
  type SiteMode,
} from '../shared/settings.ts';
import { $, buildThemeButtons, formatSlider, markChecked } from '../shared/ui.ts';

const SLIDERS = ['brightness', 'contrast', 'imageDim', 'sensitivity'] as const;

let settings: Settings;

async function update(patch: Partial<Settings>) {
  settings = await saveSettings(patch);
  render();
}

function render() {
  document.body.classList.toggle('paused', !settings.enabled);
  $<HTMLInputElement>('enabled').checked = settings.enabled;
  $<HTMLInputElement>('fixImages').checked = settings.fixImages;
  $<HTMLInputElement>('siteToggles').checked = settings.siteToggles;
  markChecked($('themes'), 'theme', settings.theme);
  for (const key of SLIDERS) {
    $<HTMLInputElement>(key).value = String(settings[key]);
    $(`${key}-out`).textContent = formatSlider(key, settings[key]);
  }
  for (const radio of document.querySelectorAll<HTMLInputElement>('input[name=schedule]')) {
    radio.checked = radio.value === settings.schedule;
  }
  $<HTMLInputElement>('scheduleFrom').value = settings.scheduleFrom;
  $<HTMLInputElement>('scheduleTo').value = settings.scheduleTo;
  renderSites();
}

function renderSites() {
  const list = $('sites');
  list.replaceChildren();
  const hosts = Object.keys(settings.sites).sort();
  $('sites-empty').hidden = hosts.length > 0;
  for (const host of hosts) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'host';
    name.textContent = host === 'file://' ? 'Local files' : host;
    const select = document.createElement('select');
    for (const [value, label] of [['auto', 'Auto'], ['on', 'Always'], ['off', 'Never']]) {
      select.add(new Option(label, value, false, settings.sites[host] === value));
    }
    select.addEventListener('change', () => setSite(host, select.value as SiteMode));
    const remove = document.createElement('button');
    remove.className = 'remove';
    remove.title = `Remove ${host}`;
    remove.textContent = '×';
    remove.addEventListener('click', () => setSite(host, 'auto'));
    li.append(name, select, remove);
    list.append(li);
  }
}

function setSite(host: string, mode: SiteMode) {
  const sites = { ...settings.sites };
  if (mode === 'auto') delete sites[host];
  else sites[host] = mode;
  update({ sites });
}

/** Accepts "example.com", "https://example.com/path" or "*.example.com"-ish input. */
function normalizeHost(input: string): string | null {
  const raw = input.trim().toLowerCase();
  if (!raw) return null;
  return hostKey(raw.includes('://') ? raw : `https://${raw.replace(/^\*\./, '')}`);
}

async function learnedKeys(): Promise<string[]> {
  return Object.keys(await chrome.storage.local.get(null)).filter((k) => k.startsWith('d:'));
}

async function renderLearned() {
  const n = (await learnedKeys()).length;
  $('learned-count').textContent =
    `Dusk remembers what ${n} site${n === 1 ? '' : 's'} looked like, so dark mode applies without a white flash.`;
}

function message(text: string) {
  $('backup-msg').textContent = text;
}

async function main() {
  settings = await loadSettings();
  $('version').textContent = `v${chrome.runtime.getManifest().version}`;
  buildThemeButtons($('themes'), (theme) => update({ theme }));
  render();
  renderLearned();

  $<HTMLInputElement>('enabled').addEventListener('change', (e) =>
    update({ enabled: (e.target as HTMLInputElement).checked }),
  );
  $<HTMLInputElement>('fixImages').addEventListener('change', (e) =>
    update({ fixImages: (e.target as HTMLInputElement).checked }),
  );
  $<HTMLInputElement>('siteToggles').addEventListener('change', (e) =>
    update({ siteToggles: (e.target as HTMLInputElement).checked }),
  );
  for (const key of SLIDERS) {
    const input = $<HTMLInputElement>(key);
    let timer: ReturnType<typeof setTimeout> | undefined;
    input.addEventListener('input', () => {
      $(`${key}-out`).textContent = formatSlider(key, Number(input.value));
      clearTimeout(timer);
      timer = setTimeout(() => update({ [key]: Number(input.value) }), 150);
    });
  }
  for (const radio of document.querySelectorAll<HTMLInputElement>('input[name=schedule]')) {
    radio.addEventListener('change', () => update({ schedule: radio.value as Schedule }));
  }
  for (const id of ['scheduleFrom', 'scheduleTo'] as const) {
    $<HTMLInputElement>(id).addEventListener('change', (e) => {
      const value = (e.target as HTMLInputElement).value;
      if (value) update({ [id]: value, schedule: 'time' });
    });
  }

  $('add-site').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $<HTMLInputElement>('new-host');
    const host = normalizeHost(input.value);
    if (!host) {
      input.setCustomValidity('Enter a domain like example.com');
      input.reportValidity();
      return;
    }
    input.setCustomValidity('');
    input.value = '';
    setSite(host, $<HTMLSelectElement>('new-mode').value as SiteMode);
  });
  $('new-host').addEventListener('input', (e) => (e.target as HTMLInputElement).setCustomValidity(''));

  $('forget').addEventListener('click', async () => {
    await chrome.storage.local.remove(await learnedKeys());
    renderLearned();
  });

  $('export').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify({ dusk: 1, settings }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'dusk-settings.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });

  $<HTMLInputElement>('import').addEventListener('change', async (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      const imported = data?.settings;
      if (!imported || typeof imported !== 'object') throw new Error('no settings');
      // Only take known keys with the right types.
      const patch: Partial<Settings> = {};
      for (const [key, def] of Object.entries(DEFAULT_SETTINGS) as [keyof Settings, unknown][]) {
        if (typeof imported[key] === typeof def) (patch as Record<string, unknown>)[key] = imported[key];
      }
      await update(patch);
      message('Settings imported.');
    } catch {
      message("That file doesn't look like a Dusk settings export.");
    }
    (e.target as HTMLInputElement).value = '';
  });

  $('reset').addEventListener('click', async () => {
    if (!confirm('Reset all Dusk settings, including your site list?')) return;
    await update({ ...DEFAULT_SETTINGS });
    message('Settings reset.');
  });

  $('shortcuts').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }));

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.settings) {
      settings = { ...DEFAULT_SETTINGS, ...(changes.settings.newValue as Partial<Settings>) };
      render();
    }
  });
}

main();
