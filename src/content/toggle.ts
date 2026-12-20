/**
 * Finds a site's own dark mode toggle (a moon button, a "Dark mode" switch,
 * a theme menu) for themes that only exist in the site's JavaScript, where
 * no stylesheet shows them. The caller clicks it, checks that the page
 * really turned dark and otherwise clicks it back.
 *
 * Only clear cases are taken: the control has to say what it does (label,
 * title, aria-label, test id or a telling class name), be visible, and not
 * submit a form or lead to another page.
 */

const LABEL =
  /\b(dark|night)[\s_-]?(mode|theme|scheme)\b|\bdarkmode\b|\b(toggle|switch|change)[\s_-]?(the\s)?(theme|color[\s_-]?(mode|scheme)|appearance)\b|\btheme[\s_-]?(toggle|switch|switcher|picker|selector)\b|\bcolor[\s_-]?(mode|scheme)\b|dunkle[rs]?\s(modus|design|darstellung)|dunkelmodus|nachtmodus|farbschema|erscheinungsbild|\bappearance\b/i;
const CLASS =
  /(^|[\s_-])(theme[_-]?(toggle|switch|switcher|picker)|dark[_-]?mode[_-]?(toggle|switch|btn|button)?|darkmode|color[_-]?mode[_-]?(toggle|switch)|mode[_-]?toggle)($|[\s_-])/i;
/** A menu option that picks the dark theme once a theme menu is open. */
const DARK_OPTION = /^\s*(dark|dunkel|night|nacht)(\s*(mode|theme|modus|design))?\s*$/i;
const CONTROLS =
  'button,[role=button],[role=switch],[role=menuitem],[role=menuitemradio],[role=option],[role=radio],input[type=checkbox],input[type=radio],a[href^="#"],a[href^="javascript"],a:not([href]),[aria-pressed],[data-theme-toggle],[data-bs-theme-value]';

function label(el: Element): string {
  const own = [
    el.getAttribute('aria-label'),
    el.getAttribute('title'),
    el.getAttribute('data-testid'),
    el.getAttribute('data-tooltip'),
    el.getAttribute('data-bs-theme-value'),
    el.id,
  ];
  // Visible text only when short: long text is content, not a control name.
  const text = el.textContent?.trim() ?? '';
  if (text.length <= 40) own.push(text);
  const labelled = el.getAttribute('aria-labelledby');
  if (labelled) for (const id of labelled.split(/\s+/)) own.push(document.getElementById(id)?.textContent ?? '');
  if (el instanceof HTMLInputElement) for (const l of el.labels ?? []) own.push(l.textContent ?? '');
  // Icon buttons often only name the icon: <svg><title>Dark mode</title>, <use href="#moon">.
  const icon = el.querySelector('svg title, use, img[alt]');
  if (icon) own.push(icon.textContent ?? '', icon.getAttribute('href') ?? '', icon.getAttribute('alt') ?? '');
  return own.filter(Boolean).join(' | ');
}

function isRadio(el: Element): boolean {
  return (el instanceof HTMLInputElement && el.type === 'radio') || /^(radio|menuitemradio|option)$/.test(el.getAttribute('role') ?? '');
}

/** What the group a radio belongs to is about: its name, value and the nearest fieldset or radiogroup. */
function group(el: Element): string {
  const box = el.closest('fieldset,[role=radiogroup],[role=listbox],[role=menu]');
  return [
    el.getAttribute('name'),
    el.getAttribute('value'),
    box?.getAttribute('aria-label'),
    box?.id,
    box?.querySelector('legend')?.textContent,
  ].filter(Boolean).join(' ');
}

function visible(el: Element): boolean {
  const r = el.getBoundingClientRect();
  if (r.width < 8 || r.height < 8) return false;
  const cs = getComputedStyle(el);
  return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.1;
}

function harmless(el: Element): boolean {
  if (el instanceof HTMLAnchorElement) {
    const href = el.getAttribute('href');
    if (href && !href.startsWith('#') && !/^javascript:/i.test(href)) return false;
  }
  if (el instanceof HTMLButtonElement && el.type === 'submit' && el.form) return false;
  // Already on: a pressed toggle or a checked switch would turn dark mode off.
  if (el.getAttribute('aria-pressed') === 'true' || el.getAttribute('aria-checked') === 'true') return false;
  if (el instanceof HTMLInputElement && el.checked) return false;
  return true;
}

/** Best guess for the page's dark mode toggle, or null. */
export function findToggle(root: ParentNode = document): HTMLElement | null {
  let best: HTMLElement | null = null;
  let bestScore = 0;
  for (const el of root.querySelectorAll<HTMLElement>(CONTROLS)) {
    const name = label(el);
    const cls = typeof el.className === 'string' ? el.className : '';
    let score = 0;
    if (LABEL.test(name)) score += 3;
    if (CLASS.test(cls)) score += 2;
    if (/\bmoon\b|\bsun\b/i.test(name + ' ' + cls)) score += 1;
    // A "Dark" choice in a visible theme picker (Wikipedia's Appearance panel).
    if (isRadio(el) && DARK_OPTION.test(name.split(' | ').pop() ?? '') && /theme|color|colour|scheme|mode|appearance|skin/i.test(group(el))) score += 3;
    if (!score || score < 2) continue;
    if (/\b(light|hell)\s*(mode|modus|theme)\b/i.test(name) && !/dark|dunkel/i.test(name)) score -= 1;
    if (!harmless(el) || !visible(el)) continue;
    // Toggles live in headers, navigation and settings menus near the top.
    if (el.closest('header,nav,[role=banner],[role=navigation]')) score += 1;
    if (score > bestScore) {
      best = el;
      bestScore = score;
    }
  }
  return best;
}

/** After opening a theme menu: the option that picks the dark theme. */
export function findDarkOption(exclude: Element): HTMLElement | null {
  for (const el of document.querySelectorAll<HTMLElement>(CONTROLS + ',li,label')) {
    if (el === exclude || exclude.contains(el)) continue;
    const text = (el.getAttribute('aria-label') ?? '') || (el.textContent ?? '');
    if (DARK_OPTION.test(text) && harmless(el) && visible(el)) return el;
  }
  return null;
}

/** A selector that finds the same control again on the next visit. */
export function selectorFor(el: Element): string {
  const esc = CSS.escape;
  if (el.id && !/\d{3,}/.test(el.id)) return `#${esc(el.id)}`;
  for (const attr of ['data-testid', 'aria-label', 'title', 'data-theme-toggle']) {
    const v = el.getAttribute(attr);
    if (v) return `${el.tagName.toLowerCase()}[${attr}="${esc(v)}"]`;
  }
  const parts: string[] = [];
  let node: Element | null = el;
  for (let depth = 0; node && node !== document.body && depth < 6; depth++) {
    const parent: Element | null = node.parentElement;
    let part = node.tagName.toLowerCase();
    if (parent) {
      const same = [...parent.children].filter((c) => c.tagName === node!.tagName);
      if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
    }
    parts.unshift(part);
    node = parent;
  }
  return parts.join('>');
}
