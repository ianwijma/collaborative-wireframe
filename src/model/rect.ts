import { getEntry, textBounds } from "../catalog/catalog.js";
import { canvasSize } from "../catalog/docking.js";
import type { Canvas, Element } from "./types.js";

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Bounding rect of an element in canvas px (lines and arrows may store a negative w/h). */
export function rectOf(el: Element, canvas: Canvas): Rect {
  const kind = getEntry(el.type)?.kind;
  if (kind === "point") return textBounds(el);
  if (kind === "full") {
    const s = canvasSize(canvas);
    return { x: 0, y: 0, w: el.w ?? s.w, h: el.h ?? s.h };
  }
  const w = el.w ?? getEntry(el.type)?.defaultSize?.w ?? 0;
  const h = el.h ?? getEntry(el.type)?.defaultSize?.h ?? 0;
  return { x: Math.min(el.x, el.x + w), y: Math.min(el.y, el.y + h), w: Math.abs(w), h: Math.abs(h) };
}
