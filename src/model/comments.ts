import * as Y from "yjs";
import { allIds, effectiveMain, elementToPlain, getVariant, getVariantElements, parsePartContainer } from "./doc.js";
import { newId } from "./ids.js";
import { applyOps, type EditOp } from "./ops.js";
import { rectOf } from "./rect.js";
import type { Canvas, Element } from "./types.js";
import { getEntry } from "../catalog/catalog.js";

export type PlainElement = Element;

export type CommentStatus = "open" | "working" | "resolved";
export type Assignee = "llm" | "human";
export type AuthorRef = { id: string; name: string; color?: string; kind: "human" | "llm" };
export type Reply = { id: string; author: AuthorRef; body: string; at: number };
export type RegionRect = { x: number; y: number; w: number; h: number };

export type CommentPlain = {
  id: string;
  screen: string;
  variant: string;
  region: RegionRect;
  elementIds: string[];
  author: AuthorRef;
  body: string;
  status: CommentStatus;
  assignee: Assignee;
  replies: Reply[];
  createdAt: number;
  updatedAt: number;
  /** per doc: max existing seq + 1 at creation; tie-break of `createdAt` (absent on old comments) */
  seq?: number;
};

export type SuggestionStatus = "pending" | "applied" | "dismissed" | "stale";
export type SuggestionPlain = {
  id: string;
  author: AuthorRef;
  screen: string;
  variant: string;
  summary: string;
  ops: EditOp[];
  /** every element the ops update, delete or reorder, as it was at suggest time */
  before: Record<string, PlainElement>;
  base: number;
  status: SuggestionStatus;
  commentId: string | null;
  createdAt: number;
  decidedBy: AuthorRef | null;
  decidedAt: number | null;
};

type YComment = Y.Map<unknown>;

function commentsMap(doc: Y.Doc): Y.Map<YComment> {
  return doc.getMap<YComment>("comments");
}

function suggestionsMap(doc: Y.Doc): Y.Map<Y.Map<unknown>> {
  return doc.getMap<Y.Map<unknown>>("suggestions");
}

function clone<T>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}

type Ranked = { createdAt: number; id: string; seq?: number };

/** (createdAt, seq, id): `seq` breaks ties of comments made in the same ms */
function byCreated(a: Ranked, b: Ranked): number {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  if ((a.seq ?? 0) !== (b.seq ?? 0)) return (a.seq ?? 0) - (b.seq ?? 0);
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function commentToPlain(m: YComment): CommentPlain {
  const replies = m.get("replies") as Y.Array<Reply> | undefined;
  return {
    id: m.get("id") as string,
    screen: m.get("screen") as string,
    variant: m.get("variant") as string,
    region: clone(m.get("region") as RegionRect),
    elementIds: clone((m.get("elementIds") as string[] | undefined) ?? []),
    author: clone(m.get("author") as AuthorRef),
    body: m.get("body") as string,
    status: m.get("status") as CommentStatus,
    assignee: (m.get("assignee") as Assignee | undefined) ?? "llm",
    replies: clone(replies?.toArray() ?? []),
    createdAt: m.get("createdAt") as number,
    updatedAt: m.get("updatedAt") as number,
    seq: (m.get("seq") as number | undefined) ?? 0,
  };
}

function suggestionToPlain(m: Y.Map<unknown>): SuggestionPlain {
  return {
    id: m.get("id") as string,
    author: clone(m.get("author") as AuthorRef),
    screen: m.get("screen") as string,
    variant: m.get("variant") as string,
    summary: m.get("summary") as string,
    ops: clone((m.get("ops") as EditOp[] | undefined) ?? []),
    before: clone((m.get("before") as Record<string, PlainElement> | undefined) ?? {}),
    base: m.get("base") as number,
    status: m.get("status") as SuggestionStatus,
    commentId: (m.get("commentId") as string | null | undefined) ?? null,
    createdAt: m.get("createdAt") as number,
    decidedBy: clone((m.get("decidedBy") as AuthorRef | null | undefined) ?? null),
    decidedAt: (m.get("decidedAt") as number | null | undefined) ?? null,
  };
}

/** All comments, oldest first (by createdAt, id). */
export function readComments(doc: Y.Doc): CommentPlain[] {
  return [...commentsMap(doc).values()].map(commentToPlain).sort(byCreated);
}

/** All suggestions, oldest first (by createdAt, id). */
export function readSuggestions(doc: Y.Doc): SuggestionPlain[] {
  return [...suggestionsMap(doc).values()].map(suggestionToPlain).sort(byCreated);
}

/** Pin number (1-based) of each comment within its screen/variant, ranked by (createdAt, id). */
export function pinNumbers(comments: CommentPlain[]): Map<string, number> {
  const out = new Map<string, number>();
  const counts = new Map<string, number>();
  for (const c of [...comments].sort(byCreated)) {
    const key = `${c.screen}/${c.variant}`;
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    out.set(c.id, n);
  }
  return out;
}

/** D70: orphaned = it had anchored elements and none of them exists any more. */
export function isOrphaned(c: CommentPlain, existingIds: Set<string>): boolean {
  return c.elementIds.length > 0 && !c.elementIds.some((id) => existingIds.has(id));
}

/** Ids of the elements whose rect overlaps (or touches) `region`; full-canvas types (dim, blur) never count. */
export function idsInRegion(elements: PlainElement[], canvas: Canvas, region: RegionRect): string[] {
  const out: string[] = [];
  for (const el of elements) {
    if (getEntry(el.type)?.kind === "full") continue;
    const r = rectOf(el, canvas);
    if (r.x <= region.x + region.w && region.x <= r.x + r.w && r.y <= region.y + region.h && region.y <= r.y + r.h) {
      out.push(el.id);
    }
  }
  return out;
}

/**
 * D87: moves the comments of one container to another (a deleted variant -> the main variant). The region stays;
 * `elementIds` are cleared, so they become area comments. Call it inside the transaction of the delete.
 */
export function moveComments(
  doc: Y.Doc,
  from: { screen: string; variant: string },
  to: { screen: string; variant: string },
  opts: { clearElements: boolean },
): void {
  for (const m of commentsMap(doc).values()) {
    if (m.get("screen") !== from.screen || m.get("variant") !== from.variant) continue;
    m.set("screen", to.screen);
    m.set("variant", to.variant);
    if (opts.clearElements) m.set("elementIds", []);
  }
}

/** D87: sets every comment of a deleted screen (or part, `@part:<id>`) to resolved; they stay readable. Call it inside the transaction of the delete. */
export function resolveComments(doc: Y.Doc, screen: string): void {
  const now = Date.now();
  for (const m of commentsMap(doc).values()) {
    if (m.get("screen") !== screen || m.get("status") === "resolved") continue;
    m.set("status", "resolved");
    m.set("updatedAt", now);
  }
}

/** The screen (or part, `@part:<id>`) a comment hangs on still exists. */
export function commentHomeExists(doc: Y.Doc, screen: string): boolean {
  const partId = parsePartContainer(screen);
  if (partId !== undefined) return doc.getMap("parts").has(partId);
  return doc.getMap("screens").has(screen);
}

/**
 * D87 after a merge: a comment that is not resolved, whose screen or part is gone, is set to resolved; one whose variant is
 * gone (concurrent pick/delete, or a comment made while the variant was deleted) moves to the screen's effective main as an
 * area comment (region kept, `elementIds` cleared). Returns whether it changed anything.
 */
export function repairComments(doc: Y.Doc, origin: string): boolean {
  const screens = doc.getMap<Y.Map<unknown>>("screens");
  const todo: Array<{ m: YComment; main?: string }> = [];
  for (const m of commentsMap(doc).values()) {
    if (m.get("status") === "resolved") continue;
    const screenId = String(m.get("screen"));
    if (!commentHomeExists(doc, screenId)) {
      todo.push({ m });
      continue;
    }
    if (parsePartContainer(screenId) !== undefined || getVariant(doc, screenId, String(m.get("variant")))) continue;
    const main = effectiveMain(screens.get(screenId)!);
    todo.push(main === undefined ? { m } : { m, main });
  }
  if (todo.length === 0) return false;
  doc.transact(() => {
    const now = Date.now();
    for (const { m, main } of todo) {
      if (main === undefined) {
        m.set("status", "resolved");
        m.set("updatedAt", now);
      } else {
        m.set("variant", main);
        m.set("elementIds", []);
      }
    }
  }, origin);
  return true;
}

export function commentExists(doc: Y.Doc, id: string): boolean {
  return commentsMap(doc).has(id);
}

function getComment(doc: Y.Doc, id: string): YComment {
  const m = commentsMap(doc).get(id);
  if (!m) throw new Error(`unknown comment "${id}"`);
  return m;
}

export function createComment(
  doc: Y.Doc,
  input: {
    screen: string;
    variant: string;
    region: RegionRect;
    elementIds: string[];
    author: AuthorRef;
    body: string;
    assignee?: Assignee;
  },
  origin: string,
): string {
  const comments = commentsMap(doc);
  const id = newId((c) => comments.has(c));
  const now = Date.now();
  doc.transact(() => {
    const m: YComment = new Y.Map<unknown>();
    comments.set(id, m);
    m.set("id", id);
    m.set("screen", input.screen);
    m.set("variant", input.variant);
    m.set("region", clone(input.region));
    m.set("elementIds", [...input.elementIds]);
    m.set("author", clone(input.author));
    m.set("body", input.body);
    m.set("status", "open");
    m.set("assignee", input.assignee ?? "llm");
    m.set("replies", new Y.Array<Reply>());
    m.set("createdAt", now);
    m.set("updatedAt", now);
    let max = 0;
    for (const other of comments.values()) max = Math.max(max, (other.get("seq") as number | undefined) ?? 0);
    m.set("seq", max + 1);
  }, origin);
  return id;
}

/** A human reply on a resolved comment sets it back to "open" in the same transaction (D12). */
export function addReply(doc: Y.Doc, commentId: string, author: AuthorRef, body: string, origin: string): void {
  const m = getComment(doc, commentId);
  doc.transact(() => {
    const now = Date.now();
    const replies = m.get("replies") as Y.Array<Reply>;
    replies.push([{ id: newId(new Set(replies.toArray().map((r) => r.id))), author: clone(author), body, at: now }]);
    if (author.kind === "human" && m.get("status") === "resolved") m.set("status", "open");
    m.set("updatedAt", now);
  }, origin);
}

export function setCommentStatus(doc: Y.Doc, commentId: string, status: CommentStatus, origin: string): void {
  const m = getComment(doc, commentId);
  doc.transact(() => {
    m.set("status", status);
    m.set("updatedAt", Date.now());
  }, origin);
}

export function addSuggestion(
  doc: Y.Doc,
  input: Omit<SuggestionPlain, "id" | "status" | "createdAt" | "decidedBy" | "decidedAt">,
  origin: string,
): string {
  const map = suggestionsMap(doc);
  const id = newId((c) => map.has(c));
  // every add gets its id now, so applying twice (two clients) cannot add the element twice
  const taken = allIds(doc);
  for (const op of input.ops) if (op.op === "add" && op.id) taken.add(op.id);
  const ops = input.ops.map((op): EditOp => {
    if (op.op !== "add" || op.id) return op;
    const fresh = newId(taken);
    taken.add(fresh);
    return { ...op, id: fresh };
  });
  doc.transact(() => {
    const m = new Y.Map<unknown>();
    map.set(id, m);
    m.set("id", id);
    m.set("author", clone(input.author));
    m.set("screen", input.screen);
    m.set("variant", input.variant);
    m.set("summary", input.summary);
    m.set("ops", clone(ops));
    m.set("before", clone(input.before));
    m.set("base", input.base);
    m.set("status", "pending");
    m.set("commentId", input.commentId);
    m.set("createdAt", Date.now());
    m.set("decidedBy", null);
    m.set("decidedAt", null);
  }, origin);
  return id;
}

/** Plain deep-equal for JSON values; keys with an undefined value count as absent. */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
  const kb = Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** Any `before` element is gone or differs from what it is now. */
export function isSuggestionStale(doc: Y.Doc, s: SuggestionPlain): boolean {
  const variant = getVariant(doc, s.screen, s.variant);
  if (!variant) return true;
  const map = getVariantElements(variant);
  return Object.entries(s.before).some(([id, was]) => {
    const m = map.get(id);
    return !m || !deepEqual(elementToPlain(m), was);
  });
}

/**
 * One transaction. A stale suggestion only gets status "stale"; otherwise its ops are applied and it is "applied".
 * A suggestion that is not pending is left alone: returns "applied" if it was applied, else "stale".
 */
export function applySuggestion(doc: Y.Doc, id: string, by: AuthorRef, origin: string): "applied" | "stale" {
  const m = suggestionsMap(doc).get(id);
  if (!m) throw new Error(`unknown suggestion "${id}"`);
  let outcome: "applied" | "stale" = "stale";
  doc.transact(() => {
    const s = suggestionToPlain(m);
    if (s.status !== "pending") {
      outcome = s.status === "applied" ? "applied" : "stale";
      return;
    }
    // an `add` whose element exists already: this suggestion was applied (by another client)
    const elements = getVariant(doc, s.screen, s.variant);
    const map = elements ? getVariantElements(elements) : undefined;
    const done = !!map && s.ops.some((op) => op.op === "add" && op.id !== undefined && map.has(op.id));
    let ok = done || !isSuggestionStale(doc, s);
    if (ok && !done) {
      const res = applyOps(doc, s.screen, s.variant, s.ops, origin);
      // every op refused: nothing of it can be applied any more
      ok = res.outcomes.length === 0 || res.outcomes.some((o) => !o.error);
    }
    m.set("status", ok ? "applied" : "stale");
    if (ok) {
      // a flag of its own: a concurrent `stale` or dismiss can overwrite `status`, never this (see resolvedSuggestionStatus)
      m.set("applied", true);
      m.set("decidedBy", clone(by));
      m.set("decidedAt", Date.now());
    }
    outcome = ok ? "applied" : "stale";
  }, origin);
  return outcome;
}

export function dismissSuggestion(doc: Y.Doc, id: string, by: AuthorRef, origin: string): void {
  const m = suggestionsMap(doc).get(id);
  if (!m) throw new Error(`unknown suggestion "${id}"`);
  doc.transact(() => {
    if (m.get("status") !== "pending") return;
    m.set("status", "dismissed");
    m.set("dismissed", true);
    m.set("decidedBy", clone(by));
    m.set("decidedAt", Date.now());
  }, origin);
}

/**
 * The status a suggestion really has after concurrent writes to `status` (Yjs keeps one of them). An apply
 * (its ops are in the doc) beats a dismiss or the server's `stale`; a dismiss beats `stale`.
 */
export function resolvedSuggestionStatus(m: Y.Map<unknown>): SuggestionStatus {
  const status = m.get("status") as SuggestionStatus;
  if (m.get("applied") === true) return "applied";
  if (m.get("dismissed") === true && status === "stale") return "dismissed";
  return status;
}

/** Writes the resolved status of every suggestion whose `status` lost a race. Returns the ids it changed. */
export function reconcileSuggestions(doc: Y.Doc, origin: string): string[] {
  const wrong: Array<[Y.Map<unknown>, SuggestionStatus]> = [];
  for (const m of suggestionsMap(doc).values()) {
    const want = resolvedSuggestionStatus(m);
    if (want !== m.get("status")) wrong.push([m, want]);
  }
  if (wrong.length === 0) return [];
  doc.transact(() => {
    for (const [m, want] of wrong) m.set("status", want);
  }, origin);
  return wrong.map(([m]) => m.get("id") as string);
}

/** Resolved comments that got a human reply they have not seen: the server reopens them (a race with a resolve). */
export function reopenCommentIds(doc: Y.Doc, ids: Iterable<string>, origin: string): void {
  // a comment whose screen or part is gone stays resolved (a reply racing a delete)
  const todo = [...ids]
    .map((id) => commentsMap(doc).get(id))
    .filter((m): m is YComment => !!m && m.get("status") === "resolved" && commentHomeExists(doc, String(m.get("screen"))));
  if (todo.length === 0) return;
  doc.transact(() => {
    for (const m of todo) {
      m.set("status", "open");
      m.set("updatedAt", Date.now());
    }
  }, origin);
}
