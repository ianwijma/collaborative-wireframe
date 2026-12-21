import * as Y from "yjs";
import { newId } from "./ids.js";
import { orderTop } from "./order.js";
import type { Canvas, Element, ElementProps } from "./types.js";

export const SCHEMA_VERSION = 1;

export type YElement = Y.Map<unknown>;
export type YElements = Y.Map<YElement>;

export function createDoc(name: string, seed: number = Math.floor(Math.random() * 0x7fffffff)): Y.Doc {
  const doc = new Y.Doc();
  doc.transact(() => {
    const meta = doc.getMap("meta");
    meta.set("schemaVersion", SCHEMA_VERSION);
    meta.set("name", name);
    meta.set("seed", seed);
    meta.set("createdAt", Date.now());
    doc.getMap("parts");
    doc.getMap("screens");
    doc.getMap("comments");
    doc.getMap("suggestions");
  });
  return doc;
}

export function writeCanvas(m:Y.Map<unknown>, canvas: Canvas): void {
  for (const k of ["preset", "w", "h", "style"] as const) {
    const v = canvas[k];
    if (v !== undefined) m.set(k, v);
  }
}

export function readCanvas(m: Y.Map<unknown>): Canvas {
  const c: Canvas = {};
  const preset = m.get("preset");
  const w = m.get("w");
  const h = m.get("h");
  const style = m.get("style");
  if (typeof preset === "string") c.preset = preset;
  if (typeof w === "number") c.w = w;
  if (typeof h === "number") c.h = h;
  if (typeof style === "string") c.style = style;
  return c;
}

export interface AddScreenOptions {
  name?: string;
  canvas?: Canvas;
  variantName?: string;
  screenId?: string;
  variantId?: string;
}

/** Every element id in the doc (screens and parts), for uniqueness checks. */
export function allIds(doc: Y.Doc): Set<string> {
  const ids = new Set<string>();
  const collect = (els: unknown) => {
    if (els instanceof Y.Map) for (const k of els.keys()) ids.add(k);
  };
  for (const screen of doc.getMap<Y.Map<unknown>>("screens").values()) {
    const variants = screen.get("variants") as Y.Map<Y.Map<unknown>> | undefined;
    variants?.forEach((v) => collect(v.get("elements")));
  }
  for (const part of doc.getMap<Y.Map<unknown>>("parts").values()) collect(part.get("elements"));
  return ids;
}

/** New element id, unique in this doc. */
export function newElementId(doc: Y.Doc): string {
  return newId(allIds(doc));
}

/** D66: without `opts.canvas` the screen is a phone in the `clean` style. */
export function addScreen(
  doc: Y.Doc,
  opts: AddScreenOptions = {},
): { screenId: string; variantId: string } {
  const screens = doc.getMap<Y.Map<unknown>>("screens");
  const screenId = opts.screenId ?? newId((id) => screens.has(id));
  const variantId = opts.variantId ?? "main";
  doc.transact(() => {
    const order = orderTop(
      [...screens.values()].map((s) => String(s.get("order") ?? "")).filter((s) => s !== ""),
    );
    const screen = new Y.Map<unknown>();
    screens.set(screenId, screen);
    screen.set("name", opts.name ?? `Screen ${screens.size}`);
    screen.set("order", order);
    screen.set("main", variantId);
    const variants = new Y.Map<Y.Map<unknown>>();
    screen.set("variants", variants);
    const variant = new Y.Map<unknown>();
    variants.set(variantId, variant);
    variant.set("name", opts.variantName ?? "main");
    variant.set("parent", "");
    variant.set("createdAt", Date.now());
    const canvas = new Y.Map<unknown>();
    variant.set("canvas", canvas);
    writeCanvas(canvas, opts.canvas ?? { preset: "phone", style: "clean" });
    variant.set("elements", new Y.Map<YElement>());
  });
  return { screenId, variantId };
}

/** `variantId` of a part container (spec 12). */
export const PART_VARIANT = "@part";
const PART_PREFIX = "@part:";

/** `screenId` that addresses the part `partId` as a container: `@part:<partId>`. */
export function partContainerId(partId: string): string {
  return `${PART_PREFIX}${partId}`;
}

/** The part id of a `@part:<partId>` screen id; undefined for a normal screen id. */
export function parsePartContainer(screenId: string): string | undefined {
  return screenId.startsWith(PART_PREFIX) && screenId.length > PART_PREFIX.length
    ? screenId.slice(PART_PREFIX.length)
    : undefined;
}

/**
 * The container map (has `canvas` and `elements`) of `(screenId, variantId)`: a screen variant (defaults to the
 * screen's main variant) or, for the sentinel `@part:<id>` / `@part`, the part map.
 */
export function getVariant(doc: Y.Doc, screenId: string, variantId?: string): Y.Map<unknown> | undefined {
  const partId = parsePartContainer(screenId);
  if (partId !== undefined) {
    if (variantId !== undefined && variantId !== PART_VARIANT) return undefined;
    return doc.getMap<Y.Map<unknown>>("parts").get(partId);
  }
  const screen = doc.getMap<Y.Map<unknown>>("screens").get(screenId);
  if (!screen) return undefined;
  const id = variantId ?? effectiveMain(screen);
  if (!id) return undefined;
  return (screen.get("variants") as Y.Map<Y.Map<unknown>> | undefined)?.get(id);
}

/** Variant ids of a screen map by (createdAt, id). */
export function sortedVariantIds(screen: Y.Map<unknown>): string[] {
  const variants = screen.get("variants") as Y.Map<Y.Map<unknown>> | undefined;
  return [...(variants?.entries() ?? [])]
    .map(([id, v]) => ({ id, at: (v.get("createdAt") as number | undefined) ?? 0 }))
    .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((v) => v.id);
}

/** The stored main variant of a screen map, or the first variant when it is gone (concurrent delete). */
export function effectiveMain(screen: Y.Map<unknown>): string | undefined {
  const stored = screen.get("main");
  const variants = screen.get("variants") as Y.Map<Y.Map<unknown>> | undefined;
  if (typeof stored === "string" && stored !== "" && variants?.has(stored)) return stored;
  return sortedVariantIds(screen)[0];
}

export function getVariantElements(variant: Y.Map<unknown>): YElements {
  return variant.get("elements") as YElements;
}

export function getVariantCanvas(variant: Y.Map<unknown>): Canvas {
  return readCanvas(variant.get("canvas") as Y.Map<unknown>);
}

export function plainToElement(el: Element): YElement {
  const m: YElement = new Y.Map<unknown>();
  m.set("id", el.id);
  m.set("type", el.type);
  m.set("x", el.x);
  m.set("y", el.y);
  if (el.w !== undefined) m.set("w", el.w);
  if (el.h !== undefined) m.set("h", el.h);
  m.set("layer", el.layer);
  m.set("order", el.order);
  const props = new Y.Map<unknown>();
  for (const [k, v] of Object.entries(el.props)) if (v !== undefined && k !== "flags") props.set(k, v);
  props.set("flags", [...(el.props.flags ?? [])]);
  m.set("props", props);
  m.set("createdBy", el.createdBy);
  m.set("createdAt", el.createdAt);
  return m;
}

export function elementToPlain(m: YElement): Element {
  const pm = m.get("props") as Y.Map<unknown> | undefined;
  const props: ElementProps = { flags: [] };
  pm?.forEach((v, k) => {
    if (k === "flags") props.flags = Array.isArray(v) ? [...(v as string[])] : [];
    else props[k] = v;
  });
  const el: Element = {
    id: m.get("id") as string,
    type: m.get("type") as string,
    x: m.get("x") as number,
    y: m.get("y") as number,
    layer: (m.get("layer") as number | undefined) ?? 0,
    order: m.get("order") as string,
    props,
    createdBy: (m.get("createdBy") as string | undefined) ?? "",
    createdAt: (m.get("createdAt") as number | undefined) ?? 0,
  };
  const w = m.get("w");
  const h = m.get("h");
  if (typeof w === "number") el.w = w;
  if (typeof h === "number") el.h = h;
  return el;
}

/** Paint order: (layer, order, id), ascending. */
export function comparePaint(a: Element, b: Element): number {
  if (a.layer !== b.layer) return a.layer - b.layer;
  if (a.order !== b.order) return a.order < b.order ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function listElements(elements: YElements): Element[] {
  const out: Element[] = [];
  elements.forEach((m) => out.push(elementToPlain(m)));
  return out.sort(comparePaint);
}
