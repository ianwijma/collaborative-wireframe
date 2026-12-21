import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  addScreen,
  allIds,
  createDoc,
  elementToPlain,
  getVariant,
  getVariantCanvas,
  getVariantElements,
  listElements,
  newElementId,
  plainToElement,
} from "../src/model/doc.js";
import { ID_PATTERN, newId } from "../src/model/ids.js";
import { orderAbove, orderTop } from "../src/model/order.js";
import type { Element } from "../src/model/types.js";

function el(id: string, order: string, layer = 0): Element {
  return {
    id,
    type: "btn",
    x: 1,
    y: 2,
    w: 30,
    h: 40,
    layer,
    order,
    props: { label: "Ok", flags: ["primary"], size: 14 },
    createdBy: "test",
    createdAt: 1,
  };
}

describe("doc layout", () => {
  it("has the spec layout", () => {
    const doc = createDoc("demo", 42);
    const meta = doc.getMap("meta");
    expect(meta.get("schemaVersion")).toBe(1);
    expect(meta.get("seed")).toBe(42);
    expect(meta.get("name")).toBe("demo");
    expect(typeof meta.get("createdAt")).toBe("number");
    for (const k of ["parts", "screens", "comments", "suggestions"]) {
      expect(doc.getMap(k)).toBeInstanceOf(Y.Map);
    }
    const { screenId, variantId } = addScreen(doc, { name: "Home" });
    const screen = doc.getMap<Y.Map<unknown>>("screens").get(screenId)!;
    expect(screen.get("name")).toBe("Home");
    expect(screen.get("main")).toBe(variantId);
    const variant = getVariant(doc, screenId)!;
    expect(variant.get("parent")).toBe("");
    expect(getVariantCanvas(variant)).toEqual({ preset: "phone", style: "sketch" });
    expect(getVariantElements(variant).size).toBe(0);
  });

  it("round trips an element with props as nested Y.Map", () => {
    const doc = createDoc("d");
    const { screenId } = addScreen(doc);
    const els = getVariantElements(getVariant(doc, screenId)!);
    const e = el("abc123", orderTop());
    els.set(e.id, plainToElement(e));
    expect(els.get(e.id)!.get("props")).toBeInstanceOf(Y.Map);
    expect(elementToPlain(els.get(e.id)!)).toEqual(e);
  });

  it("lists in paint order (layer, order, id)", () => {
    const doc = createDoc("d");
    const { screenId } = addScreen(doc);
    const els = getVariantElements(getVariant(doc, screenId)!);
    const a = orderTop();
    const b = orderAbove(a);
    const c = orderAbove(b);
    for (const e of [el("top000", c), el("hi0000", a, 1), el("tie_b0", b), el("tie_a0", b), el("low000", a)]) {
      els.set(e.id, plainToElement(e));
    }
    expect(listElements(els).map((e) => e.id)).toEqual(["low000", "tie_a0", "tie_b0", "top000", "hi0000"]);
  });
});

describe("ids", () => {
  it("are 6 chars [a-z0-9] and unique per doc", () => {
    const doc = createDoc("d");
    const { screenId } = addScreen(doc);
    const els = getVariantElements(getVariant(doc, screenId)!);
    const seen = new Set<string>();
    let last: string | null = null;
    for (let i = 0; i < 2000; i++) {
      const id = newElementId(doc);
      expect(id).toMatch(ID_PATTERN);
      expect(seen.has(id)).toBe(false);
      seen.add(id);
      last = orderAbove(last);
      els.set(id, plainToElement(el(id, last)));
    }
    expect(allIds(doc).size).toBe(2000);
  });

  it("newId avoids taken ids", () => {
    const taken = new Set<string>();
    for (let i = 0; i < 500; i++) taken.add(newId(taken));
    expect(taken.size).toBe(500);
  });
});
