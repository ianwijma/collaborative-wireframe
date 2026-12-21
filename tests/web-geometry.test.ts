import { describe, expect, it } from "vitest";
import type { Element } from "../src/model/types";
import {
  capabilities,
  elementRect,
  hitTest,
  movedPosition,
  placeCentred,
  resizedSize,
  sameRect,
  snap,
  stepZoom,
  toCanvas,
  toScreen,
  visibleCentre,
} from "../web/src/geometry";

const canvas = { w: 390, h: 844 };

function el(id: string, type: string, x: number, y: number, extra: Partial<Element> = {}): Element {
  return { id, type, x, y, layer: 0, order: id, props: { flags: [] }, createdBy: "t", createdAt: 0, ...extra };
}

describe("geometry", () => {
  it("sameRect: a drag that ends where it began writes nothing", () => {
    const b = el("a", "btn", 8, 16, { w: 100, h: 40 });
    expect(sameRect(b, { x: 8, y: 16 })).toBe(true);
    expect(sameRect(b, { x: 8, y: 16, w: 100, h: 40 })).toBe(true);
    expect(sameRect(b, { x: 16, y: 16 })).toBe(false);
    expect(sameRect(b, { x: 8, y: 16, w: 104, h: 40 })).toBe(false);
    expect(sameRect(undefined, { x: 0, y: 0 })).toBe(false);
  });

  it("snaps to 8 px", () => {
    expect(snap(3)).toBe(0);
    expect(snap(5)).toBe(8);
    expect(snap(-5)).toBe(-8);
    expect(snap(20)).toBe(24);
  });

  it("maps client <-> canvas with zoom", () => {
    const board = { left: 100, top: 50 };
    expect(toCanvas({ x: 300, y: 150 }, board, 2)).toEqual({ x: 100, y: 50 });
    expect(toScreen({ x: 100, y: 50 }, board, 2)).toEqual({ x: 300, y: 150 });
  });

  it("steps zoom through 25..400", () => {
    expect(stepZoom(1, 1)).toBe(1.25);
    expect(stepZoom(1, -1)).toBe(0.75);
    expect(stepZoom(0.62, 1)).toBe(0.75);
    expect(stepZoom(0.62, -1)).toBe(0.5);
    expect(stepZoom(4, 1)).toBe(4);
    expect(stepZoom(0.25, -1)).toBe(0.25);
  });

  it("hit-tests the topmost box by paint order and skips full types", () => {
    const els = [
      el("aaaaaa", "b", 0, 0, { w: 100, h: 100, order: "a0" }),
      el("bbbbbb", "btn", 50, 50, { w: 100, h: 44, order: "a1" }),
      el("cccccc", "dim", 0, 0, { w: 390, h: 844, order: "a2" }),
    ];
    expect(hitTest(els, { x: 60, y: 60 }, canvas)).toBe("bbbbbb");
    expect(hitTest(els, { x: 10, y: 10 }, canvas)).toBe("aaaaaa");
    expect(hitTest(els, { x: 300, y: 300 }, canvas)).toBeNull();
    // a higher layer wins over order
    const high = [...els, el("dddddd", "b", 0, 0, { w: 100, h: 100, layer: 1, order: "a0" })];
    expect(hitTest(high, { x: 60, y: 60 }, canvas)).toBe("dddddd");
  });

  it("widens thin lines with a tolerance", () => {
    const line = [el("llllll", "l", 10, 100, { w: 100, h: 0 })];
    expect(hitTest(line, { x: 50, y: 104 }, canvas)).toBeNull();
    expect(hitTest(line, { x: 50, y: 104 }, canvas, 6)).toBe("llllll");
  });

  it("uses the D44 estimate for point types and the canvas for full types", () => {
    const t = el("tttttt", "t", 20, 20, { props: { label: "Hello", flags: [] } });
    expect(elementRect(t, canvas)).toMatchObject({ x: 20, y: 20, w: 45, h: 18 });
    expect(elementRect(el("dddddd", "dim", 0, 0), canvas)).toEqual({ x: 0, y: 0, ...canvas });
  });

  it("normalises negative w/h of lines and arrows", () => {
    expect(elementRect(el("aaaaaa", "a", 100, 100, { w: -40, h: 20 }), canvas)).toEqual({ x: 60, y: 100, w: 40, h: 20 });
  });

  it("says what may move or resize", () => {
    expect(capabilities("btn")).toEqual({ move: true, resize: true });
    expect(capabilities("t")).toEqual({ move: true, resize: false });
    expect(capabilities("dim")).toEqual({ move: false, resize: false });
    expect(capabilities("l")).toEqual({ move: true, resize: false });
  });

  it("moves and resizes snapped, never below 8x8", () => {
    expect(movedPosition({ x: 16, y: 16 }, 5, -3)).toEqual({ x: 24, y: 16 });
    expect(resizedSize({ x: 0, y: 0, w: 100, h: 40 }, 30, 0)).toEqual({ w: 128, h: 40 });
    expect(resizedSize({ x: 0, y: 0, w: 100, h: 40 }, -200, -200)).toEqual({ w: 8, h: 8 });
  });

  it("places a new box centred, snapped and inside the canvas", () => {
    expect(placeCentred({ x: 195, y: 422 }, { w: 160, h: 44 }, canvas)).toEqual({ x: 112, y: 400 });
    expect(placeCentred({ x: 0, y: 0 }, { w: 160, h: 44 }, canvas)).toEqual({ x: 0, y: 0 });
    expect(placeCentred({ x: 390, y: 844 }, { w: 160, h: 44 }, canvas)).toEqual({ x: 230, y: 800 });
  });

  it("finds the centre of the visible part of the board", () => {
    const area = { left: 0, top: 0, right: 400, bottom: 300 };
    const board = { left: 0, top: -200, width: 400, height: 800 };
    // visible: y 0..300 on screen = canvas y 200..500 at zoom 1
    expect(visibleCentre(area, board, 1)).toEqual({ x: 200, y: 350 });
  });
});
