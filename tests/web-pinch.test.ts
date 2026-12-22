import { describe, expect, it } from "vitest";
import {
  MAX_ZOOM,
  MIN_ZOOM,
  boardOriginFor,
  clampZoom,
  distance,
  midpoint,
  pinchZoom,
  scrollToOrigin,
  toCanvas,
} from "../web/src/geometry";
import { NO_TOUCHES, pinchNow, touchDown, touchMove, touchUp, type TouchState } from "../web/src/gesture";

describe("pinch maths (D30)", () => {
  it("distance and midpoint", () => {
    expect(distance({ x: 0, y: 0 }, { x: 3, y: 4 })).toBe(5);
    expect(midpoint({ x: 0, y: 10 }, { x: 10, y: 30 })).toEqual({ x: 5, y: 20 });
  });

  it("zoom scales with the finger distance and is clamped", () => {
    expect(pinchZoom(1, 100, 200)).toBe(2);
    expect(pinchZoom(1, 100, 50)).toBe(0.5);
    expect(pinchZoom(2, 100, 10000)).toBe(MAX_ZOOM);
    expect(pinchZoom(0.5, 100, 1)).toBe(MIN_ZOOM);
    expect(pinchZoom(1.5, 0, 80)).toBe(1.5);
    expect(clampZoom(NaN)).toBe(1);
  });

  it("the canvas point under the midpoint stays under it", () => {
    const board = { left: 40, top: 60 };
    const zoom0 = 1;
    const mid0 = { x: 140, y: 260 };
    const anchor = toCanvas(mid0, board, zoom0); // (100, 200)
    // zoom to 2 and move the midpoint by (+10, -20): the anchor must be at the new midpoint
    const zoom1 = pinchZoom(zoom0, 100, 200);
    const mid1 = { x: 150, y: 240 };
    const origin = boardOriginFor(anchor, mid1, zoom1);
    expect(origin.x + anchor.x * zoom1).toBeCloseTo(mid1.x);
    expect(origin.y + anchor.y * zoom1).toBeCloseTo(mid1.y);
    // scrolling moves the board from its current top-left to that origin
    const s = scrollToOrigin({ x: 5, y: 7 }, board, origin);
    expect(s.x).toBe(5 + board.left - origin.x);
    expect(s.y).toBe(7 + board.top - origin.y);
  });

  it("two-finger pan with the same distance only moves the board", () => {
    const anchor = { x: 50, y: 50 };
    const o = boardOriginFor(anchor, { x: 100, y: 100 }, 1);
    const o2 = boardOriginFor(anchor, { x: 130, y: 90 }, 1);
    expect(o2.x - o.x).toBe(30);
    expect(o2.y - o.y).toBe(-10);
  });
});

describe("touch tracking (OQ-106)", () => {
  const begin = (a: { x: number; y: number }, b: { x: number; y: number }) => ({ zoom: 1, anchor: midpoint(a, b) });
  const down = (s: TouchState, id: number, x: number, y: number) => touchDown(s, id, { x: x, y: y }, begin);

  it("one finger: no pinch, no lock", () => {
    const r = down(NO_TOUCHES, 1, 0, 0);
    expect(r.started).toBe(false);
    expect(r.state.locked).toBe(false);
    expect(pinchNow(r.state)).toBeNull();
  });

  it("the second finger starts a pinch and locks one-finger gestures", () => {
    const one = down(NO_TOUCHES, 1, 0, 0).state;
    const two = down(one, 2, 100, 0);
    expect(two.started).toBe(true);
    expect(two.state.locked).toBe(true);
    const moved = touchMove(two.state, 2, { x: 200, y: 0 });
    expect(pinchNow(moved)).toEqual({ zoom: 2, at: { x: 100, y: 0 }, anchor: { x: 50, y: 0 } });
  });

  it("lifting one finger ends the pinch; the lock stays until all are up", () => {
    const two = down(down(NO_TOUCHES, 1, 0, 0).state, 2, 100, 0).state;
    const left = touchUp(two, 2);
    expect(pinchNow(left)).toBeNull();
    expect(left.locked).toBe(true);
    // a new finger while locked starts nothing
    const again = down(left, 3, 50, 50);
    expect(again.started).toBe(false);
    expect(touchUp(touchUp(again.state, 1), 3).locked).toBe(false);
    expect(touchUp(left, 1).locked).toBe(false);
  });

  it("ignores moves and lifts of unknown fingers", () => {
    const one = down(NO_TOUCHES, 1, 0, 0).state;
    expect(touchMove(one, 9, { x: 1, y: 1 })).toBe(one);
    expect(touchUp(one, 9)).toBe(one);
  });
});
