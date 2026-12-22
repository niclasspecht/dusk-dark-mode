import type { Oklch } from '../color/convert.ts';
import { parseColor } from '../color/parse.ts';
import type { Role } from '../color/transform.ts';
import { COPIES, copyName, customCopy, references, rewriteValue, type RewriteContext } from '../color/value.ts';

/**
 * Builds the dark "mirror" of a stylesheet: for every rule that sets a color,
 * a rule with the same selector and the transformed colors. Mirrors are
 * applied after all page styles, so with equal specificity they win, while
 * the page's own cascade (specificity, !important, media queries, layers)
 * stays intact.
 *
 * It also collects the page's own dark theme (rules inside
 * `@media (prefers-color-scheme: dark)`) so it can be switched on instead of
 * synthesizing one.
 */

export const PROP_ROLES: ReadonlyMap<string, Role> = new Map<string, Role>([
  ['color', 'text'],
  ['background-color', 'bg'],
  ['background-image', 'bg'],
  ['border-top-color', 'border'],
  ['border-right-color', 'border'],
  ['border-bottom-color', 'border'],
  ['border-left-color', 'border'],
  ['border-block-start-color', 'border'],
  ['border-block-end-color', 'border'],
  ['border-inline-start-color', 'border'],
  ['border-inline-end-color', 'border'],
  ['outline-color', 'border'],
  ['column-rule-color', 'border'],
  ['text-decoration-color', 'text'],
  ['text-emphasis-color', 'text'],
  ['caret-color', 'text'],
  ['-webkit-text-fill-color', 'text'],
  ['-webkit-text-stroke-color', 'text'],
  ['fill', 'text'],
  ['stroke', 'text'],
  ['stop-color', 'bg'],
  ['flood-color', 'bg'],
  ['box-shadow', 'shadow'],
  ['text-shadow', 'shadow'],
  ['accent-color', 'accent'],
  ['scrollbar-color', 'border'],
]);

/** Properties that may hold an inline SVG image; mirrored only when that image changed. */
const URL_PROPS: ReadonlyMap<string, Role> = new Map<string, Role>([
  ['content', 'text'],
  ['list-style-image', 'text'],
  ['border-image-source', 'border'],
]);

/** Blend modes that make content darker the darker its backdrop is. */
const DARKENING_BLEND = /^(multiply|darken|color-burn|luminosity)$/;

/**
 * When a shorthand contains var(), the browser cannot split it into
 * longhands until computed time, so the longhand reads as ''. In that case
 * the shorthand itself is mirrored.
 */
const SHORTHANDS_FOR: Record<string, [string, Role][]> = {
  'background-color': [['background', 'bg']],
  'background-image': [['background', 'bg']],
  'outline-color': [['outline', 'border']],
  'text-decoration-color': [['text-decoration', 'text']],
  'column-rule-color': [['column-rule', 'border']],
};
for (const side of ['top', 'right', 'bottom', 'left', 'block-start', 'block-end', 'inline-start', 'inline-end']) {
  const axis = side.split('-')[0];
  SHORTHANDS_FOR[`border-${side}-color`] = [
    ['border', 'border'],
    ['border-color', 'border'],
    [`border-${side}`, 'border'],
    ...(axis === 'block' || axis === 'inline' ? ([[`border-${axis}`, 'border']] as [string, Role][]) : []),
  ];
}

const LENGTH = /(-?\d*\.?\d+)(px|rem|em)?/g;

/**
 * Whether a box-shadow lifts the box off the page (a blurred outer shadow),
 * as opposed to focus rings, hairlines and inset shadows.
 */
export function isElevation(shadow: string): boolean {
  if (!shadow || shadow === 'none') return false;
  let depth = 0;
  let start = 0;
  const parts: string[] = [];
  for (let i = 0; i <= shadow.length; i++) {
    const ch = shadow[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if ((ch === ',' && depth === 0) || i === shadow.length) {
      parts.push(shadow.slice(start, i));
      start = i + 1;
    }
  }
  return parts.some((part) => {
    if (/\binset\b/.test(part) || part.includes('var(')) return false;
    // Drop color functions so their numbers aren't read as lengths.
    const lengths = part.replace(/[a-z-]+\([^)]*\)/gi, '').match(LENGTH) ?? [];
    return lengths.length >= 3 && parseFloat(lengths[2]) >= 2;
  });
}

const clipsToText = (style: CSSStyleDeclaration) => style.getPropertyValue('background-clip') === 'text';

/**
 * Role for the background of a declaration block. Cards, menus and sticky
 * bars with a drop shadow become raised surfaces. Fixed layers are often
 * modal backdrops: a translucent black there must stay dark (the shadow
 * mapping), not turn into a light haze; with reduced opacity they are
 * dimming layers (scrim).
 */
export function backgroundRole(style: CSSStyleDeclaration, backdrop = false): Role {
  // Gradient text: the background only shows through the letters.
  if (clipsToText(style)) return 'text';
  if (isElevation(style.getPropertyValue('box-shadow'))) return 'raised';
  const fixed = style.getPropertyValue('position') === 'fixed';
  const opacity = style.getPropertyValue('opacity');
  if (backdrop || (fixed && opacity !== '' && parseFloat(opacity) < 1)) return 'scrim';
  return fixed ? 'shadow' : 'bg';
}

/**
 * The page's own text color travels along as a custom property: it inherits
 * exactly like `color`, so the original color of any element can be read
 * from its computed style without switching Dusk off (which costs two style
 * recalculations of the whole page).
 */
export const ORIGINAL_COLOR = '--dk-oc';

/**
 * What a masked element's fill would be as a surface. Masks mostly draw icons
 * (filled like text), but some cut large pale shapes into a section's
 * background: those take this color instead (see icons.ts).
 */
export const MASK_SHADE = '--dk-mk';

export function originalColorValue(value: string, ctx: RewriteContext): string {
  if (/^currentcolor$/i.test(value.trim())) return 'inherit';
  // The page was light: light-dark() stood for its first value.
  const light = /^\s*light-dark\(\s*((?:[^(),]|\([^()]*\))+),/i.exec(value);
  if (light) value = light[1].trim();
  // Custom properties are rewritten by Dusk too: var() would resolve to the
  // dark theme's value. Its background copy still tells light from dark.
  return value.includes('var(') ? `${VIA_BACKGROUND} ${rewriteValue(value, 'bg', ctx)}` : value;
}

/** Marks an original color known only through its value as a dark theme background. */
const VIA_BACKGROUND = 'bg';

/**
 * Read ORIGINAL_COLOR back. `exact` is false when only light or dark is
 * certain: as a background, light colors became the page's base or lighter,
 * dark ones ended up below it (see bgLightness).
 */
export function readOriginalColor(value: string, base: number): { color: Oklch | null; exact: boolean } {
  value = value.trim();
  // Nothing set anywhere up the tree: the browser default, black.
  if (!value) return { color: { l: 0, c: 0, h: 0, a: 1 }, exact: true };
  if (!value.startsWith(`${VIA_BACKGROUND} `)) return { color: parseColor(value), exact: true };
  const c = parseColor(value.slice(VIA_BACKGROUND.length + 1));
  if (!c || c.c >= 0.08) return { color: c, exact: false };
  return { color: { l: c.l >= base - 0.005 ? 0.95 : 0.2, c: 0, h: 0, a: c.a }, exact: false };
}

/** A custom property declaration; which copies of it are written is decided per page (see renderTree). */
type VarDecl = [name: string, value: string, important: string];

export interface DeclResult {
  text: string;
  vars: VarDecl[] | null;
  /** Variables the text refers to. */
  refs: string[];
  lightDark: number;
  /** 1 = the rule draws an icon through a mask, 2 = through a background image URL. */
  icon: 0 | 1 | 2;
}

/** Mirror the color declarations of one style declaration block. */
export function mirrorDeclarations(style: CSSStyleDeclaration, ctx: RewriteContext, backdrop = false): DeclResult {
  let text = '';
  let vars: VarDecl[] | null = null;
  let lightDark = 0;
  let pendingShorthands: Set<string> | null = null;
  // Mask icons are painted with their background color: treat it like text.
  // (A shorthand containing var() leaves its longhands empty.)
  const mask =
    style.getPropertyValue('mask-image') ||
    style.getPropertyValue('-webkit-mask-image') ||
    style.getPropertyValue('mask') ||
    style.getPropertyValue('-webkit-mask');
  // Only a real image counts; resets like `mask-image: unset` don't draw anything.
  const masked = /url\(|gradient\(|var\(/.test(mask);
  let icon: DeclResult['icon'] = masked ? 1 : 0;
  const bgRole = backgroundRole(style, backdrop);
  for (let i = 0; i < style.length; i++) {
    const prop = style[i];
    if (prop.charCodeAt(0) === 45 && prop.charCodeAt(1) === 45) {
      const value = style.getPropertyValue(prop);
      (vars ??= []).push([prop, value, style.getPropertyPriority(prop) ? '!important' : '']);
      if (value.includes('light-dark(')) lightDark++;
      continue;
    }
    let role = PROP_ROLES.get(prop);
    if (!role) {
      const urlRole = URL_PROPS.get(prop);
      if (urlRole) {
        const value = style.getPropertyValue(prop);
        if (value.includes('data:image/svg')) {
          const out = rewriteValue(value, urlRole, ctx);
          if (out !== value) text += `${prop}:${out}${style.getPropertyPriority(prop) ? '!important' : ''};`;
        }
      } else if (prop === 'mix-blend-mode' && DARKENING_BLEND.test(style.getPropertyValue(prop))) {
        // Designed to drop a white image background on a light page; on a dark one it buries the image.
        text += `mix-blend-mode:normal${style.getPropertyPriority(prop) ? '!important' : ''};`;
      }
      continue;
    }
    if (prop === 'background-color' || prop === 'background-image') role = masked ? 'text' : bgRole;
    const value = style.getPropertyValue(prop);
    if (prop === 'background-image' && !icon && value.includes('url(') && !value.includes('data:image/svg')) icon = 2;
    if (!value) {
      if (SHORTHANDS_FOR[prop]) (pendingShorthands ??= new Set()).add(prop);
      continue;
    }
    if (value.includes('light-dark(')) lightDark++;
    const imp = style.getPropertyPriority(prop) ? '!important' : '';
    text += `${prop}:${rewriteValue(value, role, ctx)}${imp};`;
    if (masked && prop === 'background-color') text += `${MASK_SHADE}:${rewriteValue(value, 'bg', ctx)}${imp};`;
    if (prop === 'color') text += `${ORIGINAL_COLOR}:${originalColorValue(value, ctx)}${imp};`;
  }
  if (pendingShorthands) {
    const done = new Set<string>();
    for (const prop of pendingShorthands) {
      for (const [shorthand, role] of SHORTHANDS_FOR[prop]) {
        if (done.has(shorthand)) continue;
        const value = style.getPropertyValue(shorthand);
        if (!value || !value.includes('var(')) continue;
        done.add(shorthand);
        const imp = style.getPropertyPriority(shorthand) ? '!important' : '';
        const r = masked ? 'text' : role === 'bg' ? bgRole : role;
        text += `${shorthand}:${rewriteValue(value, r, ctx)}${imp};`;
        if (masked && shorthand === 'background') text += `${MASK_SHADE}:${rewriteValue(value, 'bg', ctx)}${imp};`;
      }
    }
  }
  if (clipsToText(style)) {
    // Rewritten background shorthands (this rule's or another's) reset the clip.
    text += 'background-clip:text;';
    // Tailwind sets the gradient in other classes, through these variables.
    for (const v of ['stops', 'from', 'via', 'to', 'via-stops']) text += `--dk-b-tw-gradient-${v}:var(--dk-t-tw-gradient-${v});`;
  }
  return { text, vars, refs: references(text), lightDark, icon };
}

/** One mirrored rule or at-rule. */
interface TreeNode {
  head: string;
  vars: VarDecl[] | null;
  text: string;
  kids: TreeNode[] | null;
}

export interface SheetMirror {
  /** Transformed (synthetic dark theme) CSS, with the variable copies needed when it was rendered. */
  transform: string;
  /** What `transform` is rendered from; null for a mirror remembered from an earlier visit. */
  tree: TreeNode[] | null;
  /** Variables the sheet's own properties refer to. */
  refs: string[];
  /** Copies left out because nothing referred to them: property → bits by COPIES index. */
  omitted: Map<string, number>;
  /** The page's own dark-mode rules, unwrapped from their media query. */
  native: string;
  /** How much dark-mode CSS the page ships: style rules in dark media queries + light-dark() uses. */
  nativeWeight: number;
  /** False when only the page's own dark theme was collected (cheap scan), not the transform. */
  full: boolean;
  /**
   * Dark themes switched by a class or attribute on the root element
   * (Tailwind `.dark`, Docusaurus `[data-theme=dark]`, Bootstrap
   * `[data-bs-theme=dark]` …): number of selectors per switch, keyed like
   * `class:dark` or `attr:data-theme=dark`.
   */
  classThemes: Record<string, number>;
  /** Selectors of rules that draw icons via mask-image / background-image URLs. */
  maskIcons: string[];
  imageIcons: string[];
}

const CLASS_THEME =
  /\.(dark|dark-mode|dark-theme|theme-dark|night-mode|[\w-]*(?:theme|mode|scheme|color)[\w-]*[-_](?:dark|night))(?![\w\\-])/;
/** YouTube and others: a bare attribute on the root element, `html[dark]`. */
const BARE_THEME = /(?:^|[\s,(])(?:html|:root)?\[(dark)\]/;
const ATTR_THEME = /\[((?:data-)?[\w-]*(?:theme|mode|scheme|appearance)[\w-]*)\s*=\s*["']?(dark|slate|night)["']?\s*\]/;

/** Which root class/attribute switch a selector depends on, if any. */
export function classThemeKey(selector: string): string | null {
  if (!selector.includes('dark') && !selector.includes('slate') && !selector.includes('night')) return null;
  const attr = ATTR_THEME.exec(selector);
  if (attr) return `attr:${attr[1]}=${attr[2]}`;
  const cls = CLASS_THEME.exec(selector);
  if (!cls) return BARE_THEME.test(selector) ? 'attr:dark=' : null;
  // `body.dark-mode …`: the class lives on <body>, not on <html>.
  return /\bbody(?:\.[\w-]+)*$/.test(selector.slice(0, cls.index)) ? `class:${cls[1]}@body` : `class:${cls[1]}`;
}

/**
 * How much a theme rule counts. Many sites switch themes by redefining
 * their color tokens in a single rule (`html.theme-dark{--text: #fff; ...}`):
 * every few custom properties count like a selector of their own.
 */
function themeWeight(style: CSSStyleDeclaration): number {
  let vars = 0;
  for (let i = 0; i < style.length; i++) if (style[i].startsWith('--')) vars++;
  return 1 + Math.floor(vars / 4);
}

const DARK_QUERY = /\(\s*prefers-color-scheme\s*:\s*dark\s*\)/gi;
const DARK_TEST = /\(\s*prefers-color-scheme\s*:\s*dark\s*\)/i;
const LIGHT_QUERY = /\(\s*prefers-color-scheme\s*:\s*light\s*\)/i;

function groupHeader(rule: CSSRule): string | null {
  if (rule instanceof CSSMediaRule) return `@media ${rule.media.mediaText}`;
  if (rule instanceof CSSSupportsRule) return `@supports ${rule.conditionText}`;
  if (typeof CSSLayerBlockRule !== 'undefined' && rule instanceof CSSLayerBlockRule) return `@layer ${rule.name}`;
  if (typeof CSSContainerRule !== 'undefined' && rule instanceof CSSContainerRule) return `@container ${rule.conditionText}`;
  if ('cssRules' in rule) {
    // @scope, @starting-style and future grouping rules: take the prelude from the serialization.
    const css = rule.cssText;
    const brace = css.indexOf('{');
    return brace > 0 ? css.slice(0, brace).trim() : null;
  }
  return null;
}

interface WalkState {
  ctx: RewriteContext;
  cache: WeakMap<CSSRule, DeclResult>;
  native: string[];
  nativeWeight: number;
  nativeOnly: boolean;
  classThemes: Record<string, number>;
  maskIcons: string[];
  imageIcons: string[];
  refs: Set<string>;
}

function wrap(wrappers: string[], inner: string): string {
  return wrappers.map((w) => w + '{').join('') + inner + '}'.repeat(wrappers.length);
}

/**
 * Write a mirrored sheet with the variable copies in `live`. The property
 * itself is also repeated where the sheet gives it a color of its own, for
 * uses Dusk doesn't see (scripts reading chart colors).
 */
export function renderTree(tree: TreeNode[], live: ReadonlySet<string>, ctx: RewriteContext): { text: string; omitted: Map<string, number> } {
  const literal = new Set<string>();
  const find = (nodes: TreeNode[]) => {
    for (const n of nodes) {
      if (n.vars) for (const [name, value] of n.vars) if (!literal.has(name) && !value.includes('var(') && customCopy(name, value, '', ctx) !== null) literal.add(name);
      if (n.kids) find(n.kids);
    }
  };
  find(tree);
  const omitted = new Map<string, number>();
  const render = (nodes: TreeNode[]): string => {
    let out = '';
    for (const n of nodes) {
      let inner = '';
      if (n.vars) {
        for (const [name, value, imp] of n.vars) {
          for (let i = 0; i < COPIES.length; i++) {
            const as = copyName(name, COPIES[i]);
            if (live.has(as)) {
              const v = customCopy(name, value, COPIES[i], ctx);
              if (v !== null) inner += `${as}:${v}${imp};`;
              continue;
            }
            if (i === 0 && literal.has(name)) inner += `${name}:${value.includes('var(') ? value : customCopy(name, value, '', ctx) ?? value}${imp};`;
            omitted.set(name, (omitted.get(name) ?? 0) | (1 << i));
          }
        }
      }
      inner += n.text;
      if (n.kids) inner += render(n.kids);
      if (inner) out += `${n.head}{${inner}}`;
    }
    return out;
  };
  return { text: render(tree), omitted };
}

/** The custom properties a sheet defines through other variables. */
export function aliasesIn(tree: TreeNode[], add: (name: string, value: string) => void): void {
  for (const n of tree) {
    if (n.vars) for (const [name, value] of n.vars) if (value.includes('var(')) add(name, value);
    if (n.kids) aliasesIn(n.kids, add);
  }
}

function walk(rules: CSSRuleList, state: WalkState, wrappers: string[]): TreeNode[] {
  const out: TreeNode[] = [];
  const group = (head: string, kids: TreeNode[]) => {
    if (kids.length) out.push({ head, vars: null, text: '', kids });
  };
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (rule instanceof CSSStyleRule) {
      const themeKey = classThemeKey(rule.selectorText);
      if (themeKey) state.classThemes[themeKey] = (state.classThemes[themeKey] ?? 0) + themeWeight(rule.style);
      if (state.nativeOnly) {
        if (rule.cssRules?.length) walk(rule.cssRules, state, [...wrappers, rule.selectorText]);
        continue;
      }
      const nested = rule.cssRules?.length ? rule.cssRules : null;
      let decl = nested ? null : state.cache.get(rule);
      if (!decl) {
        decl = mirrorDeclarations(rule.style, state.ctx, rule.selectorText.includes('::backdrop'));
        if (!nested) state.cache.set(rule, decl);
      }
      state.nativeWeight += decl.lightDark;
      // Nested rules have relative selectors that can't be queried on their own.
      if (decl.icon && wrappers.every((w) => w.startsWith('@'))) {
        (decl.icon === 1 ? state.maskIcons : state.imageIcons).push(rule.selectorText);
      }
      for (const r of decl.refs) state.refs.add(r);
      const kids = nested ? walk(nested, state, [...wrappers, rule.selectorText]) : null;
      if (decl.text || decl.vars || kids?.length) out.push({ head: rule.selectorText, vars: decl.vars, text: decl.text, kids });
    } else if (rule instanceof CSSMediaRule && DARK_TEST.test(rule.media.mediaText)) {
      // The page's own dark theme: keep it verbatim for "native" mode.
      const condition = rule.media.mediaText.replace(DARK_QUERY, '(min-width: 0px)');
      const trivial = condition.trim() === '(min-width: 0px)';
      const inner = Array.from(rule.cssRules, (r) => r.cssText).join('');
      state.native.push(wrap(trivial ? wrappers : [...wrappers, `@media ${condition}`], inner));
      state.nativeWeight += rule.cssRules.length;
    } else if (state.nativeOnly && (rule instanceof CSSKeyframesRule || rule instanceof CSSMediaRule && LIGHT_QUERY.test(rule.media.mediaText))) {
      continue;
    } else if (rule instanceof CSSMediaRule && LIGHT_QUERY.test(rule.media.mediaText)) {
      // Light-only rules: mirror them like any others (they apply while the OS is light).
      group(`@media ${rule.media.mediaText}`, walk(rule.cssRules, state, [...wrappers, `@media ${rule.media.mediaText}`]));
    } else if (rule instanceof CSSKeyframesRule) {
      const frames: TreeNode[] = [];
      for (let k = 0; k < rule.cssRules.length; k++) {
        const frame = rule.cssRules[k] as CSSKeyframeRule;
        const d = mirrorDeclarations(frame.style, state.ctx);
        for (const r of d.refs) state.refs.add(r);
        if (d.text || d.vars) frames.push({ head: frame.keyText, vars: d.vars, text: d.text, kids: null });
      }
      group(`@keyframes ${rule.name}`, frames);
    } else if (!(rule instanceof CSSImportRule)) {
      const header = groupHeader(rule);
      if (!header) continue;
      group(header, walk((rule as CSSGroupingRule).cssRules, state, [...wrappers, header]));
    }
  }
  return out;
}

export function mirrorSheet(
  rules: CSSRuleList,
  ctx: RewriteContext,
  cache: WeakMap<CSSRule, DeclResult>,
  wrappers: string[],
  nativeOnly = false,
): SheetMirror {
  const state: WalkState = { ctx, cache, native: [], nativeWeight: 0, nativeOnly, classThemes: {}, maskIcons: [], imageIcons: [], refs: new Set() };
  let tree = walk(rules, state, []);
  for (let i = wrappers.length - 1; i >= 0 && tree.length; i--) tree = [{ head: wrappers[i], vars: null, text: '', kids: tree }];
  return {
    full: !nativeOnly,
    classThemes: state.classThemes,
    maskIcons: state.maskIcons,
    imageIcons: state.imageIcons,
    transform: '',
    tree: nativeOnly ? null : tree,
    refs: [...state.refs],
    omitted: new Map(),
    native: state.native.length ? wrap(wrappers, state.native.join('')) : '',
    nativeWeight: state.nativeWeight,
  };
}
