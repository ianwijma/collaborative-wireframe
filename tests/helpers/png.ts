import { decodePng, type Raster } from "../../src/iw/png-crop.js";

export { decodePng, type Raster };

export interface Bbox {
  x1: number;
  y1: number;
  /** exclusive */
  x2: number;
  y2: number;
}

/** Bounding box of pixels that differ from `base` (same size) by more than `threshold` per channel sum. */
export function diffBbox(img: Raster, base: Raster, threshold = 24): Bbox | null {
  if (img.width !== base.width || img.height !== base.height) throw new Error("size mismatch");
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -1;
  let y2 = -1;
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const o = (y * img.width + x) * 4;
      const d =
        Math.abs(img.data[o]! - base.data[o]!) +
        Math.abs(img.data[o + 1]! - base.data[o + 1]!) +
        Math.abs(img.data[o + 2]! - base.data[o + 2]!);
      if (d > threshold) {
        if (x < x1) x1 = x;
        if (y < y1) y1 = y;
        if (x + 1 > x2) x2 = x + 1;
        if (y + 1 > y2) y2 = y + 1;
      }
    }
  }
  return x2 < 0 ? null : { x1, y1, x2, y2 };
}
