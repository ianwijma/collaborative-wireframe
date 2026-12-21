import type { Canvas } from "../model/types.js";

/** Rectangle in canvas px. */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Canvas presets of IW v0.2.0 (wf-language "Presets"). */
export const PRESETS: Readonly<Record<string, { w: number; h: number }>> = {
  phone: { w: 390, h: 844 },
  tablet: { w: 820, h: 1180 },
  desktop: { w: 1440, h: 900 },
  laptop: { w: 1280, h: 800 },
  watch: { w: 198, h: 242 },
  square: { w: 600, h: 600 },
};

export const DEFAULT_CANVAS_SIZE = PRESETS.phone!;

/** Pixel size of a canvas (explicit w,h win over nothing; preset wins over missing w,h). */
export function canvasSize(canvas: Canvas): { w: number; h: number } {
  if (canvas.preset !== undefined && PRESETS[canvas.preset]) return { ...PRESETS[canvas.preset]! };
  if (typeof canvas.w === "number" && typeof canvas.h === "number") return { w: canvas.w, h: canvas.h };
  return { ...DEFAULT_CANVAS_SIZE };
}

/** The 7 commands IW docks when they have no coordinates (wf-language 5.3). */
export const DOCKED_TYPES: readonly string[] = ["status", "nav", "tabs", "kbd", "sheet", "modal", "toast"];

export function isDockedType(type: string): boolean {
  return DOCKED_TYPES.includes(type);
}

const r2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * IW default rectangle of a docked command (wf-language 5.3) for the given cursors:
 * `top` (used height from the top) and `bot` (y of the used bottom edge, starts at H).
 * Returns undefined for non-docked types.
 */
export function dockedRect(type: string, W: number, H: number, top: number, bot: number): Rect | undefined {
  switch (type) {
    case "status":
      return { x: 0, y: top, w: W, h: 44 };
    case "nav":
      return { x: 0, y: top, w: W, h: 52 };
    case "tabs":
      return { x: 0, y: bot - 72, w: W, h: 72 };
    case "kbd":
      return { x: 0, y: bot - 260, w: W, h: 260 };
    case "sheet": {
      const y = r2(0.55 * H);
      return { x: 0, y, w: W, h: r2(H - y) };
    }
    case "modal": {
      const w = Math.min(W - 48, 340);
      const h = 190;
      return { x: r2((W - w) / 2), y: r2((H - h) / 2), w, h };
    }
    case "toast": {
      const w = Math.min(W - 64, 320);
      return { x: r2((W - w) / 2), y: bot - 60, w, h: 44 };
    }
    default:
      return undefined;
  }
}

/** Minimal shape needed to find the bars already on a canvas. */
export interface PlacedRect {
  type: string;
  x: number;
  y: number;
  w?: number;
  h?: number;
}

/**
 * Default spot for a docked type on insert (D41): IW's rectangle for the canvas, with the
 * cursors derived from the bars already placed (status/nav lower the top edge, tabs/kbd raise
 * the bottom edge). Undefined for types that do not dock.
 */
export function defaultSpot(type: string, canvas: Canvas, placed: readonly PlacedRect[] = []): Rect | undefined {
  const { w: W, h: H } = canvasSize(canvas);
  let top = 0;
  let bot = H;
  for (const p of placed) {
    if (p.type === "status" || p.type === "nav") top = Math.max(top, p.y + (p.h ?? 0));
    else if (p.type === "tabs" || p.type === "kbd") bot = Math.min(bot, p.y);
  }
  return dockedRect(type, W, H, top, bot);
}

/** Item to resolve in the parser: paint order is (layer, index). */
export interface DockItem {
  type: string;
  layer: number;
  /** source order */
  index: number;
  /** true when the statement had no usable coordinates */
  docked: boolean;
}

/**
 * IW's docking cursors (5.3) run over the items in paint order. Returns the rectangle of every
 * docked item without coordinates, keyed by `index`. Items with explicit coordinates never move
 * the cursors.
 */
export function resolveDocking(items: readonly DockItem[], canvas: Canvas): Map<number, Rect> {
  const { w: W, h: H } = canvasSize(canvas);
  const out = new Map<number, Rect>();
  let top = 0;
  let bot = H;
  const sorted = [...items].sort((a, b) => a.layer - b.layer || a.index - b.index);
  for (const it of sorted) {
    if (!it.docked) continue;
    const r = dockedRect(it.type, W, H, top, bot);
    if (!r) continue;
    out.set(it.index, r);
    if (it.type === "status" || it.type === "nav") top += r.h;
    else if (it.type === "tabs" || it.type === "kbd") bot -= r.h;
  }
  return out;
}
