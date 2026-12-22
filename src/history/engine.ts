import * as Y from "yjs";
import { canvasSize } from "../catalog/docking.js";
import {
  PART_VARIANT,
  elementToPlain,
  getVariant,
  getVariantCanvas,
  getVariantElements,
  listElements,
  partContainerId,
  plainToElement,
} from "../model/doc.js";
import { diffToOps, type EditOp } from "../model/ops.js";
import type { Canvas, Element } from "../model/types.js";
import type { DocHost, HostedDoc } from "../server/host.js";
import { NotUndoable, type CheckpointKind, type OriginKind, type TimelineRow } from "../store/db.js";
import { generateFor } from "../wf/generate.js";
import { entryDiff, entryDiffLive, type EntryDiff } from "./diff.js";
import {
  CANVAS_ID,
  CANVAS_KEYS,
  applyWrites,
  differingKeys,
  planUndo,
  sameValue,
  splitContainer,
  stateOfDoc,
  syncElement,
  type ChangedKeys,
  type CurrentState,
  type Plan,
} from "./plan.js";

/** Entries Undo can revert (plan M5 section 2): not bulk, not `system`, not `undo`. */
export const UNDOABLE_KINDS: ReadonlySet<OriginKind> = new Set<OriginKind>([
  "edit",
  "llm_edit",
  "llm_wf_write",
  "suggestion_apply",
  "restore",
  "file_import",
]);

/** An error with the HTTP status the API answers with. */
export class HistoryError extends Error {
  constructor(
    message: string,
    readonly status: number = 400,
  ) {
    super(message);
    this.name = "HistoryError";
  }
}

function needDoc(host: DocHost, name: string): HostedDoc {
  const doc = host.get(name);
  if (!doc) throw new HistoryError(`unknown doc "${name}"`, 404);
  if (!doc.store || !doc.docId) throw new HistoryError("this doc is not stored", 409);
  return doc;
}

interface HistState {
  /** author id -> undo entries a Redo can bring back (oldest first; memory only, OQ-77) */
  redo: Map<string, number[]>;
  /** entries an undo reverted (or an LLM undo proposed to revert): the LLM `undo` passes them over */
  undone: Set<number>;
  /** undo entry -> the entry it reverted */
  undoOf: Map<number, number>;
}

const states = new WeakMap<HostedDoc, HistState>();

function stateOf(doc: HostedDoc): HistState {
  let s = states.get(doc);
  if (!s) {
    states.set(doc, (s = { redo: new Map(), undone: new Set(), undoOf: new Map() }));
    seedUndone(doc, s);
  }
  return s;
}

/**
 * "Already undone" after a restart. The rows of every undo / redo carry `undo-of:<entry>` in `doc_updates.session_id`
 * (see `UNDO_OF_PREFIX`; no schema change). Walking those marks oldest first: an undo adds its target to the set, a redo
 * (whose target is itself an undo entry) removes what that undo had added. Entries a restore or later edit changed
 * stay "undone" too; the planner decides what is left to revert.
 */
function seedUndone(doc: HostedDoc, st: HistState): void {
  const store = doc.store;
  const docId = doc.docId;
  if (!store || !docId || store.isClosed) return;
  try {
    // no flush: an undo of this process always runs after the state exists (`candidates`), so it is in the set already
    const seen = new Set<number>();
    for (const m of store.undoMarks(docId)) {
      const own = store.entryAt(docId, m.seq, m.authorId);
      if (!own || seen.has(own.entry)) continue;
      seen.add(own.entry);
      const reverted = st.undoOf.get(m.target);
      if (reverted !== undefined) st.undone.delete(reverted);
      else st.undone.add(m.target);
      st.undoOf.set(own.entry, m.target);
    }
  } catch {
    // without the marks the planner (authorship per key) still protects other people's edits
  }
}

/** Runs `fn` (an undo / redo call) so its rows record which entry it reverts (`rec.undoOfNext`). */
export function withUndoOf<T>(doc: HostedDoc, entry: number, fn: () => T): T {
  doc.rec.undoOfNext = entry;
  try {
    return fn();
  } finally {
    doc.rec.undoOfNext = null;
  }
}

/** An undo of this process reverted (or proposed to revert) the entry. */
export function isUndone(doc: HostedDoc, entry: number): boolean {
  return stateOf(doc).undone.has(entry);
}

export function markUndone(doc: HostedDoc, entry: number): void {
  stateOf(doc).undone.add(entry);
}

/** An element or canvas changed by another entry: the keys, `"all"` when it was added or deleted, undefined when nothing changed. */
function changedKeysOf(diff: EntryDiff, container: string, id: string): ChangedKeys | undefined {
  if (id === CANVAS_ID) {
    const c = diff.canvas.get(container);
    if (!c) return undefined;
    const keys = CANVAS_KEYS.filter((k) => !sameValue(c.before[k], c.after[k]));
    return keys.length > 0 ? new Set<string>(keys) : undefined;
  }
  const d = diff.elements.get(`${container}/${id}`);
  if (!d) return undefined;
  if (d.before === null || d.after === null) return d.before === null && d.after === null ? undefined : "all";
  const keys = differingKeys(d.before, d.after);
  return keys.length > 0 ? new Set<string>(keys) : undefined;
}

/** Entries to look at per element for `othersChanged` (the newest first; older ones cannot overlap an entry in undo reach). */
const OTHERS_SCAN = 1000;

/**
 * Authorship (OQ-69): the keys of an element (or canvas) that another author changed after `ref` began, from the diffs of
 * the entries that touch it (`timeline_elements`, plus the live entries not written yet). An entry whose diff cannot be
 * had counts as having changed everything (`"all"`). `rebuild: false` (read-only views) uses live diffs only.
 */
function othersChangedOf(doc: HostedDoc, rebuild: boolean): NonNullable<CurrentState["othersChanged"]> {
  const store = doc.store;
  const docId = doc.docId;
  return (container, id, ref) => {
    const nums = new Set<number>();
    for (const e of doc.rec.liveEntries()) {
      if (id === CANVAS_ID ? e.canvas.has(container) || e.cpend.has(container) : e.diff.has(`${container}/${id}`) || e.pend.has(`${container}/${id}`)) nums.add(e.entry);
    }
    if (store && docId && !store.isClosed) {
      const { screen, variant } = splitContainer(container);
      for (const n of store.elementHistory(docId, screen, variant, id).slice(0, OTHERS_SCAN)) nums.add(n);
    }
    const out = new Set<string>();
    for (const n of nums) {
      if (n === ref.entry) continue;
      const live = doc.rec.getEntry(n);
      const row = live ?? (store && docId && !store.isClosed ? store.getEntry(docId, n) : undefined);
      // the same author (their own later edits, undos and redos) never counts; an entry over before ours began cannot have changed it after
      if (!row || row.authorId === ref.authorId || row.toSeq <= ref.fromSeq) continue;
      let diff: EntryDiff | undefined = live ? entryDiffLive(doc, n) : undefined;
      if (!diff && rebuild) {
        try {
          diff = entryDiff(doc, n);
        } catch {
          diff = undefined;
        }
      }
      if (!diff) return "all";
      const keys = changedKeysOf(diff, container, id);
      if (keys === "all") return "all";
      if (keys) for (const k of keys) out.add(k);
    }
    return out;
  };
}

/** The doc now, with the host's human edit index for `humanAfter`. */
export function currentState(doc: HostedDoc, opts: { rebuild?: boolean } = {}): CurrentState {
  const state = stateOfDoc(doc.ydoc, (container, id, seq) => {
    const { screen, variant } = splitContainer(container);
    const seen = id === CANVAS_ID ? doc.lastHumanCanvasSeq(container) : doc.lastHumanEdit(screen, variant, id)?.seq;
    if ((seen ?? -1) > seq) return true;
    // the index forgets human deletes after a restart (OQ-82): the timeline still knows who touched the element
    const store = doc.store;
    if (!store || !doc.docId || store.isClosed) return false;
    for (const n of store.elementHistory(doc.docId, screen, variant, id)) {
      const row = store.getEntry(doc.docId, n);
      if (!row || row.toSeq <= seq) return false;
      if (!row.authorId.startsWith("llm:")) return true;
    }
    return false;
  });
  state.othersChanged = othersChangedOf(doc, opts.rebuild !== false);
  return state;
}

export interface Candidate {
  row: TimelineRow;
  diff: EntryDiff;
  plan: Plan;
}

/** Newest-first undoable entries within undo reach that match `pred`, each with its plan against the doc as it is now. */
export function* candidates(doc: HostedDoc, pred: (row: TimelineRow) => boolean, max = 400): Generator<Candidate> {
  const store = doc.store!;
  const docId = doc.docId!;
  // the rows of an undo must include the newest buffered ones (read-only views use `undoState`, which never flushes)
  doc.rec.flush();
  const compacted = store.getDocById(docId)?.compactedThrough ?? 0;
  const cur = currentState(doc);
  const st = stateOf(doc);
  for (const row of store.listTimeline(docId, { limit: max })) {
    // older entries are older still: the state before them is gone
    if (row.fromSeq <= compacted) break;
    if (!UNDOABLE_KINDS.has(row.originKind) || !pred(row)) continue;
    // an undo of it exists (also one from before a restart): reverting it again would take back what others typed since
    if (st.undone.has(row.entry)) continue;
    const diff = entryDiff(doc, row.entry);
    if (!diff) continue;
    yield { row, diff, plan: planUndo(cur, diff) };
  }
}

// ---- default summaries ----

function elementName(el: Element): string {
  return el.props.label ? `“${el.props.label}”` : el.type;
}

/** A readable line for an entry without a summary, from what it changed. */
export function describeDiff(diff: Pick<EntryDiff, "elements" | "canvas">): string {
  const all = [...diff.elements.values()].filter((d) => d.before !== null || d.after !== null);
  if (all.length === 0) return "Changed the canvas";
  if (all.length > 1) {
    const adds = all.filter((d) => d.before === null).length;
    const dels = all.filter((d) => d.after === null).length;
    if (adds === all.length) return `Added ${all.length} elements`;
    if (dels === all.length) return `Deleted ${all.length} elements`;
    return `Edited ${all.length} elements`;
  }
  const d = all[0]!;
  if (d.before === null) return `Added ${elementName(d.after!)}`;
  if (d.after === null) return `Deleted ${elementName(d.before)}`;
  const moved = d.before.x !== d.after.x || d.before.y !== d.after.y;
  const sized = d.before.w !== d.after.w || d.before.h !== d.after.h;
  const text = !sameValue(d.before.props.label, d.after.props.label);
  if (text && !moved && !sized) return `Edited ${elementName(d.after)}`;
  if (moved && !sized && !text) return `Moved ${elementName(d.after)}`;
  if (sized && !moved && !text) return `Resized ${elementName(d.after)}`;
  return `Changed ${elementName(d.after)}`;
}

const KIND_TEXT: Record<OriginKind, string> = {
  edit: "Edited elements",
  llm_edit: "Edited elements",
  llm_wf_write: "Rewrote a screen",
  suggestion_apply: "Applied a suggestion",
  restore: "Restored an earlier state",
  undo: "Undo",
  file_import: "Imported file changes",
  variant_copy: "Copied a variant",
  structure_delete: "Deleted a screen, variant or part",
  system: "Changed comments or structure",
};

function rowSummary(doc: HostedDoc, row: TimelineRow, count: number | undefined): string {
  if (row.summary) return row.summary;
  const diff = entryDiffLive(doc, row.entry);
  if (diff && (row.originKind === "edit" || row.originKind === "llm_edit")) return describeDiff(diff);
  if ((row.originKind === "edit" || row.originKind === "llm_edit") && count !== undefined) {
    return count === 0 ? "Changed the canvas" : count === 1 ? "Edited 1 element" : `Edited ${count} elements`;
  }
  return KIND_TEXT[row.originKind];
}

// ---- timeline ----

export interface AuthorOut {
  id: string;
  name: string;
  kind: "human" | "llm";
}

export interface EntryOut {
  entry: number;
  author: AuthorOut;
  at: number;
  screen: string | null;
  variant: string | null;
  summary: string;
  kind: OriginKind;
  /** the state before the entry can still be rebuilt: it can be previewed, restored to and undone (if its kind allows) */
  undoable: boolean;
}

export interface CheckpointOut {
  id: string;
  name: string;
  kind: CheckpointKind;
  at_seq: number;
  created_at: number;
}

export interface ListOptions {
  limit?: number;
  /** only entries after this entry number */
  since?: number;
  /** screen id */
  screen?: string;
  /** author id, display name (any case) or `llm` / `human` */
  author?: string;
  /** also list variant copies and structure deletes (the UI does not) */
  structure?: boolean;
  /** default true: write the buffered rows first; false for read-only views */
  flush?: boolean;
}

function authorOut(doc: HostedDoc, id: string, cache: Map<string, AuthorOut>): AuthorOut {
  let a = cache.get(id);
  if (!a) {
    const u = doc.store!.getUser(id);
    a = { id, name: u?.displayName ?? (id.startsWith("llm:") ? "Claude" : "Someone"), kind: u?.kind ?? (id.startsWith("llm:") ? "llm" : "human") };
    cache.set(id, a);
  }
  return a;
}

function authorMatches(a: AuthorOut, want: string): boolean {
  const w = want.toLowerCase();
  return a.id === want || a.name.toLowerCase() === w || a.kind === w || (w === "claude" && a.kind === "llm");
}

/** Timeline entries, newest first. Entries without element rows (comments, structure) are left out. */
export function listEntries(doc: HostedDoc, opts: ListOptions = {}): EntryOut[] {
  const store = doc.store!;
  const docId = doc.docId!;
  // the history GET passes `flush: false`: a read does not defeat the recorder's coalescing (buffered rows show up within 500 ms)
  if (opts.flush !== false) doc.rec.flush();
  const limit = opts.limit ?? 50;
  const rows = store.listTimeline(docId, { limit: 2000 });
  const counts = store.entryElementCounts(docId, rows.at(-1)?.entry ?? 0);
  const compacted = store.getDocById(docId)?.compactedThrough ?? 0;
  const users = new Map<string, AuthorOut>();
  const out: EntryOut[] = [];
  for (const row of rows) {
    if (out.length >= limit) break;
    if (opts.since !== undefined && row.entry <= opts.since) break;
    const structure = row.originKind === "variant_copy" || row.originKind === "structure_delete";
    const visible =
      counts.has(row.entry) || UNDOABLE_KINDS.has(row.originKind) || row.originKind === "undo" || (structure && opts.structure === true);
    if (!visible) continue;
    if (opts.screen !== undefined && row.screenId !== opts.screen) continue;
    const author = authorOut(doc, row.authorId, users);
    if (opts.author !== undefined && !authorMatches(author, opts.author)) continue;
    out.push({
      entry: row.entry,
      author,
      at: row.at,
      screen: row.screenId,
      variant: row.variantId,
      summary: rowSummary(doc, row, counts.get(row.entry)),
      kind: row.originKind,
      undoable: row.fromSeq > compacted && !structure && row.originKind !== "system",
    });
  }
  return out;
}

const CHECKPOINT_NAMES: Record<CheckpointKind, string> = {
  manual: "Checkpoint",
  auto: "Automatic checkpoint",
  pre_llm_edit: "Before Claude’s change",
};

export function listCheckpoints(doc: HostedDoc): CheckpointOut[] {
  return doc.store!.listCheckpoints(doc.docId!).map((c) => ({
    id: c.id,
    name: c.name ?? CHECKPOINT_NAMES[c.kind],
    kind: c.kind,
    at_seq: c.atSeq,
    created_at: c.createdAt,
  }));
}

// ---- checkpoints ----

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** `Checkpoint HH:MM` (server local time) */
export function defaultCheckpointName(at: Date = new Date()): string {
  return `Checkpoint ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

export function checkpoint(host: DocHost, docName: string, a: { name?: string | null; author: string; kind?: CheckpointKind }): { id: string; name: string; at_seq: number } {
  const doc = needDoc(host, docName);
  const kind = a.kind ?? "manual";
  const name = a.name && a.name.trim() !== "" ? a.name.trim() : kind === "manual" ? defaultCheckpointName() : null;
  const id = doc.addCheckpoint(name, a.author, kind);
  if (!id) throw new HistoryError("this doc is not stored", 409);
  return { id, name: name ?? CHECKPOINT_NAMES[kind], at_seq: doc.seq };
}

function newestAtSeq(doc: HostedDoc): { atSeq: number; createdAt: number } | undefined {
  const all = doc.store!.listCheckpoints(doc.docId!);
  if (all.length === 0) return undefined;
  return { atSeq: Math.max(...all.map((c) => c.atSeq)), createdAt: Math.max(...all.map((c) => c.createdAt)) };
}

/** D24: a `pre_llm_edit` checkpoint before an LLM edit, when anything changed since the newest checkpoint (OQ-83). Returns its id. */
export function ensurePreLlmCheckpoint(doc: HostedDoc, author: string): string | undefined {
  if (!doc.store || !doc.docId || doc.store.isClosed) return undefined;
  // a call inside a call: the outer one already did
  if (doc.rec.activeCall) return undefined;
  const newest = newestAtSeq(doc);
  if (newest && doc.seq <= newest.atSeq) return undefined;
  return doc.addCheckpoint(null, author, "pre_llm_edit");
}

/** Auto checkpoints are made at most this often (D24). */
export const AUTO_CHECKPOINT_MS = 10 * 60_000;

/** D24: an `auto` checkpoint when the doc changed since the newest checkpoint and that one is 10 minutes old. Returns its id. */
export function autoCheckpoint(doc: HostedDoc, now: number = Date.now()): string | undefined {
  if (!doc.store || !doc.docId || doc.store.isClosed) return undefined;
  const newest = newestAtSeq(doc);
  if (newest && (doc.seq <= newest.atSeq || now - newest.createdAt < AUTO_CHECKPOINT_MS)) return undefined;
  return doc.addCheckpoint(null, "human:local", "auto");
}

/** Starts the 10 minute timer of a doc; returns the stop function. */
export function startAutoCheckpoints(doc: HostedDoc, everyMs: number = AUTO_CHECKPOINT_MS): () => void {
  const timer = setInterval(() => {
    try {
      autoCheckpoint(doc);
    } catch {
      // history keeps working without this checkpoint
    }
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

// ---- undo / redo ----

export interface UndoResult {
  ok: boolean;
  /** the new `undo` entry */
  entry?: number;
  /** the entry that was undone */
  undone?: number;
  summary?: string;
  /** elements (or canvas keys) that were not reverted because someone changed them later */
  skipped: number;
}

/** The text of an `Undo: …` summary without its prefix. */
function plainSummary(s: string): string {
  return s.replace(/^(Undo|Redo): /, "");
}

function applyPlan(doc: HostedDoc, plan: Plan, author: string, summary: string, reverts: number): number | undefined {
  const before = doc.rec.lastEntryNumber;
  withUndoOf(doc, reverts, () => doc.withCall(author, "undo", summary, () => applyWrites(doc.ydoc, plan.writes, author)));
  const after = doc.rec.lastEntryNumber;
  return after > before ? after : undefined;
}

/** The redo stack of an author after dropping what the author's next non-undo edit made stale. */
function redoStack(doc: HostedDoc, author: string, flush = true): number[] {
  const st = stateOf(doc);
  const stack = st.redo.get(author) ?? [];
  if (stack.length === 0) return stack;
  if (flush) doc.rec.flush();
  const oldest = stack[0]!;
  let latest = 0;
  for (const r of doc.store!.listTimeline(doc.docId!, { limit: 300 })) {
    if (r.entry <= oldest) break;
    if (r.authorId === author && r.originKind !== "undo" && r.originKind !== "system") {
      latest = r.entry;
      break;
    }
  }
  if (latest === 0) return stack;
  const kept = stack.filter((n) => n > latest);
  st.redo.set(author, kept);
  return kept;
}

/**
 * Undo (spec 7, D26): `self` reverts the author's newest undoable entry, `llm` the newest entry of any `llm:` author
 * ("Undo Claude"). The writes go straight to the Y maps in one transaction, origin = the clicking `author`, kind `undo`.
 * An entry nothing of which can be reverted (already undone, or everything changed since) is passed over.
 */
export function undo(host: DocHost, docName: string, a: { author: string; target: "self" | "llm" }): UndoResult {
  const doc = needDoc(host, docName);
  // the author's last burst is final now (other authors' open entries stay open)
  if (a.target === "self") doc.rec.closeEntry(a.author);
  else doc.rec.closeEntry();
  const pred = a.target === "self" ? (r: TimelineRow) => r.authorId === a.author : (r: TimelineRow) => r.authorId.startsWith("llm:");
  let skipped = 0;
  for (const c of candidates(doc, pred)) {
    skipped += c.plan.skipped.length;
    if (c.plan.writes.length === 0) continue;
    const label = plainSummary(c.diff.summary ?? rowSummary(doc, c.row, c.diff.elements.size));
    const summary = `Undo: ${label}`;
    const entry = applyPlan(doc, c.plan, a.author, summary, c.row.entry);
    const st = stateOf(doc);
    st.undone.add(c.row.entry);
    if (entry !== undefined) {
      const stack = st.redo.get(a.author) ?? [];
      stack.push(entry);
      st.redo.set(a.author, stack);
      st.undoOf.set(entry, c.row.entry);
    }
    return { ok: true, ...(entry !== undefined ? { entry } : {}), undone: c.row.entry, summary, skipped };
  }
  return { ok: false, skipped };
}

/** Redo: undoes the newest undo entry on the author's redo stack with the same planner. */
export function redo(host: DocHost, docName: string, a: { author: string }): UndoResult {
  const doc = needDoc(host, docName);
  doc.rec.closeEntry(a.author);
  const stack = redoStack(doc, a.author);
  let skipped = 0;
  while (stack.length > 0) {
    const n = stack[stack.length - 1]!;
    const diff = entryDiff(doc, n);
    const plan = diff ? planUndo(currentState(doc), diff) : undefined;
    skipped += plan?.skipped.length ?? 0;
    if (!diff || !plan || plan.writes.length === 0) {
      stack.pop();
      continue;
    }
    const summary = `Redo: ${plainSummary(diff.summary ?? "")}`.trimEnd();
    const entry = applyPlan(doc, plan, a.author, summary, n);
    stack.pop();
    const st = stateOf(doc);
    const was = st.undoOf.get(n);
    if (was !== undefined) st.undone.delete(was);
    if (entry !== undefined) st.undoOf.set(entry, n);
    return { ok: true, ...(entry !== undefined ? { entry } : {}), undone: n, summary, skipped: plan.skipped.length };
  }
  return { ok: false, skipped };
}

export interface UndoState {
  canUndo: boolean;
  canRedo: boolean;
  llmCount: number;
  canUndoLlm: boolean;
}

/** What the Undo / Undo Claude / Redo buttons can do now (for one human; without `user` only the Claude numbers). */
export function undoState(doc: HostedDoc, user?: string): UndoState {
  const author = user === undefined ? undefined : `human:${user}`;
  const store = doc.store!;
  const docId = doc.docId!;
  // No flush and no rebuild (a GET runs often): the answer comes from the stored metadata (kind, author, undo reach),
  // the in-memory "undone" set and, for entries this process still holds, their diff against the doc as it is now.
  // Only an actual undo rebuilds an entry from storage.
  const compacted = store.getDocById(docId)?.compactedThrough ?? 0;
  const rows = store.listTimeline(docId, { limit: 400 });
  const st = stateOf(doc);
  let cur: CurrentState | undefined;
  // note: `stateOf` seeds from storage (one flush) the first time only
  const open =(row: TimelineRow): boolean => {
    if (row.fromSeq <= compacted || !UNDOABLE_KINDS.has(row.originKind) || st.undone.has(row.entry)) return false;
    const live = entryDiffLive(doc, row.entry);
    if (!live) return true;
    return planUndo((cur ??= currentState(doc, { rebuild: false })), live).writes.length > 0;
  };
  let canUndo = false;
  if (author !== undefined) canUndo = rows.some((r) => r.authorId === author && open(r));
  let canRedo = false;
  if (author !== undefined) {
    const stack = redoStack(doc, author, false);
    for (let i = stack.length - 1; i >= 0 && !canRedo; i--) {
      const diff = entryDiffLive(doc, stack[i]!);
      if (diff && planUndo((cur ??= currentState(doc, { rebuild: false })), diff).writes.length > 0) canRedo = true;
    }
  }
  let llmCount = 0;
  let scanned = 0;
  for (const r of rows) {
    if (!r.authorId.startsWith("llm:")) continue;
    if (++scanned > LLM_SCAN) break;
    if (open(r)) llmCount++;
    if (llmCount >= 99) break;
  }
  return { canUndo, canRedo, llmCount, canUndoLlm: llmCount > 0 };
}

/** `undoState` looks at the newest this many LLM entries */
export const LLM_SCAN = 50;

/** The LLM's own newest entry that still has something to undo (D11), with its plan. */
export function newestOwnUndo(doc: HostedDoc, author: string): Candidate | undefined {
  for (const c of candidates(doc, (r) => r.authorId === author && r.originKind !== "restore" && r.originKind !== "undo")) {
    if (isUndone(doc, c.row.entry)) continue;
    if (c.plan.writes.length > 0) return c;
    // a person changed the elements since: the full inverse can still be proposed
    if (c.plan.conflictsWithHuman && inverseOps(doc, c.diff).length > 0) return c;
  }
  return undefined;
}

/**
 * The full inverse of an entry as ops per container, `diffToOps(current, target)` over the elements the entry touched:
 * what an LLM suggestion proposes when a human changed those elements since (D11). `before` holds the current state
 * of the elements the ops name, for the suggestion's stale check.
 */
export function inverseOps(doc: HostedDoc, diff: Pick<EntryDiff, "elements">): ContainerOps[] {
  const byContainer = new Map<string, Array<{ id: string; before: Element | null }>>();
  for (const [key, d] of diff.elements) {
    const i = key.lastIndexOf("/");
    const container = key.slice(0, i);
    const list = byContainer.get(container) ?? [];
    list.push({ id: key.slice(i + 1), before: d.before });
    byContainer.set(container, list);
  }
  const out: ContainerOps[] = [];
  for (const [container, items] of [...byContainer].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const { screen, variant } = splitContainer(container);
    const v = getVariant(doc.ydoc, screen, variant);
    if (!v) continue;
    const map = getVariantElements(v);
    const cur: Element[] = [];
    const target: Element[] = [];
    for (const { id, before } of items) {
      const m = map.get(id);
      if (m) cur.push(elementToPlain(m));
      if (before) target.push(before);
    }
    const ops = diffToOps(cur, target);
    if (ops.length > 0) out.push({ screen, variant, ops, current: new Map(cur.map((e) => [e.id, e])) });
  }
  return out;
}

/** Ops that change one container, and the elements it has now (for a suggestion's `before`). */
export interface ContainerOps {
  screen: string;
  variant: string;
  ops: EditOp[];
  current: Map<string, Element>;
}

// ---- restore and preview ----

export type RestoreSource = { entry: number } | { checkpoint: string };

/** The doc at a point: a checkpoint's state, or the state after an entry (storage). Destroy it when done. */
export function loadPoint(doc: HostedDoc, source: RestoreSource): { ydoc: Y.Doc; label: string } {
  const store = doc.store!;
  const docId = doc.docId!;
  if ("checkpoint" in source) {
    const list = store.listCheckpoints(docId);
    const meta = list.find((c) => c.id === source.checkpoint) ?? list.find((c) => c.name === source.checkpoint);
    const cp = meta ? store.getCheckpoint(docId, meta.id) : undefined;
    if (!cp) throw new HistoryError(`unknown checkpoint "${source.checkpoint}"`, 404);
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, cp.state);
    return { ydoc, label: cp.name ?? CHECKPOINT_NAMES[cp.kind] };
  }
  doc.rec.flush();
  const row = store.getEntry(docId, source.entry);
  if (!row) throw new HistoryError(`unknown entry ${source.entry}`, 404);
  try {
    if (row.fromSeq <= (store.getDocById(docId)?.compactedThrough ?? 0)) throw new NotUndoable();
    return { ydoc: doc.rebuildAt(row.toSeq), label: rowSummary(doc, row, undefined) };
  } catch (e) {
    if (e instanceof NotUndoable) throw new HistoryError("that entry is too old (older than the stored history)", 410);
    throw e;
  }
}

/** Every container of a doc: the variants of its screens and its parts. */
export function allContainers(ydoc: Y.Doc): Array<{ screen: string; variant: string }> {
  const out: Array<{ screen: string; variant: string }> = [];
  for (const [sid, s] of ydoc.getMap<Y.Map<unknown>>("screens")) {
    const variants = s.get("variants");
    if (variants instanceof Y.Map) for (const vid of variants.keys()) out.push({ screen: sid, variant: vid });
  }
  for (const pid of ydoc.getMap<Y.Map<unknown>>("parts").keys()) out.push({ screen: partContainerId(pid), variant: PART_VARIANT });
  return out;
}

function sig(el: Element): string {
  const props = Object.fromEntries(Object.entries(el.props).sort(([a], [b]) => (a < b ? -1 : 1)));
  return JSON.stringify([el.type, el.x, el.y, el.w ?? null, el.h ?? null, el.layer, el.order, props]);
}

export interface ContainerDiff {
  screen: string;
  variant: string;
  added: Element[];
  deleted: string[];
  updated: Element[];
  canvas: Array<{ key: (typeof CANVAS_KEYS)[number]; value: unknown }>;
}

function canvasOf(v: Y.Map<unknown>): Canvas {
  return getVariantCanvas(v);
}

/** What it takes to turn `cur` into `target` in one container; undefined when the container is missing in either. */
export function diffContainer(cur: Y.Doc, target: Y.Doc, screen: string, variant: string): ContainerDiff | undefined {
  const a = getVariant(cur, screen, variant);
  const b = getVariant(target, screen, variant);
  if (!a || !b) return undefined;
  const mine = new Map(listElements(getVariantElements(a)).map((e) => [e.id, e]));
  const theirs = new Map(listElements(getVariantElements(b)).map((e) => [e.id, e]));
  const d: ContainerDiff = { screen, variant, added: [], deleted: [], updated: [], canvas: [] };
  for (const [id, e] of theirs) {
    const m = mine.get(id);
    if (!m) d.added.push(e);
    else if (sig(m) !== sig(e)) d.updated.push(e);
  }
  for (const id of mine.keys()) if (!theirs.has(id)) d.deleted.push(id);
  const ca = canvasOf(a);
  const cb = canvasOf(b);
  for (const k of CANVAS_KEYS) if (!sameValue(ca[k], cb[k])) d.canvas.push({ key: k, value: cb[k] });
  return d;
}

export function diffSize(d: ContainerDiff): number {
  return d.added.length + d.deleted.length + d.updated.length + (d.canvas.length > 0 ? 1 : 0);
}

/** Suggestion ops of a container diff (elements only; a suggestion cannot change the canvas). */
export function restoreOps(cur: Y.Doc, target: Y.Doc, screen: string, variant: string): ContainerOps | undefined {
  const a = getVariant(cur, screen, variant);
  const b = getVariant(target, screen, variant);
  if (!a || !b) return undefined;
  const current = listElements(getVariantElements(a));
  const ops = diffToOps(current, listElements(getVariantElements(b)));
  if (ops.length === 0) return undefined;
  return { screen, variant, ops, current: new Map(current.map((e) => [e.id, e])) };
}

export interface RestoreResult {
  /** elements added, deleted or changed, plus one per container whose canvas changed */
  changed: number;
  containers: Array<{ screen: string; variant: string; changed: number }>;
}

/**
 * Restore (D25, human): the elements and canvas of the target containers go back to the state of a checkpoint or an
 * entry, written as the difference by id in one transaction (origin = the human, kind `restore`). Containers that
 * do not exist now or did not exist then are left alone (deleted screens and variants are not recreated).
 */
export function restore(
  host: DocHost,
  docName: string,
  a: { author: string; source: RestoreSource; containers?: Array<{ screen: string; variant: string }>; summary?: string },
): RestoreResult {
  const doc = needDoc(host, docName);
  doc.rec.closeEntry(a.author);
  const point = loadPoint(doc, a.source);
  try {
    const targets = a.containers ?? allContainers(doc.ydoc);
    const diffs: ContainerDiff[] = [];
    for (const t of targets) {
      const d = diffContainer(doc.ydoc, point.ydoc, t.screen, t.variant);
      if (!d) {
        if (a.containers) throw new HistoryError(`${t.screen}/${t.variant} does not exist now or did not exist at that point`, 409);
        continue;
      }
      if (diffSize(d) > 0) diffs.push(d);
    }
    const result: RestoreResult = { changed: 0, containers: [] };
    if (diffs.length === 0) return result;
    doc.withCall(a.author, "restore", a.summary ?? `Restore: ${point.label}`, () => {
      doc.ydoc.transact(() => {
        for (const d of diffs) {
          const v = getVariant(doc.ydoc, d.screen, d.variant)!;
          const map = getVariantElements(v);
          let changed = 0;
          for (const id of d.deleted) {
            if (!map.has(id)) continue;
            map.delete(id);
            changed++;
          }
          for (const el of d.added) {
            // ids repeat across variants (spec §3.1): only this container matters
            if (map.has(el.id)) continue;
            map.set(el.id, plainToElement(el));
            changed++;
          }
          for (const el of d.updated) {
            const m = map.get(el.id);
            if (!m) continue;
            syncElement(m, el);
            changed++;
          }
          if (d.canvas.length > 0) {
            const canvas = v.get("canvas");
            if (canvas instanceof Y.Map) {
              for (const { key, value } of d.canvas) {
                if (value === undefined) canvas.delete(key);
                else canvas.set(key, value);
              }
              changed++;
            }
          }
          result.containers.push({ screen: d.screen, variant: d.variant, changed });
          result.changed += changed;
        }
      }, a.author);
    });
    return result;
  } finally {
    point.ydoc.destroy();
  }
}

export interface PreviewOut {
  wf: string;
  style: string | null;
  canvas: (Canvas & { w: number; h: number }) | null;
  exists: boolean;
}

/** The flattened `.wf` of one container at a point in the timeline (read-only preview). */
export function preview(host: DocHost, docName: string, a: { source: RestoreSource; screen: string; variant: string }): PreviewOut {
  const doc = needDoc(host, docName);
  const point = loadPoint(doc, a.source);
  try {
    const v = getVariant(point.ydoc, a.screen, a.variant);
    if (!v) return { wf: "", style: null, canvas: null, exists: false };
    const canvas = getVariantCanvas(v);
    return {
      wf: generateFor(point.ydoc, a.screen, a.variant).text,
      style: canvas.style ?? null,
      canvas: { ...canvas, ...canvasSize(canvas) },
      exists: true,
    };
  } finally {
    point.ydoc.destroy();
  }
}

// ---- the history API payload ----

export interface HistoryOut {
  entries: EntryOut[];
  checkpoints: CheckpointOut[];
  undo: UndoState;
  mirrorChanged: Array<{ screen: string; variant: string; part?: string; path: string }>;
  warning?: string;
}

/** `GET /api/docs/:doc/history` */
export function history(host: DocHost, docName: string, a: { user?: string; limit?: number } = {}): HistoryOut {
  const doc = needDoc(host, docName);
  const warning = doc.warning;
  return {
    entries: listEntries(doc, { limit: a.limit ?? 200, flush: false }),
    checkpoints: listCheckpoints(doc),
    undo: undoState(doc, a.user),
    mirrorChanged: doc.mirrorChanged().map((c) => ({ screen: c.screen, variant: c.variant, ...(c.part !== undefined ? { part: c.part } : {}), path: c.path })),
    ...(warning ? { warning } : {}),
  };
}
