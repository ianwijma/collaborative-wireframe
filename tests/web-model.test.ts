import { describe, expect, it } from "vitest";
import type * as Y from "yjs";
import { addScreen, createDoc, getVariant, getVariantElements } from "../src/model/doc";
import { createVariant, deleteScreen, deleteVariant } from "../src/model/structure";
import {
  addElement,
  duplicate,
  keyAbove,
  layerStep,
  moveResize,
  readView,
  remove,
  setFlags,
  setLabel,
  setSize,
  stepKey,
  type Target,
} from "../web/src/model";
import { llmNote, llmStatus, type Peer } from "../web/src/presence";

function setup(): { doc: Y.Doc; t: Target } {
  const doc = createDoc("t");
  const { screenId, variantId } = addScreen(doc, { canvas: { preset: "phone", style: "clean" } });
  return { doc, t: { doc, userId: "u1", screenId, variantId } };
}

const centre = { x: 195, y: 422 };

describe("web model", () => {
  it("reads the first screen's main variant", () => {
    const { doc } = setup();
    const v = readView(doc)!;
    expect(v.size).toEqual({ w: 390, h: 844 });
    expect(v.screenName).toBe("Screen 1");
    expect(v.elements).toEqual([]);
  });

  it("adds a box centred and snapped, a point type from its estimate, a bar at its docked spot", () => {
    const { doc, t } = setup();
    const btn = addElement(t, "btn", centre)!;
    const txt = addElement(t, "t", centre)!;
    const nav = addElement(t, "nav", centre)!;
    const els = Object.fromEntries(readView(doc)!.elements.map((e) => [e.id, e]));
    expect(els[btn]).toMatchObject({ type: "btn", x: 115, y: 400, w: 160, h: 44, props: { label: "Button" }, createdBy: "human:u1" });
    expect(els[txt]).toMatchObject({ type: "t", props: { label: "Text" } });
    expect(els[txt]!.w).toBeGreaterThan(0);
    expect(els[nav]).toMatchObject({ x: 0, y: 0, w: 390, h: 52 });
    // newest is on top
    expect(readView(doc)!.elements.map((e) => e.id)).toEqual([btn, txt, nav]);
  });

  it("covers the whole canvas with full types", () => {
    const { doc, t } = setup();
    addElement(t, "dim", centre);
    expect(readView(doc)!.elements[0]).toMatchObject({ type: "dim", x: 0, y: 0, w: 390, h: 844 });
  });

  it("adds just above the selection", () => {
    const { doc, t } = setup();
    const a = addElement(t, "btn", centre)!;
    const b = addElement(t, "in", centre)!;
    const c = addElement(t, "chk", centre, a)!;
    expect(readView(doc)!.elements.map((e) => e.id)).toEqual([a, c, b]);
  });

  it("writes every edit with the human origin", () => {
    const { doc, t } = setup();
    const origins: unknown[] = [];
    doc.on("afterTransaction", (tr: Y.Transaction) => origins.push(tr.origin));
    const id = addElement(t, "btn", centre)!;
    moveResize(t, id, { x: 8, y: 16, w: 100, h: 48 });
    setLabel(t, id, "Go");
    setFlags(t, id, [".s", ".red"]);
    remove(t, id);
    expect(origins).toEqual(Array(5).fill("human:u1"));
    expect(readView(doc)!.elements).toEqual([]);
  });

  it("moves, resizes and edits label and flags", () => {
    const { doc, t } = setup();
    const id = addElement(t, "btn", centre)!;
    moveResize(t, id, { x: 8, y: 16, w: 100, h: 48 });
    setLabel(t, id, "Go");
    setFlags(t, id, [".s", ".red"]);
    expect(readView(doc)!.elements[0]).toMatchObject({ x: 8, y: 16, w: 100, h: 48, props: { label: "Go", flags: [".s", ".red"] } });
  });

  it("keeps the text estimate in step with the label of a point type", () => {
    const { doc, t } = setup();
    const id = addElement(t, "t", centre)!;
    const before = readView(doc)!.elements[0]!.w!;
    setLabel(t, id, "A much longer line of text");
    expect(readView(doc)!.elements[0]!.w!).toBeGreaterThan(before);
  });

  it("R3: a move writes only x,y and a resize only w,h", () => {
    const { doc, t } = setup();
    const id = addElement(t, "btn", centre)!;
    const keys: string[][] = [];
    const els = getVariantElements(getVariant(doc, t.screenId, t.variantId)!).get(id)!;
    els.observe((ev) => keys.push([...ev.keysChanged].sort()));
    moveResize(t, id, { x: 20, y: 30 });
    moveResize(t, id, { w: 100, h: 50 });
    moveResize(t, id, { x: 20, y: 30 }); // unchanged: no write at all
    moveResize(t, id, { x: 25 });
    expect(keys).toEqual([["x", "y"], ["h", "w"], ["x"]]);
    expect(readView(doc)!.elements[0]).toMatchObject({ x: 25, y: 30, w: 100, h: 50 });
  });

  it("D75: size and `.rN` are stored as props.size and a verbatim flag", () => {
    const { doc, t } = setup();
    const txt = addElement(t, "t", centre)!;
    const w0 = readView(doc)!.elements[0]!.w!;
    setSize(t, txt, 30);
    const el = readView(doc)!.elements[0]!;
    expect(el.props.size).toBe(30);
    expect(el.w!).toBeGreaterThan(w0);
    const btn = addElement(t, "btn", centre)!;
    setFlags(t, btn, [".s", ".r8"]);
    expect(readView(doc)!.elements.find((e) => e.id === btn)!.props.flags).toEqual([".s", ".r8"]);
  });

  it("duplicates +5,+5 (one grid step) just above the original with a new id", () => {
    const { doc, t } = setup();
    const a = addElement(t, "btn", centre)!;
    const b = addElement(t, "in", centre)!;
    const copy = duplicate(t, a)!;
    const els = readView(doc)!.elements;
    expect(els.map((e) => e.id)).toEqual([a, copy, b]);
    const [orig, dup] = [els[0]!, els[1]!];
    expect(dup).toMatchObject({ type: "btn", x: orig.x + 5, y: orig.y + 5, w: orig.w, h: orig.h, props: orig.props });
    expect(dup.id).not.toBe(orig.id);
  });

  it("steps one place up or down within the layer", () => {
    const { doc, t } = setup();
    const [a, b, c] = [addElement(t, "btn", centre)!, addElement(t, "in", centre)!, addElement(t, "chk", centre)!];
    layerStep(t, a, "up");
    expect(readView(doc)!.elements.map((e) => e.id)).toEqual([b, a, c]);
    layerStep(t, a, "up");
    layerStep(t, a, "up"); // already on top: no-op
    expect(readView(doc)!.elements.map((e) => e.id)).toEqual([b, c, a]);
    layerStep(t, a, "down");
    expect(readView(doc)!.elements.map((e) => e.id)).toEqual([b, a, c]);
    layerStep(t, b, "down"); // already at the bottom: no-op
    expect(readView(doc)!.elements.map((e) => e.id)).toEqual([b, a, c]);
  });

  it("stepKey and keyAbove ignore other layers", () => {
    const base = { x: 0, y: 0, props: { flags: [] }, createdBy: "", createdAt: 0, type: "b" };
    const els = [
      { ...base, id: "aaaaaa", layer: 0, order: "a0" },
      { ...base, id: "bbbbbb", layer: 1, order: "a1" },
      { ...base, id: "cccccc", layer: 0, order: "a2" },
    ];
    const up = stepKey(els, "aaaaaa", "up")!;
    expect(up > "a2").toBe(true);
    expect(stepKey(els, "bbbbbb", "up")).toBeNull();
    expect(keyAbove(els, "aaaaaa") > "a0" && keyAbove(els, "aaaaaa") < "a2").toBe(true);
  });

  it("equal order keys (concurrent adds) do not throw or stall", () => {
    const base = { x: 0, y: 0, layer: 0, props: { flags: [] }, createdBy: "", createdAt: 0, type: "b" };
    const els = [
      { ...base, id: "aaaaaa", order: "a0" },
      { ...base, id: "bbbbbb", order: "a0" },
      { ...base, id: "cccccc", order: "a1" },
    ];
    const above = keyAbove(els, "aaaaaa");
    expect(above > "a0" && above < "a1").toBe(true);
    const up = stepKey(els, "aaaaaa", "up")!;
    expect(up > "a0" && up < "a1").toBe(true);
    const cDown = stepKey(els, "cccccc", "down")!;
    expect(cDown < "a0").toBe(true); // below the whole equal-key group
    const down = stepKey(els, "bbbbbb", "down")!;
    expect(down < "a0").toBe(true);
  });

  it("D72: llmStatus needs working:true and an activeAt that changed under 10 s ago (local clock)", () => {
    const peer = (activeAt: number, activeSeenAt: number, working = true) =>
      ({ clientId: 1, user: { kind: "llm" }, activeAt, activeSeenAt, working }) as unknown as Peer;
    // the server clock is an hour behind: still "working" for 10 s after it arrived here
    expect(llmStatus([peer(1000, 5000)], 9000)).toBe("working");
    expect(llmStatus([peer(1000, 5000)], 16000)).toBe("idle");
    // set_status(false) or a plain tool call without working: idle
    expect(llmStatus([peer(1000, 5000, false)], 9000)).toBe("idle");
    expect(llmStatus([{ ...peer(1000, 5000), working: undefined }], 9000)).toBe("idle");
    expect(llmStatus([], 0)).toBeUndefined();
  });

  it("readView shows the wanted screen, and falls back to the first one when it is gone", () => {
    const { doc } = setup();
    const first = readView(doc)!;
    const second = addScreen(doc, { name: "Second" });
    expect(readView(doc)!.screenId).toBe(first.screenId);
    const want = readView(doc, { screen: second.screenId, variant: second.variantId })!;
    expect(want).toMatchObject({ screenId: second.screenId, variantId: second.variantId, screenName: "Second" });
    expect(readView(doc, { screen: "nope", variant: "main" })!.screenId).toBe(first.screenId);
  });

  it("readView: the shown variant is deleted -> the main of the same screen, not the first screen", () => {
    const { doc } = setup();
    const first = readView(doc)!;
    const second = addScreen(doc, { name: "Second" });
    const b = createVariant(doc, second.screenId, second.variantId, {}, "human:u1");
    expect(readView(doc, { screen: second.screenId, variant: b })!).toMatchObject({ screenId: second.screenId, variantId: b });
    deleteVariant(doc, second.screenId, b, "human:u1");
    expect(readView(doc, { screen: second.screenId, variant: b })!).toMatchObject({ screenId: second.screenId, variantId: second.variantId, screenName: "Second" });
    // the screen is gone too: the first screen
    deleteScreen(doc, second.screenId, "human:u1");
    expect(readView(doc, { screen: second.screenId, variant: b })!.screenId).toBe(first.screenId);
  });

  it("llmNote shows the note only while Claude is working", () => {
    const peer = (working: boolean, note?: string) =>
      ({ clientId: 1, user: { kind: "llm" }, activeAt: 1000, activeSeenAt: 5000, working, note }) as unknown as Peer;
    expect(llmNote([peer(true, "drawing")], 9000)).toBe("drawing");
    expect(llmNote([peer(true, "drawing")], 16000)).toBeUndefined(); // stopped: no activity for 10 s
    expect(llmNote([peer(false, "drawing")], 9000)).toBeUndefined(); // idle
    expect(llmNote([peer(true)], 9000)).toBeUndefined();
    expect(llmNote([], 0)).toBeUndefined();
  });
});
