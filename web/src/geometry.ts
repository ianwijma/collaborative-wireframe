import { PART_TYPE, getEntry, textBounds } from "../../src/catalog/catalog";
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

export interface RectWrite {
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}

/** Only the fields of `write` that differ from `el` (R3); empty when the write would change nothing. */
export function changedFields(el: Element | undefined, write: RectWrite): RectWrite {
  if (!el) return {};
  const out: RectWrite = {};
  for (const k of ["x", "y", "w", "h"] as const) {
    const v = write[k];
    if (v !== undefined && el[k] !== v) out[k] = v;
  }
  return out;
}

/** D71: snap to 5 px; 10 px while Shift or Ctrl is held. */
export const GRID = 5;
export const GRID_COARSE = 10;
export const MIN_SIZE = 8;
export const ZOOM_STEPS: readonly number[] = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];

export function gridFor(e: { shiftKey: boolean; ctrlKey: boolean }): number {
  return e.shiftKey || e.ctrlKey ? GRID_COARSE : GRID;
}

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

export const MIN_ZOOM: number = ZOOM_STEPS[0]!;
export const MAX_ZOOM: number = ZOOM_STEPS[ZOOM_STEPS.length - 1]!;

/** Keep a zoom inside the limits of the zoom buttons. */
export function clampZoom(z: number): number {
  if (!Number.isFinite(z)) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));
}

export function distance(a: Point, b: Point): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

export function midpoint(a: Point, b: Point): Point {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

/** Pinch: zoom = startZoom x dist/startDist, clamped. A zero start distance keeps the zoom. */
export function pinchZoom(startZoom: number, startDist: number, dist: number): number {
  return clampZoom(startDist > 0 ? (startZoom * dist) / startDist : startZoom);
}

/** Where the board's top-left must be on screen so that canvas point `anchor` sits at client point `at` under `zoom`. */
export function boardOriginFor(anchor: Point, at: Point, zoom: number): Point {
  return { x: at.x - anchor.x * zoom, y: at.y - anchor.y * zoom };
}

/** New scroll offsets so the board moves from its current client top-left `board` to `origin` (scrolling by d moves content by -d). */
export function scrollToOrigin(scroll: Point, board: { left: number; top: number }, origin: Point): Point {
  return { x: scroll.x + board.left - origin.x, y: scroll.y + board.top - origin.y };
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

export type Capabilities = { move: boolean; resize: boolean; endpoints: boolean };

/** What a human may do with an element: full types are fixed, point types move only, `l`/`a` move and have two end-point handles (D74). */
export function capabilities(type: string): Capabilities {
  const e = getEntry(type);
  if (!e || e.kind === "full") return { move: false, resize: false, endpoints: false };
  // a part instance has the size of its part: it moves but never resizes
  if (type === PART_TYPE) return { move: true, resize: false, endpoints: false };
  if (e.kind === "point") return { move: true, resize: false, endpoints: false };
  const line = type === "l" || type === "a";
  return { move: true, resize: !line, endpoints: line };
}

/** New x,y after moving by (dx,dy) canvas px, snapped to the grid. */
export function movedPosition(el: Pick<Element, "x" | "y">, dx: number, dy: number, grid = GRID): Point {
  return { x: snap(el.x + dx, grid), y: snap(el.y + dy, grid) };
}

/** New w,h after dragging the bottom-right handle by (dx,dy): snapped, at least 8x8. */
export function resizedSize(el: Pick<Element, "x" | "y" | "w" | "h">, dx: number, dy: number, grid = GRID): { w: number; h: number } {
  return {
    w: Math.max(MIN_SIZE, snap((el.w ?? 0) + dx, grid)),
    h: Math.max(MIN_SIZE, snap((el.h ?? 0) + dy, grid)),
  };
}

/** The two end points of a line or arrow: start = x,y; end = x+w,y+h (w,h may be negative). */
export function endpoints(el: Pick<Element, "x" | "y" | "w" | "h">): { start: Point; end: Point } {
  return { start: { x: el.x, y: el.y }, end: { x: el.x + (el.w ?? 0), y: el.y + (el.h ?? 0) } };
}

/** Drag one end point by (dx,dy) snapped to the grid; the other end stays put. Returns x,y,w,h. */
export function movedEndpoint(
  el: Pick<Element, "x" | "y" | "w" | "h">,
  which: "start" | "end",
  dx: number,
  dy: number,
  grid = GRID,
): { x: number; y: number; w: number; h: number } {
  const { start, end } = endpoints(el);
  const p = which === "start" ? start : end;
  const moved = { x: snap(p.x + dx, grid), y: snap(p.y + dy, grid) };
  const s = which === "start" ? moved : start;
  const e = which === "end" ? moved : end;
  return { x: s.x, y: s.y, w: e.x - s.x, h: e.y - s.y };
}

/** Top-left for a new box of size `w`x`h` centred on `centre`, snapped and kept inside the canvas. */
export function placeCentred(centre: Point, size: { w: number; h: number }, canvas: { w: number; h: number }): Point {  const x = Math.min(Math.max(0, snap(centre.x - size.w / 2)), Math.max(0, canvas.w - size.w));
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
