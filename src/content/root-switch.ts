/**
 * Turns on a site's own dark theme when it is switched by a class or
 * attribute on the root element (Tailwind `class="dark"`, Docusaurus
 * `data-theme="dark"`, Bootstrap `data-bs-theme="dark"` …). Keys come from
 * classThemeKey() in mirror.ts: `class:dark`, `class:dark-mode@body`,
 * `attr:data-theme=dark`.
 */
export class RootSwitch {
  key: string | null = null;
  private target: Element | null = null;
  private undo: (() => void) | null = null;

  private parse(key: string): { kind: 'class' | 'attr'; name: string; value: string; body?: boolean } {
    if (key.startsWith('class:')) {
      const [name, at] = key.slice(6).split('@');
      return { kind: 'class', name, value: '', body: at === 'body' };
    }
    const [name, value] = key.slice(5).split('=');
    return { kind: 'attr', name, value };
  }

  /** Apply a switch (or none). Returns false if there is no element to put it on yet. */
  apply(key: string | null): boolean {
    if (key === this.key && this.intact()) return true;
    this.remove();
    if (!key) return true;
    const { kind, name, value, body } = this.parse(key);
    const root = body ? document.body : document.documentElement;
    if (!root) return false;
    if (kind === 'class') {
      const had = root.classList.contains(name);
      // `light-theme` next to `dark-theme` would win or clash: swap them, like the site does.
      const light = ['light', name.replace(/dark|night/, 'light'), name.replace(/dark|night/, 'day')].filter(
        (c) => c !== name && root.classList.contains(c),
      );
      root.classList.add(name);
      root.classList.remove(...light);
      this.undo = () => {
        if (!had) root.classList.remove(name);
        root.classList.add(...light);
      };
      this.target = root;
    } else {
      // Put the attribute where the page keeps it (MkDocs uses <body>), else on <html>.
      const el = [root, document.body].find((e) => e?.hasAttribute(name)) ?? root;
      const prev = el.getAttribute(name);
      el.setAttribute(name, value);
      this.undo = () => (prev === null ? el.removeAttribute(name) : el.setAttribute(name, prev));
      this.target = el;
    }
    this.key = key;
    return true;
  }

  /**
   * The switch went on <html> before <body> existed. If the page keeps the
   * attribute on <body> (with a light value), move it there: the closer
   * element would otherwise keep the light theme.
   */
  retarget(): void {
    const key = this.key;
    if (!key || this.target !== document.documentElement) return;
    const { kind, name } = this.parse(key);
    if (kind !== 'attr' || !document.body?.hasAttribute(name)) return;
    this.remove();
    this.apply(key);
  }

  /** Is the switch still in place, or did the page remove it? */
  intact(): boolean {
    if (!this.key || !this.target) return true;
    const { kind, name, value } = this.parse(this.key);
    return kind === 'class' ? this.target.classList.contains(name) : this.target.getAttribute(name) === value;
  }

  remove(): void {
    if (this.undo && this.intact()) this.undo();
    this.undo = null;
    this.target = null;
    this.key = null;
  }

  /** Take the switch off for a moment (to look at the page as it was) and return a function that puts it back. */
  suspend(): () => void {
    const key = this.key;
    if (!key) return () => {};
    this.remove();
    return () => this.apply(key);
  }
}
