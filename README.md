<p align="center"><img src="assets/icons/icon-128.png" width="96" alt="Dusk icon"></p>

<h1 align="center">Dusk – Smart Dark Mode</h1>

<p align="center">A lightweight dark mode for Chromium browsers that only steps in where it's needed.</p>

<p align="center"><img src="docs/before-after.png" alt="Before and after: a test dashboard, Wikipedia and Hacker News"></p>

---

Most dark mode extensions darken *everything*: pages that are already dark get mangled, sites with their own dark theme get a worse synthetic one, and colors turn muddy. Dusk works differently:

- **Only bright pages get darkened.** Dusk looks at what's actually painted on screen. Pages that are already dark are left alone, while a white shop page with a dark hero banner on top is still recognized as bright.
- **A site's own dark theme comes first.** If a site ships a dark theme, Dusk switches *that* on instead of generating one — whether it's behind `prefers-color-scheme: dark` (GitHub, MDN, React docs) or a root class/attribute like `class="dark"`, `data-theme="dark"` or `html.theme-dark` (Tailwind, Vue, Docusaurus, Bootstrap, MkDocs, Wikipedia, many news sites). Themes that only redefine color variables are found too. Sites whose dark theme lives in JavaScript only can still be reached through their own dark mode button: Dusk finds a clearly labelled toggle or theme menu, uses it once, checks that the page really turned dark and puts it back if not. Those sites look exactly as their designers intended. If a site's dark theme forgets a bright bar, Dusk darkens just that bar.
- **Colors keep their identity.** Colors are remapped in the OKLCH color space: an orange button stays orange, a blue link becomes a lighter blue that's readable on dark, a pale yellow warning box becomes a dark amber one.
- **Depth is preserved, like a native dark theme.** Cards, menus and sticky bars that float on a drop shadow become a step lighter than the page (elevation, the way native dark UIs show depth). Light gray panels become slightly raised surfaces, dark footers stay dark, and the dimming layer behind a dialog stays dark instead of turning into a light haze.
- **Calm, warm grays.** The default *Graphite* theme uses the warm dark gray of modern desktop apps (`#262624`) — not pitch black, not washed out. *Adaptive* tints the grays with each site's own brand color, so a blue site gets blue-tinged grays.
- **Readable everywhere.** A final pass looks at text where it is actually painted. Text that ends up on a bright yellow button, a dark red promo bar or a picture gets light or dark ink so it reads well, and text over images keeps the light/dark choice the site made for that image. Black buttons become light buttons with dark text, like in native dark themes; navy and other dark colored buttons are lifted while keeping their hue. Vivid buttons and badges keep their punch.
- **Logos, icons and formulas stay visible.** Black wordmarks, line icons (including CSS mask icons and SVG sprites) and math formulas are recolored: dark ink becomes light, brand colors keep their hue. Dark product photos cut out on a transparent background get a light tile instead of vanishing on the dark page. Badge logos that bring their own contrast (white lettering on a red or black plate) stay exactly as they are. Photos and colorful images are left alone.
- **Works with web components.** Styles inside open shadow roots (Lit, Shoelace, …) are themed too.
- **No white flash.** On a first visit, the loading page is painted dark and Dusk decides at the very first frame instead of waiting for the page to finish. Stylesheets from other domains are fetched as soon as they appear, in parallel with the page. Dusk remembers each site's result and applies it before the first paint on the next visit.
- **Lightweight.** ~50 KB content script, no frameworks, no DOM injection (styles go through `adoptedStyleSheets`), work only happens when the page changes.

## How it works

1. **Detection.** Once the DOM is ready, Dusk samples a grid of points across the viewport and resolves the background actually visible at each spot (images and videos are ignored). If most of it is bright, the page gets darkened. This runs with Dusk's own styles briefly disabled inside a single task, so it never flickers.
2. **Native dark theme.** While reading the page's stylesheets, Dusk collects rules inside `@media (prefers-color-scheme: dark)` and counts selectors that depend on a root switch such as `.dark` or `[data-theme=dark]`. It tries the most likely candidate and keeps it only if the page really turns dark, including the page background itself: half-finished dark themes that leave the page white get Dusk's own theme instead. Candidates that failed are remembered per site, so the trial isn't repeated on every visit. If the page's own scripts keep removing the switch, Dusk backs off after a few rounds instead of fighting.
3. **Synthesized dark theme.** Otherwise, every stylesheet gets a *mirror*: same selectors, same cascade (media queries, layers, `!important`), transformed colors. Each color is mapped by its role — background, text, border, shadow — because the same light gray must become a dark surface as a background but stay light as text. Design tokens (CSS custom properties) get role-specific copies, so `--gray-900` can be light text in one place and a dark footer in another. Channel triplets used by Bootstrap, Tailwind and shadcn/ui (`255, 255, 255`, `0 0% 100%`) and Tailwind's variable opacity (`rgb(255 255 255 / var(--tw-bg-opacity))`) are handled too.
4. **Keeping up.** A `MutationObserver` handles new styles, inline styles and legacy color attributes; a tiny main-world hook catches CSS-in-JS libraries that add rules via `insertRule()` and reports new shadow roots. Cross-origin stylesheets, whose rules a page can't read, are fetched by the extension and mirrored the same way. Mirrors are shared, so a stylesheet used by hundreds of components is processed once.
5. **Readability pass.** At idle time, in small slices, Dusk walks the text of the page, finds the surface behind each piece of text (following slots into web components) and checks the contrast. Text directly on the page background is skipped quickly, since the color mapping already guarantees contrast there.
6. **Revisits.** The result of the analysis is remembered per site, together with the pages it was confirmed on. Opening such a page again applies the remembered result at the first frame and skips the full analysis (which needs two style recalculations of the whole page); a page using its own dark theme gets one cheap look at the screen instead. Anything that changes after loading, settings, the system scheme and a daily re-check still go through the full analysis.
7. **Images and icons.** Images that could hide dark artwork are fetched, decoded and measured in the extension's service worker, off the page's main thread; recolored versions are generated there too. Black-and-white artwork is inverted; colored logos are recolored pixel by pixel (or, for SVG, color by color) so brand colors keep their hue; dark cut-out photos get a light tile. The result is shown with CSS `content: url()`, without touching the page's DOM. Inline SVG images inside CSS and icons drawn with `mask-image` are recolored too. Results are cached by the worker (per image URL, for a week), so the next visit shows recolored logos right away. Pale texture images on the page background (paper, dots) are dropped in Dusk's theme.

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
- pick a theme: **Graphite** (warm gray), **Dim** (lighter), **Midnight** (deep blue-black), **Slate** (cool blue-gray) or **Adaptive** (tinted with the site's brand color),
- adjust brightness, contrast, image dimming and detection sensitivity.

**All settings** opens the options page with the full site list, a schedule (always, only while the system is in dark mode, or between two times), the logo/formula fix, and settings export/import.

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
  options/      settings page
  shared/       settings, themes, schedule, message types, shared UI helpers
test/           unit tests, test pages, visual test runner
```

## Known limitations

- Pages drawn on `<canvas>` (e.g. Google Docs) can't be restyled.
- Closed shadow roots can't be reached by extensions; their styles stay as they are.
- Dark images on an opaque white background (e.g. scanned diagrams) are not inverted, to avoid touching screenshots and photos.
- Sites whose dark theme is only switched by JavaScript and that have no recognizable toggle get the synthesized theme.
- Some sites reset their own theme switch while loading; on the first visit those can show their light design for a moment before their dark theme takes over.
- Large photos stay as they are (only dimmed if you set image dimming), so a hero picture with a white background stays bright.


## Privacy

Dusk collects no data. Settings and per-site decisions are stored locally in your browser. See [PRIVACY.md](PRIVACY.md).

## License

[MIT](LICENSE)
