import type { Point } from "./geometry";

export type GestureMode = "move" | "resize" | "start" | "end" | "region";

/** One pointer gesture (R2): owned by a single `pointerId` from down to up/cancel. */
export interface Gesture {
  mode: GestureMode;
  pointerId: number;
  touch: boolean;
  /** client px */
  start: Point;
  /** element hit at pointer-down (move) or the selection (handles) */
  hitId: string | null;
  wasSelected: boolean;
  moved: boolean;
  /** `dragging` has been published */
  active: boolean;
}

export const MOVE_THRESHOLD = 4;

/** A new pointer may only start a gesture while none runs; other pointers are ignored. */
export function beginGesture(cur: Gesture | null, next: Gesture): { gesture: Gesture; accepted: boolean } {
  return cur ? { gesture: cur, accepted: false } : { gesture: next, accepted: true };
}

/** Only the owning pointer ends the gesture; returns the gesture that ended (or null if this pointer owns none). */
export function endGesture(cur: Gesture | null, pointerId: number): { gesture: Gesture | null; ended: Gesture | null } {
  if (!cur || cur.pointerId !== pointerId) return { gesture: cur, ended: null };
  return { gesture: null, ended: cur };
}

export function ownsPointer(cur: Gesture | null, pointerId: number): cur is Gesture {
  return cur !== null && cur.pointerId === pointerId;
}

/** Whether the pointer moved far enough (client px) to count as a drag. */
export function pastThreshold(dx: number, dy: number): boolean {
  return Math.hypot(dx, dy) >= MOVE_THRESHOLD;
}
