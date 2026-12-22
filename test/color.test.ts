import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseColor } from '../src/color/parse.ts';
import { formatColor } from '../src/color/convert.ts';
import { transformOklch } from '../src/color/transform.ts';
import { createContext, mirrorCustomProperty, rewriteValue, roleFromName } from '../src/color/value.ts';
import { buildPalette, DEFAULT_SETTINGS } from '../src/shared/settings.ts';

const palette = buildPalette(DEFAULT_SETTINGS);
const ctx = () => createContext(palette);
const L = (css: string) => parseColor(css)!.l;
const near = (a: number, b: number, eps = 0.01) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

test('parses all common color syntaxes to the same white', () => {
  for (const c of ['#fff', '#ffffff', '#ffff', 'white', 'rgb(255,255,255)', 'rgb(255 255 255)', 'rgba(255, 255, 255, 1)',
    'hsl(0 0% 100%)', 'hsl(0, 0%, 100%)', 'hwb(0 100% 0%)', 'oklch(1 0 0)', 'oklch(100% 0 0)', 'oklab(1 0 0)',
    'color(srgb 1 1 1)', 'color(display-p3 1 1 1)', 'lab(100 0 0)', 'RGB(100%, 100%, 100%)']) {
    const p = parseColor(c);
    assert.ok(p, c);
    near(p.l, 1, 0.002);
    assert.ok(p.c < 0.002, `${c} chroma ${p.c}`);
  }
});

test('parses alpha in legacy and modern syntax', () => {
  assert.equal(parseColor('rgba(0,0,0,.5)')!.a, 0.5);
  assert.equal(parseColor('rgb(0 0 0 / 25%)')!.a, 0.25);
  assert.equal(parseColor('#00000080')!.a, 128 / 255);
  assert.equal(parseColor('color(display-p3 1 0 0)')!.a, 1);
  assert.equal(parseColor('transparent')!.a, 0);
});

test('rejects non-colors', () => {
  for (const c of ['currentcolor', 'inherit', 'var(--x)', 'rgb(var(--x))', '#ggg', '#12345', 'notacolor', 'rgb(1 2)']) {
    assert.equal(parseColor(c), null, c);
  }
});

test('format round-trips sRGB colors', () => {
  for (const c of ['#262624', '#ff6600', '#0066cc', '#123456']) assert.equal(formatColor(parseColor(c)!), c);
  assert.equal(formatColor(parseColor('rgba(10, 20, 30, 0.5)')!), 'rgb(10 20 30 / 0.5)');
});

test('white background becomes the theme base (#262624 for Graphite)', () => {
  assert.equal(rewriteValue('#fff', 'bg', ctx()), '#262624');
});

test('black text becomes light, gray text stays dimmer than black text', () => {
  const black = L(rewriteValue('#000', 'text', ctx()));
  const gray = L(rewriteValue('#666', 'text', ctx()));
  assert.ok(black > 0.9, `black → ${black}`);
  assert.ok(gray < black && gray > 0.6, `gray → ${gray}`);
});

test('white text on a dark element stays light', () => {
  assert.ok(L(rewriteValue('#fff', 'text', ctx())) > 0.9);
});

test('light gray fills become slightly raised surfaces, dark surfaces stay dark', () => {
  const base = L(rewriteValue('#fff', 'bg', ctx()));
  const fill = L(rewriteValue('#f2f2f2', 'bg', ctx()));
  const footer = L(rewriteValue('#222', 'bg', ctx()));
  assert.ok(fill > base && fill < base + 0.06, `fill ${fill}`);
  assert.ok(footer < base, `footer ${footer}`);
});

test('accent colors keep their hue (orange stays orange)', () => {
  for (const role of ['bg', 'text', 'border', 'accent'] as const) {
    const out = parseColor(rewriteValue('#ff6600', role, ctx()))!;
    near(out.h, parseColor('#ff6600')!.h, 6);
    assert.ok(out.c > 0.12, `${role}: chroma ${out.c}`);
  }
});

test('dark link blue becomes a lighter blue that is readable on dark', () => {
  const out = parseColor(rewriteValue('#0066cc', 'text', ctx()))!;
  assert.ok(out.l >= 0.7, `l ${out.l}`);
  near(out.h, 256, 8);
});

test('pastel backgrounds become dark tinted surfaces', () => {
  const out = parseColor(rewriteValue('#fff3cd', 'bg', ctx()))!;
  assert.ok(out.l < 0.4, `l ${out.l}`);
  assert.ok(out.c > 0.02, `c ${out.c}`);
});

test('subtle black overlays turn into subtle light overlays; backdrops stay dark', () => {
  const hover = parseColor(rewriteValue('rgba(0,0,0,0.05)', 'bg', ctx()))!;
  const backdrop = parseColor(rewriteValue('rgba(0,0,0,0.5)', 'bg', ctx()))!;
  assert.ok(hover.l > 0.9 && hover.a === 0.05);
  assert.ok(backdrop.l < 0.1 && backdrop.a === 0.5);
});

test('rewrites colors inside gradients and shadows, leaves urls alone', () => {
  const v = rewriteValue('url("a#fff.png"), linear-gradient(to bottom, #fff 0%, rgba(255,255,255,0) 100%)', 'bg', ctx());
  assert.ok(v.startsWith('url("a#fff.png"), linear-gradient(to bottom, #262624 0%'), v);
  assert.equal(rewriteValue('0 1px 2px rgba(0,0,0,.1)', 'shadow', ctx()), '0 1px 2px rgb(0 0 0 / 0.125)');
  assert.equal(rewriteValue('10px solid', 'border', ctx()), '10px solid');
});

test('var() usages point at role copies with the original as fallback', () => {
  assert.equal(rewriteValue('var(--x)', 'bg', ctx()), 'var(--dk-b-x, var(--x))');
  assert.equal(rewriteValue('var(--x, #fff)', 'text', ctx()), `var(--dk-t-x, var(--x, ${rewriteValue('#fff', 'text', ctx())}))`);
  assert.equal(rewriteValue('rgb(var(--c) / .5)', 'border', ctx()), 'rgb(var(--dk-l-c, var(--c)) / .5)');
});

test('custom properties get role copies; non-colors are skipped', () => {
  const decls = mirrorCustomProperty('--gray-900', '#111827', ctx())!;
  const names = decls.map(([n]) => n);
  assert.deepEqual(names, ['--gray-900', '--dk-b-gray-900', '--dk-t-gray-900', '--dk-l-gray-900']);
  const map = Object.fromEntries(decls);
  assert.ok(L(map['--dk-b-gray-900']) < 0.3, 'dark as background');
  assert.ok(L(map['--dk-t-gray-900']) > 0.85, 'light as text');
  assert.equal(mirrorCustomProperty('--space', '4px', ctx()), null);
  assert.equal(mirrorCustomProperty('--font', 'Inter, sans-serif', ctx()), null);
});

test('channel triplets (Bootstrap, Tailwind 3, shadcn) are transformed in place', () => {
  const map = (n: string, v: string) => Object.fromEntries(mirrorCustomProperty(n, v, ctx())!);
  assert.equal(map('--bs-body-bg-rgb', '255, 255, 255')['--dk-b-bs-body-bg-rgb'], '38, 38, 36');
  assert.equal(map('--c', '255 255 255')['--dk-b-c'], '38 38 36');
  const hsl = map('--background', '0 0% 100%')['--background'];
  assert.match(hsl, /^[\d.]+ [\d.]+% [\d.]+%$/);
});

test('role hints from custom property names', () => {
  assert.equal(roleFromName('--card-foreground'), 'text');
  assert.equal(roleFromName('--color-base-content'), 'text');
  assert.equal(roleFromName('--bg-subtle'), 'bg');
  assert.equal(roleFromName('--border-default'), 'border');
  assert.equal(roleFromName('--primary'), 'auto');
});

test('every theme keeps text readable on its base (WCAG contrast ≥ 7)', () => {
  const lum = (css: string) => {
    const [r, g, b] = css.match(/[0-9a-f]{2}/g)!.map((h) => {
      const v = parseInt(h, 16) / 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  for (const theme of ['graphite', 'dim', 'midnight', 'slate', 'adaptive'] as const) {
    const p = buildPalette({ ...DEFAULT_SETTINGS, theme }, 1, 30);
    const bg = formatColor(transformOklch(parseColor('#fff')!, 'bg', p));
    const fg = formatColor(transformOklch(parseColor('#000')!, 'text', p));
    const ratio = (lum(fg) + 0.05) / (lum(bg) + 0.05);
    assert.ok(ratio >= 7, `${theme}: ${ratio.toFixed(2)}`);
  }
});

test('raised surfaces (cards, menus) are a step lighter than the page; colors are left alone', () => {
  const page = transformOklch(parseColor('#fff')!, 'bg', palette);
  const card = transformOklch(parseColor('#fff')!, 'raised', palette);
  near(card.l - page.l, 0.042, 0.005);
  const orange = transformOklch(parseColor('#ff6a00')!, 'raised', palette);
  near(orange.l, transformOklch(parseColor('#ff6a00')!, 'bg', palette).l, 0.001);
});

test('dimming layers behind dialogs stay dark instead of turning into a light haze', () => {
  const gray = transformOklch(parseColor('rgb(106,106,107)')!, 'scrim', palette);
  assert.ok(gray.l <= 0.12, `scrim ${gray.l}`);
  const black = transformOklch(parseColor('rgba(0,0,0,.2)')!, 'shadow', palette);
  assert.ok(black.l < 0.1);
  // A frosted white bar stays a (translucent) dark surface.
  const frosted = transformOklch(parseColor('rgba(255,255,255,.85)')!, 'scrim', palette);
  near(frosted.l, palette.base, 0.02);
});

test('drop shadows count as elevation, rings and inset shadows do not', async () => {
  const { isElevation } = await import('../src/content/mirror.ts');
  assert.ok(isElevation('0 4px 12px rgba(0, 0, 0, 0.15)'));
  assert.ok(isElevation('rgba(0, 0, 0, 0.1) 0px 1px 3px 0px, rgba(0, 0, 0, 0.06) 0px 1px 2px 0px'));
  assert.ok(!isElevation('none'));
  assert.ok(!isElevation('0 0 0 2px #3b82f6'));
  assert.ok(!isElevation('inset 0 2px 6px rgba(0,0,0,.2)'));
  assert.ok(!isElevation('rgb(0 0 0 / 0.5) 0px 0px 0px 1px'));
});

test('the Adaptive theme tints grays with the site brand hue, or falls back to Graphite', () => {
  const adaptive = { ...DEFAULT_SETTINGS, theme: 'adaptive' as const };
  const branded = buildPalette(adaptive, 1, 262);
  assert.equal(branded.hue, 262);
  assert.ok(branded.tint > 0.01);
  const plain = buildPalette(adaptive, 1, null);
  assert.equal(plain.tint, buildPalette(DEFAULT_SETTINGS).tint);
  // Other themes ignore the brand color.
  assert.equal(buildPalette(DEFAULT_SETTINGS, 1, 262).hue, palette.hue);
});

test('detects class and attribute based dark theme selectors', async () => {
  const { classThemeKey } = await import('../src/content/mirror.ts');
  assert.equal(classThemeKey('.dark .card'), 'class:dark');
  assert.equal(classThemeKey('html.dark body'), 'class:dark');
  assert.equal(classThemeKey('&:where(.dark, .dark *)'), 'class:dark');
  assert.equal(classThemeKey('.dark\\:bg-gray-900:is(.dark *)'), 'class:dark');
  assert.equal(classThemeKey('.dark\\:bg-gray-900'), null);
  assert.equal(classThemeKey('.btn-dark'), null);
  assert.equal(classThemeKey("html[data-theme='dark'] .navbar"), 'attr:data-theme=dark');
  assert.equal(classThemeKey('[data-bs-theme=dark]'), 'attr:data-bs-theme=dark');
  assert.equal(classThemeKey('[data-md-color-scheme="slate"]'), 'attr:data-md-color-scheme=slate');
  assert.equal(classThemeKey('.darkness'), null);
});

test('image classifier sorts artwork, mixed logos and photo cut-outs', async () => {
  const { classify } = await import('../src/color/pixels.ts');
  const img = (pixel: (i: number) => [number, number, number, number]) => {
    const data = new Uint8ClampedArray(96 * 96 * 4);
    for (let i = 0; i < 96 * 96; i++) data.set(pixel(i), i * 4);
    return data;
  };
  const kind = (pixel: (i: number) => [number, number, number, number]) => classify(img(pixel)).kind;
  // Black wordmark: a third of the pixels black, the rest transparent.
  assert.equal(kind((i) => (i % 3 === 0 ? [0, 0, 0, 255] : [0, 0, 0, 0])), 'invert');
  // Black text next to a bright brand mark: recolor, keeping the brand color.
  assert.equal(kind((i) => (i % 3 === 0 ? [0, 0, 0, 255] : i % 3 === 1 ? [40, 200, 255, 255] : [0, 0, 0, 0])), 'recolor');
  // Bright colorful logo on transparent background stays.
  assert.equal(kind((i) => (i % 3 === 0 ? [230, 60, 20, 255] : [0, 0, 0, 0])), 'keep');
  // Opaque photo-like image (no transparency).
  assert.equal(kind((i) => [i % 255, 80, 40, 255]), 'keep');
  // White shape on transparent background: a decoration that may need darkening.
  assert.equal(kind((i) => (i % 3 === 0 ? [246, 247, 247, 255] : [0, 0, 0, 0])), 'light');
  // Cut-out photo of a dark product: many shades of dark gray.
  assert.equal(kind((i) => (i % 2 === 0 ? [(i * 7) % 90, (i * 5) % 90, (i * 3) % 90, 255] : [0, 0, 0, 0])), 'tile');
  // Cut-out 3D render in dark blues: made for colored backgrounds, no tile.
  assert.equal(kind((i) => (i % 2 === 0 ? [(i * 3) % 30, 20 + ((i * 5) % 50), 90 + ((i * 7) % 110), 255] : [0, 0, 0, 0])), 'keep');
});

test('SVG recoloring lifts dark ink, keeps brand colors and fills in the default black', async () => {
  const { recolorSvg, decodeSvgDataUrl, svgSize } = await import('../src/color/svg.ts');
  const { parseColor } = await import('../src/color/parse.ts');
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="20"><style>.t{fill:#111}</style>' +
    '<path class="t" d="M0 0h10v10z"/><path fill="#324fff" d="M0 0h5v5z"/><path style="stroke:#000;fill:#fff" d="M1 1"/></svg>';
  const out = recolorSvg(svg, palette, { mapLight: false });
  const colors = [...out.matchAll(/(?:fill|stroke)[:=]"?(#[0-9a-f]{6}|rgb\([^)]*\))/gi)].map((m) => parseColor(m[1])!);
  // .t text color and the black stroke became light
  assert.ok(colors[0].l > 0.8, 'class fill lifted');
  assert.ok(out.includes('fill="#'), 'root default fill added');
  const brand = parseColor(/fill="(#[0-9a-f]{6})" d="M0 0h5/.exec(out)![1])!;
  assert.ok(brand.c > 0.15 && Math.abs(brand.h - parseColor('#324fff')!.h) < 15, 'brand blue keeps its hue');
  assert.ok(out.includes('fill:#fff') || /fill:#f/.test(out), 'white kept without mapLight');
  assert.ok(!recolorSvg(svg, palette, { mapLight: true }).includes('fill:#fff'), 'white darkened with mapLight');
  assert.equal(svgSize('<svg viewBox="0 0 528 416">'), 528);
  assert.equal(decodeSvgDataUrl('data:image/svg+xml,%3Csvg%3E'), '<svg>');
  assert.equal(decodeSvgDataUrl('data:image/svg+xml;base64,' + btoa('<svg/>')), '<svg/>');
});

test('inline SVG images inside CSS values are recolored, other URLs untouched', async () => {
  const { rewriteValue, createContext } = await import('../src/color/value.ts');
  const ctx = createContext(palette);
  const css = rewriteValue('url("data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22%3E%3Cpath fill=%22%23222%22/%3E%3C/svg%3E")', 'bg', ctx);
  const inner = decodeURIComponent(css.slice(css.indexOf(',') + 1, -2));
  assert.ok(!inner.includes('#222'), 'dark icon color inside a CSS data URL was mapped');
  assert.equal(rewriteValue('url(foo.png)', 'bg', ctx), 'url(foo.png)');
});

test('schedule windows, including ones that cross midnight', async () => {
  const { scheduleState } = await import('../src/shared/settings.ts');
  const at = (h: number, m = 0) => new Date(2026, 0, 1, h, m);
  const night = { ...DEFAULT_SETTINGS, schedule: 'time' as const, scheduleFrom: '19:00', scheduleTo: '07:00' };
  assert.equal(scheduleState(night, at(22)).active, true);
  assert.equal(scheduleState(night, at(3)).active, true);
  assert.equal(scheduleState(night, at(12)).active, false);
  assert.equal(scheduleState(night, at(18, 30)).nextChangeMs, 30 * 60000);
  const day = { ...night, scheduleFrom: '08:00', scheduleTo: '17:00' };
  assert.equal(scheduleState(day, at(9)).active, true);
  assert.equal(scheduleState(day, at(20)).active, false);
  assert.equal(scheduleState({ ...night, schedule: 'system' }, at(12), true).active, true);
  assert.equal(scheduleState(DEFAULT_SETTINGS, at(12)).active, true);
});

test('contrast ratio matches WCAG and picks readable ink', async () => {
  const { contrast, inks } = await import('../src/content/contrast.ts');
  near(contrast(parseColor('#fff')!, parseColor('#000')!), 21, 0.05);
  near(contrast(parseColor('#777')!, parseColor('#fff')!), 4.48, 0.05);
  const k = inks(palette);
  // Bright yellow button: dark ink; dark red bar: light ink.
  const yellow = transformOklch(parseColor('#ffd814')!, 'bg', palette);
  assert.ok(contrast(k.dark, yellow) > contrast(k.light, yellow));
  const red = parseColor('rgb(119,7,0)')!;
  assert.ok(contrast(k.light, red) >= 7);
});

test('vivid fills keep their punch, signal yellow stays bright', () => {
  const yellow = transformOklch(parseColor('#ffd814')!, 'bg', palette);
  assert.ok(yellow.l > 0.72 && yellow.c > 0.12, `${yellow.l} ${yellow.c}`);
  const orange = transformOklch(parseColor('#ff6a00')!, 'bg', palette);
  near(orange.l, L('#ff6a00'), 0.01);
});

test('Tailwind 3 colors with a variable alpha are mapped, the alpha kept', () => {
  const out = rewriteValue('rgb(255 255 255/var(--tw-bg-opacity))', 'bg', ctx());
  assert.match(out, /^rgb\(\d+ \d+ \d+ \/ var\(--dk-b-tw-bg-opacity, var\(--tw-bg-opacity\)\)\)$/);
  near(L(out.replace(/\/.*\)$/, ')')), palette.base, 0.01);
  const text = rewriteValue('rgba(17, 24, 39, var(--tw-text-opacity))', 'text', ctx());
  assert.ok(L(text.replace(/\/.*\)$/, ')')) > 0.85, text);
});

test('vivid color tokens that stay as fills still get a light text copy', () => {
  const decls = mirrorCustomProperty('--tongue-100', '#015999', ctx());
  assert.ok(decls, 'token must be mirrored');
  const text = decls!.find(([n]) => n === '--dk-t-tongue-100')![1];
  assert.ok(L(text) >= 0.75, text);
});

test('badge logos with white lettering on a plate are kept as they are', async () => {
  const { classify } = await import('../src/color/pixels.ts');
  const w = 96;
  const h = 32;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      if (x < 4 || x > 91 || y < 3 || y > 28) continue; // transparent margin
      const plate: [number, number, number] = x < 48 ? [223, 0, 0] : [0, 0, 0];
      // white letters: thin vertical strokes inside the plate
      const letter = y > 9 && y < 22 && x % 6 < 2;
      data.set(letter ? [255, 255, 255, 255] : [...plate, 255], i);
    }
  }
  assert.equal(classify(data, w).kind, 'keep');
  // The same black plate without letters is plain dark artwork: recolor/invert.
  const plain = data.map((v, i) => (i % 4 === 3 ? v : v === 255 ? 0 : v));
  assert.notEqual(classify(plain, w).kind, 'keep');
});

test('body theme classes are switched on <body>', async () => {
  const { classThemeKey } = await import('../src/content/mirror.ts');
  assert.equal(classThemeKey('body.dark-mode .header'), 'class:dark-mode@body');
  assert.equal(classThemeKey('html.theme-dark'), 'class:theme-dark');
  assert.equal(classThemeKey('.dark .card'), 'class:dark');
});

test('prefixed theme classes count as switches', async () => {
  const { classThemeKey } = await import('../src/content/mirror.ts');
  assert.equal(classThemeKey('html.skin-theme-clientpref-night .vector-header'), 'class:skin-theme-clientpref-night');
  assert.equal(classThemeKey('.color-scheme-dark a'), 'class:color-scheme-dark');
  assert.equal(classThemeKey('.darkened'), null);
  assert.equal(classThemeKey('.btn-dark'), null);
});

test('a background shorthand that is only a color variable becomes background-color', async () => {
  const { colorOnlyBackgrounds } = await import('../src/content/sheets.ts');
  assert.equal(
    colorOnlyBackgrounds('.a{background:var(--bg,#FFF);background-image:url(x.svg)}'),
    '.a{background-color:var(--bg,#FFF);background-image:url(x.svg)}',
  );
  assert.equal(colorOnlyBackgrounds('.b{background:var(--bg) no-repeat}'), '.b{background:var(--bg) no-repeat}');
  assert.equal(colorOnlyBackgrounds('.c{background:var(--x, url(a.png))}'), '.c{background:var(--x, url(a.png))}');
});

test('relative url()s from a CDN stylesheet become absolute', async () => {
  const { absoluteUrls } = await import('../src/content/sheets.ts');
  const base = 'https://cdn.example/style/day/a.css';
  assert.equal(absoluteUrls('.h{background-image:url("../../img/x.svg")}', base), '.h{background-image:url("https://cdn.example/img/x.svg")}');
  assert.equal(absoluteUrls('.h{background:url(data:image/png;base64,AA)}', base), '.h{background:url(data:image/png;base64,AA)}');
  assert.equal(absoluteUrls('.h{mask:url(#m)}', base), '.h{mask:url(#m)}');
});

test('variables that clear a color are repeated, so the color they override stays away', () => {
  const decls = Object.fromEntries(mirrorCustomProperty('--button-background', 'transparent', ctx())!);
  assert.equal(decls['--button-background'], 'transparent');
  assert.equal(decls['--dk-b-button-background'], 'transparent');
  assert.equal(Object.fromEntries(mirrorCustomProperty('--card-shadow', 'none', ctx())!)['--dk-s-card-shadow'], 'none');
  assert.equal(mirrorCustomProperty('--appearance', 'none', ctx()), null);
});

test('light-dark() is reduced to its mapped light value', () => {
  const out = rewriteValue('light-dark(#fff, #0000ff)', 'bg', ctx());
  assert.ok(!out.includes('light-dark'), out);
  near(L(out), palette.base, 0.02);
});

test('a picture grid tells light from dark, solid from see-through, and paper from pictures', async () => {
  const { coverAt, coverGrid, isPaper, GRID } = await import('../src/color/pixels.ts');
  const n = 16;
  const paint = (f: (x: number, y: number) => number[]) => {
    const d = new Uint8ClampedArray(n * n * 4);
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) d.set(f(x, y), (y * n + x) * 4);
    return coverGrid(d, n);
  };
  const half = paint((x) => (x < n / 2 ? [255, 255, 255, 255] : [0, 0, 0, 0]));
  assert.equal(half.length, GRID * GRID * 2);
  assert.deepEqual(coverAt(half, 0.1, 0.5), { l: 1, a: 1 });
  assert.equal(coverAt(half, 0.9, 0.5).a, 0);
  assert.equal(isPaper(half), false);
  assert.equal(isPaper(paint(() => [235, 244, 250, 255])), true);
  assert.equal(isPaper(paint((x, y) => (x === 0 && y < 4 ? [20, 20, 20, 255] : [255, 255, 255, 255]))), false);
});

test('background layers split at top-level commas only', async () => {
  const { splitLayers } = await import('../src/content/backdrop.ts');
  assert.equal(splitLayers('linear-gradient(rgb(0, 0, 0), rgba(0, 0, 0, 0)), url("a,b.png")').length, 2);
});

test('large square SVG art is decoration, wide wordmarks are not', async () => {
  const { isDecoration } = await import('../src/color/svg.ts');
  assert.equal(isDecoration('<svg width="600" height="500"></svg>'), true);
  assert.equal(isDecoration('<svg width="600" height="80"></svg>'), false);
});

test('the original text color survives the mirror, at least as light or dark', async () => {
  const { originalColorValue, readOriginalColor } = await import('../src/content/mirror.ts');
  const read = (v: string) => readOriginalColor(v, palette.base);
  assert.deepEqual(read(originalColorValue('#123456', ctx())), { color: parseColor('#123456'), exact: true });
  assert.equal(read('').color!.l, 0);
  const via = originalColorValue('var(--x)', ctx());
  const resolved = (x: string) => read(via.replace(/var\(.*\)/, rewriteValue(x, 'bg', ctx())));
  assert.ok(resolved('#fff').color!.l > 0.9);
  assert.ok(resolved('#111').color!.l < 0.3);
  assert.equal(resolved('#111').exact, false);
});

test('the area of SVG plates is told from their attributes', async () => {
  const { shapeArea } = await import('../src/color/svg.ts');
  const el = (tagName: string, a: Record<string, string>) => shapeArea({ tagName, getAttribute: (n: string) => a[n] ?? null });
  assert.equal(el('rect', { width: '20', height: '10' }), 200);
  assert.equal(el('path', { d: 'M0 0h24v24H0z' }), 576);
  assert.equal(el('path', { d: 'M2,0H22a2 2 0 0 1 2 2V22a2,2,0,0,1-2,2H2a2 2 0 01-2-2V2A2 2 0 012 0z' }), 576);
  assert.equal(el('path', { d: 'M1 1' + 'l1 1'.repeat(400) }), 0);
});

test('gradient text is colored like text, not like a surface', async () => {
  const { mirrorDeclarations } = await import('../src/content/mirror.ts');
  const props: Record<string, string> = { 'background-image': 'linear-gradient(#202020, #8f8f8f)', 'background-clip': 'text' };
  const names = Object.keys(props);
  const style = Object.assign([...names], { getPropertyValue: (n: string) => props[n] ?? '', getPropertyPriority: () => '' });
  const { text } = mirrorDeclarations(style as unknown as CSSStyleDeclaration, ctx());
  const first = /linear-gradient\((#[0-9a-f]+)/.exec(text)![1];
  assert.ok(L(first) > 0.8, text);
  assert.ok(text.includes('background-clip:text'));
});

test('stylesheets only define the variable copies something uses', async () => {
  const { renderTree } = await import('../src/content/mirror.ts');
  const { references } = await import('../src/color/value.ts');
  const rule = (head: string, vars: [string, string][], text = '') => ({ head, vars: vars.map(([n, v]) => [n, v, ''] as [string, string, string]), text, kids: null });
  const tree = [
    { head: '@media print', vars: null, text: '', kids: [rule(':root', [['--unused', 'var(--white)']])] },
    rule(':root', [['--white', '#fff'], ['--space', '4px'], ['--card', 'var(--white)']]),
    rule('.card', [], 'background-color:var(--dk-b-card, var(--card));'),
  ];
  const live = new Set(['--dk-b-card', '--dk-b-white']);
  const { text, omitted } = renderTree(tree, live, ctx());
  assert.ok(text.includes('--dk-b-card:var(--dk-b-white, var(--white));'), text);
  assert.ok(text.includes('--dk-b-white:#262624'), text);
  assert.ok(!text.includes('--dk-t-') && !text.includes('--dk-l-') && !text.includes('--space') && !text.includes('unused'), text);
  assert.ok(!text.includes('@media print'), 'rules left without content are dropped');
  assert.ok((omitted.get('--white') ?? 0) & 4, 'the text copy is noted as missing');
  assert.deepEqual(references('var(--dk-b-a, var(--a, #fff)) solid var(--w)'), ['--dk-b-a', '--w']);
});
