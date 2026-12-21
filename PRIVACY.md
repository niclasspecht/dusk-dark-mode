# Privacy Policy

_Last updated: December 20, 2026_

Dusk – Smart Dark Mode does not collect, transmit, sell or share any personal data.

**What is stored, and where.** Your settings (theme, sliders, per-site choices) and a small per-site record of whether a site needed darkening (its accent color, for the Adaptive theme, and short one-way hashes of up to 24 page paths on that site where this was confirmed, so those pages open faster next time) are saved with `chrome.storage.local`, inside your browser. So that pages open faster next time, the dark versions of a site's stylesheets (CSS that Dusk generated from the site's public stylesheets) are kept there too, compressed, for at most a week and at most 4 MB for all sites together. To avoid repeating work, the results of image analysis (for example "this logo is dark") and recolored copies of logos are cached inside the extension's own browser storage for up to a week, keyed by the image address. They never leave your device and are removed when you uninstall the extension.

**Why Dusk can access all websites.** To darken a page, Dusk has to read that page's colors and stylesheets. This happens locally in your browser. Page content is never recorded or sent anywhere.

**Network requests.** Some websites load stylesheets and images from other domains (for example a CDN) that the page itself isn't allowed to inspect. To darken those styles, and to check whether an image is a dark logo that needs to be shown inverted, Dusk downloads the same file the page already loaded, directly from its original address, without cookies. The file is only analysed locally. Nothing is sent to the developer or any third party.

**Site dark mode switches.** If a site has its own dark mode button, Dusk may click it once on your behalf to turn on the site's own dark theme. The site then remembers that choice the way it normally would (for example in its own cookies or local storage). You can turn this off in the options.

**No analytics, no ads, no remote code.** Dusk contains no tracking, telemetry or advertising, and all of its code ships inside the extension package.

**Contact.** Questions about this policy can be raised as an issue in the project's GitHub repository.
