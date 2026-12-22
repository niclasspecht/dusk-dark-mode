// Cost of Dusk on real pages: the same pages with and without the extension,
// comparing Chromium's own counters (main-thread task time, script, style
// recalculation, layout, JS heap). Includes everything Dusk causes, also
// the browser's work to apply its stylesheets.
//   node test/bench.mjs [--runs=3] [--ext=DIR] [urls…]
import puppeteer from 'puppeteer-core';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const executablePath =
  process.env.CHROME_PATH ?? ['/usr/bin/helium-browser', '/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
const args = process.argv.slice(2);
/** Another build to measure, e.g. an older version. */
const ext = args.find((a) => a.startsWith('--ext='))?.slice(6) ?? join(root, 'dist');
const runs = Number(args.find((a) => a.startsWith('--runs='))?.slice(7) ?? 3);
const urls = args.filter((a) => a.startsWith('http'));
if (!urls.length)
  urls.push(
    'https://en.wikipedia.org/wiki/Dark_mode',
    'https://news.ycombinator.com',
    'https://docs.python.org/3/library/functions.html',
    'https://github.com/microsoft/vscode',
    'https://www.bbc.com',
    'https://www.spiegel.de',
  );

const KEYS = ['TaskDuration', 'ScriptDuration', 'RecalcStyleDuration', 'LayoutDuration'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function visit(page) {
  const client = await page.createCDPSession();
  await client.send('Performance.enable');
  return client;
}

async function measure(withExt, url) {
  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    pipe: true,
    enableExtensions: withExt ? [ext] : false,
    args: ['--hide-scrollbars', '--lang=en-US'],
    defaultViewport: { width: 1280, height: 800 },
  });
  const out = [];
  try {
    // Extensions reload pages opened while the browser is still starting.
    await sleep(2500);
    for (const pass of ['first', 'again']) {
      const page = await browser.newPage();
      const client = await visit(page);
      try {
        await page.goto(url, { waitUntil: 'load', timeout: 30000 });
      } catch {}
      await sleep(1800);
      for (let i = 0; i < 3; i++) {
        await page.evaluate(() => scrollBy(0, innerHeight));
        await sleep(400);
      }
      await sleep(1000);
      const { metrics } = await client.send('Performance.getMetrics');
      const m = Object.fromEntries(metrics.map((x) => [x.name, x.value]));
      out.push({ pass, ...Object.fromEntries(KEYS.map((k) => [k, m[k] * 1000])), heap: m.JSHeapUsedSize / 1e6 });
      await page.close();
    }
  } finally {
    await browser.close();
  }
  return out;
}

const median = (xs) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const totals = { first: 0, again: 0, base: 0, baseAgain: 0 };
for (const url of urls) {
  const res = { on: [], off: [] };
  for (let r = 0; r < runs; r++) {
    res.off.push(await measure(false, url));
    res.on.push(await measure(true, url));
  }
  const host = new URL(url).hostname.replace(/^www\./, '');
  for (const [i, pass] of ['first', 'again'].entries()) {
    const row = (side) => Object.fromEntries([...KEYS, 'heap'].map((k) => [k, median(res[side].map((x) => x[i][k]))]));
    const on = row('on');
    const off = row('off');
    const d = (k) => (on[k] - off[k]).toFixed(k === 'heap' ? 1 : 0).padStart(6);
    console.log(
      `${host.padEnd(22)} ${pass.padEnd(5)} task ${off.TaskDuration.toFixed(0).padStart(5)} → +${d('TaskDuration')} ms | script +${d('ScriptDuration')} | style +${d('RecalcStyleDuration')} | layout +${d('LayoutDuration')} | heap +${d('heap')} MB`,
    );
    totals[pass] += on.TaskDuration - off.TaskDuration;
    totals[pass === 'first' ? 'base' : 'baseAgain'] += off.TaskDuration;
  }
}
console.log(
  `TOTAL extra main-thread time: first visits +${totals.first.toFixed(0)} ms (${((totals.first / totals.base) * 100).toFixed(1)} %), revisits +${totals.again.toFixed(0)} ms (${((totals.again / totals.baseAgain) * 100).toFixed(1)} %)`,
);
