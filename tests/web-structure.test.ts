import { describe, expect, it } from "vitest";
import { PART_VARIANT, addScreen, createDoc, partContainerId } from "../src/model/doc";
import { createPart, createVariant, deleteVariant, listScreens, promoteVariant } from "../src/model/structure";
import type { Element } from "../src/model/types";
import { generateWf } from "../src/wf/generate";
import { addElement, addPart, partWant, readView, wantOf } from "../web/src/model";
import {
  compareElements,
  containerExists,
  moveBefore,
  partUse,
  usedOn,
  variantLetter,
  variantTitle,
  wfRows,
} from "../web/src/structure";

const el = (id: string, over: Partial<Element> = {}): Element => ({
  id,
  type: "btn",
  x: 0,
  y: 0,
  w: 100,
  h: 40,
  layer: 0,
  order: id,
  props: { label: id, flags: [] },
  createdBy: "human:u",
  createdAt: 0,
  ...over,
});

describe("variant names", () => {
  it("letters by creation order", () => {
    expect([0, 1, 2, 25].map(variantLetter)).toEqual(["A", "B", "C", "Z"]);
    expect(variantLetter(26)).toBe("V27");
  });

  it("title omits the default name and the seed name 'main'", () => {
    expect(variantTitle("B", "B")).toBe("B");
    expect(variantTitle("A", "main")).toBe("A");
    expect(variantTitle("C", "Split")).toBe("C - Split");
  });
});

describe("compareElements", () => {
  it("finds added, removed and changed by id", () => {
    const main = [el("a"), el("b"), el("c", { props: { label: "x", flags: [] } })];
    const other = [el("a"), el("c", { props: { label: "y", flags: [] } }), el("d")];
    expect(compareElements(main, other)).toEqual({ added: ["d"], removed: ["b"], changed: ["c"] });
  });

  it("a moved or resized element is changed, a re-ordered one is not", () => {
    const main = [el("a"), el("b")];
    const other = [el("a", { x: 5 }), el("b", { order: "zz" })];
    expect(compareElements(main, other)).toEqual({ added: [], removed: [], changed: ["a"] });
  });

  it("flags and size count as props", () => {
    const main = [el("a")];
    expect(compareElements(main, [el("a", { props: { label: "a", flags: [".primary"] } })]).changed).toEqual(["a"]);
    expect(compareElements(main, [el("a", { props: { label: "a", flags: [], size: 20 } })]).changed).toEqual(["a"]);
    expect(compareElements(main, [el("a")])).toEqual({ added: [], removed: [], changed: [] });
  });
});

describe("moveBefore", () => {
  const ids = ["a", "b", "c"];
  it("left goes before the previous screen, not past the start", () => {
    expect(moveBefore(ids, "b", -1)).toEqual({ before: "a" });
    expect(moveBefore(ids, "a", -1)).toBeUndefined();
  });
  it("right goes before the screen after the next one, or to the end", () => {
    expect(moveBefore(ids, "a", 1)).toEqual({ before: "c" });
    expect(moveBefore(ids, "b", 1)).toEqual({ before: null });
    expect(moveBefore(ids, "c", 1)).toBeUndefined();
    expect(moveBefore(ids, "zz", 1)).toBeUndefined();
  });
});

describe("parts use", () => {
  it("counts screens and instances", () => {
    const p = {
      usedBy: [
        { screen: "s1", variant: "v1", instanceIds: ["a", "b"] },
        { screen: "s1", variant: "v2", instanceIds: ["c"] },
        { screen: "s2", variant: "v1", instanceIds: ["d"] },
      ],
    };
    expect(partUse(p)).toEqual({ screens: 2, instances: 4 });
    expect(usedOn(1)).toBe("used on 1 screen");
    expect(usedOn(2)).toBe("used on 2 screens");
  });
});

describe("wfRows", () => {
  it("numbers the lines; element lines select, inlined lines select their instance", () => {
    const rows = wfRows("phone\nbtn 0 0 10 10 A\nbtn 0 0 5 5 B\n", [
      { line: 2, elementId: "x1" },
      { line: 3, elementId: "p1:e1", instanceId: "i1" },
    ]);
    expect(rows).toEqual([
      { line: 1, text: "phone" },
      { line: 2, text: "btn 0 0 10 10 A", selectId: "x1" },
      { line: 3, text: "btn 0 0 5 5 B", selectId: "i1" },
    ]);
  });
});

describe("view reading of screens, variants and parts", () => {
  function setup() {
    const doc = createDoc("t");
    const { screenId, variantId } = addScreen(doc, { name: "Chats" });
    addScreen(doc, { name: "Login" });
    return { doc, screenId, variantId };
  }

  it("lists screens and parts in the view", () => {
    const { doc, screenId } = setup();
    const partId = createPart(doc, { name: "Header" }, "human:u");
    const v = readView(doc)!;
    expect(v.screens.map((s) => s.name)).toEqual(["Chats", "Login"]);
    expect(v.parts.map((p) => [p.id, p.name])).toEqual([[partId, "Header"]]);
    expect(v.screenId).toBe(screenId);
    expect(v.partId).toBeUndefined();
    expect(v.variantName).toBe("main");
  });

  it("reads a wanted non-main variant and falls back to main when it is deleted", () => {
    const { doc, screenId, variantId } = setup();
    const b = createVariant(doc, screenId, variantId, {}, "human:u");
    expect(readView(doc, wantOf(screenId, b))).toMatchObject({ screenId, variantId: b, variantName: "B" });
    promoteVariant(doc, screenId, b, "human:u");
    expect(readView(doc)).toMatchObject({ variantId: b });
    promoteVariant(doc, screenId, variantId, "human:u");
    deleteVariant(doc, screenId, b, "human:u");
    expect(readView(doc, wantOf(screenId, b))).toMatchObject({ screenId, variantId });
    expect(listScreens(doc)[0]!.variants).toHaveLength(1);
  });

  it("reads a part through the sentinel ids and falls back when the part is gone", () => {
    const { doc, screenId } = setup();
    const partId = createPart(doc, { name: "Header", canvas: { w: 390, h: 96 } }, "human:u");
    const v = readView(doc, partWant(partId))!;
    expect(v).toMatchObject({ screenId: partContainerId(partId), variantId: PART_VARIANT, partId, screenName: "Header" });
    expect(v.size).toEqual({ w: 390, h: 96 });
    const gone = readView(doc, partWant("nope"))!;
    expect(gone.screenId).toBe(screenId);
  });

  it("edits a part like any container and flattens instances in the screen's .wf", () => {
    const { doc, screenId, variantId } = setup();
    const partId = createPart(doc, { name: "Header", canvas: { w: 390, h: 96 } }, "human:u");
    const partTarget = { doc, userId: "u", screenId: partContainerId(partId), variantId: PART_VARIANT };
    expect(addElement(partTarget, "btn", { x: 100, y: 40 })).toBeTruthy();
    const target = { doc, userId: "u", screenId, variantId };
    const inst = addPart(target, partId, { x: 195, y: 300 });
    expect(inst).toBeTruthy();
    const v = readView(doc)!;
    const instance = v.elements.find((e) => e.id === inst)!;
    expect(instance).toMatchObject({ type: "part", w: 390, h: 96, props: { partId }, createdBy: "human:u" });
    expect(addPart({ ...target, screenId: partContainerId(partId), variantId: PART_VARIANT }, partId, { x: 0, y: 0 })).toBeUndefined();
    const wf = generateWf({ canvas: v.canvas, elements: v.elements, parts: v.partsMap });
    expect(wf.text).toContain("btn ");
    expect(wf.lines).toHaveLength(1);
    expect(wf.lines[0]).toMatchObject({ instanceId: inst });
  });

  it("knows which containers still exist", () => {
    const { doc, screenId, variantId } = setup();
    const partId = createPart(doc, { name: "Header" }, "human:u");
    const v = readView(doc)!;
    expect(containerExists(v.screens, v.parts, screenId, variantId)).toBe(true);
    expect(containerExists(v.screens, v.parts, screenId, "gone")).toBe(false);
    expect(containerExists(v.screens, v.parts, "gone", variantId)).toBe(false);
    expect(containerExists(v.screens, v.parts, partContainerId(partId), PART_VARIANT)).toBe(true);
    expect(containerExists(v.screens, v.parts, partContainerId("gone"), PART_VARIANT)).toBe(false);
  });
});
