import * as Y from "yjs";
import { elementToPlain, getVariant, getVariantElements, plainToElement, type YElement } from "../model/doc.js";
import type { Canvas, Element } from "../model/types.js";

/** Spec 7 / plan M5 Terms: the keys an undo reverts, one by one. The container `canvas` is handled the same way (`CANVAS_KEYS`). */
export const UNDO_KEYS = [
  "type",
  "x",
  "y",
  "w",
  "h",
  "layer",
  "order",
  "props.label",
  "props.flags",
  "props.size",
  "props.partId",
] as const;
export type UndoKey = (typeof UNDO_KEYS)[number];

export const CANVAS_KEYS = ["preset", "w", "h", "style"] as const;
export type CanvasKey = (typeof CANVAS_KEYS)[number];

/** What one entry did to one element (`before` / `after` null: it did not exist). */
export interface ElementChange {
  before: Element | null;
  after: Element | null;
}

export interface CanvasChange {
  before: Canvas;
  after: Canvas;
}

/** The part of an entry diff the planner reads. Element keys are `<screen>/<variant>/<id>`, canvas keys `<screen>/<variant>`. */
export interface PlanDiff {
  toSeq: number;
  /** who made the entry and where it starts: lets the planner ask `othersChanged` (absent in hand-made diffs) */
  entry?: number;
  authorId?: string;
  fromSeq?: number;
  elements: ReadonlyMap<string, ElementChange>;
  canvas: ReadonlyMap<string, CanvasChange>;
}

/** The entry an `othersChanged` question is about. */
export interface EntryRef {
  entry: number;
  authorId: string;
  fromSeq: number;
}

/** Keys (undo keys, or canvas keys) another author changed; `"all"`: the element came or went, or that is not known. */
export type ChangedKeys = ReadonlySet<string> | "all";

/** The doc as it is now, as far as the planner needs it. */
export interface CurrentState {
  /** `undefined`: the container (variant, part) is gone; `null`: no such element */
  element(container: string, id: string): Element | null | undefined;
  /** `undefined`: the container is gone */
  canvas(container: string): Canvas | undefined;
  /** the id is used by an element of that container (ids repeat across variants: only the container counts) */
  idTaken(container: string, id: string): boolean;
  /** a human changed (or deleted) the element after `seq`; `id` = `CANVAS_ID` asks about the container canvas */
  humanAfter(container: string, id: string, seq: number): boolean;
  /**
   * Authorship (OQ-69): the keys another author (not the entry's own) changed on the element (`CANVAS_ID`: the canvas)
   * after the entry began. Those keys are never reverted by the entry's undo. Absent: nobody else counts.
   */
  othersChanged?(container: string, id: string, entry: EntryRef): ChangedKeys | undefined;
}

/** `timeline_elements.element_id` of the row that marks an entry changing the canvas of a container. */
export const CANVAS_ID = "@canvas";

export type Write =
  /** revert some keys of an element */
  | { op: "patch"; container: string; id: string; keys: Array<{ key: UndoKey; value: unknown }> }
  | { op: "delete"; container: string; id: string }
  | { op: "add"; container: string; id: string; element: Element }
  | { op: "canvas"; container: string; keys: Array<{ key: CanvasKey; value: unknown }> };

export interface Skipped {
  container: string;
  /** element id; `canvas` for the container canvas */
  id: string;
  /** undo keys (or canvas keys) that were not reverted; `deleted` / `container` / `id` for whole-element conflicts */
  keys: string[];
}

export interface Plan {
  writes: Write[];
  skipped: Skipped[];
  /** a human changed (or deleted) a touched element after the entry: an LLM undo is then a suggestion (D11) */
  conflictsWithHuman: boolean;
}

export function keyValue(el: Element, key: UndoKey): unknown {
  if (key.startsWith("props.")) return (el.props as Record<string, unknown>)[key.slice("props.".length)];
  return (el as unknown as Record<string, unknown>)[key];
}

export function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/** Undo keys whose values differ. */
export function differingKeys(a: Element, b: Element): UndoKey[] {
  return UNDO_KEYS.filter((k) => !sameValue(keyValue(a, k), keyValue(b, k)));
}

export function splitElementKey(key: string): { container: string; id: string } {
  const i = key.lastIndexOf("/");
  return { container: key.slice(0, i), id: key.slice(i + 1) };
}

export function splitContainer(container: string): { screen: string; variant: string } {
  const i = container.indexOf("/");
  return { screen: container.slice(0, i), variant: container.slice(i + 1) };
}

/**
 * 3-way undo plan (spec 7, OQ-69). `diff` is what the entry did (`before` -> `after`), `current` the doc now.
 * - updated element: a key goes back to `before` only if it still holds the entry's `after` (later edits of others stay);
 * - added element: removed only if every key still equals `after`, otherwise kept and reported;
 * - deleted element: added again under the same id if the id is free;
 * - canvas: per key like an updated element.
 * A plan without writes means the entry is already undone (or nothing of it can be undone any more).
 */
export function planUndo(current: CurrentState, diff: PlanDiff): Plan {
  const writes: Write[] = [];
  const skipped: Skipped[] = [];
  let human = false;
  const ref: EntryRef | undefined =
    diff.authorId !== undefined && diff.fromSeq !== undefined && current.othersChanged
      ? { entry: diff.entry ?? 0, authorId: diff.authorId, fromSeq: diff.fromSeq }
      : undefined;
  const others = (container: string, id: string): ChangedKeys | undefined => (ref ? current.othersChanged!(container, id, ref) : undefined);
  const blockedKey = (set: ChangedKeys | undefined, k: string): boolean => set === "all" || (set !== undefined && set.has(k));

  for (const key of [...diff.elements.keys()].sort()) {
    const d = diff.elements.get(key)!;
    const { container, id } = splitElementKey(key);
    if (current.humanAfter(container, id, diff.toSeq)) human = true;
    if (d.before === null && d.after === null) continue;
    const cur = current.element(container, id);
    if (cur === undefined) {
      // the container is gone: an element the entry added needs no undo, any other cannot be brought back
      if (d.before !== null) skipped.push({ container, id, keys: ["container"] });
      continue;
    }
    if (d.before === null) {
      // added by the entry
      if (cur === null) continue;
      // somebody else changed the element since: it is theirs now, whatever its values say
      const theirs = others(container, id);
      if (theirs === "all" || (theirs !== undefined && theirs.size > 0)) {
        skipped.push({ container, id, keys: theirs === "all" ? ["all"] : [...theirs].sort() });
        continue;
      }
      const diffs = differingKeys(cur, d.after!);
      if (diffs.length === 0) writes.push({ op: "delete", container, id });
      else skipped.push({ container, id, keys: diffs });
    } else if (d.after === null) {
      // deleted by the entry
      if (cur !== null) {
        if (differingKeys(cur, d.before).length > 0) skipped.push({ container, id, keys: ["id"] });
        continue;
      }
      if (current.idTaken(container, id)) skipped.push({ container, id, keys: ["id"] });
      else writes.push({ op: "add", container, id, element: d.before });
    } else {
      // updated
      const changed = differingKeys(d.before, d.after);
      if (changed.length === 0) continue;
      if (cur === null) {
        skipped.push({ container, id, keys: ["deleted"] });
        continue;
      }
      const keys: Array<{ key: UndoKey; value: unknown }> = [];
      const kept: string[] = [];
      const theirs = others(container, id);
      for (const k of changed) {
        const now = keyValue(cur, k);
        if (blockedKey(theirs, k)) {
          // another author changed this key after the entry: it may hold the entry's value again, but it is not ours to revert
          if (!sameValue(now, keyValue(d.before, k))) kept.push(k);
        } else if (sameValue(now, keyValue(d.after, k))) keys.push({ key: k, value: keyValue(d.before, k) });
        // already back at the old value (undone before): nothing to do, nothing to report
        else if (!sameValue(now, keyValue(d.before, k))) kept.push(k);
      }
      if (keys.length > 0) writes.push({ op: "patch", container, id, keys });
      if (kept.length > 0) skipped.push({ container, id, keys: kept });
    }
  }

  for (const container of [...diff.canvas.keys()].sort()) {
    const d = diff.canvas.get(container)!;
    if (current.humanAfter(container, CANVAS_ID, diff.toSeq)) human = true;
    const cur = current.canvas(container);
    if (cur === undefined) continue;
    const keys: Array<{ key: CanvasKey; value: unknown }> = [];
    const kept: string[] = [];
    const theirs = others(container, CANVAS_ID);
    for (const k of CANVAS_KEYS) {
      if (sameValue(d.before[k], d.after[k])) continue;
      if (blockedKey(theirs, k)) {
        if (!sameValue(cur[k], d.before[k])) kept.push(k);
      } else if (sameValue(cur[k], d.after[k])) keys.push({ key: k, value: d.before[k] });
      else if (!sameValue(cur[k], d.before[k])) kept.push(k);
    }
    if (keys.length > 0) writes.push({ op: "canvas", container, keys });
    if (kept.length > 0) skipped.push({ container, id: "canvas", keys: kept });
  }

  return { writes, skipped, conflictsWithHuman: human };
}

function setKey(m: YElement, key: UndoKey, value: unknown): void {
  if (key.startsWith("props.")) {
    const pk = key.slice("props.".length);
    let pm = m.get("props") as Y.Map<unknown> | undefined;
    if (!pm) {
      pm = new Y.Map<unknown>();
      pm.set("flags", []);
      m.set("props", pm);
    }
    if (pk === "flags") pm.set("flags", Array.isArray(value) ? [...(value as string[])] : []);
    else if (value === undefined || value === null) pm.delete(pk);
    else pm.set(pk, value);
    return;
  }
  if (value === undefined || value === null) m.delete(key);
  else m.set(key, value);
}

/** Writes a plan into the Y maps in one transaction with `origin`. Returns how many writes landed. */
export function applyWrites(ydoc: Y.Doc, writes: readonly Write[], origin: string): number {
  let n = 0;
  ydoc.transact(() => {
    for (const w of writes) {
      const { screen, variant } = splitContainer(w.container);
      const container = getVariant(ydoc, screen, variant);
      if (!container) continue;
      if (w.op === "canvas") {
        const canvas = container.get("canvas");
        if (!(canvas instanceof Y.Map)) continue;
        for (const { key, value } of w.keys) {
          if (value === undefined || value === null) canvas.delete(key);
          else canvas.set(key, value);
        }
        n++;
        continue;
      }
      const elements = getVariantElements(container);
      if (w.op === "add") {
        if (elements.has(w.id)) continue;
        elements.set(w.id, plainToElement(w.element));
      } else if (w.op === "delete") {
        if (!elements.has(w.id)) continue;
        elements.delete(w.id);
      } else {
        const m = elements.get(w.id);
        if (!m) continue;
        for (const { key, value } of w.keys) setKey(m, key, value);
      }
      n++;
    }
  }, origin);
  return n;
}

/** Makes `m` equal to `el` (restore): every field is set, fields `el` does not have are removed. */
export function syncElement(m: YElement, el: Element): void {
  const set = (k: string, v: unknown): void => {
    if (v === undefined) m.delete(k);
    else if (!sameValue(m.get(k), v)) m.set(k, v);
  };
  set("type", el.type);
  set("x", el.x);
  set("y", el.y);
  set("w", el.w);
  set("h", el.h);
  set("layer", el.layer);
  set("order", el.order);
  let pm = m.get("props") as Y.Map<unknown> | undefined;
  if (!pm) {
    pm = new Y.Map<unknown>();
    m.set("props", pm);
  }
  for (const k of [...pm.keys()]) if (k !== "flags" && !(k in el.props)) pm.delete(k);
  for (const [k, v] of Object.entries(el.props)) {
    if (k === "flags") {
      if (!sameValue(pm.get("flags"), v)) pm.set("flags", [...(v as string[])]);
    } else if (v !== undefined && !sameValue(pm.get(k), v)) pm.set(k, v);
  }
  if (!pm.has("flags")) pm.set("flags", []);
}

// ---- composing one author's changes (entries may interleave with other authors' rows) ----

function cloneElement(el: Element): Element {
  return JSON.parse(JSON.stringify(el)) as Element;
}

function putKey(el: Element, key: UndoKey, value: unknown): void {
  if (key.startsWith("props.")) {
    const props = el.props as unknown as Record<string, unknown>;
    const pk = key.slice("props.".length);
    if (value === undefined) delete props[pk];
    else props[pk] = value;
    return;
  }
  const rec = el as unknown as Record<string, unknown>;
  if (value === undefined) delete rec[key];
  else rec[key] = value;
}

interface KeyRange {
  before: unknown;
  after: unknown;
}

/**
 * What one author did to one element over an entry, from that author's own steps only. A step is one *segment*: a run of
 * the author's consecutive updates with no other author's update in between (`before` = the element before the first,
 * `after` = after the last). Per key, `before` is the value before the first step that changed the key and `after` the
 * value after the last one; keys the author never changed hold the same (newest) value on both sides, so another
 * author's change in between never shows up as the author's. Live and rebuilt diffs both go through this class.
 */
export class ElementAcc {
  private first: Element | null | undefined;
  private last: Element | null = null;
  private lastBefore: Element | null = null;
  private steps = 0;
  private keys = new Map<UndoKey, KeyRange>();

  /** One segment. A segment that changed nothing is ignored. */
  step(before: Element | null, after: Element | null): void {
    if (sameValue(before, after)) return;
    this.steps++;
    if (this.first === undefined) this.first = before;
    this.last = after;
    this.lastBefore = before;
    if (before === null || after === null) return;
    for (const k of differingKeys(before, after)) {
      const r = this.keys.get(k);
      if (r) r.after = keyValue(after, k);
      else this.keys.set(k, { before: keyValue(before, k), after: keyValue(after, k) });
    }
  }

  private copy(): ElementAcc {
    const c = new ElementAcc();
    c.first = this.first;
    c.last = this.last;
    c.lastBefore = this.lastBefore;
    c.steps = this.steps;
    for (const [k, r] of this.keys) c.keys.set(k, { ...r });
    return c;
  }

  /** The diff so far; `pending` is a segment still open (not added). Undefined: no net change. */
  result(pending?: { before: Element | null; after: Element | null }): ElementChange | undefined {
    let a: ElementAcc = this;
    if (pending && !sameValue(pending.before, pending.after)) {
      a = this.copy();
      a.step(pending.before, pending.after);
    }
    if (a.steps === 0) return undefined;
    const first = a.first ?? null;
    const last = a.last;
    if (first === null && last === null) return undefined;
    if (first === null) return { before: null, after: last };
    if (last === null) return { before: a.lastBefore, after: null };
    const before = cloneElement(last);
    const after = cloneElement(last);
    let any = false;
    for (const [k, r] of a.keys) {
      if (sameValue(r.before, r.after)) continue;
      putKey(before, k, r.before);
      putKey(after, k, r.after);
      any = true;
    }
    return any ? { before, after } : undefined;
  }
}

/** `ElementAcc` for the canvas of one container. */
export class CanvasAcc {
  private last: Canvas | undefined;
  private steps = 0;
  private keys = new Map<CanvasKey, KeyRange>();

  step(before: Canvas, after: Canvas): void {
    if (sameValue(before, after)) return;
    this.steps++;
    this.last = after;
    for (const k of CANVAS_KEYS) {
      if (sameValue(before[k], after[k])) continue;
      const r = this.keys.get(k);
      if (r) r.after = after[k];
      else this.keys.set(k, { before: before[k], after: after[k] });
    }
  }

  private copy(): CanvasAcc {
    const c = new CanvasAcc();
    c.last = this.last;
    c.steps = this.steps;
    for (const [k, r] of this.keys) c.keys.set(k, { ...r });
    return c;
  }

  result(pending?: { before: Canvas; after: Canvas }): CanvasChange | undefined {
    let a: CanvasAcc = this;
    if (pending && !sameValue(pending.before, pending.after)) {
      a = this.copy();
      a.step(pending.before, pending.after);
    }
    if (a.steps === 0 || !a.last) return undefined;
    const before: Record<string, unknown> = JSON.parse(JSON.stringify(a.last));
    const after: Record<string, unknown> = JSON.parse(JSON.stringify(a.last));
    let any = false;
    for (const [k, r] of a.keys) {
      if (sameValue(r.before, r.after)) continue;
      if (r.before === undefined) delete before[k];
      else before[k] = r.before;
      if (r.after === undefined) delete after[k];
      else after[k] = r.after;
      any = true;
    }
    return any ? { before: before as Canvas, after: after as Canvas } : undefined;
  }
}

/** A `CurrentState` over a live Y.Doc. `humanAfter` is given by the host index. */
export function stateOfDoc(ydoc: Y.Doc, humanAfter: CurrentState["humanAfter"]): CurrentState {
  const state: CurrentState = {
    element(container, id) {
      const { screen, variant } = splitContainer(container);
      const v = getVariant(ydoc, screen, variant);
      if (!v) return undefined;
      const m = getVariantElements(v).get(id);
      return m ? elementToPlain(m) : null;
    },
    canvas(container) {
      const { screen, variant } = splitContainer(container);
      const c = getVariant(ydoc, screen, variant)?.get("canvas");
      if (!(c instanceof Y.Map)) return undefined;
      const out: Canvas = {};
      for (const k of CANVAS_KEYS) {
        const v = c.get(k);
        if (v !== undefined) (out as Record<string, unknown>)[k] = v;
      }
      return out;
    },
    idTaken(container, id) {
      const el = state.element(container, id);
      return el !== undefined && el !== null;
    },
    humanAfter,
  };
  return state;
}
