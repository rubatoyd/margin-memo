// src/core/memoWidth.ts — width of the memo column, a share of the preview in percent.

/** The narrowest column, in pixels. */
export const MIN = 140;
/** The widest column, in percent. */
export const MAX = 60;

/** CSS value for a saved width; '' (the default of the style sheet) when it is not usable. */
export function memoWidth(percent: unknown): string {
  if (typeof percent !== 'number' || !(percent > 0)) return '';
  return `max(${MIN}px, ${Math.min(MAX, percent)}%)`;
}
