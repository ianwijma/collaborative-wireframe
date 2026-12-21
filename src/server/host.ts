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
  createDoc,
  effectiveMain,
  elementToPlain,
  getVariant,
  getVariantElements,
  partContainerId,
  plainToElement,
  readCanvas,
  sortedVariantIds,
  writeCanvas,
} from "../model/doc.js";
import type { Canvas, Element } from "../model/types.js";
import { LLM_USER, type AwarenessState, type LlmAwareness } from "../model/presence.js";
import { startHttp, type RunningHttp } from "./http.js";
import { DEFAULT_PORT } from "./port.js";
import { SyncDoc } from "./sync.js";

export const DEFAULT_DOC = "default";
const DOC_NAME = /^[A-Za-z0-9._-]{1,64}$/;

export function isValidDocName(name: string): boolean {
  return DOC_NAME.test(name);
}

/** R5: how many human delete records are kept for stale-base rejection */
export const MAX_HUMAN_DELETES = 1000;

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

/** One document: the Y.Doc served to WS clients and edited by the MCP tools, plus its seq. */
export class HostedDoc {
  /** in-memory counter, +1 per transaction with changes, any origin (OQ-32) */
  seq = 0;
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
  ) {
    this.sync = new SyncDoc(ydoc);
    for (const c of readComments(ydoc)) this.commentShadow.set(c.id, { status: c.status, assignee: c.assignee, replies: new Set(c.replies.map(replyKey)) });
    for (const m of ydoc.getMap<Y.Map<unknown>>("suggestions").values()) this.suggestionShadow.set(m.get("id") as string, resolvedSuggestionStatus(m));
    ydoc.getMap("comments").observeDeep((_events, tr) => this.scanComments(tr.origin));
    ydoc.getMap("suggestions").observeDeep((_events, tr) => this.scanComments(tr.origin));
    // observers run first, `pending` still holds the elements this transaction touched
    for (const id of ydoc.getMap("screens").keys()) this.touchedScreens.add(id);
    this.refreshShadows();
    ydoc.on("afterTransaction", () => {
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
        }
      }
    });
    ydoc.on("update", () => {
      this.seq++;
      this.applyStructure();
      for (const [key, kind] of this.pending) {
        const edit: ElementEdit = { seq: this.seq, author: this.pendingAuthor, kind };
        this.elementEdits.set(key, edit);
        if (isHumanAuthor(edit.author)) this.humanEdits.set(key, edit);
        const [s, v, id] = key.split("/") as [string, string, string];
        const m = kind === "delete" ? undefined : this.elementsOf(s, v)?.get(id);
        if (m) {
          this.plain.set(key, elementToPlain(m));
          this.humanDeleted.delete(key);
          this.humanDeleteKeys.delete(key);
        } else {
          const last = this.plain.get(key);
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
    });
    this.sync.awareness.on("change", ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }) => {
      const states = this.sync.awareness.getStates();
      for (const id of [...added, ...updated]) {
        const st = states.get(id);
        if (isAwarenessState(st) && st.user.kind === "human") {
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
      if (byLlm || prev === undefined || prev === status || s.author.kind !== "llm") continue;
      if (status === "applied" || status === "dismissed" || status === "stale") {
        this.pushEvent(`suggestion_${status}`, { suggestionId: s.id, ...(s.commentId ? { commentId: s.commentId } : {}) });
      }
    }
  }

  private pushEvent(kind: CommentEventKind, ref: { commentId?: string; suggestionId?: string }): void {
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
  dispose(): void {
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
  private applyStructure(): void {
    const added = this.pendingAdded;
    const removed = this.pendingRemoved;
    this.pendingAdded = [];
    this.pendingRemoved = [];
    if (added.length === 0 && removed.length === 0) return;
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
      if (src !== undefined && src !== dst) this.copyRecords(src, dst);
      elements.forEach((m, id) => this.plain.set(dst + id, elementToPlain(m)));
    }
    for (const prefix of removed) this.dropRecords(prefix);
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
  }

  /** Of the variants of `screenId` named by `variantIds`, those a human added after `base` (the LLM never saw them). */
  humanVariantsAddedSince(screenId: string, variantIds: readonly string[], base: number): string[] {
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
    if (origin !== null && typeof origin === "object") {
      const ids = this.sync.conns.get(origin as WebSocket);
      if (ids) {
        const states = this.sync.awareness.getStates();
        for (const cid of ids) {
          const st = states.get(cid);
          if (isAwarenessState(st) && st.user.kind === "human" && st.user.id) return st.user.id;
        }
      }
    }
    return "human";
  }

  /** The last transaction that touched this element, any author; undefined if none since the host started. */
  elementEdit(screenId: string, variantId: string, id: string): ElementEdit | undefined {
    return this.elementEdits.get(`${screenId}/${variantId}/${id}`);
  }

  /** D11: the last human change to this element (also a delete); undefined if none since the host started. */
  lastHumanEdit(screenId: string, variantId: string, id: string): ElementEdit | undefined {
    return this.humanEdits.get(`${screenId}/${variantId}/${id}`);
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
}

/** Holds a Y.Doc per document and, once started, the HTTP/WS server (spec 2, M1 skeleton). */
export class DocHost {
  private readonly docs = new Map<string, HostedDoc>();
  private http: RunningHttp | undefined;
  private starting: Promise<RunningHttp> | undefined;

  constructor(private readonly opts: DocHostOptions = {}) {}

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
    const ydoc = createDoc(name);
    addScreen(ydoc, { name: "Screen 1" });
    const hosted = new HostedDoc(name, ydoc);
    this.docs.set(name, hosted);
    return hosted;
  }

  /** Starts HTTP + WS on first use. */
  ensureServer(): Promise<RunningHttp> {
    if (this.http) return Promise.resolve(this.http);
    this.starting ??= startHttp({
      port: this.opts.port ?? DEFAULT_PORT,
      ...(this.opts.webRoot !== undefined ? { webRoot: this.opts.webRoot } : {}),
      ...(this.opts.bindHost !== undefined ? { bindHost: this.opts.bindHost } : {}),
      ...(this.opts.token !== undefined ? { token: this.opts.token } : {}),
      target: {
        has: (docId) => this.docs.has(docId),
        connect: (ws: WebSocket, _req: IncomingMessage, docId: string) => this.docs.get(docId)?.sync.connect(ws),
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
    const http = this.http ?? (await this.starting?.catch(() => undefined));
    this.http = undefined;
    this.starting = undefined;
    await http?.close();
    for (const doc of this.docs.values()) {
      doc.dispose();
      doc.sync.destroy();
    }
    this.docs.clear();
  }
}
