# Publishing checklist

## One-time setup

1. Register a Chrome Web Store developer account at <https://chrome.google.com/webstore/devconsole> (one-time US$5 fee, 2-step verification required).
2. Publish this repository on GitHub and enable GitHub Pages (or link the raw file) so `PRIVACY.md` has a public URL.

## Each release

1. Bump `version` in `package.json` (the manifest version is filled in from it).
2. `npm run check && npm run zip` → upload `dusk-<version>.zip` in the developer console.
3. Or push a tag `v<version>`: the CI workflow builds the zip and attaches it to a GitHub release.

## Store listing

| Field | Value |
| --- | --- |
| Name | Dusk – Smart Dark Mode |
| Category | Accessibility (or Productivity) |
| Icon | `assets/icons/icon-128.png` |
| Screenshots | 1280×800 or 640×400, at least 1 (before/after pairs from `node test/visual.mjs --before`) |
| Small promo tile | 440×280 (optional) |
| Privacy policy URL | public URL of `PRIVACY.md` |

**Short description (≤ 132 characters)**

> Dark mode only where it's needed: darkens bright websites, keeps accent colors, leaves existing dark themes alone.

## Privacy practices tab

**Single purpose**

> Dusk displays bright websites in a dark color scheme. It detects whether a page is already dark and only changes pages that are bright.

**Permission justifications**

- `storage`: Saves the user's settings (theme, brightness, per-site choices) and remembers which sites needed darkening so the theme can be applied before the page is first painted.
- Host permission `<all_urls>`: The extension recolors any website the user visits. It must read each page's stylesheets and computed colors to decide whether the page is bright and to generate dark colors. It also downloads cross-origin stylesheets and images that a page already loaded, because their rules and pixels can't be read from the page itself (images are analysed locally to keep dark logos visible).
- Content scripts on all sites: Same reason as above; the recoloring runs inside each page.

**Remote code:** No, all code is included in the package.

**Data usage:** Check "does not collect" for every category. Certify the three disclosures (no selling, no unrelated use, no creditworthiness use).

## Review notes

Extensions with access to all sites get an in-depth review, which can take from a few days to a few weeks. Keep the description precise and the permission list minimal; avoid keyword stuffing and mentions of other extensions in the listing.
