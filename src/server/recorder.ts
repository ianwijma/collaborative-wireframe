import * as Y from "yjs";
import { CANVAS_ID, CanvasAcc, ElementAcc } from "../history/plan.js";
import type { Canvas, Element } from "../model/types.js";
import { UNDO_OF_PREFIX, type OriginKind, type Store, type WriteOp } from "../store/db.js";

/** One author's changes with gaps below this form one entry (D24). */
export const ENTRY_GAP_MS = 2000;
/** Updates of one author are written as one row after this much idle time (spec 12). */
export const FLUSH_IDLE_MS = 500;
/** Entries (with their diffs) kept in memory */
export const MAX_LIVE_ENTRIES = 200;

/** What one entry did to one element: `key` = `<screen>/<variant>/<id>` (parts: `@part:<id>/@part/<id>`). */
export interface ElementDiff {
  before: Element | null;
  after: Element | null;
}

export interface CanvasDiff {
  before: Canvas;
  after: Canvas;
}

/** A timeline entry as the host tracks it (memory); the rows in `timeline` are the persisted copy. */
export interface LiveEntry {
  entry: number;
  /** `human:<id>` or `llm:<client>` (the `users.id` form) */
  authorId: string;
  kind: OriginKind;
  /** time of the first update */
  at: number;
  /** time of the last update */
  lastAt: number;
  fromSeq: number;
  toSeq: number;
  summary: string | null;
  /** set when the entry is one MCP call */
  callId: number | null;
  closed: boolean;
  /** `<screen>/<variant>/<id>` -> before/after of every element the entry touched (also deletes) */
  diff: Map<string, ElementDiff>;
  /** `<screen>/<variant>` -> canvas before/after, only containers whose canvas changed */
  canvas: Map<string, CanvasDiff>;
  /** containers the entry touched: `<screen>/<variant>` */
  containers: Set<string>;
  /** structure hint for entries without element rows (variant copy): the container it concerns */
  hint: { screen: string; variant: string | null } | null;
  /** closed segments of this author (see `ElementAcc`), per element key / container; `diff` and `canvas` are their result plus `pend` */
  acc: Map<string, ElementAcc>;
  cacc: Map<string, CanvasAcc>;
  /** the segment in progress: first-before / last-after since the last update of another author */
  pend: Map<string, ElementDiff>;
  cpend: Map<string, CanvasDiff>;
}

/** An MCP tool call in progress (one timeline entry). */
export interface CallInfo {
  id: number;
  authorId: string;
  /** null: the kind of the first update decides */
  kind: OriginKind | null;
  summary: string | null;
  sessionId: string | null;
  /** an undo / redo call: the entry it reverts. Its rows carry `undo-of:<entry>` as `session_id`, which is how "already undone" survives a restart */
  undoOf: number | null;
}

export interface RecordInput {
  seq: number;
  update: Uint8Array;
  authorId: string;
  kind: OriginKind;
  sessionId: string | null;
  at: number;
  /** elements the update touched (empty for bulk and comment-only updates) */
  touched: Array<{ container: string; id: string; before: Element | null; after: Element | null }>;
  canvases: Array<{ container: string; before: Canvas; after: Canvas }>;
  /** write-behind steps, in order */
  ops: WriteOp[];
  hint?: { screen: string; variant: string | null };
}

export interface RecorderOptions {
  /** without a store entries are tracked in memory only */
  store?: Store;
  docId?: string;
  /** makes sure the `users` row of an author exists before a row is written */
  ensureUser: (authorId: string) => void;
  /** the highest entry number already stored */
  lastEntry: number;
  log?: (line: string) => void;
}

const CANVAS_ELEMENT_ID = CANVAS_ID;
/** a failed write is tried again after this long */
export const RETRY_MS = 2000;

interface Buf {
  entry: LiveEntry;
  authorId: string;
  kind: OriginKind;
  sessionId: string | null;
  at: number;
  updates: Uint8Array[];
  lastSeq: number;
}

interface Queue {
  ops: WriteOp[];
  elements: Map<string, { entry: number; screen: string; variant: string; id: string }>;
}

function splitContainer(c: string): [string, string] {
  const i = c.indexOf("/");
  return [c.slice(0, i), c.slice(i + 1)];
}

/**
 * Entry tracking and write-behind buffer of one doc (spec 12 "Coalescing" + plan M5 Terms).
 *
 * An entry is one author's updates of one kind with gaps under 2 s; that author's MCP call start or end, a change
 * of kind and 2 s idle close it. Every author has an entry of their own, so another author's edits do not split a
 * drag: entries of different authors can interleave in seq. An entry's diff is built from its author's own updates
 * only (`ElementAcc`). Updates go to one buffer per (entry, author, kind) and are written as one `doc_updates` row on
 * 500 ms idle, on a change of author/kind/entry, at the end of a call, on `flush()`.
 */
export class Recorder {
  private readonly entries = new Map<number, LiveEntry>();
  /** author id -> the author's open entry */
  private readonly opens = new Map<string, LiveEntry>();
  private readonly closeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** author of the newest recorded update (the one whose segment is open) */
  private lastAuthor: string | undefined;
  /** set by the history layer right before an undo / redo call: the entry that call reverts */
  undoOfNext: number | null = null;
  private nextEntry: number;
  private buf: Buf | undefined;
  private queue: Queue = { ops: [], elements: new Map() };
  /** buffered rows that are not written yet (a failed write stays here, oldest first) */
  private readonly backlog: Array<{ b: Buf; q: Queue; appended: boolean }> = [];
  private writeError: string | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly calls: CallInfo[] = [];
  private callSeq = 0;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private warned = false;
  private disposed = false;

  constructor(private readonly o: RecorderOptions) {
    this.nextEntry = o.lastEntry;
  }

  // ---- calls ----

  /** An MCP tool call starts: the open entry closes, the call's updates become one entry with `summary`. Returns the call id for `endCall`. */
  beginCall(authorId: string, kind: OriginKind | null, summary: string | null, sessionId: string | null): number {
    this.flush();
    this.closeEntry(authorId);
    const call: CallInfo = { id: ++this.callSeq, authorId, kind, summary, sessionId, undoOf: this.undoOfNext };
    this.undoOfNext = null;
    this.calls.push(call);
    return call.id;
  }

  endCall(id: number): void {
    const i = this.calls.findIndex((c) => c.id === id);
    if (i < 0) return;
    const wasTop = i === this.calls.length - 1;
    const [call] = this.calls.splice(i, 1);
    if (wasTop) {
      this.flush();
      this.closeEntry(call!.authorId);
    }
  }

  /** The call in progress (the newest), if any */
  get activeCall(): CallInfo | undefined {
    return this.calls[this.calls.length - 1];
  }

  // ---- entries ----

  /** The open entry of an author, if any */
  currentOf(authorId: string): LiveEntry | undefined {
    return this.opens.get(authorId);
  }

  /** An entry of this process by number (the newest 200 are kept). */
  getEntry(entry: number): LiveEntry | undefined {
    return this.entries.get(entry);
  }

  /** Entries held in memory, newest first. */
  liveEntries(): LiveEntry[] {
    return [...this.entries.values()].reverse();
  }

  get lastEntryNumber(): number {
    return this.nextEntry;
  }

  /** Closes the open entry of `authorId`, or every open entry without an argument. */
  closeEntry(authorId?: string): void {
    const ids = authorId === undefined ? [...this.opens.keys()] : this.opens.has(authorId) ? [authorId] : [];
    if (ids.length === 0) return;
    // another author's buffered row keeps coalescing
    if (this.buf && ids.includes(this.buf.authorId)) this.flush();
    for (const id of ids) {
      clearTimeout(this.closeTimers.get(id));
      this.closeTimers.delete(id);
      const e = this.opens.get(id)!;
      this.sealSegment(e);
      e.closed = true;
      this.opens.delete(id);
    }
  }

  /** The author's segment in progress is over (another author wrote, or the entry closes): it becomes part of the entry's closed steps. */
  private sealSegment(e: LiveEntry | undefined): void {
    if (!e) return;
    for (const [key, d] of e.pend) {
      let a = e.acc.get(key);
      if (!a) e.acc.set(key, (a = new ElementAcc()));
      a.step(d.before, d.after);
    }
    for (const [c, d] of e.cpend) {
      let a = e.cacc.get(c);
      if (!a) e.cacc.set(c, (a = new CanvasAcc()));
      a.step(d.before, d.after);
    }
    e.pend.clear();
    e.cpend.clear();
  }

  /** The doc update `seq` happened (not while the host replays rows on load). */
  record(u: RecordInput): void {
    if (this.disposed) return;
    // another author's update ends the previous author's run of updates
    if (this.lastAuthor !== undefined && this.lastAuthor !== u.authorId) this.sealSegment(this.opens.get(this.lastAuthor));
    this.lastAuthor = u.authorId;
    const call = this.activeCall;
    const callApplies = call !== undefined && call.authorId === u.authorId;
    let e = this.opens.get(u.authorId);
    const joins =
      e !== undefined && (callApplies ? e.callId === call!.id : e.callId === null && e.kind === u.kind && u.at - e.lastAt < ENTRY_GAP_MS);
    if (!joins) {
      this.closeEntry(u.authorId);
      e = {
        entry: ++this.nextEntry,
        authorId: u.authorId,
        kind: callApplies && call!.kind !== null ? call!.kind : u.kind,
        at: u.at,
        lastAt: u.at,
        fromSeq: u.seq,
        toSeq: u.seq,
        summary: callApplies ? call!.summary : null,
        callId: callApplies ? call!.id : null,
        closed: false,
        diff: new Map(),
        canvas: new Map(),
        containers: new Set(),
        hint: null,
        acc: new Map(),
        cacc: new Map(),
        pend: new Map(),
        cpend: new Map(),
      };
      this.opens.set(u.authorId, e);
      this.entries.set(e.entry, e);
      while (this.entries.size > MAX_LIVE_ENTRIES) this.entries.delete(this.entries.keys().next().value as number);
    }
    const entry = e!;
    // an undo / redo call marks its rows with the entry it reverts
    const sessionId = callApplies && call!.undoOf !== null ? `${UNDO_OF_PREFIX}${call!.undoOf}` : u.sessionId;
    // a row never spans entries, authors, kinds or sessions
    const b = this.buf;
    if (b && (b.entry !== entry || b.authorId !== u.authorId || b.kind !== u.kind || b.sessionId !== sessionId)) this.flush();

    entry.lastAt = u.at;
    entry.toSeq = u.seq;
    if (u.hint && !entry.hint) entry.hint = u.hint;
    for (const t of u.touched) {
      const key = `${t.container}/${t.id}`;
      const p = entry.pend.get(key);
      if (p) p.after = t.after;
      else entry.pend.set(key, { before: t.before, after: t.after });
      const r = (entry.acc.get(key) ?? new ElementAcc()).result(entry.pend.get(key)!);
      if (r) entry.diff.set(key, { before: r.before, after: r.after });
      else entry.diff.delete(key);
      entry.containers.add(t.container);
      const [screen, variant] = splitContainer(t.container);
      this.queue.elements.set(`${entry.entry}|${key}`, { entry: entry.entry, screen, variant, id: t.id });
    }
    for (const c of u.canvases) {
      const p = entry.cpend.get(c.container);
      if (p) p.after = c.after;
      else entry.cpend.set(c.container, { before: c.before, after: c.after });
      const r = (entry.cacc.get(c.container) ?? new CanvasAcc()).result(entry.cpend.get(c.container)!);
      if (r) entry.canvas.set(c.container, r);
      else entry.canvas.delete(c.container);
      entry.containers.add(c.container);
      const [screen, variant] = splitContainer(c.container);
      this.queue.elements.set(`${entry.entry}|${c.container}/${CANVAS_ELEMENT_ID}`, { entry: entry.entry, screen, variant, id: CANVAS_ELEMENT_ID });
    }
    this.queue.ops.push(...u.ops);

    if (this.buf) {
      this.buf.updates.push(u.update);
      this.buf.lastSeq = u.seq;
    } else {
      this.buf = { entry, authorId: u.authorId, kind: u.kind, sessionId, at: u.at, updates: [u.update], lastSeq: u.seq };
    }
    clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => this.flush(), FLUSH_IDLE_MS);
    this.flushTimer.unref();
    clearTimeout(this.closeTimers.get(u.authorId));
    const author = u.authorId;
    const closer = setTimeout(() => this.closeEntry(author), ENTRY_GAP_MS);
    closer.unref();
    this.closeTimers.set(author, closer);
  }

  /** Replaying a stored row on load: only the derived tables are rebuilt (`entry` = the row's timeline entry). */
  replay(entry: number | undefined, u: Pick<RecordInput, "ops" | "touched"> & { canvases?: RecordInput["canvases"] }): void {
    for (const t of u.touched) {
      if (entry === undefined) continue;
      const [screen, variant] = splitContainer(t.container);
      this.queue.elements.set(`${entry}|${t.container}/${t.id}`, { entry, screen, variant, id: t.id });
    }
    for (const c of u.canvases ?? []) {
      if (entry === undefined) continue;
      const [screen, variant] = splitContainer(c.container);
      this.queue.elements.set(`${entry}|${c.container}/${CANVAS_ELEMENT_ID}`, { entry, screen, variant, id: CANVAS_ELEMENT_ID });
    }
    this.queue.ops.push(...u.ops);
  }

  /** Writes the derived rows of a replay (`docs.element_edits_seq` becomes `upToSeq`). */
  commitReplay(upToSeq: number): void {
    const q = this.queue;
    this.queue = { ops: [], elements: new Map() };
    const { store, docId } = this.o;
    if (!store || !docId) return;
    this.guard(() => store.writeBehind({ docId, upToSeq, ops: q.ops, entryElements: [...q.elements.values()] }));
  }

  /** Set while rows could not be written: they stay buffered and are tried again (MCP results and the history API show it). */
  get warning(): string | undefined {
    return this.writeError === undefined ? undefined : `changes are not being saved: ${this.writeError}`;
  }

  /**
   * Writes the buffered updates as one row, then the write-behind rows. Safe to call at any time.
   * A failed write keeps its rows (in order) and is tried again on the next flush and by a retry timer.
   */
  flush(): void {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    const b = this.buf;
    if (b) {
      this.buf = undefined;
      this.backlog.push({ b, q: this.queue, appended: false });
      this.queue = { ops: [], elements: new Map() };
    }
    if (this.backlog.length === 0) return;
    const { store, docId } = this.o;
    if (!store || !docId || store.isClosed) {
      this.backlog.length = 0;
      return;
    }
    while (this.backlog.length > 0) {
      const item = this.backlog[0]!;
      try {
        this.writeItem(store, docId, item);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        this.writeError = msg;
        if (!this.warned) {
          this.warned = true;
          (this.o.log ?? ((l) => void process.stderr.write(`${l}\n`)))(`cw: storage write failed: ${msg}`);
        }
        if (!this.disposed) {
          clearTimeout(this.retryTimer);
          this.retryTimer = setTimeout(() => this.flush(), RETRY_MS);
          this.retryTimer.unref();
        }
        return;
      }
      this.backlog.shift();
    }
    this.writeError = undefined;
    this.warned = false;
  }

  private writeItem(store: Store, docId: string, item: { b: Buf; q: Queue; appended: boolean }): void {
    const { b, q } = item;
    const e = b.entry;
    if (!item.appended) {
      this.o.ensureUser(b.authorId);
      const update = b.updates.length === 1 ? b.updates[0]! : Y.mergeUpdates(b.updates);
      const containers = [...e.containers];
      const [screenId, variantId] = containers.length === 1 ? splitContainer(containers[0]!) : e.hint ? [e.hint.screen, e.hint.variant] : [null, null];
      store.appendUpdate({
        docId,
        seq: b.lastSeq,
        update,
        authorId: b.authorId,
        originKind: b.kind,
        sessionId: b.sessionId,
        at: b.at,
        entry: {
          entry: e.entry,
          authorId: e.authorId,
          originKind: e.kind,
          at: e.at,
          screenId: screenId ?? null,
          variantId: variantId ?? null,
          summary: e.summary,
          fromSeq: e.fromSeq,
        },
      });
      item.appended = true;
    }
    store.writeBehind({ docId, upToSeq: b.lastSeq, ops: q.ops, entryElements: [...q.elements.values()] });
    try {
      store.compact(docId);
    } catch {
      // compaction runs again after the next row
    }
  }

  private guard(fn: () => void): void {
    try {
      fn();
    } catch (e) {
      if (this.warned) return;
      this.warned = true;
      (this.o.log ?? ((l) => void process.stderr.write(`${l}\n`)))(`cw: storage write failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  dispose(): void {
    this.flush();
    this.disposed = true;
    for (const t of this.closeTimers.values()) clearTimeout(t);
    this.closeTimers.clear();
    clearTimeout(this.flushTimer);
    clearTimeout(this.retryTimer);
  }
}
