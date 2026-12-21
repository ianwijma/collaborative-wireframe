import { getEntry, textBounds } from "../../src/catalog/catalog";
import { comparePaint } from "../../src/model/doc";
import type { Element } from "../../src/model/types";

export interface Point {
  x: number;
  y: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Whether a pending write of x,y(,w,h) would leave `el` as it is. */
export function sameRect(el: Element | undefined, write: { x: number; y: number; w?: number; h?: number }): boolean {
  return (
    el !== undefined && el.x === write.x && el.y === write.y && (write.w === undefined || el.w === write.w) && (write.h === undefined || el.h === write.h)
  );
}

export const GRID = 8;
export const MIN_SIZE = 8;
export const ZOOM_STEPS: readonly number[] = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];

export function snap(n: number, grid = GRID): number {
  return Math.round(n / grid) * grid;
}

/** Client (screen) point to canvas px, given the board's on-screen box and the zoom. */
export function toCanvas(client: Point, board: { left: number; top: number }, zoom: number): Point {
  return { x: (client.x - board.left) / zoom, y: (client.y - board.top) / zoom };
}

export function toScreen(p: Point, board: { left: number; top: number }, zoom: number): Point {
  return { x: board.left + p.x * zoom, y: board.top + p.y * zoom };
}

/** Next zoom step above (dir 1) or below (dir -1) `zoom`; stays at the ends. */
export function stepZoom(zoom: number, dir: 1 | -1): number {
  const eps = 1e-6;
  if (dir > 0) return ZOOM_STEPS.find((s) => s > zoom + eps) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1]!;
  return [...ZOOM_STEPS].reverse().find((s) => s < zoom - eps) ?? ZOOM_STEPS[0]!;
}

/** Rect of an element in canvas px: box types use x,y,w,h (lines/arrows normalised), point types the D44 estimate, full types the canvas. */
export function elementRect(el: Element, canvas: { w: number; h: number }): Rect {
  const kind = getEntry(el.type)?.kind;
  if (kind === "full") return { x: 0, y: 0, w: canvas.w, h: canvas.h };
  if (kind === "point") return textBounds(el);
  const w = el.w ?? 0;
  const h = el.h ?? 0;
  return { x: Math.min(el.x, el.x + w), y: Math.min(el.y, el.y + h), w: Math.abs(w), h: Math.abs(h) };
}

export function pointInRect(p: Point, r: Rect, tol = 0): boolean {
  return p.x >= r.x - tol && p.x <= r.x + r.w + tol && p.y >= r.y - tol && p.y <= r.y + r.h + tol;
}

/**
 * Topmost element under `p` (reverse paint order). Full-canvas types (dim, blur) never take hits.
 * `tol` (canvas px) widens thin elements such as lines.
 */
export function hitTest(elements: readonly Element[], p: Point, canvas: { w: number; h: number }, tol = 0): string | null {
  const sorted = [...elements].sort(comparePaint);
  for (let i = sorted.length - 1; i >= 0; i--) {
    const el = sorted[i]!;
    if (getEntry(el.type)?.kind === "full") continue;
    if (pointInRect(p, elementRect(el, canvas), tol)) return el.id;
  }
  return null;
}

export type Capabilities = { move: boolean; resize: boolean };

/** What a human may do with an element in M2: full types are fixed, point types move only, `l`/`a` move only. */
export function capabilities(type: string): Capabilities {
  const e = getEntry(type);
  if (!e || e.kind === "full") return { move: false, resize: false };
  if (e.kind === "point") return { move: true, resize: false };
  return { move: true, resize: type !== "l" && type !== "a" };
}

/** New x,y after moving by (dx,dy) canvas px, snapped to the grid. */
export function movedPosition(el: Pick<Element, "x" | "y">, dx: number, dy: number): Point {
  return { x: snap(el.x + dx), y: snap(el.y + dy) };
}

/** New w,h after dragging the bottom-right handle by (dx,dy): snapped, at least 8x8. */
export function resizedSize(el: Pick<Element, "x" | "y" | "w" | "h">, dx: number, dy: number): { w: number; h: number } {
  return {
    w: Math.max(MIN_SIZE, snap((el.w ?? 0) + dx)),
    h: Math.max(MIN_SIZE, snap((el.h ?? 0) + dy)),
  };
}

/** Top-left for a new box of size `w`x`h` centred on `centre`, snapped and kept inside the canvas. */
export function placeCentred(centre: Point, size: { w: number; h: number }, canvas: { w: number; h: number }): Point {
  const x = Math.min(Math.max(0, snap(centre.x - size.w / 2)), Math.max(0, canvas.w - size.w));
  const y = Math.min(Math.max(0, snap(centre.y - size.h / 2)), Math.max(0, canvas.h - size.h));
  return { x, y };
}

/** Centre (canvas px) of the part of the board that is inside the scroll area, both as client rects. */
export function visibleCentre(
  area: { left: number; top: number; right: number; bottom: number },
  board: { left: number; top: number; width: number; height: number },
  zoom: number,
): Point {
  const l = Math.max(area.left, board.left);
  const t = Math.max(area.top, board.top);
  const r = Math.min(area.right, board.left + board.width);
  const b = Math.min(area.bottom, board.top + board.height);
  const cx = r > l ? (l + r) / 2 : board.left + board.width / 2;
  const cy = b > t ? (t + b) / 2 : board.top + board.height / 2;
  return toCanvas({ x: cx, y: cy }, board, zoom);
}
