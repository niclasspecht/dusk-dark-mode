import type { Role } from '../color/transform.ts';
import { mirrorCustomProperty, rewriteValue, type RewriteContext } from '../color/value.ts';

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

export interface DeclResult {
  text: string;
  lightDark: number;
}

/** Mirror the color declarations of one style declaration block. */
export function mirrorDeclarations(style: CSSStyleDeclaration, ctx: RewriteContext): DeclResult {
  let text = '';
  let lightDark = 0;
  let pendingShorthands: Set<string> | null = null;
  for (let i = 0; i < style.length; i++) {
    const prop = style[i];
    if (prop.charCodeAt(0) === 45 && prop.charCodeAt(1) === 45) {
      const value = style.getPropertyValue(prop);
      const decls = mirrorCustomProperty(prop, value, ctx);
      if (!decls) continue;
      const imp = style.getPropertyPriority(prop) ? '!important' : '';
      for (const [n, v] of decls) text += `${n}:${v}${imp};`;
      if (value.includes('light-dark(')) lightDark++;
      continue;
    }
    const role = PROP_ROLES.get(prop);
    if (!role) continue;
    const value = style.getPropertyValue(prop);
    if (!value) {
      if (SHORTHANDS_FOR[prop]) (pendingShorthands ??= new Set()).add(prop);
      continue;
    }
    if (value.includes('light-dark(')) lightDark++;
    const imp = style.getPropertyPriority(prop) ? '!important' : '';
    text += `${prop}:${rewriteValue(value, role, ctx)}${imp};`;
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
        text += `${shorthand}:${rewriteValue(value, role, ctx)}${imp};`;
      }
    }
  }
  return { text, lightDark };
}

export interface SheetMirror {
  /** Transformed (synthetic dark theme) CSS. */
  transform: string;
  /** The page's own dark-mode rules, unwrapped from their media query. */
  native: string;
  /** How much dark-mode CSS the page ships: style rules in dark media queries + light-dark() uses. */
  nativeWeight: number;
  /** False when only the page's own dark theme was collected (cheap scan), not the transform. */
  full: boolean;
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
}

function wrap(wrappers: string[], inner: string): string {
  return wrappers.map((w) => w + '{').join('') + inner + '}'.repeat(wrappers.length);
}

function walk(rules: CSSRuleList, state: WalkState, wrappers: string[]): string {
  let out = '';
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (rule instanceof CSSStyleRule) {
      if (state.nativeOnly) {
        if (rule.cssRules?.length) walk(rule.cssRules, state, [...wrappers, rule.selectorText]);
        continue;
      }
      const nested = rule.cssRules?.length ? rule.cssRules : null;
      let decl = nested ? null : state.cache.get(rule);
      if (!decl) {
        decl = mirrorDeclarations(rule.style, state.ctx);
        if (!nested) state.cache.set(rule, decl);
      }
      state.nativeWeight += decl.lightDark;
      const children = nested ? walk(nested, state, [...wrappers, rule.selectorText]) : '';
      if (decl.text || children) out += `${rule.selectorText}{${decl.text}${children}}`;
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
      const inner = walk(rule.cssRules, state, [...wrappers, `@media ${rule.media.mediaText}`]);
      if (inner) out += `@media ${rule.media.mediaText}{${inner}}`;
    } else if (rule instanceof CSSKeyframesRule) {
      let frames = '';
      for (let k = 0; k < rule.cssRules.length; k++) {
        const frame = rule.cssRules[k] as CSSKeyframeRule;
        const d = mirrorDeclarations(frame.style, state.ctx).text;
        if (d) frames += `${frame.keyText}{${d}}`;
      }
      if (frames) out += `@keyframes ${rule.name}{${frames}}`;
    } else if (!(rule instanceof CSSImportRule)) {
      const header = groupHeader(rule);
      if (!header) continue;
      const inner = walk((rule as CSSGroupingRule).cssRules, state, [...wrappers, header]);
      if (inner) out += `${header}{${inner}}`;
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
  const state: WalkState = { ctx, cache, native: [], nativeWeight: 0, nativeOnly };
  const transform = walk(rules, state, []);
  return {
    full: !nativeOnly,
    transform: transform && wrappers.length ? wrap(wrappers, transform) : transform,
    native: state.native.length ? wrap(wrappers, state.native.join('')) : '',
    nativeWeight: state.nativeWeight,
  };
}
