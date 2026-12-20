import { CSS_CHANGE_EVENT } from '../shared/events.ts';

/**
 * Runs in the page's own JavaScript world (not the isolated content-script
 * world) so it can see stylesheet changes made through the CSSOM, which no
 * DOM event reports: CSS-in-JS libraries (styled-components, Emotion …)
 * add rules with insertRule() and never touch the DOM.
 *
 * It only reports that something changed; all processing happens in the
 * content script. Notifications are coalesced to one per sheet per microtask.
 */
(() => {
  const pending = new Set<EventTarget>();
  let queued = false;

  const flush = () => {
    queued = false;
    const targets = [...pending];
    pending.clear();
    for (const t of targets) t.dispatchEvent(new CustomEvent(CSS_CHANGE_EVENT));
  };

  const notify = (sheet: CSSStyleSheet | null | undefined) => {
    const owner = sheet?.ownerNode;
    pending.add(owner && owner.isConnected ? owner : document);
    if (!queued) {
      queued = true;
      queueMicrotask(flush);
    }
  };

  const wrap = <T extends object>(proto: T, name: string, sheetOf: (self: any) => CSSStyleSheet | null | undefined) => {
    const original = (proto as any)[name];
    if (typeof original !== 'function') return;
    Object.defineProperty(proto, name, {
      configurable: true,
      writable: true,
      value: function (this: unknown, ...args: unknown[]) {
        const result = original.apply(this, args);
        if (result instanceof Promise) result.then(() => notify(sheetOf(this)), () => {});
        else notify(sheetOf(this));
        return result;
      },
    });
  };

  const self = (s: CSSStyleSheet) => s;
  for (const name of ['insertRule', 'deleteRule', 'addRule', 'removeRule', 'replace', 'replaceSync']) {
    wrap(CSSStyleSheet.prototype, name, self);
  }
  for (const name of ['insertRule', 'deleteRule']) {
    wrap(CSSGroupingRule.prototype, name, (r: CSSRule) => r.parentStyleSheet);
  }

  const desc = Object.getOwnPropertyDescriptor(Document.prototype, 'adoptedStyleSheets');
  if (desc?.set) {
    const set = desc.set;
    Object.defineProperty(Document.prototype, 'adoptedStyleSheets', {
      ...desc,
      set(this: Document, value: CSSStyleSheet[]) {
        set.call(this, value);
        if (this === document) notify(null);
      },
    });
  }
})();
