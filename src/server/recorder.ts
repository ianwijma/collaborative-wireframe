import * as Y from "yjs";
import { CANVAS_ID } from "../history/plan.js";
import type { Canvas, Element } from "../model/types.js";
import type { OriginKind, Store, WriteOp } from "../store/db.js";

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
}

/** An MCP tool call in progress (one timeline entry). */
export interface CallInfo {
  id: number;
  authorId: string;
  /** null: the kind of the first update decides */
  kind: OriginKind | null;
  summary: string | null;
  sessionId: string | null;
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
 * An entry is one author's updates of one kind with gaps under 2 s; another author, an MCP call start or end,
 * a change of kind and 2 s idle close it. Updates go to one buffer per (entry, author, kind) and are written
 * as one `doc_updates` row on 500 ms idle, on a change of author/kind/entry, at the end of a call, on `flush()`.
 */
export class Recorder {
  private readonly entries = new Map<number, LiveEntry>();
  private open: LiveEntry | undefined;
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
  private closeTimer: ReturnType<typeof setTimeout> | undefined;
  private warned = false;
  private disposed = false;

  constructor(private readonly o: RecorderOptions) {
    this.nextEntry = o.lastEntry;
  }

  // ---- calls ----

  /** An MCP tool call starts: the open entry closes, the call's updates become one entry with `summary`. Returns the call id for `endCall`. */
  beginCall(authorId: string, kind: OriginKind | null, summary: string | null, sessionId: string | null): number {
    this.flush();
    this.closeEntry();
    const call: CallInfo = { id: ++this.callSeq, authorId, kind, summary, sessionId };
    this.calls.push(call);
    return call.id;
  }

  endCall(id: number): void {
    const i = this.calls.findIndex((c) => c.id === id);
    if (i < 0) return;
    const wasTop = i === this.calls.length - 1;
    this.calls.splice(i, 1);
    if (wasTop) {
      this.flush();
      this.closeEntry();
    }
  }

  /** The call in progress (the newest), if any */
  get activeCall(): CallInfo | undefined {
    return this.calls[this.calls.length - 1];
  }

  // ---- entries ----

  /** The open entry, if any */
  get current(): LiveEntry | undefined {
    return this.open;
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

  closeEntry(): void {
    clearTimeout(this.closeTimer);
    this.closeTimer = undefined;
    if (!this.open) return;
    this.flush();
    this.open.closed = true;
    this.open = undefined;
  }

  /** The doc update `seq` happened (not while the host replays rows on load). */
  record(u: RecordInput): void {
    if (this.disposed) return;
    const call = this.activeCall;
    const callApplies = call !== undefined && call.authorId === u.authorId;
    let e = this.open;
    const joins =
      e !== undefined &&
      e.authorId === u.authorId &&
      (callApplies ? e.callId === call!.id : e.callId === null && e.kind === u.kind && u.at - e.lastAt < ENTRY_GAP_MS);
    if (!joins) {
      this.closeEntry();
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
      };
      this.open = e;
      this.entries.set(e.entry, e);
      while (this.entries.size > MAX_LIVE_ENTRIES) this.entries.delete(this.entries.keys().next().value as number);
    }
    const entry = e!;
    // a row never spans entries, authors, kinds or sessions
    const b = this.buf;
    if (b && (b.entry !== entry || b.authorId !== u.authorId || b.kind !== u.kind || b.sessionId !== u.sessionId)) this.flush();

    entry.lastAt = u.at;
    entry.toSeq = u.seq;
    if (u.hint && !entry.hint) entry.hint = u.hint;
    for (const t of u.touched) {
      const key = `${t.container}/${t.id}`;
      const d = entry.diff.get(key);
      if (d) d.after = t.after;
      else entry.diff.set(key, { before: t.before, after: t.after });
      entry.containers.add(t.container);
      const [screen, variant] = splitContainer(t.container);
      this.queue.elements.set(`${entry.entry}|${key}`, { entry: entry.entry, screen, variant, id: t.id });
    }
    for (const c of u.canvases) {
      const d = entry.canvas.get(c.container);
      if (d) d.after = c.after;
      else entry.canvas.set(c.container, { before: c.before, after: c.after });
      entry.containers.add(c.container);
      const [screen, variant] = splitContainer(c.container);
      this.queue.elements.set(`${entry.entry}|${c.container}/${CANVAS_ELEMENT_ID}`, { entry: entry.entry, screen, variant, id: CANVAS_ELEMENT_ID });
    }
    this.queue.ops.push(...u.ops);

    if (this.buf) {
      this.buf.updates.push(u.update);
      this.buf.lastSeq = u.seq;
    } else {
      this.buf = { entry, authorId: u.authorId, kind: u.kind, sessionId: u.sessionId, at: u.at, updates: [u.update], lastSeq: u.seq };
    }
    clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => this.flush(), FLUSH_IDLE_MS);
    this.flushTimer.unref();
    clearTimeout(this.closeTimer);
    this.closeTimer = setTimeout(() => this.closeEntry(), ENTRY_GAP_MS);
    this.closeTimer.unref();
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
    clearTimeout(this.closeTimer);
    clearTimeout(this.flushTimer);
    clearTimeout(this.retryTimer);
  }
}
