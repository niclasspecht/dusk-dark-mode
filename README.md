<p align="center"><img src="assets/icons/icon-128.png" width="96" alt="Dusk icon"></p>

<h1 align="center">Dusk – Smart Dark Mode</h1>

<p align="center">A lightweight dark mode for Chromium browsers that only steps in where it's needed.</p>

<p align="center"><img src="docs/before-after.png" alt="Before and after: a test dashboard, Wikipedia and Hacker News"></p>

---

Most dark mode extensions darken *everything*: pages that are already dark get mangled, sites with their own dark theme get a worse synthetic one, and colors turn muddy. Dusk works differently:

- **Only bright pages get darkened.** Dusk looks at what's actually painted on screen. Pages that are already dark are left alone.
- **A site's own dark theme comes first.** If a site ships a dark theme (`prefers-color-scheme: dark`, `color-scheme: light dark`), Dusk switches *that* on instead of generating one. GitHub, MDN and many docs sites look exactly as their designers intended.
- **Colors keep their identity.** Colors are remapped in the OKLCH color space: an orange button stays orange, a blue link becomes a lighter blue that's readable on dark, a pale yellow warning box becomes a dark amber one.
- **Depth is preserved.** Light gray panels become slightly raised dark surfaces, dark footers stay dark, translucent overlays are inverted where it makes sense.
- **Calm, warm grays.** The default *Graphite* theme uses the warm dark gray of modern desktop apps (`#262624`) — not pitch black, not washed out.
- **No white flash.** Dusk remembers which sites needed darkening and applies the theme before the first paint on the next visit.
- **Lightweight.** ~30 KB content script, no frameworks, no DOM injection (styles go through `adoptedStyleSheets`), work only happens when the page changes.

## How it works

1. **Detection.** Once the DOM is ready, Dusk samples a grid of points across the viewport and resolves the background actually visible at each spot (images and videos are ignored). If most of it is bright, the page gets darkened. This runs with Dusk's own styles briefly disabled inside a single task, so it never flickers.
2. **Native dark theme.** While reading the page's stylesheets, Dusk collects any rules inside `@media (prefers-color-scheme: dark)`. If there are enough, it enables them and verifies that the page is now dark.
3. **Synthesized dark theme.** Otherwise, every stylesheet gets a *mirror*: same selectors, same cascade (media queries, layers, `!important`), transformed colors. Each color is mapped by its role — background, text, border, shadow — because the same light gray must become a dark surface as a background but stay light as text. Design tokens (CSS custom properties) get role-specific copies, so `--gray-900` can be light text in one place and a dark footer in another. Channel triplets used by Bootstrap, Tailwind and shadcn/ui (`255, 255, 255`, `0 0% 100%`) are handled too.
4. **Keeping up.** A `MutationObserver` handles new styles, inline styles and legacy color attributes; a tiny main-world hook catches CSS-in-JS libraries that add rules via `insertRule()`. Cross-origin stylesheets, whose rules a page can't read, are fetched by the extension and mirrored the same way.

## Install

### From source (Chrome, Helium, Brave, Edge, any Chromium browser)

```bash
npm install
npm run build
```

Then open `chrome://extensions`, enable **Developer mode**, click **Load unpacked** and select the `dist/` folder.

### Chrome Web Store

Coming soon.

## Usage

Click the toolbar icon to:

- see what Dusk did on the current page,
- set the site to **Auto** (default), **Always** or **Never**,
- pick a theme: **Graphite**, **Dim** or **Midnight**,
- adjust brightness, contrast, image dimming and detection sensitivity.

<kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>D</kbd> toggles dark mode on the current site (change it at `chrome://extensions/shortcuts`).

## Development

```bash
npm run watch        # rebuild on change (reload the extension in chrome://extensions)
npm test             # color engine unit tests
npm run typecheck
npm run check        # typecheck + tests + build
npm run zip          # build and package dusk-<version>.zip for the store
node test/visual.mjs [--before] [https://…]   # screenshots in a real browser with the extension loaded
```

`test/visual.mjs` uses `puppeteer-core` with a locally installed Chromium-based browser (set `CHROME_PATH` if it isn't found) and writes screenshots to `test/screenshots/`. Build with `DUSK_DEBUG=1 npm run build` to see timing counters there.

### Project layout

```
src/
  color/        OKLCH conversions, CSS color parsing, role-based color mapping, value rewriting
  content/      content script: detection, stylesheet mirroring, inline styles, CSSOM hook
  background/   service worker: defaults, cross-origin CSS fetching, keyboard shortcut
  popup/        toolbar popup
  shared/       settings, themes, message types
test/           unit tests, test pages, visual test runner
```

## Known limitations

- Pages drawn on `<canvas>` (e.g. Google Docs) can't be restyled.
- Logos and diagrams delivered as dark images on transparent backgrounds stay dark.
- Styles inside shadow DOM (web components) are not themed yet.

## Privacy

Dusk collects no data. Settings and per-site decisions are stored locally in your browser. See [PRIVACY.md](PRIVACY.md).

## License

[MIT](LICENSE)
