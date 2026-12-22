import type { Kind } from '../color/pixels.ts';
import type { Palette } from '../color/transform.ts';

/** What the content script is currently doing on a page. */
export type ActiveMode = 'off' | 'transform' | 'native';

export type StatusReason =
  | 'disabled' // extension switched off globally
  | 'scheduled' // outside the user's schedule
  | 'site-off' // user turned it off for this site
  | 'site-on' // user forced it on for this site
  | 'dark' // page is already dark (or has its own dark mode active)
  | 'bright' // page is bright, so it was darkened
  | 'native' // page ships its own dark theme, which was switched on
  | 'pending'; // still analysing

export interface PageStatus {
  host: string | null;
  mode: ActiveMode;
  reason: StatusReason;
  /** Share of the viewport that was bright in the last analysis, 0..1 */
  lightRatio: number | null;
  /** Lightness of the page's main background that colors are mapped relative to. */
  anchor: number;
}

export type Message =
  | { type: 'get-status' }
  | { type: 'fetch-css'; url: string }
  | { type: 'fetch-image'; url: string }
  | { type: 'analyse-image'; url: string }
  | { type: 'recolor-image'; url: string; palette: Palette; mapLight: boolean };

export interface AnalyseImageResponse {
  ok: boolean;
  kind?: Kind;
  dark?: number;
  light?: number;
  grid?: string;
  width?: number;
  height?: number;
}

export interface RecolorImageResponse {
  ok: boolean;
  dataUrl?: string;
}

export interface FetchCssResponse {
  ok: boolean;
  text?: string;
}

export interface FetchImageResponse {
  ok: boolean;
  dataUrl?: string;
}
