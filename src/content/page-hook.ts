import { CSS_CHANGE_EVENT, SHADOW_EVENT, SHADOW_FLUSH_EVENT } from '../shared/events.ts';

/**
 * Runs in the page's own JavaScript world (not the isolated content-script
 * world) so it can see things no DOM event reports:
 * - stylesheet changes through the CSSOM: CSS-in-JS libraries
 *   (styled-components, Emotion …) add rules with insertRule() and never
 *   touch the DOM;
 * - new shadow roots of web components.
 *
 * It only reports; all processing happens in the content script. Events are
 * composed so they reach the document from inside shadow trees, and
 * coalesced to one per target per microtask.
 */
(() => {
  const pending = new Set<EventTarget>();
  let queued = false;

  const flush = () => {
    queued = false;
    const targets = [...pending];
    pending.clear();
    for (const t of targets) t.dispatchEvent(new CustomEvent(CSS_CHANGE_EVENT, { bubbles: true, composed: true }));
  };

  const notifyTarget = (target: EventTarget) => {
    pending.add(target);
    if (!queued) {
      queued = true;
      queueMicrotask(flush);
    }
  };

  const notify = (sheet: CSSStyleSheet | null | undefined) => {
    const owner = sheet?.ownerNode;
    notifyTarget(owner && owner.isConnected ? owner : document);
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

  for (const proto of [Document.prototype, ShadowRoot.prototype]) {
    const desc = Object.getOwnPropertyDescriptor(proto, 'adoptedStyleSheets');
    if (!desc?.set) continue;
    const set = desc.set;
    Object.defineProperty(proto, 'adoptedStyleSheets', {
      ...desc,
      set(this: Document | ShadowRoot, value: CSSStyleSheet[]) {
        set.call(this, value);
        const host = this instanceof ShadowRoot ? this.host : null;
        if (!host || host.isConnected) notifyTarget(this);
      },
    });
  }

  // Report open shadow roots. Hosts that aren't connected yet (components
  // attach in their constructor, before they're inserted) are remembered and
  // reported when the content script says nodes were inserted, so it never
  // has to search inserted subtrees for them.
  const report = (host: Element) => host.dispatchEvent(new CustomEvent(SHADOW_EVENT, { bubbles: true, composed: true }));
  let detached: WeakRef<Element>[] = [];
  const attachShadow = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (this: Element, init: ShadowRootInit) {
    const root = attachShadow.call(this, init);
    if (init.mode === 'open') {
      const host = this;
      if (host.isConnected) queueMicrotask(() => report(host));
      else {
        detached.push(new WeakRef(host));
        if (detached.length > 4000) detached = detached.slice(-2000);
      }
    }
    return root;
  };
  document.addEventListener(SHADOW_FLUSH_EVENT, () => {
    if (!detached.length) return;
    const keep: WeakRef<Element>[] = [];
    for (const ref of detached) {
      const host = ref.deref();
      if (!host) continue;
      if (host.isConnected) report(host);
      else keep.push(ref);
    }
    detached = keep;
  });
})();
