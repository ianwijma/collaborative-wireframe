import { useEffect, useState } from "react";
import * as Y from "yjs";
import {
  readComments,
  readSuggestions,
  type AuthorRef,
  type CommentPlain,
  type CommentStatus,
  type RegionRect,
  type SuggestionPlain,
} from "../../src/model/comments";
import type { Profile } from "./identity";
import { GRID, snap, type Point, type Rect } from "./geometry";
import { llmStatus, type Peer } from "./presence";

export const TAP_BOX = 40;

/** Canvas-px region of a drag from `a` to `b`: both ends snapped, clamped to the canvas, at least one grid step. */
export function regionFromDrag(a: Point, b: Point, size: { w: number; h: number }, grid = GRID): RegionRect {
  const clampX = (v: number) => Math.min(Math.max(0, snap(v, grid)), size.w);
  const clampY = (v: number) => Math.min(Math.max(0, snap(v, grid)), size.h);
  const x0 = clampX(a.x);
  const x1 = clampX(b.x);
  const y0 = clampY(a.y);
  const y1 = clampY(b.y);
  const w = Math.max(Math.abs(x1 - x0), grid);
  const h = Math.max(Math.abs(y1 - y0), grid);
  return {
    x: Math.min(Math.min(x0, x1), Math.max(0, size.w - w)),
    y: Math.min(Math.min(y0, y1), Math.max(0, size.h - h)),
    w: Math.min(w, size.w),
    h: Math.min(h, size.h),
  };
}

/** Region of a tap: the rect of the element under the pointer, else a 40x40 box centred on the point (snapped, inside the canvas). */
export function regionFromTap(p: Point, hit: Rect | null, size: { w: number; h: number }, grid = GRID): RegionRect {
  if (hit) return { x: hit.x, y: hit.y, w: hit.w, h: hit.h };
  const x = Math.min(Math.max(0, snap(p.x - TAP_BOX / 2, grid)), Math.max(0, size.w - TAP_BOX));
  const y = Math.min(Math.max(0, snap(p.y - TAP_BOX / 2, grid)), Math.max(0, size.h - TAP_BOX));
  return { x, y, w: Math.min(TAP_BOX, size.w), h: Math.min(TAP_BOX, size.h) };
}

export const PIN_SIZE = 28;
/** a pin has a 44 px hit area: pins sit at least this far apart */
export const PIN_STEP = 44;

/**
 * Pin centres in board px (canvas px x zoom): outside the top-left corner of each region (wireframe 02).
 * Pins that would land on one another are stacked downwards.
 */
export function pinLayout(comments: readonly { id: string; region: RegionRect }[], zoom: number): Map<string, Point> {
  const out = new Map<string, Point>();
  const taken: Point[] = [];
  for (const c of comments) {
    const x = c.region.x * zoom - PIN_SIZE / 2 - 4;
    let y = c.region.y * zoom + PIN_SIZE / 2;
    while (taken.some((t) => Math.abs(t.x - x) < PIN_STEP && Math.abs(t.y - y) < PIN_STEP)) y += PIN_STEP;
    taken.push({ x, y });
    out.set(c.id, { x, y });
  }
  return out;
}

/** The newest comment whose region contains the point, if any. */
export function commentAt(comments: readonly CommentPlain[], p: Point): string | null {
  for (let i = comments.length - 1; i >= 0; i--) {
    const r = comments[i]!.region;
    if (p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h) return comments[i]!.id;
  }
  return null;
}

/** D18: Claude is not listening, not working, and a comment for it waits. No LLM state at all counts as not listening. */
export function notListening(peers: readonly Peer[], comments: readonly CommentPlain[], now: number): boolean {
  const llm = peers.find((p) => p.user.kind === "llm");
  if (llm?.listening === true) return false;
  if (llmStatus(peers, now) === "working") return false;
  return comments.some((c) => c.assignee === "llm" && c.status === "open");
}

/** "just now", "2 min ago", "3 h ago", "4 d ago". */
export function relativeTime(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

export const STATUS_LABEL: Record<CommentStatus, string> = { open: "Open", working: "Working", resolved: "Resolved" };

export const STATUS_COLOR: Record<CommentStatus, string> = { open: "#64748b", working: "#c2410c", resolved: "#16a34a" };

export function assigneeLabel(a: CommentPlain["assignee"]): string {
  return a === "llm" ? "For Claude" : "For team";
}

export function firstLine(body: string): string {
  return body.split("\n")[0] ?? "";
}

export function authorOf(profile: Profile): AuthorRef {
  return { id: profile.id, name: profile.name, color: profile.color, kind: "human" };
}

/** Threads of one screen/variant, oldest first. */
export function threadsFor(comments: readonly CommentPlain[], screen: string, variant: string): CommentPlain[] {
  return comments.filter((c) => c.screen === screen && c.variant === variant);
}

/** Suggestions the floating card shows: pending ones, and stale ones this page saw pending (until dismissed locally). */
export function cardSuggestions(
  all: readonly SuggestionPlain[],
  screen: string,
  variant: string,
  seenPending: ReadonlySet<string>,
  hidden: ReadonlySet<string>,
): SuggestionPlain[] {
  return all.filter(
    (s) =>
      s.screen === screen &&
      s.variant === variant &&
      (s.status === "pending" || (s.status === "stale" && seenPending.has(s.id) && !hidden.has(s.id))),
  );
}

export interface CommentData {
  comments: CommentPlain[];
  suggestions: SuggestionPlain[];
}

const EMPTY: CommentData = { comments: [], suggestions: [] };

/** Comments and suggestions of the doc, re-read (once per frame) on every change. */
export function useCommentData(doc: Y.Doc | undefined): CommentData {
  const [data, setData] = useState<CommentData>(EMPTY);
  useEffect(() => {
    if (!doc) return;
    let frame = 0;
    let alive = true;
    const run = () => {
      frame = 0;
      if (alive) setData({ comments: readComments(doc), suggestions: readSuggestions(doc) });
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(run);
    };
    run();
    doc.on("update", schedule);
    return () => {
      alive = false;
      if (frame) cancelAnimationFrame(frame);
      doc.off("update", schedule);
      setData(EMPTY);
    };
  }, [doc]);
  return data;
}
