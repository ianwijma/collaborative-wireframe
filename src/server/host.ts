import type { IncomingMessage } from "node:http";
import { networkInterfaces } from "node:os";
import type { WebSocket } from "ws";
import type * as Y from "yjs";
import { addScreen, createDoc, elementToPlain, getVariant, getVariantElements } from "../model/doc.js";
import type { Element } from "../model/types.js";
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
  private pendingAuthor = "human";
  /** awareness client ids of humans, the one whose state changed last at the end */
  private readonly humanClients: number[] = [];

  constructor(
    readonly name: string,
    readonly ydoc: Y.Doc,
  ) {
    this.sync = new SyncDoc(ydoc);
    // Observers run before the "update" event of the same transaction: collect here, stamp there.
    ydoc.getMap("screens").observeDeep((events, tr) => {
      this.pendingAuthor = this.authorOf(tr.origin);
      for (const ev of events) {
        const path = ev.path as Array<string | number>;
        if (path[1] !== "variants" || path[3] !== "elements" || path.length < 4) continue;
        const prefix = `${String(path[0])}/${String(path[2])}/`;
        if (path.length === 4) {
          (ev as Y.YMapEvent<unknown>).keys.forEach((change, k) => {
            const key = prefix + k;
            this.pending.set(key, mergeKind(this.pending.get(key), change.action));
          });
        } else {
          const key = prefix + String(path[4]);
          this.pending.set(key, mergeKind(this.pending.get(key), "update"));
        }
      }
    });
    ydoc.on("update", () => {
      this.seq++;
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
  touchLlm(patch: { screen?: string; variant?: string; selection?: string[]; working?: boolean } = {}): void {
    const cur = this.sync.awareness.getLocalState() as Partial<LlmAwareness> | null;
    const next: LlmAwareness = {
      user: { ...LLM_USER },
      screen: patch.screen ?? cur?.screen ?? "",
      variant: patch.variant ?? cur?.variant ?? "",
      selection: patch.selection ?? cur?.selection ?? [],
      cursor: null,
      dragging: null,
      activeAt: Date.now(),
      working: patch.working ?? cur?.working ?? false,
    };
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
    for (const doc of this.docs.values()) doc.sync.destroy();
    this.docs.clear();
  }
}
