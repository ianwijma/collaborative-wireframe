import type * as Y from "yjs";
import { PART_TYPE, getEntry } from "../catalog/catalog.js";
import {
  comparePaint,
  getVariant,
  getVariantCanvas,
  getVariantElements,
  listElements,
  parsePartContainer,
} from "../model/doc.js";
import type { Canvas, Element } from "../model/types.js";
import { encodeLabel } from "./label.js";

export interface LineMapEntry {
  /** 1-based line in `text`; for an inlined part element `<partId>:<id>` */
  line: number;
  elementId: string;
  /** set on lines inlined from a part: the part instance on this screen that produced them */
  instanceId?: string;
}

export interface GeneratedWf {
  text: string;
  lines: LineMapEntry[];
}

export interface GenerateInput {
  canvas: Canvas;
  elements: readonly Element[];
  /** parts by id; a part instance (`type "part"`) is replaced by the part's elements. A missing part writes nothing. */
  parts?: ReadonlyMap<string, { canvas: Canvas; elements: readonly Element[] }>;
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
 * A part instance is flattened: the part's elements, moved by the instance x, y, written with the instance's
 * layer, in the part's paint order, at the instance's place in the paint order. Part instances inside a part
 * are ignored (no nesting).
 */
export function generateWf(variant: GenerateInput): GeneratedWf {
  const lines: LineMapEntry[] = [];
  const out: string[] = [canvasLine(variant.canvas)];
  if (variant.canvas.style) out.push(`style ${variant.canvas.style}`);
  for (const el of [...variant.elements].sort(comparePaint)) {
    if (el.type === PART_TYPE) {
      const partId = el.props.partId;
      const part = typeof partId === "string" ? variant.parts?.get(partId) : undefined;
      if (typeof partId !== "string" || !part) continue;
      for (const pe of [...part.elements].sort(comparePaint)) {
        if (pe.type === PART_TYPE) continue;
        out.push(elementStatement({ ...pe, x: pe.x + el.x, y: pe.y + el.y, layer: el.layer }));
        lines.push({ line: out.length, elementId: `${partId}:${pe.id}`, instanceId: el.id });
      }
      continue;
    }
    out.push(elementStatement(el));
    lines.push({ line: out.length, elementId: el.id });
  }
  return { text: out.join("\n") + "\n", lines };
}

/** `.wf` of one container of the doc with its part instances flattened (parts are looked up in the doc). */
export function generateFor(doc: Y.Doc, screenId: string, variantId?: string): GeneratedWf {
  const container = getVariant(doc, screenId, variantId);
  if (!container) throw new Error(`unknown screen/variant ${screenId}/${variantId ?? ""}`);
  const elements = listElements(getVariantElements(container));
  const parts = new Map<string, { canvas: Canvas; elements: Element[] }>();
  if (parsePartContainer(screenId) === undefined) {
    const map = doc.getMap<Y.Map<unknown>>("parts");
    for (const el of elements) {
      const partId = el.type === PART_TYPE ? el.props.partId : undefined;
      if (typeof partId !== "string" || parts.has(partId)) continue;
      const part = map.get(partId);
      if (part) parts.set(partId, { canvas: getVariantCanvas(part), elements: listElements(getVariantElements(part)) });
    }
  }
  return generateWf({ canvas: getVariantCanvas(container), elements, parts });
}
