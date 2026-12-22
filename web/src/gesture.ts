import { distance, midpoint, pinchZoom, type Point } from "./geometry";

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

/** Two-finger pinch (D30, OQ-106): fingers are tracked apart from the one-finger gesture. */
export interface PinchRef {
  ids: [number, number];
  startDist: number;
  startZoom: number;
  /** canvas point under the finger midpoint when the pinch began */
  anchor: Point;
}

export interface TouchState {
  pts: ReadonlyMap<number, Point>;
  pinch: PinchRef | null;
  /** two fingers have been down: no one-finger gesture starts until all fingers lift */
  locked: boolean;
}

export const NO_TOUCHES: TouchState = { pts: new Map(), pinch: null, locked: false };

/** A finger lands. The second one starts a pinch (unless the touch is already locked by an earlier one). */
export function touchDown(
  s: TouchState,
  id: number,
  pt: Point,
  begin: (a: Point, b: Point) => { zoom: number; anchor: Point },
): { state: TouchState; started: boolean } {
  const pts = new Map(s.pts).set(id, pt);
  const locked = s.locked || pts.size >= 2;
  if (pts.size !== 2 || s.locked) return { state: { pts, pinch: s.pinch, locked }, started: false };
  const ids = [...pts.keys()] as [number, number];
  const a = pts.get(ids[0])!;
  const b = pts.get(ids[1])!;
  const o = begin(a, b);
  return { state: { pts, pinch: { ids, startDist: distance(a, b), startZoom: o.zoom, anchor: o.anchor }, locked }, started: true };
}

export function touchMove(s: TouchState, id: number, pt: Point): TouchState {
  if (!s.pts.has(id)) return s;
  return { ...s, pts: new Map(s.pts).set(id, pt) };
}

/** A finger lifts (or is cancelled). Losing either pinch finger ends the pinch; the lock stays until all fingers are up. */
export function touchUp(s: TouchState, id: number): TouchState {
  if (!s.pts.has(id)) return s;
  const pts = new Map(s.pts);
  pts.delete(id);
  return { pts, pinch: s.pinch && s.pinch.ids.includes(id) ? null : s.pinch, locked: pts.size > 0 && s.locked };
}

/** Current zoom and finger midpoint (client px) of a running pinch. */
export function pinchNow(s: TouchState): { zoom: number; at: Point; anchor: Point } | null {
  const p = s.pinch;
  if (!p) return null;
  const a = s.pts.get(p.ids[0]);
  const b = s.pts.get(p.ids[1]);
  if (!a || !b) return null;
  return { zoom: pinchZoom(p.startZoom, p.startDist, distance(a, b)), at: midpoint(a, b), anchor: p.anchor };
}

/** Whether the pointer moved far enough (client px) to count as a drag. */
export function pastThreshold(dx: number, dy: number): boolean {
  return Math.hypot(dx, dy) >= MOVE_THRESHOLD;
}
