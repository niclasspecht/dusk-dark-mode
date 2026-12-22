// Visual check: loads the built extension into a real Chromium browser and
// screenshots test pages (and any URLs passed as arguments).
//   node test/visual.mjs                # local test pages
//   node test/visual.mjs https://…      # extra live pages
//   CHROME_PATH=/path/to/chrome node test/visual.mjs
//   --before also takes screenshots without the extension
import puppeteer from 'puppeteer-core';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ext = join(root, 'dist');
/** What Dusk has to decide on each page. */
const EXPECTED = {
  bright: 'transform/',
  dark: 'off/dark',
  native: 'native/',
  dynamic: 'transform/',
  components: 'transform/',
  'class-theme': 'native/',
  toggle: 'off/native',
};
const out = join(root, 'test/screenshots');
mkdirSync(out, { recursive: true });
const executablePath =
  process.env.CHROME_PATH ?? ['/usr/bin/helium-browser', '/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
const args = process.argv.slice(2);
const before = args.includes('--before');
const live = args.filter((a) => a.startsWith('http'));

const server = createServer((req, res) => {
  const file = join(root, 'test/pages', decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!existsSync(file)) return res.writeHead(404).end();
  const types = { '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
  res.writeHead(200, { 'content-type': types[extname(file)] ?? 'text/html' }).end(readFileSync(file));
}).listen(0);
const base = `http://localhost:${server.address().port}`;
const pages = [
  ...['bright', 'dark', 'native', 'dynamic', 'components', 'class-theme', 'toggle'].map((n) => ({ name: n, url: `${base}/${n}.html` })),
  ...live.map((url) => ({ name: new URL(url).hostname.replace(/^www\./, ''), url })),
];

async function run(withExtension) {
  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    pipe: true,
    enableExtensions: withExtension ? [ext] : false,
    args: ['--no-first-run', '--no-default-browser-check', '--window-size=1280,860', '--hide-scrollbars'],
    defaultViewport: { width: 1280, height: 800 },
  });
  const worker = withExtension
    ? await (await browser.waitForTarget((t) => t.type() === 'service_worker')).worker()
    : null;
  for (const { name, url } of pages) {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    try {
      await page.goto(url, { waitUntil: 'load', timeout: 30000 });
    } catch (e) {
      console.log(`${name}: load issue (${e.message.split('\n')[0]})`);
    }
    await new Promise((r) => setTimeout(r, 2500));
    const info = await page.evaluate(() => ({
      adopted: document.adoptedStyleSheets.length,
      htmlBg: getComputedStyle(document.documentElement).backgroundColor,
      bodyBg: getComputedStyle(document.body).backgroundColor,
      scheme: getComputedStyle(document.documentElement).colorScheme,
      perf: document.documentElement.dataset.duskPerf,
      toggle: document.documentElement.dataset.duskToggle,
    }));
    if (worker) {
      info.status = await worker.evaluate(async (u) => {
        const [tab] = await chrome.tabs.query({ url: u.split('#')[0] + '*' });
        try {
          const s = await chrome.tabs.sendMessage(tab.id, { type: 'get-status' }, { frameId: 0 });
          return `${s.mode}/${s.reason} light=${s.lightRatio?.toFixed(2)} anchor=${s.anchor.toFixed(3)}`;
        } catch (e) {
          return 'no status: ' + e.message;
        }
      }, page.url());
    }
    const want = EXPECTED[name];
    if (withExtension && want && !info.status?.startsWith(want)) {
      console.error(`FAIL ${name}: expected ${want}, got ${info.status}`);
      process.exitCode = 1;
    }
    const file = join(out, `${name}${withExtension ? '' : '.before'}.png`);
    await page.screenshot({ path: file });
    console.log(`${withExtension ? 'with   ' : 'without'} ${name.padEnd(22)} adopted=${info.adopted} html=${info.htmlBg} body=${info.bodyBg} scheme=${info.scheme} ${info.status ?? ''}${info.perf ? ' perf=' + info.perf : ''}${info.toggle ? ' toggle=' + info.toggle : ''}${errors.length ? ' errors=' + errors.join(' | ') : ''}`);
    await page.close();
  }
  await browser.close();
}

try {
  if (before) await run(false);
  await run(true);
} finally {
  server.close();
}
