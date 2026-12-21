import { generateNKeysBetween } from "fractional-indexing";
import * as Y from "yjs";
import { PART_TYPE } from "../catalog/catalog.js";
import { canvasSize } from "../catalog/docking.js";
import {
  PART_VARIANT,
  partContainerId,
  effectiveMain,
  elementToPlain,
  getVariant,
  getVariantElements,
  listElements,
  newElementId,
  parsePartContainer,
  plainToElement,
  readCanvas,
  sortedVariantIds,
  writeCanvas,
  type YElement,
} from "./doc.js";
import { moveComments, resolveComments } from "./comments.js";
import { newId } from "./ids.js";
import { orderAbove, orderTop } from "./order.js";
import type { Canvas, Element } from "./types.js";

/** Screens, variants and parts as structure (spec 3, 3.3, 8, 9). Pure Yjs; every write is one transaction. */

type YMap = Y.Map<unknown>;

export interface VariantInfo {
  id: string;
  name: string;
  parent: string;
  createdAt: number;
  recommended: boolean;
}

export interface ScreenInfo {
  id: string;
  name: string;
  order: string;
  /** effective main variant: the stored one, or the first variant when that is gone */
  main: string;
  variants: VariantInfo[];
}

export interface PartUse {
  screen: string;
  variant: string;
  instanceIds: string[];
}

export interface PartInfo {
  id: string;
  name: string;
  canvas: Canvas;
  usedBy: PartUse[];
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const screensMap = (doc: Y.Doc) => doc.getMap<YMap>("screens");
const partsMap = (doc: Y.Doc) => doc.getMap<YMap>("parts");
const variantsOf = (screen: YMap) => (screen.get("variants") as Y.Map<YMap> | undefined) ?? new Y.Map<YMap>();

function sortedScreens(doc: Y.Doc): Array<{ id: string; m: YMap; order: string }> {
  return [...screensMap(doc).entries()]
    .map(([id, m]) => ({ id, m, order: String(m.get("order") ?? "") }))
    .sort((a, b) => cmp(a.order, b.order) || cmp(a.id, b.id));
}

function mustScreen(doc: Y.Doc, id: string): YMap {
  const s = screensMap(doc).get(id);
  if (!s) throw new Error(`unknown screen "${id}"`);
  return s;
}

function mustVariant(doc: Y.Doc, screenId: string, variantId: string): YMap {
  const v = variantsOf(mustScreen(doc, screenId)).get(variantId);
  if (!v) throw new Error(`unknown variant "${variantId}" of screen "${screenId}"`);
  return v;
}

function mustPart(doc: Y.Doc, partId: string): YMap {
  const p = partsMap(doc).get(partId);
  if (!p) throw new Error(`unknown part "${partId}"`);
  return p;
}

/** Deep copy of a container (canvas + elements) into a fresh map; ids are kept. Never moves a Y type. */
function copyContainer(src: YMap, into: YMap = new Y.Map<unknown>()): YMap {
  const canvas = new Y.Map<unknown>();
  writeCanvas(canvas, readCanvas(src.get("canvas") as YMap));
  into.set("canvas", canvas);
  const elements = new Y.Map<YElement>();
  getVariantElements(src).forEach((m, id) => elements.set(id, plainToElement(elementToPlain(m))));
  into.set("elements", elements);
  return into;
}

/** Order key for a new screen right after `afterId`; falls back to the end when keys tie. */
function orderAfter(doc: Y.Doc, afterId: string): string {
  const list = sortedScreens(doc);
  const i = list.findIndex((s) => s.id === afterId);
  const prev = list[i]!.order;
  const next = list[i + 1]?.order;
  if (next === undefined || next === "") return orderAbove(prev || null, null);
  return prev < next ? orderAbove(prev, next) : orderTop(list.map((s) => s.order).filter((o) => o !== ""));
}

/** Screens by (order, id) with variants by (createdAt, id). */
export function listScreens(doc: Y.Doc): ScreenInfo[] {
  // a screen without a variant (two people removed the last ones at once) is not shown; the host removes it
  return sortedScreens(doc).filter(({ m }) => variantsOf(m).size > 0).map(({ id, m, order }) => {
    const variants = variantsOf(m);
    const infos = sortedVariantIds(m).map((vid): VariantInfo => {
      const v = variants.get(vid)!;
      return {
        id: vid,
        name: String(v.get("name") ?? ""),
        parent: String(v.get("parent") ?? ""),
        createdAt: (v.get("createdAt") as number | undefined) ?? 0,
        recommended: v.get("recommended") === true,
      };
    });
    // concurrent `setRecommended` can leave two flags: only the first variant (createdAt, id) shows it
    const firstRec = infos.findIndex((v) => v.recommended);
    infos.forEach((v, i) => (v.recommended = i === firstRec));
    return { id, name: String(m.get("name") ?? ""), order, main: effectiveMain(m) ?? "", variants: infos };
  });
}

/** Parts by (name, id) with the screen variants that hold an instance. */
export function listParts(doc: Y.Doc): PartInfo[] {
  const uses = new Map<string, PartUse[]>();
  for (const [screenId, screen] of screensMap(doc)) {
    for (const [variantId, variant] of variantsOf(screen)) {
      const byPart = new Map<string, string[]>();
      getVariantElements(variant).forEach((m, id) => {
        if (m.get("type") !== PART_TYPE) return;
        const partId = (m.get("props") as YMap | undefined)?.get("partId");
        if (typeof partId === "string") byPart.set(partId, [...(byPart.get(partId) ?? []), id]);
      });
      for (const [partId, ids] of byPart) {
        uses.set(partId, [...(uses.get(partId) ?? []), { screen: screenId, variant: variantId, instanceIds: ids.sort(cmp) }]);
      }
    }
  }
  return [...partsMap(doc).entries()]
    .map(([id, p]): PartInfo => ({
      id,
      name: String(p.get("name") ?? ""),
      canvas: readCanvas((p.get("canvas") as YMap | undefined) ?? new Y.Map<unknown>()),
      usedBy: (uses.get(id) ?? []).sort((a, b) => cmp(a.screen, b.screen) || cmp(a.variant, b.variant)),
    }))
    .sort((a, b) => cmp(a.name, b.name) || cmp(a.id, b.id));
}

export function renameScreen(doc: Y.Doc, id: string, name: string, origin: string): void {
  doc.transact(() => mustScreen(doc, id).set("name", name), origin);
}

/** Moves a screen before `beforeId`; `null` = last. */
export function reorderScreen(doc: Y.Doc, id: string, beforeId: string | null, origin: string): void {
  doc.transact(() => {
    const screen = mustScreen(doc, id);
    if (beforeId === id) return;
    const others = sortedScreens(doc).filter((s) => s.id !== id);
    let at = others.length;
    if (beforeId !== null) {
      at = others.findIndex((s) => s.id === beforeId);
      if (at < 0) throw new Error(`unknown screen "${beforeId}"`);
    }
    const prev = at > 0 ? others[at - 1]!.order : null;
    const next = at < others.length ? others[at]!.order : null;
    if (next === null) {
      screen.set("order", orderTop(others.map((s) => s.order).filter((o) => o !== "")));
    } else if (next !== "" && (prev === null || prev === "" || prev < next)) {
      screen.set("order", orderAbove(prev === "" ? null : prev, next));
    } else {
      // neighbours tie or have no key (concurrent edits): renumber all in the wanted sequence
      const seq = [...others.slice(0, at).map((s) => s.m), screen, ...others.slice(at).map((s) => s.m)];
      const keys = generateNKeysBetween(null, null, seq.length);
      seq.forEach((m, i) => m.set("order", keys[i]!));
    }
  }, origin);
}

/** New screen right after `id` (name "<name> copy") with a deep copy of every variant. Returns its id. */
export function duplicateScreen(doc: Y.Doc, id: string, origin: string): string {
  let newScreenId = "";
  doc.transact(() => {
    const src = mustScreen(doc, id);
    const screens = screensMap(doc);
    newScreenId = newId((s) => screens.has(s));
    const order = orderAfter(doc, id);
    const screen = new Y.Map<unknown>();
    screens.set(newScreenId, screen);
    screen.set("name", `${String(src.get("name") ?? "")} copy`);
    screen.set("order", order);
    screen.set("main", effectiveMain(src) ?? "");
    const variants = new Y.Map<YMap>();
    screen.set("variants", variants);
    for (const [vid, v] of variantsOf(src)) {
      const copy = new Y.Map<unknown>();
      variants.set(vid, copy);
      copy.set("name", v.get("name") ?? "");
      copy.set("parent", v.get("parent") ?? "");
      copy.set("copyOf", `${id}/${vid}`);
      copy.set("createdAt", v.get("createdAt") ?? 0);
      if (v.get("recommended") === true) copy.set("recommended", true);
      copyContainer(v, copy);
    }
  }, origin);
  return newScreenId;
}

/** Throws if it is the last screen. Its comments are set to resolved and stay readable (D87). */
export function deleteScreen(doc: Y.Doc, id: string, origin: string): void {
  doc.transact(() => {
    mustScreen(doc, id);
    if (screensMap(doc).size <= 1) throw new Error("cannot delete the last screen");
    resolveComments(doc, id);
    screensMap(doc).delete(id);
  }, origin);
}

export interface CreateVariantOptions {
  name?: string;
  recommended?: boolean;
}

/** Next free letter B, C, ... (main is A); "V<n>" after Z. */
function nextVariantName(variants: Y.Map<YMap>): string {
  const used = new Set([...variants.values()].map((v) => String(v.get("name") ?? "").toLowerCase()));
  for (let i = 1; i < 26; i++) {
    const letter = String.fromCharCode(65 + i);
    if (!used.has(letter.toLowerCase())) return letter;
  }
  for (let n = 27; ; n++) if (!used.has(`v${n}`)) return `V${n}`;
}

/**
 * Copy of `fromVariantId` (default: main) as a new variant with `parent = from`; element ids are kept (3.1).
 * Returns the new variant id.
 */
export function createVariant(
  doc: Y.Doc,
  screenId: string,
  fromVariantId: string | null | undefined,
  opts: CreateVariantOptions,
  origin: string,
): string {
  let variantId = "";
  doc.transact(() => {
    const screen = mustScreen(doc, screenId);
    const variants = variantsOf(screen);
    const fromId = fromVariantId ?? effectiveMain(screen);
    const from = fromId === undefined ? undefined : variants.get(fromId);
    if (!from || fromId === undefined) throw new Error(`unknown variant "${fromVariantId ?? ""}" of screen "${screenId}"`);
    variantId = newId((v) => variants.has(v));
    // strictly later than every sibling, so the letters follow creation order on this client
    const createdAt = Math.max(Date.now(), ...[...variants.values()].map((v) => ((v.get("createdAt") as number | undefined) ?? 0) + 1));
    const variant = new Y.Map<unknown>();
    variants.set(variantId, variant);
    variant.set("name", opts.name ?? nextVariantName(variants));
    variant.set("parent", fromId);
    // the host copies the edit records of the source to this variant (spec 12, bulk ops)
    variant.set("copyOf", `${screenId}/${fromId}`);
    variant.set("createdAt", createdAt);
    copyContainer(from, variant);
    if (opts.recommended) {
      for (const [vid, v] of variants) if (vid !== variantId && v.get("recommended") === true) v.set("recommended", false);
      variant.set("recommended", true);
    }
  }, origin);
  return variantId;
}

export function renameVariant(doc: Y.Doc, screenId: string, variantId: string, name: string, origin: string): void {
  doc.transact(() => mustVariant(doc, screenId, variantId).set("name", name), origin);
}

/** At most one variant per screen is recommended; `null` clears it. */
export function setRecommended(doc: Y.Doc, screenId: string, variantId: string | null, origin: string): void {
  doc.transact(() => {
    const variants = variantsOf(mustScreen(doc, screenId));
    if (variantId !== null) mustVariant(doc, screenId, variantId);
    for (const [vid, v] of variants) {
      const want = vid === variantId;
      if ((v.get("recommended") === true) !== want) v.set("recommended", want);
    }
  }, origin);
}

/** `main = variantId`. */
export function promoteVariant(doc: Y.Doc, screenId: string, variantId: string, origin: string): void {
  doc.transact(() => {
    mustVariant(doc, screenId, variantId);
    mustScreen(doc, screenId).set("main", variantId);
  }, origin);
}

function checkRemovable(doc: Y.Doc, screenId: string, variantId: string): void {
  const screen = mustScreen(doc, screenId);
  mustVariant(doc, screenId, variantId);
  if (variantsOf(screen).size <= 1) throw new Error("cannot remove the last variant of a screen");
  if (effectiveMain(screen) === variantId) throw new Error("cannot remove the main variant (promote another one first)");
}

/** Throws for the main variant or the last variant. Its comments move to the main variant as area comments (D87). */
export function deleteVariant(doc: Y.Doc, screenId: string, variantId: string, origin: string): void {
  doc.transact(() => {
    checkRemovable(doc, screenId, variantId);
    const screen = mustScreen(doc, screenId);
    moveComments(doc, { screen: screenId, variant: variantId }, { screen: screenId, variant: effectiveMain(screen)! }, { clearElements: true });
    variantsOf(screen).delete(variantId);
  }, origin);
}

/**
 * D85 "Pick": the first of `variantIds` becomes main, the others in the list stay, every other variant of the screen is
 * deleted (its comments move to the new main, D87). One transaction. Throws on an empty list or an unknown id.
 * Returns the ids of the deleted variants.
 */
export function pickVariants(doc: Y.Doc, screenId: string, variantIds: readonly string[], origin: string): string[] {
  const deleted: string[] = [];
  doc.transact(() => {
    const screen = mustScreen(doc, screenId);
    if (variantIds.length === 0) throw new Error("pick at least one variant");
    for (const id of variantIds) mustVariant(doc, screenId, id);
    const keep = new Set(variantIds);
    const main = variantIds[0]!;
    screen.set("main", main);
    const variants = variantsOf(screen);
    for (const id of [...variants.keys()]) {
      if (keep.has(id)) continue;
      moveComments(doc, { screen: screenId, variant: id }, { screen: screenId, variant: main }, { clearElements: true });
      variants.delete(id);
      deleted.push(id);
    }
  }, origin);
  return deleted;
}

/**
 * "Keep all as screens": a new screen after `screenId`, named "<screen> - <variant>", holds a copy of the variant as
 * its main; the variant is removed from the source. Returns the new screen id.
 */
export function variantToScreen(doc: Y.Doc, screenId: string, variantId: string, origin: string): string {
  let newScreenId = "";
  doc.transact(() => {
    checkRemovable(doc, screenId, variantId);
    const src = mustScreen(doc, screenId);
    const v = mustVariant(doc, screenId, variantId);
    const screens = screensMap(doc);
    newScreenId = newId((s) => screens.has(s));
    const order = orderAfter(doc, screenId);
    const screen = new Y.Map<unknown>();
    screens.set(newScreenId, screen);
    screen.set("name", `${String(src.get("name") ?? "")} - ${String(v.get("name") ?? "")}`);
    screen.set("order", order);
    screen.set("main", variantId);
    const variants = new Y.Map<YMap>();
    screen.set("variants", variants);
    const copy = new Y.Map<unknown>();
    variants.set(variantId, copy);
    copy.set("name", v.get("name") ?? "");
    copy.set("parent", "");
    copy.set("copyOf", `${screenId}/${variantId}`);
    copy.set("createdAt", v.get("createdAt") ?? Date.now());
    copyContainer(v, copy);
    // its comments go with it to the new screen (same variant id, anchors kept)
    moveComments(doc, { screen: screenId, variant: variantId }, { screen: newScreenId, variant: variantId }, { clearElements: false });
    variantsOf(src).delete(variantId);
  }, origin);
  return newScreenId;
}

/** New part; the default canvas is 390x96 in the style of the first screen. Returns the part id. */
export function createPart(doc: Y.Doc, opts: { name: string; canvas?: Canvas }, origin: string): string {
  let partId = "";
  doc.transact(() => {
    const parts = partsMap(doc);
    partId = newId((p) => parts.has(p));
    const canvas: Canvas = { ...(opts.canvas ?? { w: 390, h: 96 }) };
    if (canvas.style === undefined) {
      const first = sortedScreens(doc)[0];
      const main = first ? effectiveMain(first.m) : undefined;
      const firstCanvas = main ? variantsOf(first!.m).get(main)?.get("canvas") : undefined;
      const style = firstCanvas instanceof Y.Map ? readCanvas(firstCanvas).style : undefined;
      if (style !== undefined) canvas.style = style;
    }
    const part = new Y.Map<unknown>();
    parts.set(partId, part);
    part.set("name", opts.name);
    const c = new Y.Map<unknown>();
    part.set("canvas", c);
    writeCanvas(c, canvas);
    part.set("elements", new Y.Map<YElement>());
  }, origin);
  return partId;
}

export function renamePart(doc: Y.Doc, partId: string, name: string, origin: string): void {
  doc.transact(() => mustPart(doc, partId).set("name", name), origin);
}

/** Removes the part and every instance of it, in every variant, in the same transaction. Its comments are set to resolved (D87). */
export function deletePart(doc: Y.Doc, partId: string, origin: string): void {
  doc.transact(() => {
    mustPart(doc, partId);
    resolveComments(doc, partContainerId(partId));
    for (const screen of screensMap(doc).values()) {
      for (const variant of variantsOf(screen).values()) {
        const elements = getVariantElements(variant);
        for (const [id, m] of [...elements.entries()]) {
          if (m.get("type") === PART_TYPE && (m.get("props") as YMap | undefined)?.get("partId") === partId) elements.delete(id);
        }
      }
    }
    partsMap(doc).delete(partId);
  }, origin);
}

export interface PartInstanceOptions {
  x?: number;
  y?: number;
  /** paint directly above this element (same layer); default: on top */
  aboveId?: string;
}

/** Adds an instance of `partId` to a screen variant; w/h = the part's canvas size. Returns the element id. */
export function addPartInstance(
  doc: Y.Doc,
  screenId: string,
  variantId: string,
  partId: string,
  opts: PartInstanceOptions,
  origin: string,
): string {
  let id = "";
  doc.transact(() => {
    if (parsePartContainer(screenId) !== undefined || variantId === PART_VARIANT) {
      throw new Error("a part cannot contain a part instance");
    }
    const container = getVariant(doc, screenId, variantId);
    if (!container) throw new Error(`unknown screen/variant ${screenId}/${variantId}`);
    const size = canvasSize(readCanvas(mustPart(doc, partId).get("canvas") as YMap));
    const map = getVariantElements(container);
    const all = listElements(map);
    let layer = 0;
    let order = orderTop(all.map((e) => e.order));
    if (opts.aboveId !== undefined) {
      const above = all.find((e) => e.id === opts.aboveId);
      if (!above) throw new Error(`unknown above_id "${opts.aboveId}"`);
      layer = above.layer;
      const next = all.find((e) => e.layer === layer && e.order > above.order);
      order = orderAbove(above.order, next?.order);
    }
    id = newElementId(doc);
    const el: Element = {
      id,
      type: PART_TYPE,
      x: opts.x ?? 0,
      y: opts.y ?? 0,
      w: size.w,
      h: size.h,
      layer,
      order,
      props: { flags: [], partId },
      createdBy: origin,
      createdAt: Date.now(),
    };
    map.set(id, plainToElement(el));
  }, origin);
  return id;
}

/** The variant map of a screen variant, or the part map for the sentinel `@part:<id>` / `@part`. */
export function containerOf(doc: Y.Doc, screenId: string, variantId: string): YMap | undefined {
  return getVariant(doc, screenId, variantId);
}
