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
import { fmtNum } from "../../wf/generate.js";
import { isPlainFlag } from "../../wf/parse.js";
import { orderAbove, orderTop } from "../../model/order.js";
import type { Element, ElementProps } from "../../model/types.js";
import {
  checkBase,
  exposeId,
  exposedDiagnostics,
  humanEditsSince,
  localId,
  originOf,
  requireDoc,
  resolveTarget,
  snapshot,
  touchLlm,
  type HumanEdit,
  type Target,
  type ToolContext,
} from "../context.js";

export const editElementsDescription =
  'Small changes to one screen/variant, in one transaction. ops: {op:"add", type, x, y, w?, h?, layer?, props?, above_id?} | {op:"update", id, set:{x?, y?, w?, h?, layer?, props?}} | {op:"delete", id} | {op:"reorder", id, above_id?}. props = {label?, flags?: [".d", ".red"], size?}. Ids are "<screen>/<variant>/<id>" as read_canvas returns them. Valid ops are applied, invalid ones come back in `rejected` with a reason. Point types (text, note, heading) get w/h from a text estimate. Pass the `base` of your last read_canvas. Call set_status(true) when you start a task and set_status(false) when you are done.';

const propsSchema = z.object({
  label: z.string().optional().describe('Text; "" clears it'),
  flags: z.array(z.string()).optional().describe('IW flags such as ".d", ".on", ".red", ".p70"; replaces the list'),
  size: z.number().nullable().optional().describe("Text size in px (whole number); null clears it"),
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

/** D11 / §6a rule 2: a human changed or deleted the element after `base`. */
class OpConflict extends OpError {
  constructor(
    message: string,
    readonly edit: HumanEdit,
  ) {
    super(message);
  }
}

function normalizeFlags(flags: readonly string[]): string[] {
  return flags.map((raw) => {
    const f = (raw.startsWith(".") ? raw : `.${raw}`).toLowerCase();
    // same vocabulary as the parser, so what is stored reads back as a flag
    if (!isPlainFlag(f)) {
      throw new OpError(
        `invalid flag "${raw}": not an IW flag (layer is the \`layer\` field, text size is props.size)`,
      );
    }
    return f;
  });
}

type PropsInput = z.infer<typeof propsSchema>;

/** CR, LF, NEL, LS, PS. */
const LINE_BREAK = new RegExp(`[\\r\\n\\u0085${String.fromCharCode(0x2028, 0x2029)}]`);

/** Rejects what `.wf` cannot hold: a label with a line break, a size that is not a whole number. */
function checkProps(input: PropsInput | undefined): void {
  if (input?.label !== undefined && LINE_BREAK.test(input.label)) {
    throw new OpError("label cannot contain a line break (.wf is line based)");
  }
  if (typeof input?.size === "number" && (!Number.isInteger(input.size) || input.size < 0)) {
    throw new OpError(`size must be a whole number of px, got ${input.size}`);
  }
}

function propsFromInput(input: PropsInput | undefined): ElementProps {
  checkProps(input);
  const props: ElementProps = { flags: normalizeFlags(input?.flags ?? []) };
  if (input?.label) props.label = input.label;
  if (typeof input?.size === "number") props.size = input.size;
  return props;
}

/** A coordinate as the generator writes it (2 decimals), so a round trip through `.wf` keeps it. */
function coord(n: number | undefined, name: string): number | undefined {
  if (n === undefined) return undefined;
  if (!Number.isFinite(n)) throw new OpError(`${name} must be a finite number`);
  return Number(fmtNum(n));
}

/** Lines and arrows keep their direction: a negative w/h stays (like parse.ts). */
function keepsDirection(type: string): boolean {
  return type === "l" || type === "a";
}

/** Box with x1 < x2 and y1 < y2: a negative w/h moves the origin instead (not for `l` and `a`). */
function normBox(
  x: number | undefined,
  w: number | undefined,
  keepDirection = false,
): { x: number | undefined; w: number | undefined } {
  if (keepDirection || x === undefined || w === undefined || w >= 0) return { x, w };
  return { x: Number(fmtNum(x + w)), w: -w };
}

function writeSizeEstimate(m: YElement): void {
  const el = elementToPlain(m);
  const est = estimateTextSize(el.type, el.props.label, el.props.size);
  m.set("w", est.w);
  m.set("h", est.h);
}

/** Local id of a ref inside the target; a prefix of another screen/variant is an op error. */
function localRef(t: Target, ref: string): string {
  try {
    return localId(t, ref);
  } catch (e) {
    throw new OpError((e as Error).message);
  }
}

/** The element of an op that changes or removes it: rejected when a human changed it after `base` (D11). */
function mustGet(t: Target, map: YElements, ref: string, base: number): { id: string; m: YElement } {
  const id = localRef(t, ref);
  const [edit] = humanEditsSince(t, [id], base);
  if (edit) {
    const what = edit.current === null ? "deleted" : "changed";
    throw new OpConflict(
      `${edit.id} was ${what} by a human after your last read (base ${base}); call read_canvas again and work from the current version`,
      edit,
    );
  }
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

function applyAdd(ctx: ToolContext, t: Target, map: YElements, op: z.infer<typeof addOp>, taken: Set<string>, canvasW: { w: number; h: number }): string {
  const entry = getEntry(op.type);
  if (!entry) throw new OpError(`unsupported type "${op.type}" (see list_element_types)`);
  const props = propsFromInput(op.props);
  const aboveId = op.above_id === undefined ? undefined : localRef(t, op.above_id);
  let layer = op.layer ?? 0;
  if (aboveId !== undefined) {
    const above = map.get(aboveId);
    if (!above) throw new OpError(`unknown above_id "${op.above_id}"`);
    const aboveLayer = (above.get("layer") as number | undefined) ?? 0;
    if (op.layer !== undefined && op.layer !== aboveLayer) throw new OpError(`above_id is on layer ${aboveLayer}, not ${op.layer}`);
    layer = aboveLayer;
  }
  const dir = keepsDirection(entry.type);
  const bx = normBox(coord(op.x, "x"), coord(op.w, "w"), dir);
  const by = normBox(coord(op.y, "y"), coord(op.h, "h"), dir);
  const id = newId((c) => taken.has(c));
  taken.add(id);
  const el: Element = {
    id,
    type: entry.type,
    x: bx.x!,
    y: by.x!,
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
    el.w = bx.w ?? entry.defaultSize?.w ?? 0;
    el.h = by.w ?? entry.defaultSize?.h ?? 0;
  }
  el.order = orderKey(map, id, aboveId);
  map.set(id, plainToElement(el));
  return id;
}

function applyUpdate(t: Target, map: YElements, op: z.infer<typeof updateOp>, base: number): string {
  const { id, m } = mustGet(t, map, op.id, base);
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
  checkProps(s.props);
  const flags = s.props?.flags === undefined ? undefined : normalizeFlags(s.props.flags);
  const curX = coord(s.x, "x") ?? (m.get("x") as number | undefined);
  const curY = coord(s.y, "y") ?? (m.get("y") as number | undefined);
  const dir = keepsDirection(type);
  const bx = normBox(curX, coord(s.w, "w"), dir);
  const by = normBox(curY, coord(s.h, "h"), dir);
  // all validation is above; nothing is written before this point
  if (s.x !== undefined || (s.w !== undefined && bx.x !== curX)) m.set("x", bx.x);
  if (s.y !== undefined || (s.h !== undefined && by.x !== curY)) m.set("y", by.x);
  if (bx.w !== undefined) m.set("w", bx.w);
  if (by.w !== undefined) m.set("h", by.w);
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

function applyReorder(t: Target, map: YElements, op: z.infer<typeof reorderOp>, base: number): string {
  const { id, m } = mustGet(t, map, op.id, base);
  const aboveId = op.above_id === undefined ? undefined : localRef(t, op.above_id);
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
  /** a conflict with a human edit also has `id`, `current` (null: deleted), `editedBy` (user id) and `seq` */
  rejected: Array<{
    index: number;
    op: string;
    reason: string;
    id?: string;
    current?: Element | null;
    editedBy?: string;
    seq?: number;
  }>;
  newIds: string[];
  /** seq after this edit; pass it as `base` next time */
  base: number;
  diagnostics: ReturnType<typeof exposedDiagnostics>;
}

/** D11: an op on an element a human changed after `base` is rejected; the other ops are applied. */
export function editElements(
  ctx: ToolContext,
  args: { screen: string; variant?: string | undefined; base: number; summary: string; ops: EditOp[] },
): EditResult {
  const doc = requireDoc(ctx);
  checkBase(doc, args.base);
  const t = resolveTarget(doc, args.screen, args.variant);
  const map = getVariantElements(t.variant);
  const size = canvasSize(getVariantCanvas(t.variant));
  const taken = allIds(doc.ydoc);
  const applied: EditResult["applied"] = [];
  const rejected: EditResult["rejected"] = [];
  const newIds: string[] = [];
  /** plain ids added or updated: the LLM's awareness selection */
  const touched = new Set<string>();

  doc.ydoc.transact(() => {
    args.ops.forEach((op, index) => {
      try {
        let id: string;
        if (op.op === "add") {
          id = applyAdd(ctx, t, map, op, taken, size);
          newIds.push(exposeId(t, id));
          touched.add(id);
        } else if (op.op === "update") {
          id = applyUpdate(t, map, op, args.base);
          touched.add(id);
        } else if (op.op === "reorder") id = applyReorder(t, map, op, args.base);
        else {
          const hit = mustGet(t, map, op.id, args.base);
          map.delete(hit.id);
          id = hit.id;
        }
        applied.push({ index, op: op.op, id: exposeId(t, id) });
      } catch (e) {
        if (!(e instanceof OpError)) throw e;
        if (e instanceof OpConflict) {
          const { id, current, editedBy, seq } = e.edit;
          rejected.push({ index, op: op.op, reason: e.message, id, current, editedBy, seq });
        } else rejected.push({ index, op: op.op, reason: e.message });
      }
    });
  }, originOf(ctx));
  touchLlm(t, [...touched].filter((id) => map.has(id)));

  return {
    applied,
    rejected,
    newIds,
    base: doc.seq,
    diagnostics: applied.length > 0 ? exposedDiagnostics(t, snapshot(t)) : [],
  };
}
