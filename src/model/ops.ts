import * as Y from "yjs";
import { PART_TYPE, estimateTextSize, getEntry } from "../catalog/catalog.js";
import { canvasSize } from "../catalog/docking.js";
import { fmtNum } from "../wf/generate.js";
import { isPlainFlag } from "../wf/parse.js";
import {
  allIds,
  comparePaint,
  elementToPlain,
  getVariant,
  getVariantCanvas,
  getVariantElements,
  listElements,
  parsePartContainer,
  plainToElement,
  type YElement,
  type YElements,
} from "./doc.js";
import { ID_PATTERN, newId } from "./ids.js";
import { orderAbove, orderTop } from "./order.js";
import type { Element, ElementProps } from "./types.js";

export interface PropsInput {
  /** text; "" clears it */
  label?: string;
  /** IW flags such as ".d", ".red"; replaces the list */
  flags?: string[];
  /** text size in px (whole number); null clears it */
  size?: number | null;
  /** part instances only (type "part"): the part it shows; fixed once added */
  partId?: string;
}

export type AddOp = {
  op: "add";
  /** used only if it is a valid id that is free in the doc; otherwise a new id is made */
  id?: string;
  type: string;
  x: number;
  y: number;
  w?: number;
  h?: number;
  layer?: number;
  props?: PropsInput;
  above_id?: string;
};
export type UpdateOp = {
  op: "update";
  id: string;
  set: { x?: number; y?: number; w?: number; h?: number; layer?: number; props?: PropsInput };
};
export type DeleteOp = { op: "delete"; id: string };
export type ReorderOp = { op: "reorder"; id: string; above_id?: string };
export type EditOp = AddOp | UpdateOp | DeleteOp | ReorderOp;

/** An op that cannot be applied; the other ops of the batch still are. */
export class OpError extends Error {}

export interface ApplyOpsOptions {
  /** `createdBy` of added elements; default: the origin */
  createdBy?: string;
  /** Maps an element ref of an op (`id`, `above_id`) to a bare id; throw an OpError for a bad ref. */
  resolveRef?: (ref: string) => string;
  /** Called with the bare id before an op updates, deletes or reorders it; throw an OpError to reject the op. */
  guard?: (id: string) => void;
  /**
   * Canvas size of a part by id (undefined: no such part). When set, `add` of a part instance is rejected for an unknown
   * part and the instance gets the part's size (spec 3.3); without it the catalog default size is used.
   */
  partSize?: (partId: string) => { w: number; h: number } | undefined;
}

export interface OpOutcome {
  index: number;
  op: EditOp["op"];
  /** bare id of the element the op worked on (when applied) */
  id?: string;
  /** set when the op was rejected */
  error?: OpError;
}

export interface ApplyOpsResult {
  addedIds: string[];
  updatedIds: string[];
  deletedIds: string[];
  reorderedIds: string[];
  /** one entry per op, in order */
  outcomes: OpOutcome[];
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

function propsFromInput(input: PropsInput | undefined, type: string): ElementProps {
  checkProps(input);
  if (type === PART_TYPE) {
    if (input?.label || input?.flags?.length || typeof input?.size === "number") {
      throw new OpError("a part instance has no label, flags or size");
    }
    if (typeof input?.partId !== "string" || input.partId === "") throw new OpError("a part instance needs props.partId");
    return { flags: [], partId: input.partId };
  }
  if (input?.partId !== undefined) throw new OpError(`props.partId is only for type "${PART_TYPE}"`);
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

/** Order key for `id` directly above `aboveId` (same layer), or on top of everything. */
function orderKey(map: YElements, id: string, aboveId: string | undefined): string {
  const others = listElements(map).filter((e) => e.id !== id);
  if (aboveId === undefined) return orderTop(others.map((e) => e.order));
  const above = others.find((e) => e.id === aboveId);
  if (!above) throw new OpError(`unknown above_id "${aboveId}"`);
  const next = others.find((e) => e.layer === above.layer && e.order > above.order);
  return orderAbove(above.order, next?.order);
}

interface Ctx {
  map: YElements;
  size: { w: number; h: number };
  taken: Set<string>;
  createdBy: string;
  ref: (ref: string) => string;
  guard: (id: string) => void;
  partSize: ((partId: string) => { w: number; h: number } | undefined) | undefined;
  /** the container is a part: no part instances inside */
  inPart: boolean;
}

/** The element of an op that changes or removes it. */
function mustGet(c: Ctx, ref: string): { id: string; m: YElement } {
  const id = c.ref(ref);
  c.guard(id);
  const m = c.map.get(id);
  if (!m) throw new OpError(`unknown element "${ref}"`);
  return { id, m };
}

function applyAdd(c: Ctx, op: AddOp): string {
  const entry = getEntry(op.type);
  if (!entry) throw new OpError(`unsupported type "${op.type}" (see list_element_types)`);
  if (entry.type === PART_TYPE && c.inPart) throw new OpError("a part cannot contain a part instance");
  const props = propsFromInput(op.props, entry.type);
  const partSize = entry.type === PART_TYPE ? c.partSize?.(String(props.partId)) : undefined;
  if (entry.type === PART_TYPE && c.partSize && !partSize) throw new OpError(`unknown part "${String(props.partId)}" (manage_parts shows the parts)`);
  const aboveId = op.above_id === undefined ? undefined : c.ref(op.above_id);
  let layer = op.layer ?? 0;
  if (aboveId !== undefined) {
    const above = c.map.get(aboveId);
    if (!above) throw new OpError(`unknown above_id "${op.above_id}"`);
    const aboveLayer = (above.get("layer") as number | undefined) ?? 0;
    if (op.layer !== undefined && op.layer !== aboveLayer) throw new OpError(`above_id is on layer ${aboveLayer}, not ${op.layer}`);
    layer = aboveLayer;
  }
  const dir = keepsDirection(entry.type);
  const bx = normBox(coord(op.x, "x"), coord(op.w, "w"), dir);
  const by = normBox(coord(op.y, "y"), coord(op.h, "h"), dir);
  const id = op.id !== undefined && ID_PATTERN.test(op.id) && !c.taken.has(op.id) ? op.id : newId(c.taken);
  c.taken.add(id);
  const el: Element = {
    id,
    type: entry.type,
    x: bx.x!,
    y: by.x!,
    layer,
    order: "",
    props,
    createdBy: c.createdBy,
    createdAt: Date.now(),
  };
  if (entry.kind === "point") {
    const est = estimateTextSize(entry.type, props.label, props.size);
    el.w = est.w;
    el.h = est.h;
  } else if (entry.kind === "full") {
    el.x = 0;
    el.y = 0;
    el.w = c.size.w;
    el.h = c.size.h;
  } else if (partSize) {
    // a part instance has the size of its part and cannot be resized
    el.w = partSize.w;
    el.h = partSize.h;
  } else {
    el.w = bx.w ?? entry.defaultSize?.w ?? 0;
    el.h = by.w ?? entry.defaultSize?.h ?? 0;
  }
  el.order = orderKey(c.map, id, aboveId);
  c.map.set(id, plainToElement(el));
  return id;
}

function applyUpdate(c: Ctx, op: UpdateOp): string {
  const { id, m } = mustGet(c, op.id);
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
  if (type === PART_TYPE) {
    if (s.w !== undefined || s.h !== undefined) throw new OpError("a part instance has the size of its part; it cannot be resized");
    if (s.props !== undefined) throw new OpError("a part instance has no props to change");
  } else if (s.props?.partId !== undefined) {
    throw new OpError(`props.partId is only for type "${PART_TYPE}"`);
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

function applyReorder(c: Ctx, op: ReorderOp): string {
  const { id, m } = mustGet(c, op.id);
  const aboveId = op.above_id === undefined ? undefined : c.ref(op.above_id);
  if (aboveId === id) throw new OpError("an element cannot be above itself");
  if (aboveId !== undefined) {
    const above = c.map.get(aboveId);
    if (!above) throw new OpError(`unknown above_id "${op.above_id}"`);
    const myLayer = (m.get("layer") as number | undefined) ?? 0;
    const aboveLayer = (above.get("layer") as number | undefined) ?? 0;
    if (myLayer !== aboveLayer) throw new OpError(`above_id is on layer ${aboveLayer}, this element on layer ${myLayer}`);
  }
  m.set("order", orderKey(c.map, id, aboveId));
  return id;
}

/**
 * Applies `ops` to one screen/variant in one transaction (nested in an outer transaction if there is one).
 * A rejected op (OpError) is reported in `outcomes`; the other ops are applied. Any other error is thrown.
 */
export function applyOps(
  doc: Y.Doc,
  screenId: string,
  variantId: string,
  ops: readonly EditOp[],
  origin: string,
  opts: ApplyOpsOptions = {},
): ApplyOpsResult {
  const variant = getVariant(doc, screenId, variantId);
  if (!variant) throw new Error(`unknown screen/variant ${screenId}/${variantId}`);
  const c: Ctx = {
    map: getVariantElements(variant),
    size: canvasSize(getVariantCanvas(variant)),
    taken: allIds(doc),
    createdBy: opts.createdBy ?? origin,
    ref: opts.resolveRef ?? ((r) => r),
    guard: opts.guard ?? (() => undefined),
    partSize: opts.partSize,
    inPart: parsePartContainer(screenId) !== undefined,
  };
  const result: ApplyOpsResult = { addedIds: [], updatedIds: [], deletedIds: [], reorderedIds: [], outcomes: [] };
  doc.transact(() => {
    ops.forEach((op, index) => {
      try {
        let id: string;
        if (op.op === "add") {
          id = applyAdd(c, op);
          result.addedIds.push(id);
        } else if (op.op === "update") {
          id = applyUpdate(c, op);
          result.updatedIds.push(id);
        } else if (op.op === "reorder") {
          id = applyReorder(c, op);
          result.reorderedIds.push(id);
        } else {
          const hit = mustGet(c, op.id);
          c.map.delete(hit.id);
          c.taken.delete(hit.id);
          id = hit.id;
          result.deletedIds.push(id);
        }
        result.outcomes.push({ index, op: op.op, id });
      } catch (e) {
        if (!(e instanceof OpError)) throw e;
        result.outcomes.push({ index, op: op.op, error: e });
      }
    });
  }, origin);
  return result;
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Ops that turn `before` into `after` (same screen/variant), matched by id: delete, add, update, reorder. */
export function diffToOps(before: readonly Element[], after: readonly Element[]): EditOp[] {
  const beforeById = new Map(before.map((e) => [e.id, e]));
  const afterById = new Map(after.map((e) => [e.id, e]));
  const kindOf = (e: Element) => getEntry(e.type)?.kind;
  const ops: EditOp[] = [];

  // an element whose type changed cannot be updated: delete + add under the same id
  const retyped = new Set<string>();
  for (const [id, b] of beforeById) {
    const a = afterById.get(id);
    if (a && a.type !== b.type) retyped.add(id);
  }
  for (const b of before) if (!afterById.has(b.id) || retyped.has(b.id)) ops.push({ op: "delete", id: b.id });

  const adds: Element[] = [];
  for (const a of after) {
    if (beforeById.has(a.id) && !retyped.has(a.id)) continue;
    adds.push(a);
    const props: PropsInput = {};
    if (a.props.label) props.label = a.props.label;
    if (a.props.flags && a.props.flags.length > 0) props.flags = [...a.props.flags];
    if (typeof a.props.size === "number") props.size = a.props.size;
    if (a.type === PART_TYPE && typeof a.props.partId === "string") props.partId = a.props.partId;
    const op: AddOp = { op: "add", id: a.id, type: a.type, x: a.x, y: a.y };
    if (a.w !== undefined) op.w = a.w;
    if (a.h !== undefined) op.h = a.h;
    if (a.layer !== 0) op.layer = a.layer;
    if (Object.keys(props).length > 0) op.props = props;
    ops.push(op);
  }

  const addedIds = new Set(adds.map((e) => e.id));
  for (const a of after) {
    const b = beforeById.get(a.id);
    if (!b || addedIds.has(a.id)) continue;
    const kind = kindOf(a);
    const set: UpdateOp["set"] = {};
    if (kind !== "full") {
      if (a.x !== b.x) set.x = a.x;
      if (a.y !== b.y) set.y = a.y;
    }
    if (kind !== "full" && kind !== "point") {
      if (a.w !== b.w && a.w !== undefined) set.w = a.w;
      if (a.h !== b.h && a.h !== undefined) set.h = a.h;
    }
    if (a.layer !== b.layer) set.layer = a.layer;
    const props: PropsInput = {};
    if (a.type === PART_TYPE) {
      // x, y, layer only; a part instance has no props to change
      if (Object.keys(set).length > 0) ops.push({ op: "update", id: a.id, set });
      continue;
    }
    if (a.props.label !== b.props.label) props.label = a.props.label ?? "";
    if (a.props.size !== b.props.size) props.size = a.props.size ?? null;
    if (!sameJson(a.props.flags ?? [], b.props.flags ?? [])) props.flags = [...(a.props.flags ?? [])];
    if (Object.keys(props).length > 0) set.props = props;
    if (Object.keys(set).length > 0) ops.push({ op: "update", id: a.id, set });
  }

  // order: per layer, the sequence the doc has after the ops above vs the sequence in `after`
  const wanted = new Map<number, string[]>();
  for (const a of [...after].sort(comparePaint)) {
    const list = wanted.get(a.layer) ?? [];
    list.push(a.id);
    wanted.set(a.layer, list);
  }
  const have = new Map<number, string[]>();
  const kept = after.filter((a) => beforeById.has(a.id) && !addedIds.has(a.id));
  // within a layer the kept elements keep the order key they had before
  const byOldOrder = (x: Element, y: Element) => comparePaint({ ...x, layer: 0, order: beforeById.get(x.id)!.order }, { ...y, layer: 0, order: beforeById.get(y.id)!.order });
  for (const a of [...kept].sort(byOldOrder)) {
    const list = have.get(a.layer) ?? [];
    list.push(a.id);
    have.set(a.layer, list);
  }
  for (const a of adds) {
    const list = have.get(a.layer) ?? [];
    list.push(a.id);
    have.set(a.layer, list);
  }
  for (const [layer, want] of wanted) {
    const cur = have.get(layer) ?? [];
    const first = want.findIndex((id, i) => cur[i] !== id);
    // "reorder" without above_id puts the element on top: from the first mismatch on, move each to the top in order
    if (first >= 0) for (const id of want.slice(first)) ops.push({ op: "reorder", id });
  }
  return ops;
}
