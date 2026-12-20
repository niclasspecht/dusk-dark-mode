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
  for (const theme of ['graphite', 'dim', 'midnight'] as const) {
    const p = buildPalette({ ...DEFAULT_SETTINGS, theme });
    const bg = formatColor(transformOklch(parseColor('#fff')!, 'bg', p));
    const fg = formatColor(transformOklch(parseColor('#000')!, 'text', p));
    const ratio = (lum(fg) + 0.05) / (lum(bg) + 0.05);
    assert.ok(ratio >= 7, `${theme}: ${ratio.toFixed(2)}`);
  }
});
