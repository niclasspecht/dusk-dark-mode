import type { FetchCssResponse, Message, PageStatus } from '../shared/messages.ts';
import { DEFAULT_SETTINGS, hostKey, loadSettings, saveSettings } from '../shared/settings.ts';

/**
 * The service worker does three small things:
 * - writes default settings on install,
 * - fetches cross-origin stylesheets whose rules a page can't read (the
 *   extension's host permission allows it; the CSS is the same file the page
 *   already loaded, nothing is sent anywhere else),
 * - handles the keyboard shortcut.
 */

const MAX_CSS_BYTES = 5 * 1024 * 1024;
const cssCache = new Map<string, string>();

chrome.runtime.onInstalled.addListener(async () => {
  const { settings } = await chrome.storage.local.get('settings');
  if (!settings) await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
});

async function fetchCss(url: string): Promise<string> {
  const cached = cssCache.get(url);
  if (cached !== undefined) return cached;
  const { protocol } = new URL(url);
  if (protocol !== 'https:' && protocol !== 'http:') throw new Error('unsupported protocol');
  const res = await fetch(url, { credentials: 'omit', cache: 'force-cache' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const type = res.headers.get('content-type') ?? '';
  if (type && !type.includes('css')) throw new Error('not a stylesheet');
  const text = await res.text();
  if (text.length > MAX_CSS_BYTES) throw new Error('too large');
  cssCache.set(url, text);
  if (cssCache.size > 60) cssCache.delete(cssCache.keys().next().value!);
  return text;
}

chrome.runtime.onMessage.addListener((msg: Message, sender, respond: (r: FetchCssResponse) => void) => {
  if (msg.type !== 'fetch-css' || sender.id !== chrome.runtime.id) return false;
  fetchCss(msg.url).then(
    (text) => respond({ ok: true, text }),
    () => respond({ ok: false }),
  );
  return true;
});

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== 'toggle-site') return;
  const target = tab ?? (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  const host = hostKey(target?.url);
  if (!host || target?.id === undefined) return;
  let status: PageStatus | undefined;
  try {
    status = await chrome.tabs.sendMessage(target.id, { type: 'get-status' } satisfies Message, { frameId: 0 });
  } catch {
    /* no content script on this page */
  }
  const settings = await loadSettings();
  const isDark = status ? status.mode !== 'off' : settings.sites[host] === 'on';
  await saveSettings({ sites: { ...settings.sites, [host]: isDark ? 'off' : 'on' } });
});
