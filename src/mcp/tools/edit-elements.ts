import * as Y from "yjs";
import { z } from "zod";
import { estimateTextSize, getEntry } from "../../catalog/catalog.js";
import { canvasSize } from "../../catalog/docking.js";
import {
  allIds,
  elementToPlain,
  getVariantCanvas,
  getVariantElements,
  listElements,
  plainToElement,
  type YElement,
  type YElements,
} from "../../model/doc.js";
import { newId } from "../../model/ids.js";
import { orderAbove, orderTop } from "../../model/order.js";
import type { Element, ElementProps } from "../../model/types.js";
import {
  bareId,
  exposeId,
  exposedDiagnostics,
  originOf,
  requireDoc,
  resolveTarget,
  snapshot,
  type ToolContext,
} from "../context.js";

export const editElementsDescription =
  'Small changes to one screen/variant, in one transaction. ops: {op:"add", type, x, y, w?, h?, layer?, props?, above_id?} | {op:"update", id, set:{x?, y?, w?, h?, layer?, props?}} | {op:"delete", id} | {op:"reorder", id, above_id?}. props = {label?, flags?: [".d", ".red"], size?}. Ids are "<screen>/<variant>/<id>" as read_canvas returns them. Valid ops are applied, invalid ones come back in `rejected` with a reason. Point types (text, note, heading) get w/h from a text estimate. Pass the `base` of your last read_canvas.';

const propsSchema = z.object({
  label: z.string().optional().describe('Text; "" clears it'),
  flags: z.array(z.string()).optional().describe('IW flags such as ".d", ".on", ".red", ".p70"; replaces the list'),
  size: z.number().nullable().optional().describe("Text size in px; null clears it"),
});

const addOp = z.object({
  op: z.literal("add"),
  type: z.string().describe("Element type or alias (list_element_types)"),
  x: z.number(),
  y: z.number(),
  w: z.number().optional(),
  h: z.number().optional(),
  layer: z.number().int().min(0).optional(),
  props: propsSchema.optional(),
  above_id: z.string().optional().describe("Paint directly above this element (same layer); default: on top"),
});
const updateOp = z.object({
  op: z.literal("update"),
  id: z.string(),
  set: z.object({
    x: z.number().optional(),
    y: z.number().optional(),
    w: z.number().optional(),
    h: z.number().optional(),
    layer: z.number().int().min(0).optional(),
    props: propsSchema.optional(),
  }),
});
const deleteOp = z.object({ op: z.literal("delete"), id: z.string() });
const reorderOp = z.object({ op: z.literal("reorder"), id: z.string(), above_id: z.string().optional() });

export const opSchema = z.discriminatedUnion("op", [addOp, updateOp, deleteOp, reorderOp]);
export type EditOp = z.infer<typeof opSchema>;

export const editElementsShape = {
  screen: z.string().describe("Screen id or name"),
  variant: z.string().optional().describe("Variant id or name; default: main"),
  base: z.number().int().describe("`base` of your last read_canvas"),
  summary: z.string().describe("One line: what this change does"),
  ops: z.array(opSchema).min(1),
};

class OpError extends Error {}

const FLAG = /^\.[a-z]+\d*$/;

function normalizeFlags(flags: readonly string[]): string[] {
  return flags.map((raw) => {
    const f = (raw.startsWith(".") ? raw : `.${raw}`).toLowerCase();
    if (!FLAG.test(f) || /^\.z\d+$/.test(f)) {
      throw new OpError(`invalid flag "${raw}" (layer is the \`layer\` field, text size is props.size)`);
    }
    return f;
  });
}

type PropsInput = z.infer<typeof propsSchema>;

function propsFromInput(input: PropsInput | undefined): ElementProps {
  const props: ElementProps = { flags: normalizeFlags(input?.flags ?? []) };
  if (input?.label) props.label = input.label;
  if (typeof input?.size === "number") props.size = input.size;
  return props;
}

function writeSizeEstimate(m: YElement): void {
  const el = elementToPlain(m);
  const est = estimateTextSize(el.type, el.props.label, el.props.size);
  m.set("w", est.w);
  m.set("h", est.h);
}

function mustGet(map: YElements, ref: string): { id: string; m: YElement } {
  const id = bareId(ref);
  const m = map.get(id);
  if (!m) throw new OpError(`unknown element "${ref}"`);
  return { id, m };
}

/** Order key for `id` directly above `aboveId` (same layer), or on top of everything. */
function orderKey(map: YElements, id: string, aboveId: string | undefined): string {
  const others = listElements(map).filter((e) => e.id !== id);
  if (aboveId === undefined) return orderTop(others.map((e) => e.order));
  const above = others.find((e) => e.id === aboveId);
  if (!above) throw new OpError(`unknown above_id "${aboveId}"`);
  const next = others.find((e) => e.layer === above.layer && e.order > above.order);
  return orderAbove(above.order, next?.order);
}

function applyAdd(ctx: ToolContext, map: YElements, op: z.infer<typeof addOp>, taken: Set<string>, canvasW: { w: number; h: number }): string {
  const entry = getEntry(op.type);
  if (!entry) throw new OpError(`unsupported type "${op.type}" (see list_element_types)`);
  const props = propsFromInput(op.props);
  const aboveId = op.above_id === undefined ? undefined : bareId(op.above_id);
  let layer = op.layer ?? 0;
  if (aboveId !== undefined) {
    const above = map.get(aboveId);
    if (!above) throw new OpError(`unknown above_id "${op.above_id}"`);
    const aboveLayer = (above.get("layer") as number | undefined) ?? 0;
    if (op.layer !== undefined && op.layer !== aboveLayer) throw new OpError(`above_id is on layer ${aboveLayer}, not ${op.layer}`);
    layer = aboveLayer;
  }
  const id = newId((c) => taken.has(c));
  taken.add(id);
  const el: Element = {
    id,
    type: entry.type,
    x: op.x,
    y: op.y,
    layer,
    order: "",
    props,
    createdBy: originOf(ctx),
    createdAt: Date.now(),
  };
  if (entry.kind === "point") {
    const est = estimateTextSize(entry.type, props.label, props.size);
    el.w = est.w;
    el.h = est.h;
  } else if (entry.kind === "full") {
    el.x = 0;
    el.y = 0;
    el.w = canvasW.w;
    el.h = canvasW.h;
  } else {
    el.w = op.w ?? entry.defaultSize?.w ?? 0;
    el.h = op.h ?? entry.defaultSize?.h ?? 0;
  }
  el.order = orderKey(map, id, aboveId);
  map.set(id, plainToElement(el));
  return id;
}

function applyUpdate(map: YElements, op: z.infer<typeof updateOp>): string {
  const { id, m } = mustGet(map, op.id);
  const s = op.set;
  if (Object.keys(s).length === 0) throw new OpError("nothing to set");
  const type = m.get("type") as string;
  const kind = getEntry(type)?.kind;
  if (kind === "full" && (s.x !== undefined || s.y !== undefined || s.w !== undefined || s.h !== undefined)) {
    throw new OpError(`${type} covers the whole canvas; it has no x, y, w, h`);
  }
  if (kind === "point" && (s.w !== undefined || s.h !== undefined)) {
    throw new OpError(`${type} has no w/h; its size follows the text (set props.size)`);
  }
  const flags = s.props?.flags === undefined ? undefined : normalizeFlags(s.props.flags);
  if (s.x !== undefined) m.set("x", s.x);
  if (s.y !== undefined) m.set("y", s.y);
  if (s.w !== undefined) m.set("w", s.w);
  if (s.h !== undefined) m.set("h", s.h);
  if (s.layer !== undefined) m.set("layer", s.layer);
  if (s.props) {
    let pm = m.get("props") as Y.Map<unknown> | undefined;
    if (!pm) {
      pm = new Y.Map<unknown>();
      pm.set("flags", []);
      m.set("props", pm);
    }
    if (s.props.label !== undefined) {
      if (s.props.label === "") pm.delete("label");
      else pm.set("label", s.props.label);
    }
    if (s.props.size !== undefined) {
      if (s.props.size === null) pm.delete("size");
      else pm.set("size", s.props.size);
    }
    if (flags !== undefined) pm.set("flags", flags);
    if (kind === "point") writeSizeEstimate(m);
  }
  return id;
}

function applyReorder(map: YElements, op: z.infer<typeof reorderOp>): string {
  const { id, m } = mustGet(map, op.id);
  const aboveId = op.above_id === undefined ? undefined : bareId(op.above_id);
  if (aboveId === id) throw new OpError("an element cannot be above itself");
  if (aboveId !== undefined) {
    const above = map.get(aboveId);
    if (!above) throw new OpError(`unknown above_id "${op.above_id}"`);
    const myLayer = (m.get("layer") as number | undefined) ?? 0;
    const aboveLayer = (above.get("layer") as number | undefined) ?? 0;
    if (myLayer !== aboveLayer) throw new OpError(`above_id is on layer ${aboveLayer}, this element on layer ${myLayer}`);
  }
  m.set("order", orderKey(map, id, aboveId));
  return id;
}

export interface EditResult {
  applied: Array<{ index: number; op: string; id: string }>;
  rejected: Array<{ index: number; op: string; reason: string }>;
  newIds: string[];
  /** seq after this edit; pass it as `base` next time */
  base: number;
  diagnostics: ReturnType<typeof exposedDiagnostics>;
}

/** M1: `base` is accepted but a stale base is not rejected (M2). */
export function editElements(
  ctx: ToolContext,
  args: { screen: string; variant?: string | undefined; base: number; summary: string; ops: EditOp[] },
): EditResult {
  const doc = requireDoc(ctx);
  const t = resolveTarget(doc, args.screen, args.variant);
  const map = getVariantElements(t.variant);
  const size = canvasSize(getVariantCanvas(t.variant));
  const taken = allIds(doc.ydoc);
  const applied: EditResult["applied"] = [];
  const rejected: EditResult["rejected"] = [];
  const newIds: string[] = [];

  doc.ydoc.transact(() => {
    args.ops.forEach((op, index) => {
      try {
        let id: string;
        if (op.op === "add") {
          id = applyAdd(ctx, map, op, taken, size);
          newIds.push(exposeId(t, id));
        } else if (op.op === "update") id = applyUpdate(map, op);
        else if (op.op === "reorder") id = applyReorder(map, op);
        else {
          const hit = mustGet(map, op.id);
          map.delete(hit.id);
          id = hit.id;
        }
        applied.push({ index, op: op.op, id: exposeId(t, id) });
      } catch (e) {
        if (!(e instanceof OpError)) throw e;
        rejected.push({ index, op: op.op, reason: e.message });
      }
    });
  }, originOf(ctx));

  return {
    applied,
    rejected,
    newIds,
    base: doc.seq,
    diagnostics: applied.length > 0 ? exposedDiagnostics(t, snapshot(t)) : [],
  };
}
