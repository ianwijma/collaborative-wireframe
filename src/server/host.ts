import type { IncomingMessage } from "node:http";
import { networkInterfaces } from "node:os";
import type { WebSocket } from "ws";
import * as Y from "yjs";
import {
  commentHomeExists,
  isSuggestionStale,
  readComments,
  readSuggestions,
  reconcileSuggestions,
  reopenCommentIds,
  repairComments,
  resolvedSuggestionStatus,
  type Reply,
} from "../model/comments.js";
import { PART_TYPE } from "../catalog/catalog.js";
import {
  PART_VARIANT,
  addScreen,
  allIds,
  createDoc,
  effectiveMain,
  elementToPlain,
  getVariant,
  getVariantCanvas,
  getVariantElements,
  listElements,
  partContainerId,
  plainToElement,
  readCanvas,
  sortedVariantIds,
  writeCanvas,
} from "../model/doc.js";
import type { Canvas, Element } from "../model/types.js";
import { LLM_USER, type AwarenessState, type LlmAwareness } from "../model/presence.js";
import { LOCAL_OWNER, Store, type CheckpointKind, type OriginKind, type UpdateRow, type WriteOp } from "../store/db.js";
import { Mirror, type MirrorChange } from "../store/mirror.js";
import type { Diagnostic } from "../iw/types.js";
import { applyWf, validateWf } from "../wf/apply.js";
import { generateFor } from "../wf/generate.js";
import { matchElements, matchStageOne } from "../wf/match.js";
import type { ParsedElement } from "../wf/parse.js";
import { parseWf } from "../wf/parse.js";
import { newId } from "../model/ids.js";
import { applyOps, diffToOps, type EditOp } from "../model/ops.js";
import { startAutoCheckpoints } from "../history/engine.js";
import { createApi } from "./api.js";
import { startHttp, type RpcRoutes, type RunningHttp } from "./http.js";
import { Share } from "./share.js";
import { DEFAULT_PORT } from "./port.js";
import { Recorder, type RecordInput } from "./recorder.js";
import { SyncDoc } from "./sync.js";

export type { LiveEntry, ElementDiff, CanvasDiff, CallInfo } from "./recorder.js";
export type { OriginKind } from "../store/db.js";

export const DEFAULT_DOC = "default";
const DOC_NAME = /^[A-Za-z0-9._-]{1,64}$/;

export function isValidDocName(name: string): boolean {
  return DOC_NAME.test(name) && !/^\.+$/.test(name);
}

/** R5: how many human delete records are kept for stale-base rejection */
export const MAX_HUMAN_DELETES = 1000;

/** Result of importing a changed mirror file. `merged` is set when it was a 3-way merge (what was applied, what was skipped). */
export type MirrorImportResult =
  | { ok: true; merged?: { applied: number; skipped: Array<{ id: string; reason: string }> } }
  | { ok: false; error?: string; needsConfirm?: true; diagnostics?: Diagnostic[]; formatted?: string };

export type EditKind ="add" | "update" | "delete";

/** §6a rule 2: the last transaction that touched an element. */
export interface ElementEdit {
  seq: number;
  /** `llm:<session>` for the LLM, else the human's user id (`"human"` if unknown) */
  author: string;
  kind: EditKind;
}

/** §6.1: what the LLM is told about on `wait_for_comments`. */
export type CommentEventKind =
  | "new"
  | "reply"
  | "reopened"
  | "suggestion_applied"
  | "suggestion_dismissed"
  | "suggestion_stale";

export interface CommentEvent {
  /** 1-based, grows by 1 per event */
  cursor: number;
  kind: CommentEventKind;
  /** the comment (also set on a suggestion event when the suggestion is linked to one) */
  commentId?: string;
  suggestionId?: string;
  at: number;
}

/** how many comment events are kept for `wait_for_comments` */
export const MAX_COMMENT_EVENTS = 500;
/** D18: `listening` stays true this long after the last pending `wait_for_comments` ended */
export const LISTENING_GRACE_MS = 10_000;

/** Identity of a reply: its id is only unique per client, so the author and time are part of it. */
function replyKey(r: Reply): string {
  return `${r.id}|${r.author.id}|${r.at}`;
}

/** Plain copy of a screen variant, to bring it back when a merge leaves its screen without any variant. */
interface VariantShadow {
  name: string;
  parent: string;
  createdAt: number;
  recommended: boolean;
  canvas: Canvas;
  elements: Element[];
}

/** Own fields of a screen (its variants have their own shadows). */
interface ScreenShadow {
  name: string;
  order: string;
}

/** A screen a transaction deleted: what the repair needs to bring it back when the merge leaves the doc without any screen. */
interface DeletedScreen extends ScreenShadow {
  /** screens deleted by one transaction share a batch; a later batch is a more recent delete */
  batch: number;
  main: string | undefined;
  variants: Array<{ vid: string; key: string; s: VariantShadow }>;
}

/** An LLM transaction has an origin `llm:<session>`; its comment changes make no event. */
function isLlmOrigin(origin: unknown): boolean {
  return typeof origin === "string" && origin.startsWith("llm:");
}

/** An awareness state with a `user`, as the server sees it. */
export interface OnlineState {
  clientId: number;
  state: AwarenessState;
}

/** A human change is any change whose author is not an LLM session. */
export function isHumanAuthor(author: string): boolean {
  return !author.startsWith("llm:");
}

function mergeKind(a: EditKind | undefined, b: EditKind): EditKind {
  if (a === undefined) return b;
  if (a === "delete" || b === "delete") return "delete";
  return a === "add" || b === "add" ? "add" : "update";
}

/** Key prefix of the elements of a part: `@part:<partId>/@part/` (same shape as `<screen>/<variant>/`). */
function partPrefix(partId: string): string {
  return `${partContainerId(partId)}/${PART_VARIANT}/`;
}

function isAwarenessState(s: unknown): s is AwarenessState {
  const u = (s as { user?: { kind?: unknown } } | null | undefined)?.user;
  return u !== undefined && u !== null && (u.kind === "human" || u.kind === "llm");
}

/** `users.id` of an author as the index writes it: a human `human:<id>`, the LLM `llm:<client>`. */
export function storeAuthorId(author: string): string {
  if (author.startsWith("llm:") || author.startsWith("human:")) return author;
  return `human:${author === "human" || author === "" ? "local" : author}`;
}

/** The author string of the in-memory index for a `users.id` (a human without the prefix). */
export function indexAuthor(id: string): string {
  return id.startsWith("human:") ? id.slice("human:".length) : id;
}

/** `Claude` when the client name has "claude" in it, else the name (Terms of the M5 plan). */
export function llmDisplayName(name: string | undefined): string {
  const n = (name ?? "").trim();
  if (n === "") return "LLM";
  return /claude/i.test(n) ? "Claude" : n;
}

function plainCanvasKey(container: string): [string, string] {
  const i = container.indexOf("/");
  return [container.slice(0, i), container.slice(i + 1)];
}

/** Origin of a stored row applied again on load (the observers read author and kind from it). */
interface ReplayOrigin {
  replay: UpdateRow;
}

function isReplay(origin: unknown): origin is ReplayOrigin {
  return typeof origin === "object" && origin !== null && "replay" in origin;
}

/** What `applyStructure` found: bulk ops (copy, drop) for the write-behind and the containers involved. */
interface StructureResult {
  ops: WriteOp[];
  copied: Array<{ screen: string; variant: string }>;
  added: Array<{ screen: string; variant: string }>;
  removed: boolean;
}

export interface HostedDocOptions {
  store?: Store;
  docId?: string;
  /** `doc_updates.session_id` of LLM rows (the `cw mcp` process) */
  sessionId?: string;
  /** the highest timeline entry already stored */
  lastEntry?: number;
  /** write `.wf` mirror files under `<store.home>/mirrors` (default: when the store is a file) */
  mirror?: boolean;
  /** debounce of the mirror writes, ms (default 1000) */
  mirrorDebounceMs?: number;
  /** `fs.watch` the mirror dir (default true) */
  mirrorWatch?: boolean;
}

/** One document: the Y.Doc served to WS clients and edited by the MCP tools, plus its seq. */
export class HostedDoc {
  /** in-memory counter, +1 per transaction with changes, any origin (OQ-32); starts at `docs.last_seq` on load */
  seq = 0;
  /**
   * the seq this doc was loaded at. `variantAdded` and `humanDeleted` are memory-only: a `base` older than this
   * cannot be checked against them, so such checks reject it as stale (the LLM re-reads).
   */
  loadSeq = 0;
  /** `docs.id` in the store (set when the doc is stored) */
  docId: string | undefined;
  store: Store | undefined;
  /** entry tracking + write buffer (history layer: `rec.getEntry(n)`, `rec.liveEntries()`) */
  rec!: Recorder;
  mirror: Mirror | undefined;
  /** `users.id` -> display name of LLM authors, set by the MCP tools (`nameLlm`) */
  private readonly llmNames = new Map<string, string>();
  /** origin kinds forced by `withKind`, innermost last */
  private readonly kindStack: OriginKind[] = [];
  private sessionId: string | null = null;
  /** `users.id` of the last non-system author: a `system` repair is booked to it */
  private lastStoreAuthor = "human:local";
  /** a suggestion changed to `applied` in the current transaction (kind `suggestion_apply`) */
  private suggestionApplied = false;
  /** while rows of the store are replayed on load: nothing is recorded or written */
  private replaying = false;
  /** `<screen>/<variant>` (parts: `@part:<id>/@part`) -> canvas as of the last update */
  private readonly canvasPlain = new Map<string, Canvas>();
  /** containers whose canvas the current transaction touched */
  private canvasTouched = new Set<string>();
  /** `<screen>/<variant>` -> seq of the last human change to the container canvas (memory; after a restart the timeline answers) */
  private readonly humanCanvas = new Map<string, number>();
  readonly sync: SyncDoc;
  /** §6a rule 2: `<screen>/<variant>/<id>` -> the last transaction (any origin) that touched the element */
  readonly elementEdits = new Map<string, ElementEdit>();
  /** D11: same keys, only the last change by a human (an LLM edit after it does not hide it from a stale `base`) */
  private readonly humanEdits = new Map<string, ElementEdit>();
  /** last plain state of every element seen, to keep it when a human deletes it */
  private readonly plain = new Map<string, Element>();
  /** human deletes: the last plain state of the element and the delete (for write_wf's stale lines) */
  private readonly humanDeleted = new Map<string, { element: Element; edit: ElementEdit }>();
  /** per human client: what the "most recent human" ranking looks at */
  private readonly rankSig = new Map<number, string>();
  /** keys of human deletes still tracked, oldest first; capped at MAX_HUMAN_DELETES */
  private readonly humanDeleteKeys = new Set<string>();
  private pending = new Map<string, EditKind>();
  /** containers (screen variants, or all variants of a new screen) added by the current transaction: copies take records from their source */
  private pendingAdded: Array<{ screen: string; variant?: string }> = [];
  /** key prefixes (`<screen>/`, `<screen>/<variant>/`, `@part:<id>/@part/`) of containers the current transaction removed */
  private pendingRemoved: string[] = [];
  private pendingAuthor = "human";
  /** `<screen>/<variant>` -> plain copy of the variant as of the last transaction that touched it (see repairScreens) */
  private readonly variantShadow = new Map<string, VariantShadow>();
  /** screen -> its effective main as of the last transaction that touched it */
  private readonly mainShadow = new Map<string, string>();
  /** screen -> its name and order as of the last transaction that touched it */
  private readonly screenShadow = new Map<string, ScreenShadow>();
  /** the screens of the most recent delete (with their variants), to bring them back when no screen is left */
  private readonly deletedScreens = new Map<string, DeletedScreen>();
  private deleteBatch = 0;
  /** comments the repair resolved (id -> screen), to open them again when it brings their screen back */
  private readonly repairResolved = new Map<string, string>();
  /** shadows to refresh after the current transaction: variants (`<screen>/<variant>`) and screens */
  private touchedVariants = new Set<string>();
  private touchedScreens = new Set<string>();
  /** `<screen>/<variant>` -> the transaction that added the variant (D11 for structure: pick/delete reject human-made variants after `base`) */
  private readonly variantAdded = new Map<string, { seq: number; author: string }>();
  /** records of variants the repair brings back (null: it had none); used instead of a new record when they reappear */
  private readonly restoredAdded = new Map<string, { seq: number; author: string } | null>();
  /** awareness client ids of humans, the one whose state changed last at the end */
  private readonly humanClients: number[] = [];
  /** §6.1: counter of the comment event log, +1 per event */
  commentCursor = 0;
  private commentEvents: CommentEvent[] = [];
  private readonly waiters = new Set<() => void>();
  private readonly eventListeners = new Set<(e: CommentEvent) => void>();
  /** last seen state of comments and suggestions, to tell what a transaction changed */
  private readonly commentShadow = new Map<string, { status: string; assignee: string; replies: Set<string> }>();
  private readonly suggestionShadow = new Map<string, string>();
  /** resolved comments with a human reply the resolver had not seen: reopened after the transaction */
  private readonly toReopen = new Set<string>();
  private listenCount = 0;
  private listenTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    readonly name: string,
    readonly ydoc: Y.Doc,
    opts: HostedDocOptions = {},
  ) {
    this.sync = new SyncDoc(ydoc);
    this.store = opts.store;
    this.docId = opts.docId;
    this.sessionId = opts.sessionId ?? null;
    this.rec = new Recorder({
      ...(opts.store && opts.docId ? { store: opts.store, docId: opts.docId } : {}),
      ensureUser: (id) => this.ensureStoreUser(id),
      lastEntry: opts.lastEntry ?? 0,
    });
    this.seedPlain();
    for (const c of readComments(ydoc)) this.commentShadow.set(c.id, { status: c.status, assignee: c.assignee, replies: new Set(c.replies.map(replyKey)) });
    for (const m of ydoc.getMap<Y.Map<unknown>>("suggestions").values()) this.suggestionShadow.set(m.get("id") as string, resolvedSuggestionStatus(m));
    ydoc.getMap("comments").observeDeep((_events, tr) => this.scanComments(tr.origin));
    ydoc.getMap("suggestions").observeDeep((_events, tr) => this.scanComments(tr.origin));
    // observers run first, `pending` still holds the elements this transaction touched
    for (const id of ydoc.getMap("screens").keys()) this.touchedScreens.add(id);
    this.refreshShadows();
    ydoc.on("afterTransaction", () => {
      // replaying stored rows: the repairs they needed are rows of their own
      if (this.replaying) return void this.refreshShadows();
      // first the structure (screens without a variant, comments of gone variants), then what depends on it
      this.repairScreens();
      this.repairCommentsTracked();
      this.markStale();
      // an apply or dismiss that raced the `stale` above or another decision: put the real status back
      reconcileSuggestions(ydoc, "system");
      if (this.toReopen.size > 0) {
        const ids = [...this.toReopen];
        this.toReopen.clear();
        reopenCommentIds(ydoc, ids, "system");
      }
      this.refreshShadows();
    });
    // Observers run before the "update" event of the same transaction: collect here, stamp there.
    // A container that is new in a transaction (a copy) makes no events of its own: only its parent map
    // reports the added key, so a copy is never recorded as an element add (spec 12, bulk ops).
    ydoc.getMap("screens").observeDeep((events, tr) => {
      this.pendingAuthor = this.authorOf(tr.origin);
      for (const ev of events) {
        const path = ev.path as Array<string | number>;
        const keys = (ev as Y.YMapEvent<unknown>).keys;
        if (path.length === 0) {
          keys.forEach((change, k) => {
            this.touchedScreens.add(k);
            if (change.action === "add") this.pendingAdded.push({ screen: k });
            else if (change.action === "delete") this.pendingRemoved.push(`${k}/`);
          });
        } else if (path.length === 2 && path[1] === "variants") {
          const screen = String(path[0]);
          this.touchedScreens.add(screen);
          keys.forEach((change, k) => {
            this.touchedVariants.add(`${screen}/${k}`);
            if (change.action === "add") this.pendingAdded.push({ screen, variant: k });
            else if (change.action === "delete") this.pendingRemoved.push(`${screen}/${k}/`);
          });
        } else if (path[1] === "variants" && path[3] === "elements" && path.length >= 4) {
          this.touchedVariants.add(`${String(path[0])}/${String(path[2])}`);
          this.noteElementEvent(`${String(path[0])}/${String(path[2])}/`, path.length === 4, path[4], keys);
        } else if (path[1] === "variants" && path.length >= 3) {
          this.touchedVariants.add(`${String(path[0])}/${String(path[2])}`);
          if (path[3] === "canvas") this.canvasTouched.add(`${String(path[0])}/${String(path[2])}`);
        } else if (path.length === 1) {
          this.touchedScreens.add(String(path[0]));
        }
      }
    });
    // parts: same records, keys `@part:<partId>/@part/<id>`
    ydoc.getMap("parts").observeDeep((events, tr) => {
      this.pendingAuthor = this.authorOf(tr.origin);
      for (const ev of events) {
        const path = ev.path as Array<string | number>;
        const keys = (ev as Y.YMapEvent<unknown>).keys;
        if (path.length === 0) {
          keys.forEach((change, k) => {
            if (change.action === "delete") this.pendingRemoved.push(partPrefix(k));
          });
        } else if (path[1] === "elements") {
          this.noteElementEvent(partPrefix(String(path[0])), path.length === 2, path[2], keys);
        } else if (path[1] === "canvas") {
          this.canvasTouched.add(`${partContainerId(String(path[0]))}/${PART_VARIANT}`);
        }
      }
    });
    ydoc.on("update", (update: Uint8Array, origin: unknown) => {
      const replayRow = isReplay(origin) ? origin.replay : undefined;
      if (replayRow) this.seq = replayRow.seq;
      else this.seq++;
      const structure = this.applyStructure();
      const ops: WriteOp[] = [...structure.ops];
      const touched: RecordInput["touched"] = [];
      for (const [key, kind] of this.pending) {
        const edit: ElementEdit = { seq: this.seq, author: this.pendingAuthor, kind };
        const humanSeq = isHumanAuthor(edit.author) ? edit.seq : (this.humanEdits.get(key)?.seq ?? null);
        this.elementEdits.set(key, edit);
        if (isHumanAuthor(edit.author)) this.humanEdits.set(key, edit);
        const [s, v, id] = key.split("/") as [string, string, string];
        const m = kind === "delete" ? undefined : this.elementsOf(s, v)?.get(id);
        const before = this.plain.get(key) ?? null;
        if (m) {
          const after = elementToPlain(m);
          this.plain.set(key, after);
          touched.push({ container: `${s}/${v}`, id, before, after });
          ops.push({ t: "edit", screen: s, variant: v, id, lastSeq: this.seq, authorId: storeAuthorId(edit.author), humanSeq });
          this.humanDeleted.delete(key);
          this.humanDeleteKeys.delete(key);
        } else {
          const last = this.plain.get(key);
          touched.push({ container: `${s}/${v}`, id, before, after: null });
          ops.push({ t: "del", screen: s, variant: v, id });
          this.plain.delete(key);
          if (isHumanAuthor(edit.author)) {
            // rejection needs this record (current: null); capped (R5)
            if (last) this.humanDeleted.set(key, { element: last, edit });
            this.humanDeleteKeys.delete(key);
            this.humanDeleteKeys.add(key);
          } else {
            // an LLM delete: nothing can be stale about a gone element, drop its records (R5)
            this.elementEdits.delete(key);
            this.humanEdits.delete(key);
            this.humanDeleted.delete(key);
            this.humanDeleteKeys.delete(key);
          }
        }
      }
      while (this.humanDeleteKeys.size > MAX_HUMAN_DELETES) {
        const oldest = this.humanDeleteKeys.values().next().value as string;
        this.humanDeleteKeys.delete(oldest);
        this.elementEdits.delete(oldest);
        this.humanEdits.delete(oldest);
        this.humanDeleted.delete(oldest);
      }
      this.pending = new Map();
      this.finishUpdate(update, origin, replayRow, structure, ops, touched);
    });
    this.sync.awareness.on("change", ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }) => {
      const states = this.sync.awareness.getStates();
      for (const id of [...added, ...updated]) {
        const st = states.get(id);
        if (isAwarenessState(st) && st.user.kind === "human") {
          this.noteHuman(st.user);
          // only a change of selection, screen, variant or dragging ranks; a moved cursor does not
          const sig = JSON.stringify([st.selection, st.screen, st.variant, st.dragging]);
          const known = this.rankSig.has(id);
          if (known && this.rankSig.get(id) === sig) continue;
          this.rankSig.set(id, sig);
          const i = this.humanClients.indexOf(id);
          if (i >= 0) this.humanClients.splice(i, 1);
          this.humanClients.push(id);
        }
      }
      for (const id of removed) {
        this.rankSig.delete(id);
        const i = this.humanClients.indexOf(id);
        if (i >= 0) this.humanClients.splice(i, 1);
      }
    });
  }

  /**
   * §6.1: compares comments and suggestions with the shadow; a non-LLM transaction makes events.
   * D87 structure changes make none: moving a comment to the main variant (deleted variant) changes only its
   * screen/variant/elementIds, and a deleted screen or part sets its comments to `resolved`; neither is `new`,
   * `reply` or `reopened`. A deleted container makes its pending suggestions `stale`, which is a `suggestion_stale` event.
   */
  private scanComments(origin: unknown): void {
    const byLlm = isLlmOrigin(origin);
    for (const c of readComments(this.ydoc)) {
      const prev = this.commentShadow.get(c.id);
      const keys = new Set(c.replies.map(replyKey));
      this.commentShadow.set(c.id, { status: c.status, assignee: c.assignee, replies: keys });
      // replies tracked by id, not counted: a concurrent reply can sort before the ones already seen
      const humanReply = !!prev && c.replies.some((r) => r.author.kind === "human" && !prev.replies.has(replyKey(r)));
      // a human reply on a comment that was resolved at the same moment: reopen it (D12); "reopened" follows
      // (not when its screen or part is gone: a reply racing a delete must not reopen a comment that points to nowhere)
      const reopen = humanReply && c.status === "resolved" && commentHomeExists(this.ydoc, c.screen);
      if (reopen) this.toReopen.add(c.id);
      if (byLlm || c.assignee !== "llm") continue;
      let kind: CommentEventKind | undefined;
      if (!prev || prev.assignee !== "llm") kind = "new";
      else if (c.status === "open" && prev.status !== "open") kind = "reopened";
      else if (humanReply && !reopen) kind = "reply";
      if (kind) this.pushEvent(kind, { commentId: c.id });
    }
    const raw = this.ydoc.getMap<Y.Map<unknown>>("suggestions");
    for (const s of readSuggestions(this.ydoc)) {
      const prev = this.suggestionShadow.get(s.id);
      // the status as it will be once reconciled: an apply beats a racing `stale` or dismiss
      const status = raw.get(s.id) ? resolvedSuggestionStatus(raw.get(s.id)!) : s.status;
      this.suggestionShadow.set(s.id, status);
      if (status === "applied" && prev !== undefined && prev !== "applied") this.suggestionApplied = true;
      if (byLlm || prev === undefined || prev === status || s.author.kind !== "llm") continue;
      if (status === "applied" || status === "dismissed" || status === "stale") {
        this.pushEvent(`suggestion_${status}`, { suggestionId: s.id, ...(s.commentId ? { commentId: s.commentId } : {}) });
      }
    }
  }

  private pushEvent(kind: CommentEventKind, ref: { commentId?: string; suggestionId?: string }): void {
    // rows replayed on load are old news
    if (this.replaying) return;
    const event: CommentEvent = { cursor: ++this.commentCursor, kind, ...ref, at: Date.now() };
    this.commentEvents.push(event);
    if (this.commentEvents.length > MAX_COMMENT_EVENTS) this.commentEvents.splice(0, this.commentEvents.length - MAX_COMMENT_EVENTS);
    for (const wake of [...this.waiters]) wake();
    for (const fn of this.eventListeners) {
      try {
        fn(event);
      } catch {
        // a listener never breaks the transaction
      }
    }
  }

  /** Called with every new comment event (the MCP server sends its notifications from it). Returns the unsubscribe. */
  onCommentEvent(fn: (e: CommentEvent) => void): () => void {
    this.eventListeners.add(fn);
    return () => void this.eventListeners.delete(fn);
  }

  /** Events with a cursor above `since`, oldest first. */
  eventsSince(since: number): CommentEvent[] {
    return this.commentEvents.filter((e) => e.cursor > since);
  }

  /**
   * Events after `since`; waits up to `timeoutMs` for one when there is none. Ends early (without
   * events) when `signal` aborts or the doc is closed. `cursor` is the log position to pass next time.
   */
  async waitForEvents(since: number, timeoutMs: number, signal?: AbortSignal): Promise<{ cursor: number; events: CommentEvent[] }> {
    let events = this.eventsSince(since);
    if (events.length === 0 && timeoutMs > 0 && !signal?.aborted) {
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          this.waiters.delete(done);
          signal?.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, timeoutMs);
        this.waiters.add(done);
        signal?.addEventListener("abort", done, { once: true });
      });
      events = this.eventsSince(since);
    }
    return { cursor: this.commentCursor, events };
  }

  /**
   * D18: marks the LLM as listening while a `wait_for_comments` call is pending. Call the returned
   * function when that call ends; `listening` then stays true for LISTENING_GRACE_MS if no other call is pending.
   */
  beginListen(): () => void {
    this.listenCount++;
    clearTimeout(this.listenTimer);
    this.listenTimer = undefined;
    this.touchLlm({ listening: true });
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      if (--this.listenCount > 0) return;
      this.listenTimer = setTimeout(() => {
        this.listenTimer = undefined;
        if (this.listenCount === 0) this.touchLlm({ listening: false });
      }, LISTENING_GRACE_MS);
      this.listenTimer.unref();
    };
  }

  /** Stops timers and wakes every waiter (the host is closing). */
  /** Runs `fn` when the doc is disposed (timers of the history layer). */
  onDispose(fn: () => void): void {
    this.disposers.push(fn);
  }

  dispose(): void {
    for (const fn of this.disposers.splice(0)) fn();
    this.flush();
    this.rec.dispose();
    this.mirror?.dispose();
    clearTimeout(this.listenTimer);
    this.listenTimer = undefined;
    for (const wake of [...this.waiters]) wake();
  }

  /**
   * Two people can delete the last variants of a screen at the same time (Pick, Discard all): the merge leaves a screen
   * with no variant. The variants that transaction deleted come back from the plain shadow (same ids, same element ids,
   * origin `system`, one transaction); main is the previous main when it is among them, else the first. Without a shadow the
   * screen is removed, and when no screen is left the D66 default screen comes back. Comments follow in `repairComments`.
   */
  private repairScreens(): void {
    const screens = this.ydoc.getMap<Y.Map<unknown>>("screens");
    const empty = [...screens.entries()].filter(([, s]) => ((s.get("variants") as Y.Map<unknown> | undefined)?.size ?? 0) === 0).map(([id]) => id);
    // two people deleting different screens at once can leave no screen at all
    if (empty.length === 0 && screens.size > 0) return;
    this.ydoc.transact(() => {
      for (const id of empty) {
        const screen = screens.get(id)!;
        const shadows = this.variantShadowsOf(id);
        if (shadows.length === 0) {
          screens.delete(id);
          continue;
        }
        let variants = screen.get("variants") as Y.Map<Y.Map<unknown>> | undefined;
        if (!variants) {
          variants = new Y.Map<Y.Map<unknown>>();
          screen.set("variants", variants);
        }
        this.restoreVariants(variants, shadows);
        screen.set("main", this.mainOf(this.mainShadow.get(id), shadows));
      }
      if (screens.size === 0) this.restoreLastDeletedScreens(screens);
    }, "system");
  }

  /** The plain shadows of the variants of a screen, by (createdAt, id). */
  private variantShadowsOf(screenId: string): Array<{ vid: string; key: string; s: VariantShadow }> {
    return [...this.variantShadow.entries()]
      .filter(([key]) => key.startsWith(`${screenId}/`))
      .map(([key, s]) => ({ vid: key.slice(screenId.length + 1), key, s }))
      .sort((a, b) => a.s.createdAt - b.s.createdAt || (a.vid < b.vid ? -1 : a.vid > b.vid ? 1 : 0));
  }

  private mainOf(prev: string | undefined, shadows: ReadonlyArray<{ vid: string }>): string {
    return shadows.some((x) => x.vid === prev) ? prev! : shadows[0]!.vid;
  }

  private restoreVariants(variants: Y.Map<Y.Map<unknown>>, shadows: ReadonlyArray<{ vid: string; key: string; s: VariantShadow }>): void {
    for (const { vid, key, s } of shadows) {
      const v = new Y.Map<unknown>();
      variants.set(vid, v);
      v.set("name", s.name);
      v.set("parent", s.parent);
      v.set("createdAt", s.createdAt);
      if (s.recommended) v.set("recommended", true);
      const canvas = new Y.Map<unknown>();
      v.set("canvas", canvas);
      writeCanvas(canvas, s.canvas);
      const elements = new Y.Map<Y.Map<unknown>>();
      v.set("elements", elements);
      for (const el of s.elements) elements.set(el.id, plainToElement(el));
      this.restoredAdded.set(key, this.variantAdded.get(key) ?? null);
    }
  }

  /**
   * The doc has no screen left. The screens the last delete removed come back (ids, order, variants, main, element ids),
   * the ones this very transaction deleted first; the D66 default screen only when there is nothing to bring back.
   */
  private restoreLastDeletedScreens(screens: Y.Map<Y.Map<unknown>>): void {
    let gone: Array<{ id: string; meta: ScreenShadow; main: string | undefined; variants: DeletedScreen["variants"] }> = [...this.screenShadow]
      .filter(([id]) => !screens.has(id))
      .map(([id, meta]) => ({ id, meta, main: this.mainShadow.get(id), variants: this.variantShadowsOf(id) }))
      .filter((d) => d.variants.length > 0);
    if (gone.length === 0) {
      const last = Math.max(0, ...[...this.deletedScreens.values()].map((d) => d.batch));
      gone = [...this.deletedScreens]
        .filter(([, d]) => d.batch === last)
        .map(([id, d]) => ({ id, meta: { name: d.name, order: d.order }, main: d.main, variants: d.variants }));
    }
    if (gone.length === 0) {
      addScreen(this.ydoc, { name: "Screen 1" });
      return;
    }
    const comments = this.ydoc.getMap<Y.Map<unknown>>("comments");
    for (const d of gone) {
      const screen = new Y.Map<unknown>();
      screens.set(d.id, screen);
      screen.set("name", d.meta.name);
      screen.set("order", d.meta.order);
      screen.set("main", this.mainOf(d.main, d.variants));
      const variants = new Y.Map<Y.Map<unknown>>();
      screen.set("variants", variants);
      this.restoreVariants(variants, d.variants);
      // comments only the repair resolved are open again; the ones a person resolved stay resolved
      for (const [cid, sid] of [...this.repairResolved]) {
        if (sid !== d.id) continue;
        this.repairResolved.delete(cid);
        const m = comments.get(cid);
        if (m?.get("status") === "resolved") {
          m.set("status", "open");
          m.set("updatedAt", Date.now());
        }
      }
    }
  }

  /** `repairComments`, remembering which comments it resolved (their screen or part was gone). */
  private repairCommentsTracked(): void {
    const comments = this.ydoc.getMap<Y.Map<unknown>>("comments");
    const open = [...comments].filter(([, m]) => m.get("status") !== "resolved").map(([id, m]) => [id, String(m.get("screen"))] as const);
    if (!repairComments(this.ydoc, "system")) return;
    for (const [id, screen] of open) if (comments.get(id)?.get("status") === "resolved") this.repairResolved.set(id, screen);
  }

  private snapshotVariant(variant: Y.Map<unknown>): VariantShadow {
    return {
      name: String(variant.get("name") ?? ""),
      parent: String(variant.get("parent") ?? ""),
      createdAt: (variant.get("createdAt") as number | undefined) ?? 0,
      recommended: variant.get("recommended") === true,
      canvas: readCanvas((variant.get("canvas") as Y.Map<unknown> | undefined) ?? new Y.Map<unknown>()),
      elements: [...getVariantElements(variant).values()].map(elementToPlain),
    };
  }

  /** Brings the plain shadows up to date for what the transaction touched (and forgets the variants and screens it removed). */
  private refreshShadows(): void {
    const screens = this.ydoc.getMap<Y.Map<unknown>>("screens");
    const touchedVariants = this.touchedVariants;
    const touchedScreens = this.touchedScreens;
    this.touchedVariants = new Set();
    this.touchedScreens = new Set();
    // screens this transaction deleted: keep their plain copy (the last delete is what the repair brings back)
    let batch: number | undefined;
    for (const id of touchedScreens) {
      if (screens.has(id)) {
        this.deletedScreens.delete(id);
        continue;
      }
      const meta = this.screenShadow.get(id);
      const shadows = this.variantShadowsOf(id);
      if (!meta || shadows.length === 0) continue;
      batch ??= ++this.deleteBatch;
      this.deletedScreens.set(id, { ...meta, batch, main: this.mainShadow.get(id), variants: shadows });
    }
    if (batch !== undefined) for (const [id, d] of this.deletedScreens) if (d.batch < batch) this.deletedScreens.delete(id);
    for (const key of touchedVariants) {
      const [s, v] = key.split("/") as [string, string];
      const variant = getVariant(this.ydoc, s, v);
      if (variant && screens.has(s)) this.variantShadow.set(key, this.snapshotVariant(variant));
      else this.variantShadow.delete(key);
    }
    for (const id of touchedScreens) {
      const screen = screens.get(id);
      const variants = screen?.get("variants") as Y.Map<Y.Map<unknown>> | undefined;
      for (const key of [...this.variantShadow.keys()]) {
        if (key.startsWith(`${id}/`) && !variants?.has(key.slice(id.length + 1))) this.variantShadow.delete(key);
      }
      if (!screen) {
        this.screenShadow.delete(id);
        this.mainShadow.delete(id);
        continue;
      }
      this.screenShadow.set(id, { name: String(screen.get("name") ?? ""), order: String(screen.get("order") ?? "") });
      if (!variants) {
        this.mainShadow.delete(id);
        continue;
      }
      for (const [vid, v] of variants) if (!this.variantShadow.has(`${id}/${vid}`)) this.variantShadow.set(`${id}/${vid}`, this.snapshotVariant(v));
      // a screen without a variant keeps its last main (the repair needs it)
      const main = effectiveMain(screen);
      if (main !== undefined) this.mainShadow.set(id, main);
    }
  }

  /** An element event of one container: `mapLevel` = the event is on the elements map itself (keys added/removed). */
  private noteElementEvent(prefix: string, mapLevel: boolean, elementId: string | number | undefined, keys: Y.YMapEvent<unknown>["keys"]): void {
    if (mapLevel) {
      keys.forEach((change, k) => {
        const key = prefix + k;
        this.pending.set(key, mergeKind(this.pending.get(key), change.action));
      });
    } else {
      const key = prefix + String(elementId);
      this.pending.set(key, mergeKind(this.pending.get(key), "update"));
    }
  }

  /**
   * Structure changes of the transaction that just ended (spec 12): a copied container gets the records of its source
   * (a human edit before the copy must still reject a stale LLM op on the copy); a removed container loses its records.
   */
  private applyStructure(): StructureResult {
    const added = this.pendingAdded;
    const removed = this.pendingRemoved;
    this.pendingAdded = [];
    this.pendingRemoved = [];
    const result: StructureResult = { ops: [], copied: [], added: [], removed: removed.length > 0 };
    if (added.length === 0 && removed.length === 0) return result;
    const screens = this.ydoc.getMap<Y.Map<unknown>>("screens");
    // a copy names its source in `copyOf` ("<screen>/<variant>"); only that is used
    const containers = new Map<string, { screen: string; variant: string; copyOf: string | undefined }>();
    for (const a of added) {
      const variants = screens.get(a.screen)?.get("variants") as Y.Map<Y.Map<unknown>> | undefined;
      if (!variants) continue;
      for (const [vid, v] of variants) {
        if (a.variant !== undefined && a.variant !== vid) continue;
        const copyOf = v.get("copyOf");
        containers.set(`${a.screen}/${vid}`, { screen: a.screen, variant: vid, copyOf: typeof copyOf === "string" ? copyOf : undefined });
      }
    }
    for (const c of containers.values()) {
      const key = `${c.screen}/${c.variant}`;
      if (this.restoredAdded.has(key)) {
        // a variant the repair brought back: it keeps the record it had (or none), and is not a human edit
        const was = this.restoredAdded.get(key);
        this.restoredAdded.delete(key);
        if (was) this.variantAdded.set(key, was);
      } else {
        this.variantAdded.set(key, { seq: this.seq, author: this.pendingAuthor });
      }
      const elements = this.elementsOf(c.screen, c.variant);
      if (!elements) continue;
      const dst = `${c.screen}/${c.variant}/`;
      const src = c.copyOf === undefined ? undefined : `${c.copyOf}/`;
      if (src !== undefined && src !== dst) {
        this.copyRecords(src, dst);
        const [fs, fv] = c.copyOf!.split("/") as [string, string];
        result.ops.push({ t: "copy", from: { screen: fs, variant: fv }, to: { screen: c.screen, variant: c.variant } });
        result.copied.push({ screen: c.screen, variant: c.variant });
      }
      result.added.push({ screen: c.screen, variant: c.variant });
      elements.forEach((m, id) => this.plain.set(dst + id, elementToPlain(m)));
      const canvas = getVariant(this.ydoc, c.screen, c.variant)?.get("canvas");
      if (canvas instanceof Y.Map) this.canvasPlain.set(`${c.screen}/${c.variant}`, readCanvas(canvas));
    }
    for (const prefix of removed) {
      this.dropRecords(prefix);
      const [s, v] = prefix.split("/").filter((x) => x !== "") as [string, string | undefined];
      result.ops.push(v === undefined ? { t: "drop", screen: s } : { t: "drop", screen: s, variant: v });
    }
    return result;
  }

  private copyRecords(src: string, dst: string): void {
    for (const map of [this.elementEdits, this.humanEdits]) {
      for (const [k, v] of [...map]) if (k.startsWith(src) && !map.has(dst + k.slice(src.length))) map.set(dst + k.slice(src.length), v);
    }
    for (const [k, v] of [...this.humanDeleted]) {
      const to = dst + k.slice(src.length);
      if (!k.startsWith(src) || this.humanDeleted.has(to)) continue;
      this.humanDeleted.set(to, v);
      this.humanDeleteKeys.add(to);
    }
  }

  private dropRecords(prefix: string): void {
    for (const map of [this.elementEdits, this.humanEdits, this.plain, this.humanDeleted, this.pending] as Array<Map<string, unknown>>) {
      for (const k of [...map.keys()]) if (k.startsWith(prefix)) map.delete(k);
    }
    for (const k of [...this.humanDeleteKeys]) if (k.startsWith(prefix)) this.humanDeleteKeys.delete(k);
    for (const k of [...this.variantAdded.keys()]) if (`${k}/`.startsWith(prefix)) this.variantAdded.delete(k);
    for (const k of [...this.canvasPlain.keys()]) if (`${k}/`.startsWith(prefix)) this.canvasPlain.delete(k);
    this.canvasTouched.forEach((k) => {
      if (`${k}/`.startsWith(prefix)) this.canvasTouched.delete(k);
    });
  }

  /** `base` is older than this process's load of the doc: memory-only records (human deletes, variant authors) do not reach back that far. */
  baseBeforeLoad(base: number): boolean {
    return base < this.loadSeq;
  }

  /** Of the variants of `screenId` named by `variantIds`, those a human added after `base` (the LLM never saw them). */
  humanVariantsAddedSince(screenId: string, variantIds: readonly string[], base: number): string[] {
    // the records are memory-only: a base from before the load cannot be trusted
    if (this.baseBeforeLoad(base)) return [...variantIds];
    return variantIds.filter((id) => {
      const added = this.variantAdded.get(`${screenId}/${id}`);
      return added !== undefined && added.seq > base && isHumanAuthor(added.author);
    });
  }

  /** §6.1: a pending suggestion whose `before` elements this transaction changed, or whose container it removed, becomes stale (origin `system`). */
  private markStale(): void {
    const removed = this.pendingRemoved.length > 0;
    if (this.pending.size === 0 && !removed) return;
    const stale = readSuggestions(this.ydoc).filter(
      (s) =>
        s.status === "pending" &&
        ((removed && !getVariant(this.ydoc, s.screen, s.variant)) ||
          (Object.keys(s.before).some((id) => this.pending.has(`${s.screen}/${s.variant}/${id}`)) && isSuggestionStale(this.ydoc, s))),
    );
    if (stale.length === 0) return;
    const map = this.ydoc.getMap<Y.Map<unknown>>("suggestions");
    this.ydoc.transact(() => {
      for (const s of stale) map.get(s.id)?.set("status", "stale");
    }, "system");
  }

  private elementsOf(screenId: string, variantId: string) {
    const variant = getVariant(this.ydoc, screenId, variantId);
    return variant ? getVariantElements(variant) : undefined;
  }

  /** Elements a human deleted after `base` in this variant: their last plain state and the delete. */
  humanDeletedSince(screenId: string, variantId: string, base: number): Array<{ element: Element; edit: ElementEdit }> {
    const prefix = `${screenId}/${variantId}/`;
    const out: Array<{ element: Element; edit: ElementEdit }> = [];
    for (const [key, d] of this.humanDeleted) if (key.startsWith(prefix) && d.edit.seq > base) out.push(d);
    return out;
  }

  /** D11: human changes (also deletes) after `base` to the elements under a key prefix: `<screen>/` or `<screen>/<variant>/`. */
  humanEditsUnder(prefix: string, base: number): Array<{ key: string; edit: ElementEdit }> {
    const out: Array<{ key: string; edit: ElementEdit }> = [];
    for (const [key, edit] of this.humanEdits) if (key.startsWith(prefix) && edit.seq > base) out.push({ key, edit });
    return out;
  }

  /** D11: human changes after `base` to the part instances of `partId` on screens (present or deleted by a human). */
  humanEditsOnInstances(partId: string, base: number): Array<{ key: string; edit: ElementEdit }> {
    const out: Array<{ key: string; edit: ElementEdit }> = [];
    for (const [key, edit] of this.humanEdits) {
      if (edit.seq <= base || key.startsWith("@part:")) continue;
      const [s, v, id] = key.split("/") as [string, string, string];
      const m = this.elementsOf(s, v)?.get(id);
      const el = m ? elementToPlain(m) : this.humanDeleted.get(key)?.element;
      if (el?.type === PART_TYPE && el.props.partId === partId) out.push({ key, edit });
    }
    return out;
  }

  /** Who made a transaction: `llm:<session>`, a `human:<id>` origin, or the user id of a WS socket. */
  private authorOf(origin: unknown): string {
    if (typeof origin === "string") {
      if (origin.startsWith("llm:")) return origin;
      if (origin.startsWith("human:")) return origin.slice("human:".length) || "human";
      return "human";
    }
    if (isReplay(origin)) return indexAuthor(origin.replay.authorId);
    if (origin !== null && typeof origin === "object") {
      // the `user` of the sync URL first, then the awareness of the socket
      const user = this.sync.users.get(origin as WebSocket);
      if (user) return user;
      const ids = this.sync.conns.get(origin as WebSocket);
      if (ids) {
        const states = this.sync.awareness.getStates();
        for (const cid of ids) {
          const st = states.get(cid);
          // a browser socket is always a human: an id that is not a plain id (`llm:x`) becomes `anon`
          if (isAwarenessState(st) && st.user.kind === "human" && st.user.id) return USER_ID.test(st.user.id) ? st.user.id : "anon";
        }
      }
    }
    return "human";
  }

  /** The last transaction that touched this element, any author; undefined if none since the host started. */
  elementEdit(screenId: string, variantId: string, id: string): ElementEdit | undefined {
    return this.elementEdits.get(`${screenId}/${variantId}/${id}`);
  }

  /** The seq of the last human change to the canvas of a container since the host started, if any. */
  lastHumanCanvasSeq(container: string): number | undefined {
    return this.humanCanvas.get(container);
  }

  /** D11: the last human change to this element (also a delete); undefined if none since the host started. */
  lastHumanEdit(screenId: string, variantId: string, id: string): ElementEdit | undefined {
    return this.humanEdits.get(`${screenId}/${variantId}/${id}`);
  }

  // ---- history layer (M5): origin kinds, calls, entries, storage ----

  /** Plain copies of every element and canvas, on construction (the doc may be loaded from storage). */
  private seedPlain(): void {
    const each = (container: string, v: Y.Map<unknown>): void => {
      const els = v.get("elements");
      if (els instanceof Y.Map) (els as Y.Map<Y.Map<unknown>>).forEach((m, id) => this.plain.set(`${container}/${id}`, elementToPlain(m)));
      const canvas = v.get("canvas");
      if (canvas instanceof Y.Map) this.canvasPlain.set(container, readCanvas(canvas));
    };
    for (const [sid, s] of this.ydoc.getMap<Y.Map<unknown>>("screens")) {
      const variants = s.get("variants");
      if (variants instanceof Y.Map) (variants as Y.Map<Y.Map<unknown>>).forEach((v, vid) => each(`${sid}/${vid}`, v));
    }
    for (const [pid, p] of this.ydoc.getMap<Y.Map<unknown>>("parts")) each(`${partContainerId(pid)}/${PART_VARIANT}`, p);
  }

  /** The in-memory element index as the store had it (`element_edits`), before the rows after `element_edits_seq` are replayed. */
  restoreIndex(rows: ReadonlyArray<{ screenId: string; variantId: string; elementId: string; lastSeq: number; lastAuthorId: string; lastHumanSeq: number | null }>): void {
    for (const r of rows) {
      const key = `${r.screenId}/${r.variantId}/${r.elementId}`;
      this.elementEdits.set(key, { seq: r.lastSeq, author: indexAuthor(r.lastAuthorId), kind: "update" });
      if (r.lastHumanSeq !== null) {
        this.humanEdits.set(key, { seq: r.lastHumanSeq, author: r.lastAuthorId.startsWith("llm:") ? "human" : indexAuthor(r.lastAuthorId), kind: "update" });
      }
    }
  }

  /** Applies stored rows the derived tables do not reflect yet, through the observers (spec 12 "Yjs wins"), then writes those tables. */
  replayRows(rows: ReadonlyArray<UpdateRow>, lastSeq: number): void {
    this.replaying = true;
    try {
      for (const r of rows) Y.applyUpdate(this.ydoc, r.update, { replay: r } satisfies ReplayOrigin);
    } finally {
      this.replaying = false;
    }
    this.seq = lastSeq;
    this.rec.commitReplay(lastSeq);
  }

  /** Runs `fn` so every update it makes is stored with origin kind `kind` (restore, undo, file_import, ...). */
  withKind<T>(kind: OriginKind, fn: () => T): T {
    this.kindStack.push(kind);
    try {
      return fn();
    } finally {
      this.kindStack.pop();
    }
  }

  /**
   * An MCP call starts: the open entry closes; what `author` changes until `endCall` is one entry with `summary`.
   * `kind` null: each row's own kind decides (edit_elements: `llm_edit`; manage_*: variant copy, delete or system).
   * Returns the id to give `endCall`.
   */
  beginCall(author: string, kind: OriginKind | null, summary: string | null, sessionId?: string | null): number {
    return this.rec.beginCall(storeAuthorId(author), kind, summary, sessionId ?? this.sessionId);
  }

  /** Ends the call: its buffered rows are written and the entry is closed. */
  endCall(id: number): void {
    this.rec.endCall(id);
  }

  /** `beginCall` + `fn` + `endCall` (also when `fn` throws). */
  withCall<T>(author: string, kind: OriginKind | null, summary: string | null, fn: () => T): T {
    const id = this.beginCall(author, kind, summary);
    try {
      return fn();
    } finally {
      this.endCall(id);
    }
  }

  /** The LLM client name behind an author id (`llm:<slug>`): sets the display name of its user. */
  nameLlm(author: string, clientName: string | undefined): void {
    if (!clientName || this.llmNames.get(author) === clientName) return;
    this.llmNames.set(author, clientName);
    if (this.store && !this.store.isClosed) this.store.upsertUser({ id: author, kind: "llm", displayName: llmDisplayName(clientName) });
  }

  private readonly disposers: Array<() => void> = [];
  private readonly knownHumans = new Map<string, string>();

  /** Human users are upserted from awareness name and colour (D22). */
  private noteHuman(u: { id: string; name: string; color: string }): void {
    const store = this.store;
    if (!store || store.isClosed || !u.id || !u.name || !USER_ID.test(u.id)) return;
    const sig = `${u.name}|${u.color}`;
    if (this.knownHumans.get(u.id) === sig) return;
    this.knownHumans.set(u.id, sig);
    try {
      store.upsertUser({ id: `human:${u.id}`, kind: "human", displayName: u.name, color: u.color });
    } catch {
      // history keeps working with the name it had
    }
  }

  private ensureStoreUser(id: string): void {
    const store = this.store;
    if (!store) return;
    if (id.startsWith("llm:")) {
      store.ensureUser({ id, kind: "llm", displayName: llmDisplayName(this.llmNames.get(id) ?? (id === "llm:mcp" ? undefined : id.slice(4))) });
      return;
    }
    const bare = indexAuthor(id);
    const st = this.online().find((o) => o.state.user.kind === "human" && o.state.user.id === bare);
    store.ensureUser({ id, kind: "human", displayName: st?.state.user.name ?? (id === "human:local" ? "Local owner" : "Someone"), color: st?.state.user.color ?? null });
  }

  private kindFor(origin: unknown, hasEdits: boolean, authorId: string, structure: StructureResult): OriginKind {
    const forced = this.kindStack[this.kindStack.length - 1];
    const applied = this.suggestionApplied;
    if (forced) return forced;
    const call = this.rec.activeCall;
    if (call?.kind && call.authorId === authorId) return call.kind;
    if (structure.removed) return "structure_delete";
    if (structure.copied.length > 0) return "variant_copy";
    if (origin === "system" || !hasEdits) return "system";
    if (applied) return "suggestion_apply";
    return authorId.startsWith("llm:") ? "llm_edit" : "edit";
  }

  private finishUpdate(
    update: Uint8Array,
    origin: unknown,
    replayRow: UpdateRow | undefined,
    structure: StructureResult,
    ops: WriteOp[],
    touched: RecordInput["touched"],
  ): void {
    const canvases: RecordInput["canvases"] = [];
    for (const c of this.canvasTouched) {
      const [s, v] = plainCanvasKey(c);
      const m = getVariant(this.ydoc, s, v)?.get("canvas");
      if (!(m instanceof Y.Map)) {
        this.canvasPlain.delete(c);
        continue;
      }
      const after = readCanvas(m);
      const before = this.canvasPlain.get(c);
      this.canvasPlain.set(c, after);
      if (before && JSON.stringify(before) !== JSON.stringify(after)) canvases.push({ container: c, before, after });
    }
    this.canvasTouched = new Set();
    if (replayRow) {
      this.suggestionApplied = false;
      const entry = this.store && this.docId ? this.store.entryAt(this.docId, replayRow.seq, replayRow.authorId)?.entry : undefined;
      this.rec.replay(entry, { ops, touched, canvases });
      return;
    }
    const authorId = origin === "system" ? this.lastStoreAuthor : storeAuthorId(this.authorOf(origin));
    if (!authorId.startsWith("llm:")) for (const c of canvases) this.humanCanvas.set(c.container, this.seq);
    const hasEdits = touched.length > 0 || canvases.length > 0;
    const kind = this.kindFor(origin, hasEdits, authorId, structure);
    this.suggestionApplied = false;
    if (origin !== "system") this.lastStoreAuthor = authorId;
    const call = this.rec.activeCall;
    const sessionId = authorId.startsWith("llm:") ? ((call && call.authorId === authorId ? call.sessionId : null) ?? this.sessionId) : null;
    const drop = ops.find((o) => o.t === "drop");
    const copied = structure.copied[0];
    const hint = hasEdits
      ? undefined
      : copied
        ? { screen: copied.screen, variant: structure.copied.every((c) => c.screen === copied.screen && c.variant === copied.variant) ? copied.variant : null }
        : drop && drop.t === "drop"
          ? { screen: drop.screen, variant: drop.variant ?? null }
          : undefined;
    this.rec.record({ seq: this.seq, update, authorId, kind, sessionId, at: Date.now(), touched, canvases, ops, ...(hint ? { hint } : {}) });
    this.mirror?.schedule();
  }

  /** A full-state checkpoint at the current seq (buffered rows are written first). Undefined without a store. */
  addCheckpoint(name: string | null, authorId: string, kind: CheckpointKind, pinned = false): string | undefined {
    const store = this.store;
    if (!store || !this.docId) return undefined;
    this.rec.flush();
    this.ensureStoreUser(authorId);
    return store.addCheckpoint({ docId: this.docId, name, authorId, kind, pinned, atSeq: this.seq, state: Y.encodeStateAsUpdate(this.ydoc) });
  }

  /** The doc as it was after update `seq` (storage; buffered rows are written first). Throws NotUndoable when compacted away. */
  rebuildAt(seq: number): Y.Doc {
    if (!this.store || !this.docId) throw new Error("this doc is not stored");
    this.rec.flush();
    return this.store.rebuildAt(this.docId, seq);
  }

  /**
   * The seq to hand out as an LLM `base` (D11): the buffered rows are persisted first, so a crash can never
   * reuse a seq that a client already holds.
   */
  get baseSeq(): number {
    this.rec.flush();
    return this.seq;
  }

  /** Writes buffered rows and mirror files now (shutdown). */
  flush(): void {
    this.rec.flush();
    this.mirror?.writeNow();
  }

  /** Mirror files edited outside the app (D54, OQ-76). */
  mirrorChanged(): MirrorChange[] {
    return this.mirror?.changed() ?? [];
  }

  /** Import = `applyWf` with kind `file_import` by the human; the file stays as it is (diagnostics come back when the text is invalid). */
  importMirror(path: string, userId: string, force = false): MirrorImportResult {
    const change = this.mirror?.changed().find((c) => c.path === path);
    if (!this.mirror || !change) return { ok: false, error: "that file is not marked as changed" };
    const text = this.mirror.read(path);
    if (text === undefined) return { ok: false, error: "the file cannot be read" };
    const origin = `human:${userId}`;
    if (!force) {
      // 3-way merge: base = the file as the app wrote it (the doc at `synced_update_seq`), theirs = the file, ours = now
      const merged = this.mergeMirror(change, text, origin);
      if (!merged.ok) return merged;
      this.mirror.markImported(path);
      return merged;
    }
    const r = this.withKind("file_import", () => applyWf(this.ydoc, change.screen, change.variant, text, origin));
    if (!r.ok) return { ok: false, diagnostics: r.diagnostics, formatted: r.formatted };
    this.mirror.markImported(path);
    return { ok: true };
  }

  private mergeMirror(change: MirrorChange, text: string, origin: string): MirrorImportResult {
    const store = this.store;
    const row = store && this.docId ? store.mirrorFiles(this.docId).find((r) => r.screenId === change.screen && r.variantId === change.variant) : undefined;
    const needsConfirm = (why: string): MirrorImportResult => ({
      ok: false,
      needsConfirm: true,
      error: `${why}; importing the whole file would overwrite changes made since it was written. Replace anyway?`,
    });
    if (!row) return needsConfirm("the version this file was written from is unknown");
    let base: Y.Doc;
    try {
      base = this.rebuildAt(row.seq);
    } catch {
      return needsConfirm("the version this file was written from is no longer stored (compacted)");
    }
    const baseVariant = getVariant(base, change.screen, change.variant);
    const variant = getVariant(this.ydoc, change.screen, change.variant);
    if (!baseVariant || !variant) return needsConfirm("the screen of this file changed since it was written");
    const v = validateWf(text);
    if (!v.ok) return { ok: false, diagnostics: v.diagnostics, formatted: v.formatted };
    const baseGen = generateFor(base, change.screen, change.variant);
    const baseParsed = parseWf(baseGen.text).elements;
    const inlinedLines = new Set(baseGen.lines.filter((l) => l.instanceId !== undefined).map((l) => l.line));
    const asElement = (p: ParsedElement, id: string, order: string): Element => ({
      id,
      type: p.type,
      x: p.x,
      y: p.y,
      ...(p.w !== undefined ? { w: p.w } : {}),
      ...(p.h !== undefined ? { h: p.h } : {}),
      layer: p.layer,
      order,
      props: { ...p.props, flags: [...p.props.flags] },
      createdBy: "",
      createdAt: 0,
    });
    // the lines inlined from a part are read-only: the lines of the file that still equal them are not part of the merge
    const inlined = matchStageOne(
      baseParsed.filter((p) => inlinedLines.has(p.line)).map((p, i) => asElement(p, `inl${i}`, "")),
      v.parsed.elements,
    );
    const inlinedParsed = new Set(inlined.map(([, p]) => p));
    const theirParsed = v.parsed.elements.filter((p) => !inlinedParsed.has(p));
    const baseEls = listElements(getVariantElements(baseVariant)).filter((e) => e.type !== PART_TYPE);
    const match = matchElements(baseEls, theirParsed);
    const taken = allIds(this.ydoc);
    const idOf = new Map<ParsedElement, string>(match.matched.map(([id, p]) => [p, id]));
    for (const p of match.added) {
      const id = newId((c) => taken.has(c));
      taken.add(id);
      idOf.set(p, id);
    }
    const theirs = theirParsed.map((p, i) => asElement(p, idOf.get(p)!, String(i).padStart(8, "0")));
    const ops = diffToOps(baseEls, theirs);
    const skipped: Array<{ id: string; reason: string }> = [];
    const apply: EditOp[] = [];
    for (const op of ops) {
      if (op.op === "add") {
        apply.push(op);
        continue;
      }
      const edit = this.elementEdit(change.screen, change.variant, op.id);
      if (edit && edit.seq > row.seq) skipped.push({ id: op.id, reason: `${op.op} skipped: changed since the file was written (seq ${edit.seq})` });
      else apply.push(op);
    }
    // the canvas: taken over only when nobody changed it since
    const baseCanvas = getVariantCanvas(baseVariant);
    const nowCanvas = getVariantCanvas(variant);
    const fileCanvas = v.parsed.canvas;
    const canvasKeys: Array<"preset" | "w" | "h" | "style"> = v.parsed.styleDeclared ? ["preset", "w", "h", "style"] : ["preset", "w", "h"];
    const canvasChanged = v.parsed.canvasDeclared || v.parsed.styleDeclared ? canvasKeys.some((k) => baseCanvas[k] !== fileCanvas[k]) : false;
    const canvasFree = JSON.stringify(baseCanvas) === JSON.stringify(nowCanvas);
    if (canvasChanged && !canvasFree) skipped.push({ id: "canvas", reason: "canvas skipped: changed since the file was written" });
    const result: { applied: number; skipped: typeof skipped } = { applied: 0, skipped };
    this.withKind("file_import", () => {
      this.ydoc.transact(() => {
        if (canvasChanged && canvasFree) {
          const cm = variant.get("canvas") as Y.Map<unknown>;
          if (v.parsed.canvasDeclared) {
            for (const k of ["preset", "w", "h"]) if (!(k in fileCanvas)) cm.delete(k);
            for (const k of ["preset", "w", "h"] as const) {
              const val = fileCanvas[k];
              if (val !== undefined && cm.get(k) !== val) cm.set(k, val);
            }
          }
          if (v.parsed.styleDeclared && fileCanvas.style !== undefined && cm.get("style") !== fileCanvas.style) cm.set("style", fileCanvas.style);
          result.applied++;
        }
        const r = applyOps(this.ydoc, change.screen, change.variant, apply, origin);
        for (const o of r.outcomes) {
          if (o.error) skipped.push({ id: (apply[o.index] as { id?: string }).id ?? "", reason: `${o.op} failed: ${o.error.message}` });
          else result.applied++;
        }
      }, origin);
    });
    return skipped.length > 0 ? { ok: true, merged: { applied: result.applied, skipped } } : { ok: true };
  }

  /** Ignore = the file is written again from the model. */
  ignoreMirror(path: string): boolean {
    return this.mirror?.ignore(path) ?? false;
  }

  /** The warning every MCP result carries when this process runs without saving (another process owns the data dir). */
  get warning(): string | undefined {
    return this.store?.warning ?? this.rec.warning;
  }

  /** Every awareness state with a `user`: the humans' tabs and the LLM. */
  online(): OnlineState[] {
    const out: OnlineState[] = [];
    for (const [clientId, state] of this.sync.awareness.getStates()) if (isAwarenessState(state)) out.push({ clientId, state });
    return out;
  }

  /** The human whose awareness changed last (still connected), or undefined. */
  lastHuman(): OnlineState | undefined {
    const states = this.sync.awareness.getStates();
    for (let i = this.humanClients.length - 1; i >= 0; i--) {
      const clientId = this.humanClients[i]!;
      const state = states.get(clientId);
      if (isAwarenessState(state) && state.user.kind === "human") return { clientId, state };
    }
    return undefined;
  }

  /**
   * The LLM's awareness state (own clientID, synced to every socket). Sets `activeAt` to now; `patch`
   * changes screen, variant and selection (plain ids), the rest stays as it was.
   */
  touchLlm(
    patch: { screen?: string; variant?: string; selection?: string[]; working?: boolean; note?: string | null; listening?: boolean } = {},
  ): void {
    const cur = this.sync.awareness.getLocalState() as Partial<LlmAwareness> | null;
    // a change of `listening` alone (the grace timer) is no tool call: `activeAt` stays
    const onlyListening = patch.listening !== undefined && Object.keys(patch).length === 1 && cur?.activeAt !== undefined;
    const next: LlmAwareness = {
      user: { ...LLM_USER },
      screen: patch.screen ?? cur?.screen ?? "",
      variant: patch.variant ?? cur?.variant ?? "",
      selection: patch.selection ?? cur?.selection ?? [],
      cursor: null,
      dragging: null,
      activeAt: onlyListening ? cur!.activeAt! : Date.now(),
      working: patch.working ?? cur?.working ?? false,
      listening: patch.listening ?? cur?.listening ?? false,
    };
    // the note belongs to a working status: `null` or going idle clears it, other calls keep it
    const note = patch.note === null || next.working === false ? undefined : (patch.note ?? cur?.note);
    if (note) next.note = note;
    this.sync.awareness.setLocalState(next);
  }

  /** number of connected WebSocket clients (browser tabs) */
  get clients(): number {
    return this.sync.conns.size;
  }
}

function isWildcard(host: string): boolean {
  return host === "0.0.0.0" || host === "::" || host === "";
}

/** IPv4 addresses of the non-internal network interfaces. */
function nonInternalIPv4(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const i of list ?? []) if (i.family === "IPv4" && !i.internal) out.push(i.address);
  }
  return out;
}

export interface DocHostOptions {
  /** preferred port (D60); default 7357 */
  port?: number;
  webRoot?: string;
  /** D64: default `0.0.0.0` (all interfaces); tests pass `127.0.0.1` */
  bindHost?: string;
  token?: string;
  /** SQLite store (spec 12); default: a fresh `:memory:` store, closed with the host. The caller closes a store it passes. */
  store?: Store;
  /** id of this `cw mcp` process: `doc_updates.session_id` of the LLM rows */
  session?: string;
  /** write `.wf` mirror files (default: when the store is a file) */
  mirror?: boolean;
  /** debounce of the mirror writes, ms (default 1000) */
  mirrorDebounceMs?: number;
  /** `fs.watch` the mirror dir (default true) */
  mirrorWatch?: boolean;
  /** `/rpc` + `/ctl` routes for followers (D19); set by the process role */
  rpc?: RpcRoutes;
  /** wait this long for the previous host to free the port before taking another (handover successor) */
  retryPortMs?: number;
  /** this host took over from a host that handed over (D61: the share starts off) */
  cameFromHandover?: boolean;
}

/** Why the host is going away: the share module stops its Funnel in both cases. */
export type ShutdownReason = "handover" | "exit";

/** Holds a Y.Doc per document and, once started, the HTTP/WS server (spec 2, M1 skeleton). */
export class DocHost {
  private readonly docs = new Map<string, HostedDoc>();
  private readonly shutdownHooks: Array<(reason: ShutdownReason) => void | Promise<void>> = [];
  private http: RunningHttp | undefined;
  private starting: Promise<RunningHttp> | undefined;
  private ownStore: Store | undefined;

  /** the temporary public link (D56, D59, D61) */
  readonly share: Share;

  constructor(private readonly opts: DocHostOptions = {}) {
    if (opts.store) opts.store.onClose(() => this.flush());
    this.share = new Share({
      target: {
        has: (name) => this.docs.has(name) || this.loadStored(name),
        sync: (name) => this.docs.get(name)?.sync,
      },
      ...(opts.webRoot !== undefined ? { webRoot: opts.webRoot } : {}),
      ...(opts.cameFromHandover ? { cameFromHandover: true } : {}),
    });
    // D61: the public link never outlives this host, and never moves to the next one
    this.onShutdown(async (reason) => {
      await this.share.stop(reason === "handover" ? "handover" : "user");
    });
  }

  /** The store of this host (a `:memory:` one is made on first use). */
  get store(): Store {
    if (this.opts.store) return this.opts.store;
    if (!this.ownStore) {
      this.ownStore = new Store(":memory:");
      this.ownStore.onClose(() => this.flush());
    }
    return this.ownStore;
  }

  /** Writes every doc's buffered rows and mirror files now (shutdown, signals). */
  flush(): void {
    for (const doc of this.docs.values()) {
      try {
        doc.flush();
      } catch {
        // the next doc still gets its turn
      }
    }
  }

  /** The warning to put in every MCP result (this process does not save), if any. */
  get warning(): string | undefined {
    const store = this.store.warning;
    if (store) return store;
    for (const doc of this.docs.values()) if (doc.warning) return doc.warning;
    return undefined;
  }

  has(name: string): boolean {
    return this.docs.has(name);
  }

  get(name: string): HostedDoc | undefined {
    return this.docs.get(name);
  }

  names(): string[] {
    return [...this.docs.keys()];
  }

  /** The doc, created if new (D66: one screen `Screen 1`, variant `main`, phone, clean style). */
  ensureDoc(name: string): HostedDoc {
    if (!isValidDocName(name)) throw new Error(`invalid doc name "${name}" (use letters, digits, . _ -, max 64)`);
    const existing = this.docs.get(name);
    if (existing) return existing;
    const store = this.store;
    const base = { store, ...(this.opts.session ? { sessionId: this.opts.session } : {}) };
    const stored = store.loadDoc(name);
    let hosted: HostedDoc;
    if (stored) {
      const { meta, baseState, updates } = stored;
      const ydoc = new Y.Doc();
      if (baseState) Y.applyUpdate(ydoc, baseState);
      for (const u of updates) if (u.seq <= meta.elementEditsSeq) Y.applyUpdate(ydoc, u.update);
      hosted = new HostedDoc(name, ydoc, { ...base, docId: meta.id, lastEntry: store.lastEntry(meta.id) });
      hosted.seq = meta.elementEditsSeq;
      hosted.restoreIndex(store.elementEdits(meta.id));
      const rest = updates.filter((u) => u.seq > meta.elementEditsSeq);
      if (rest.length > 0) hosted.replayRows(rest, meta.lastSeq);
      hosted.seq = meta.lastSeq;
      hosted.loadSeq = meta.lastSeq;
    } else {
      const ydoc = createDoc(name);
      addScreen(ydoc, { name: "Screen 1" });
      const row = store.createDoc({ name, baseState: Y.encodeStateAsUpdate(ydoc) });
      hosted = new HostedDoc(name, ydoc, { ...base, docId: row.id });
      hosted.addCheckpoint("Start", LOCAL_OWNER, "manual");
    }
    this.docs.set(name, hosted);
    // D24: an auto checkpoint every 10 minutes of activity
    hosted.onDispose(startAutoCheckpoints(hosted));
    if (store.persistent && store.home && this.opts.mirror !== false) {
      hosted.mirror = new Mirror({
        store,
        docId: hosted.docId!,
        docName: name,
        ydoc: hosted.ydoc,
        root: store.home,
        seq: () => hosted.seq,
        ...(this.opts.mirrorDebounceMs !== undefined ? { debounceMs: this.opts.mirrorDebounceMs } : {}),
        ...(this.opts.mirrorWatch !== undefined ? { watch: this.opts.mirrorWatch } : {}),
      });
      hosted.mirror.start();
    }
    return hosted;
  }

  private loadStored(name: string): boolean {
    try {
      if (!isValidDocName(name) || !this.store.getDoc(name)) return false;
      this.ensureDoc(name);
      return true;
    } catch {
      return false;
    }
  }

  /** true when this host took over from a host that handed over (so the share starts `off`, D61) */
  get cameFromHandover(): boolean {
    return this.opts.cameFromHandover === true;
  }

  /** Registers a hook that runs before a graceful host exit or handover (the share stops its Funnel here). */
  onShutdown(fn: (reason: ShutdownReason) => void | Promise<void>): void {
    this.shutdownHooks.push(fn);
  }

  /** Runs the shutdown hooks one after the other; a failing hook does not stop the next. */
  async runShutdownHooks(reason: ShutdownReason): Promise<void> {
    for (const fn of this.shutdownHooks) {
      try {
        await fn(reason);
      } catch {
        // the host is going away anyway
      }
    }
  }

  /** Starts HTTP + WS (at host start, or on first use when there is no role). */
  ensureServer(): Promise<RunningHttp> {
    if (this.http) return Promise.resolve(this.http);
    this.starting ??= startHttp({
      ...(this.opts.rpc ? { rpc: this.opts.rpc } : {}),
      ...(this.opts.retryPortMs !== undefined ? { retryPortMs: this.opts.retryPortMs } : {}),
      port: this.opts.port ?? DEFAULT_PORT,
      ...(this.opts.webRoot !== undefined ? { webRoot: this.opts.webRoot } : {}),
      ...(this.opts.bindHost !== undefined ? { bindHost: this.opts.bindHost } : {}),
      ...(this.opts.token !== undefined ? { token: this.opts.token } : {}),
      api: createApi(this),
      target: {
        // a doc that is in the store but not loaded yet (a tab reconnecting to a new host after a handover) is loaded now
        has: (docId) => this.docs.has(docId) || this.loadStored(docId),
        connect: (ws: WebSocket, req: IncomingMessage, docId: string) => this.docs.get(docId)?.sync.connect(ws, userOf(req)),
      },
    }).then(
      (h) => {
        this.http = h;
        return h;
      },
      (e) => {
        this.starting = undefined;
        throw e;
      },
    );
    return this.starting;
  }

  /** `http://127.0.0.1:<port>/?doc=<docId>&token=<token>` for the local browser; the server must be running. */
  url(name: string): string {
    if (!this.http) throw new Error("server not started");
    const { host } = this.http;
    return this.urlFor(isWildcard(host) ? "127.0.0.1" : host, name);
  }

  /** D64: one URL per non-internal IPv4 address the server listens on (empty when bound to loopback only). */
  lanUrls(name: string): string[] {
    if (!this.http) throw new Error("server not started");
    const { host } = this.http;
    const addrs = nonInternalIPv4();
    return (isWildcard(host) ? addrs : addrs.filter((a) => a === host)).map((a) => this.urlFor(a, name));
  }

  private urlFor(host: string, name: string): string {
    const { port, token } = this.http!;
    return `http://${host}:${port}/?doc=${encodeURIComponent(name)}&token=${encodeURIComponent(token)}`;
  }

  get running(): RunningHttp | undefined {
    return this.http;
  }

  async close(): Promise<void> {
    await this.share.stop("user");
    const http = this.http ?? (await this.starting?.catch(() => undefined));
    this.http = undefined;
    this.starting = undefined;
    await http?.close();
    this.flush();
    for (const doc of this.docs.values()) {
      doc.dispose();
      doc.sync.destroy();
    }
    this.docs.clear();
    this.ownStore?.close();
    this.ownStore = undefined;
  }
}

const USER_ID = /^[A-Za-z0-9._-]{1,64}$/;

/** The `user` of the sync URL (`&user=<id>`), when it is a plain id. */
function userOf(req: IncomingMessage): string | undefined {
  try {
    const u = new URL(req.url ?? "/", "http://localhost").searchParams.get("user");
    return u !== null && USER_ID.test(u) ? u : undefined;
  } catch {
    return undefined;
  }
}
