import { useEffect, useState } from "react";
import * as Y from "yjs";
import { canvasSize, defaultSpot } from "../../src/catalog/docking";
import { estimateTextSize, getEntry } from "../../src/catalog/catalog";
import {
  elementToPlain,
  getVariant,
  getVariantCanvas,
  getVariantElements,
  listElements,
  newElementId,
  plainToElement,
  type YElement,
  type YElements,
} from "../../src/model/doc";
import { orderAbove, orderTop } from "../../src/model/order";
import type { Canvas, Element } from "../../src/model/types";
import { GRID, placeCentred, type Point, type RectWrite } from "./geometry";

export interface View {
  screenId: string;
  variantId: string;
  screenName: string;
  canvas: Canvas;
  size: { w: number; h: number };
  /** paint order, ascending */
  elements: Element[];
  seed: number | undefined;
}

/** A screen/variant to show instead of the default one. */
export interface ViewWant {
  screen: string;
  variant: string;
}

/** The wanted screen/variant when it exists, else the first screen by `order` and its main variant (spec 4). */
export function readView(doc: Y.Doc, want?: ViewWant | null): View | undefined {
  const screens = doc.getMap<Y.Map<unknown>>("screens");
  const wanted = want && getVariant(doc, want.screen, want.variant) ? screens.get(want.screen) : undefined;
  const first = wanted
    ? ([want!.screen, wanted] as const)
    : [...screens.entries()].sort(([ai, a], [bi, b]) => {
        const ao = String(a.get("order") ?? "");
        const bo = String(b.get("order") ?? "");
        return ao < bo ? -1 : ao > bo ? 1 : ai < bi ? -1 : ai > bi ? 1 : 0;
      })[0];
  if (!first) return undefined;
  const [screenId, screen] = first;
  const variantId = wanted ? want!.variant : screen.get("main");
  const variant = getVariant(doc, screenId, typeof variantId === "string" ? variantId : undefined);
  if (typeof variantId !== "string" || !variant?.get("canvas") || !variant.get("elements")) return undefined;
  const canvas = getVariantCanvas(variant);
  const seed = doc.getMap("meta").get("seed");
  return {
    screenId,
    variantId,
    screenName: String(screen.get("name") ?? ""),
    canvas,
    size: canvasSize(canvas),
    elements: listElements(getVariantElements(variant)),
    seed: typeof seed === "number" ? seed : undefined,
  };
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
