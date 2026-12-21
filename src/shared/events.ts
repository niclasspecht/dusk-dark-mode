/** Event the main-world hook fires when the page changes stylesheets through the CSSOM. */
export const CSS_CHANGE_EVENT = '__dusk_css_change__';
/** Event the main-world hook fires on a host element after it got an open shadow root. */
export const SHADOW_EVENT = '__dusk_shadow_root__';
/** Event the content script fires after nodes were inserted: the hook then reports hosts that got their shadow root before. */
export const SHADOW_FLUSH_EVENT = '__dusk_shadow_flush__';
