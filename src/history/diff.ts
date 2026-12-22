import * as Y from "yjs";
import { elementToPlain, getVariant, getVariantCanvas, getVariantElements } from "../model/doc.js";
import type { Canvas, Element } from "../model/types.js";
import type { HostedDoc } from "../server/host.js";
import type { OriginKind, TimelineRow } from "../store/db.js";
import { NotUndoable } from "../store/db.js";
import { CANVAS_ID, CanvasAcc, ElementAcc, splitContainer, type CanvasChange, type ElementChange } from "./plan.js";

/** One timeline entry with what it did to the elements and canvases. */
export interface EntryDiff {
  entry: number;
  authorId: string;
  kind: OriginKind;
  at: number;
  fromSeq: number;
  toSeq: number;
  summary: string | null;
  /** `<screen>/<variant>/<id>` -> before/after */
  elements: Map<string, ElementChange>;
  /** `<screen>/<variant>` -> canvas before/after, only containers whose canvas changed */
  canvas: Map<string, CanvasChange>;
  source: "live" | "storage";
}

const cache = new WeakMap<HostedDoc, Map<number, EntryDiff>>();

/** The diff of an entry this process recorded (memory only). */
export function entryDiffLive(doc: HostedDoc, entry: number): EntryDiff | undefined {
  const e = doc.rec.getEntry(entry);
  if (!e) return undefined;
  return {
    entry: e.entry,
    authorId: e.authorId,
    kind: e.kind,
    at: e.at,
    fromSeq: e.fromSeq,
    toSeq: e.toSeq,
    summary: e.summary,
    elements: new Map([...e.diff].map(([k, d]) => [k, { before: d.before, after: d.after }])),
    canvas: new Map([...e.canvas].map(([k, d]) => [k, { before: d.before, after: d.after }])),
    source: "live",
  };
}

function elementIn(ydoc: Y.Doc, container: string, id: string): Element | null {
  const { screen, variant } = splitContainer(container);
  const v = getVariant(ydoc, screen, variant);
  const m = v ? getVariantElements(v).get(id) : undefined;
  return m ? elementToPlain(m) : null;
}

function canvasIn(ydoc: Y.Doc, container: string): Canvas | undefined {
  const { screen, variant } = splitContainer(container);
  const v = getVariant(ydoc, screen, variant);
  return v ? getVariantCanvas(v) : undefined;
}

/**
 * The diff of an entry rebuilt from storage: the state before (`from_seq - 1`) and after (`to_seq`), reading only the
 * elements in `timeline_elements` (plus the canvas of the containers they and the entry's screen/variant name).
 * Throws NotUndoable when the state before the entry was compacted away.
 */
export function entryDiffRebuilt(doc: HostedDoc, row: TimelineRow): EntryDiff {
  const store = doc.store;
  if (!store || !doc.docId) throw new Error("this doc is not stored");
  const all = store.entryElements(doc.docId, row.entry);
  const keys = all.filter((k) => k.elementId !== CANVAS_ID);
  // containers whose canvas the entry changed carry a `@canvas` row; older rows fall back to the entry's own container
  const containers = new Set(all.filter((k) => k.elementId === CANVAS_ID).map((k) => `${k.screenId}/${k.variantId}`));
  if (row.screenId !== null && row.variantId !== null) containers.add(`${row.screenId}/${row.variantId}`);
  // The entry's author's rows interleave with other authors' rows. Replay everything from the state before the entry
  // and read the entry's elements at the edges of each of the author's segments (runs of consecutive rows), the same
  // segments the recorder composes live (`ElementAcc`), so live and rebuilt diffs are equal.
  const cur = doc.rebuildAt(row.fromSeq - 1);
  try {
    const rows = store.updatesAfter(doc.docId, row.fromSeq - 1, row.toSeq);
    const acc = new Map<string, ElementAcc>(keys.map((k) => [`${k.screenId}/${k.variantId}/${k.elementId}`, new ElementAcc()]));
    const cacc = new Map<string, CanvasAcc>([...containers].map((c) => [c, new CanvasAcc()]));
    let open: { el: Map<string, Element | null>; canvas: Map<string, Canvas | undefined> } | undefined;
    const snap = (): NonNullable<typeof open> => ({
      el: new Map(keys.map((k) => [`${k.screenId}/${k.variantId}/${k.elementId}`, elementIn(cur, `${k.screenId}/${k.variantId}`, k.elementId)])),
      canvas: new Map([...containers].map((c) => [c, canvasIn(cur, c)])),
    });
    const seal = (): void => {
      if (!open) return;
      const now = snap();
      for (const [key, a] of acc) a.step(open.el.get(key) ?? null, now.el.get(key) ?? null);
      for (const [c, a] of cacc) {
        const b = open.canvas.get(c);
        const n = now.canvas.get(c);
        if (b && n) a.step(b, n);
      }
      open = undefined;
    };
    for (const r of rows) {
      const mine = r.authorId === row.authorId;
      if (mine && !open) open = snap();
      if (!mine) seal();
      Y.applyUpdate(cur, r.update);
    }
    seal();
    const elements = new Map<string, ElementChange>();
    for (const [key, a] of acc) {
      const r = a.result();
      if (r) elements.set(key, r);
    }
    const canvas = new Map<string, CanvasChange>();
    for (const [c, a] of cacc) {
      const r = a.result();
      if (r) canvas.set(c, r);
    }
    return {
      entry: row.entry,
      authorId: row.authorId,
      kind: row.originKind,
      at: row.at,
      fromSeq: row.fromSeq,
      toSeq: row.toSeq,
      summary: row.summary,
      elements,
      canvas,
      source: "storage",
    };
  } finally {
    cur.destroy();
  }
}

/**
 * The diff of an entry: memory first, else rebuilt from storage (rebuilt diffs are cached; entries are final once closed).
 * `undefined`: no such entry, or it is older than the stored history (compacted).
 */
export function entryDiff(doc: HostedDoc, entry: number): EntryDiff | undefined {
  const live = entryDiffLive(doc, entry);
  if (live) return live;
  let cached = cache.get(doc);
  const hit = cached?.get(entry);
  if (hit) return hit;
  const store = doc.store;
  if (!store || !doc.docId) return undefined;
  const row = store.getEntry(doc.docId, entry);
  if (!row) return undefined;
  try {
    const d = entryDiffRebuilt(doc, row);
    if (!cached) cache.set(doc, (cached = new Map()));
    cached.set(entry, d);
    if (cached.size > 400) cached.delete(cached.keys().next().value as number);
    return d;
  } catch (e) {
    if (e instanceof NotUndoable) return undefined;
    throw e;
  }
}
