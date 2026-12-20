/**
 * Turns on a site's own dark theme when it is switched by a class or
 * attribute on the root element (Tailwind `class="dark"`, Docusaurus
 * `data-theme="dark"`, Bootstrap `data-bs-theme="dark"` …). Keys come from
 * classThemeKey() in mirror.ts: `class:dark`, `attr:data-theme=dark`.
 */
export class RootSwitch {
  key: string | null = null;
  private target: Element | null = null;
  private undo: (() => void) | null = null;

  private parse(key: string): { kind: 'class' | 'attr'; name: string; value: string } {
    if (key.startsWith('class:')) return { kind: 'class', name: key.slice(6), value: '' };
    const [name, value] = key.slice(5).split('=');
    return { kind: 'attr', name, value };
  }

  /** Apply a switch (or none). Returns false if there is no element to put it on yet. */
  apply(key: string | null): boolean {
    if (key === this.key && this.intact()) return true;
    this.remove();
    if (!key) return true;
    const { kind, name, value } = this.parse(key);
    const root = document.documentElement;
    if (!root) return false;
    if (kind === 'class') {
      const had = root.classList.contains(name);
      const hadLight = root.classList.contains('light');
      root.classList.add(name);
      root.classList.remove('light');
      this.undo = () => {
        if (!had) root.classList.remove(name);
        if (hadLight) root.classList.add('light');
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
