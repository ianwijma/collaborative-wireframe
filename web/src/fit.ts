export interface Size {
  w: number;
  h: number;
}

/** Scale that fits `art` inside `area` (minus `pad` on each side), keeping aspect. Never below 0. */
export function fitScale(area: Size, art: Size, pad = 0): number {
  const aw = area.w - 2 * pad;
  const ah = area.h - 2 * pad;
  if (aw <= 0 || ah <= 0 || art.w <= 0 || art.h <= 0) return 0;
  return Math.min(aw / art.w, ah / art.h);
}

/** Size of the artboard on screen after fitting. */
export function fitSize(area: Size, art: Size, pad = 0): Size {
  const s = fitScale(area, art, pad);
  return { w: art.w * s, h: art.h * s };
}
