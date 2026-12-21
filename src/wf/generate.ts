import { getEntry } from "../catalog/catalog.js";
import { comparePaint } from "../model/doc.js";
import type { Canvas, Element } from "../model/types.js";
import { encodeLabel } from "./label.js";

export interface LineMapEntry {
  /** 1-based line in `text` */
  line: number;
  elementId: string;
}

export interface GeneratedWf {
  text: string;
  lines: LineMapEntry[];
}

export interface GenerateInput {
  canvas: Canvas;
  elements: readonly Element[];
}

/** Number as written in `.wf`: at most 2 decimals, no `-0`, no exponent. */
export function fmtNum(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const r = Math.round(n * 100) / 100;
  return String(r === 0 ? 0 : r);
}

export function canvasLine(canvas: Canvas): string {
  if (canvas.preset) return canvas.preset;
  if (typeof canvas.w === "number" && typeof canvas.h === "number") {
    return `${Math.max(1, Math.round(canvas.w))}x${Math.max(1, Math.round(canvas.h))}`;
  }
  return "phone";
}

function flagWords(flags: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const f of flags ?? []) {
    const t = String(f).trim();
    if (t === "" || t === ".") continue;
    out.push(t.startsWith(".") ? t : `.${t}`);
  }
  return out;
}

/** One statement for an element (no line break). */
export function elementStatement(el: Element): string {
  const entry = getEntry(el.type);
  const kind = entry?.kind ?? "box";
  const parts: string[] = [entry?.type ?? el.type];
  if (kind === "box") {
    const w = el.w ?? entry?.defaultSize?.w ?? 0;
    const h = el.h ?? entry?.defaultSize?.h ?? 0;
    parts.push(fmtNum(el.x), fmtNum(el.y), fmtNum(el.x + w), fmtNum(el.y + h));
  } else if (kind === "point") {
    parts.push(fmtNum(el.x), fmtNum(el.y));
  }
  const label = encodeLabel(el.props.label);
  if (label !== "") parts.push(label);
  parts.push(...flagWords(el.props.flags));
  if (typeof el.props.size === "number" && Number.isFinite(el.props.size)) {
    parts.push(`.${Math.max(0, Math.round(el.props.size))}`);
  }
  // `.zN` takes digits only, so a negative layer is written as 0.
  const layer = Math.max(0, Math.round(el.layer));
  if (layer !== 0) parts.push(`.z${layer}`);
  return parts.join(" ");
}

/**
 * Variant -> `.wf` (spec 3, D37). Deterministic: canvas line, `style NAME` if set, then the elements
 * in paint order (layer, order, id). Never emits `g`, `z` or `use`. Layers below 0 are written as 0.
 */
export function generateWf(variant: GenerateInput): GeneratedWf {
  const lines: LineMapEntry[] = [];
  const out: string[] = [canvasLine(variant.canvas)];
  if (variant.canvas.style) out.push(`style ${variant.canvas.style}`);
  for (const el of [...variant.elements].sort(comparePaint)) {
    out.push(elementStatement(el));
    lines.push({ line: out.length, elementId: el.id });
  }
  return { text: out.join("\n") + "\n", lines };
}
