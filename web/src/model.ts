import { useEffect, useState } from "react";
import * as Y from "yjs";
import { canvasSize, defaultSpot } from "../../src/catalog/docking";
import { estimateTextSize, getEntry } from "../../src/catalog/catalog";
import {
  PART_VARIANT,
  elementToPlain,
  getVariant,
  getVariantCanvas,
  getVariantElements,
  listElements,
  newElementId,
  parsePartContainer,
  partContainerId,
  plainToElement,
  type YElement,
  type YElements,
} from "../../src/model/doc";
import { orderAbove, orderTop } from "../../src/model/order";
import { addPartInstance, listParts, listScreens, type PartInfo, type ScreenInfo } from "../../src/model/structure";
import type { Canvas, Element } from "../../src/model/types";
import { GRID, placeCentred, type Point, type RectWrite } from "./geometry";

export interface View {
  /** a normal screen id, or `@part:<id>` when a part is being edited */
  screenId: string;
  /** a variant id, or `@part` */
  variantId: string;
  /** screen name, or the part name when `partId` is set */
  screenName: string;
  variantName: string;
  /** set when the view is a part (screenId/variantId are the sentinels) */
  partId?: string;
  canvas: Canvas;
  size: { w: number; h: number };
  /** paint order, ascending */
  elements: Element[];
  seed: number | undefined;
  screens: ScreenInfo[];
  parts: PartInfo[];
  /** every part's canvas and elements, for flattening part instances when generating `.wf` */
  partsMap: ReadonlyMap<string, { canvas: Canvas; elements: Element[] }>;
}

export type ViewMode = "edit" | "board" | "variants";

/** A screen/variant (or part, with the sentinel ids) to show instead of the default one, and the app mode. */
export interface ViewWant {
  screen: string;
  variant: string;
  mode?: ViewMode;
}

/** Want of a screen's variant; of a part when `screen` is a part container id. */
export function wantOf(screen: string, variant: string, mode: ViewMode = "edit"): ViewWant {
  return { screen, variant, mode };
}

/** Want that edits a part in its own canvas. */
export function partWant(partId: string): ViewWant {
  return { screen: partContainerId(partId), variant: PART_VARIANT, mode: "edit" };
}

function readPartsMap(doc: Y.Doc): Map<string, { canvas: Canvas; elements: Element[] }> {
  const out = new Map<string, { canvas: Canvas; elements: Element[] }>();
  for (const [id, p] of doc.getMap<Y.Map<unknown>>("parts")) {
    if (p.get("canvas") && p.get("elements")) out.set(id, { canvas: getVariantCanvas(p), elements: listElements(getVariantElements(p)) });
  }
  return out;
}

/** The wanted screen/variant (or part) when it exists, else the first screen by `order` and its main variant (spec 4). */
export function readView(doc: Y.Doc, want?: ViewWant | null): View | undefined {
  const screens = listScreens(doc);
  let screenId: string | undefined;
  let variantId: string | undefined;
  let screenName = "";
  let variantName = "";
  let partId: string | undefined;
  const wanted = want ? getVariant(doc, want.screen, want.variant) : undefined;
  if (want && wanted) {
    screenId = want.screen;
    variantId = want.variant;
    partId = parsePartContainer(want.screen);
    if (partId !== undefined) {
      screenName = String(doc.getMap<Y.Map<unknown>>("parts").get(partId)?.get("name") ?? "");
    } else {
      const s = screens.find((x) => x.id === want.screen);
      screenName = s?.name ?? "";
      variantName = s?.variants.find((v) => v.id === want.variant)?.name ?? "";
    }
  } else {
    // the wanted variant is gone (deleted, picked away): stay on its screen's main; the first screen only when the screen is gone too
    const first = (want ? screens.find((s) => s.id === want.screen) : undefined) ?? screens[0];
    if (!first) return undefined;
    screenId = first.id;
    variantId = first.main;
    screenName = first.name;
    variantName = first.variants.find((v) => v.id === first.main)?.name ?? "";
  }
  const variant = getVariant(doc, screenId, variantId);
  if (!variantId || !variant?.get("canvas") || !variant.get("elements")) return undefined;
  const canvas = getVariantCanvas(variant);
  const seed = doc.getMap("meta").get("seed");
  const partsMap = readPartsMap(doc);
  // a part instance has the size its part has now; the stored w/h is only the fallback when the part is gone
  const elements = listElements(getVariantElements(variant)).map((e) => {
    const part = e.type === "part" ? partsMap.get(String(e.props.partId)) : undefined;
    return part ? { ...e, ...canvasSize(part.canvas) } : e;
  });
  const view: View = {
    screenId,
    variantId,
    screenName,
    variantName,
    canvas,
    size: canvasSize(canvas),
    elements,
    seed: typeof seed === "number" ? seed : undefined,
    screens,
    parts: listParts(doc),
    partsMap,
  };
  if (partId !== undefined) view.partId = partId;
  return view;
}

/** Counter that goes up (at most once per frame) on every change of the doc; lets a component re-read the doc. */
export function useDocTick(doc: Y.Doc | undefined): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!doc) return;
    let frame = 0;
    const schedule = () => {
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0;
          setTick((n) => n + 1);
        });
    };
    doc.on("update", schedule);
    return () => {
      doc.off("update", schedule);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [doc]);
  return tick;
}

/** The view, re-read (at most once per frame) on every change of the doc. */
export function useView(doc: Y.Doc | undefined, want?: ViewWant | null): View | undefined {
  const [view, setView] = useState<View>();
  const wantScreen = want?.screen;
  const wantVariant = want?.variant;
  useEffect(() => {
    if (!doc) return;
    let frame = 0;
    let alive = true;
    const run = () => {
      frame = 0;
      if (alive) setView(readView(doc, wantScreen !== undefined && wantVariant !== undefined ? { screen: wantScreen, variant: wantVariant } : null));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(run);
    };
    run();
    doc.on("update", schedule);
    return () => {
      alive = false;
      if (frame) cancelAnimationFrame(frame);
      doc.off("update", schedule);
      setView(undefined);
    };
  }, [doc, wantScreen, wantVariant]);
  return view;
}

// ---- stacking (pure) ----

/** Elements of `id`'s layer in paint order. */
function sameLayer(elements: readonly Element[], id: string): { list: Element[]; i: number } {
  const el = elements.find((e) => e.id === id);
  const list = elements.filter((e) => e.layer === el?.layer);
  return { list, i: list.findIndex((e) => e.id === id) };
}

/** Order key directly above `id` (between it and its next neighbour on the same layer). */
export function keyAbove(elements: readonly Element[], id: string): string {
  const { list, i } = sameLayer(elements, id);
  const cur = list[i]?.order;
  return orderAbove(cur, firstGreater(list.slice(i + 1), cur));
}

/** First key in `rest` that is strictly greater than `key` (concurrent adds can share a key). */
function firstGreater(rest: readonly Element[], key: string | undefined): string | undefined {
  return rest.find((e) => key === undefined || e.order > key)?.order;
}

/** Last key in `rest` that is strictly smaller than `key`. */
function lastSmaller(rest: readonly Element[], key: string): string | undefined {
  for (let j = rest.length - 1; j >= 0; j--) if (rest[j]!.order < key) return rest[j]!.order;
  return undefined;
}

/** New order key to move `id` one step up or down within its layer; null when already at the end. */
export function stepKey(elements: readonly Element[], id: string, dir: "up" | "down"): string | null {
  const { list, i } = sameLayer(elements, id);
  if (i < 0) return null;
  try {
    if (dir === "up") {
      if (i + 1 >= list.length) return null;
      const lo = list[i + 1]!.order;
      return orderAbove(lo, firstGreater(list.slice(i + 2), lo));
    }
    if (i === 0) return null;
    const hi = list[i - 1]!.order;
    return orderAbove(lastSmaller(list.slice(0, i - 1), hi), hi);
  } catch {
    return null;
  }
}

// ---- writes (each one transaction, origin "human:<userId>") ----

export interface Target {
  doc: Y.Doc;
  userId: string;
  screenId: string;
  variantId: string;
}

function elementsMap(t: Target): YElements | undefined {
  const variant = getVariant(t.doc, t.screenId, t.variantId);
  return variant ? getVariantElements(variant) : undefined;
}

function tx(t: Target, fn: (map: YElements) => void): void {
  const map = elementsMap(t);
  if (map) t.doc.transact(() => fn(map), `human:${t.userId}`);
}

function propsOf(m: YElement): Y.Map<unknown> {
  let p = m.get("props") as Y.Map<unknown> | undefined;
  if (!p) {
    p = new Y.Map<unknown>();
    m.set("props", p);
  }
  return p;
}

/** Adds an element of `type` and returns its id. Position: centre of the visible part, snapped; docked types use their default spot. */
export function addElement(t: Target, type: string, centre: Point, aboveId?: string): string | undefined {
  const entry = getEntry(type);
  const map = elementsMap(t);
  const variant = getVariant(t.doc, t.screenId, t.variantId);
  if (!entry || !map || !variant) return undefined;
  const canvas = getVariantCanvas(variant);
  const size = canvasSize(canvas);
  const existing = listElements(map);
  const id = newElementId(t.doc);
  const label = entry.usesLabel && entry.defaultLabel ? entry.defaultLabel : undefined;
  const el: Element = {
    id,
    type: entry.type,
    x: 0,
    y: 0,
    layer: 0,
    order: "",
    props: label === undefined ? { flags: [] } : { label, flags: [] },
    createdBy: `human:${t.userId}`,
    createdAt: Date.now(),
  };
  if (entry.kind === "full") {
    el.w = size.w;
    el.h = size.h;
  } else if (entry.kind === "point") {
    const est = estimateTextSize(entry.type, label);
    el.w = est.w;
    el.h = est.h;
    Object.assign(el, placeCentred(centre, est, size));
  } else {
    const spot = defaultSpot(entry.type, canvas, existing);
    const box = spot ?? { ...placeCentred(centre, entry.defaultSize!, size), ...entry.defaultSize! };
    el.x = box.x;
    el.y = box.y;
    el.w = box.w;
    el.h = box.h;
  }
  const above = aboveId ? existing.find((e) => e.id === aboveId) : undefined;
  if (above) {
    el.layer = above.layer;
    el.order = keyAbove(existing, above.id);
  } else {
    el.order = orderTop(existing.filter((e) => e.layer === 0).map((e) => e.order));
  }
  tx(t, (m) => m.set(id, plainToElement(el)));
  return id;
}

/** Adds an instance of a part (centred on `centre`, snapped, inside the canvas; just above `aboveId` when it exists). */
export function addPart(t: Target, partId: string, centre: Point, aboveId?: string): string | undefined {
  const part = getVariant(t.doc, partContainerId(partId), PART_VARIANT);
  const variant = getVariant(t.doc, t.screenId, t.variantId);
  if (!part || !variant || parsePartContainer(t.screenId) !== undefined) return undefined;
  const size = canvasSize(getVariantCanvas(part));
  const at = placeCentred(centre, size, canvasSize(getVariantCanvas(variant)));
  const above = aboveId && getVariantElements(variant).has(aboveId) ? aboveId : undefined;
  try {
    return addPartInstance(t.doc, t.screenId, t.variantId, partId, above ? { ...at, aboveId: above } : at, `human:${t.userId}`);
  } catch {
    return undefined;
  }
}

/** Writes only the given fields that differ from the element (R3): a move writes x,y, a resize w,h. */
export function moveResize(t: Target, id: string, rect: RectWrite): void {
  tx(t, (map) => {
    const m = map.get(id);
    if (!m) return;
    for (const k of ["x", "y", "w", "h"] as const) {
      const v = rect[k];
      if (v !== undefined && m.get(k) !== v) m.set(k, v);
    }
  });
}

/** Text size (`.N`, props.size); point types get a fresh width/height estimate. */
export function setSize(t: Target, id: string, size: number): void {
  tx(t, (map) => {
    const m = map.get(id);
    if (!m) return;
    const props = propsOf(m);
    if (props.get("size") === size) return;
    props.set("size", size);
    if (getEntry(m.get("type") as string)?.kind === "point") {
      const el = elementToPlain(m);
      const est = estimateTextSize(el.type, el.props.label, size);
      m.set("w", est.w);
      m.set("h", est.h);
    }
  });
}

export function setLabel(t: Target, id: string, label: string): void {
  tx(t, (map) => {
    const m = map.get(id);
    if (!m) return;
    const props = propsOf(m);
    if (props.get("label") === label) return;
    props.set("label", label);
    if (getEntry(m.get("type") as string)?.kind === "point") {
      const el = elementToPlain(m);
      const est = estimateTextSize(el.type, label, el.props.size);
      m.set("w", est.w);
      m.set("h", est.h);
    }
  });
}

/** Replaces the flag list (used for toggles and colours; see flags.ts). */
export function setFlags(t: Target, id: string, flags: string[]): void {
  tx(t, (map) => {
    const m = map.get(id);
    if (m) propsOf(m).set("flags", flags);
  });
}

export function remove(t: Target, id: string): void {
  tx(t, (map) => map.delete(id));
}

/** Copy offset +5,+5 (one grid step, D71), order just above the original; returns the new id. */
export function duplicate(t: Target, id: string): string | undefined {
  let newId: string | undefined;
  tx(t, (map) => {
    const m = map.get(id);
    if (!m) return;
    const src = elementToPlain(m);
    const all = listElements(map);
    const full = getEntry(src.type)?.kind === "full";
    newId = newElementId(t.doc);
    const copy: Element = {
      ...src,
      id: newId,
      x: full ? src.x : src.x + GRID,
      y: full ? src.y : src.y + GRID,
      order: keyAbove(all, id),
      props: { ...src.props, flags: [...src.props.flags] },
      createdBy: `human:${t.userId}`,
      createdAt: Date.now(),
    };
    map.set(newId, plainToElement(copy));
  });
  return newId;
}

export function layerStep(t: Target, id: string, dir: "up" | "down"): void {
  tx(t, (map) => {
    const m = map.get(id);
    if (!m) return;
    const key = stepKey(listElements(map), id, dir);
    if (key) m.set("order", key);
  });
}
