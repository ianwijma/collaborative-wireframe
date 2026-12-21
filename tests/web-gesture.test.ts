import { describe, expect, it } from "vitest";
import { beginGesture, endGesture, ownsPointer, pastThreshold, type Gesture } from "../web/src/gesture";

const g = (pointerId: number, extra: Partial<Gesture> = {}): Gesture => ({
  mode: "move",
  pointerId,
  touch: true,
  start: { x: 0, y: 0 },
  hitId: "aaaaaa",
  wasSelected: true,
  moved: false,
  active: false,
  ...extra,
});

describe("gesture (R2)", () => {
  it("a second pointer cannot take over a running gesture", () => {
    const first = beginGesture(null, g(1));
    expect(first.accepted).toBe(true);
    const second = beginGesture(first.gesture, g(2, { hitId: "bbbbbb" }));
    expect(second.accepted).toBe(false);
    expect(second.gesture.pointerId).toBe(1);
    expect(second.gesture.hitId).toBe("aaaaaa");
  });

  it("only the owning pointer moves or ends it", () => {
    const cur = g(1);
    expect(ownsPointer(cur, 1)).toBe(true);
    expect(ownsPointer(cur, 2)).toBe(false);
    expect(ownsPointer(null, 1)).toBe(false);
    const other = endGesture(cur, 2);
    expect(other.ended).toBeNull();
    expect(other.gesture).toBe(cur);
  });

  it("up, cancel or lost capture of the owner clears it, and the next pointer may start", () => {
    const cur = g(1, { active: true });
    const done = endGesture(cur, 1);
    expect(done.gesture).toBeNull();
    expect(done.ended).toBe(cur);
    // a second end for the same pointer (pointerup, then lostpointercapture) is a no-op
    expect(endGesture(done.gesture, 1).ended).toBeNull();
    expect(beginGesture(done.gesture, g(2)).accepted).toBe(true);
  });

  it("needs 4 px of movement to count as a drag", () => {
    expect(pastThreshold(2, 2)).toBe(false);
    expect(pastThreshold(3, 3)).toBe(true);
  });
});
