import type { IncomingMessage } from "node:http";
import type { WebSocket } from "ws";
import type * as Y from "yjs";
import { addScreen, createDoc } from "../model/doc.js";
import { startHttp, type RunningHttp } from "./http.js";
import { DEFAULT_PORT } from "./port.js";
import { SyncDoc } from "./sync.js";

export const DEFAULT_DOC = "default";
const DOC_NAME = /^[A-Za-z0-9._-]{1,64}$/;

export function isValidDocName(name: string): boolean {
  return DOC_NAME.test(name);
}

function isLlmOrigin(origin: unknown): boolean {
  return typeof origin === "string" && origin.startsWith("llm:");
}

/** One document: the Y.Doc served to WS clients and edited by the MCP tools, plus its seq. */
export class HostedDoc {
  /** in-memory counter, +1 per transaction with changes, any origin (OQ-32) */
  seq = 0;
  readonly sync: SyncDoc;
  /** D11: `<screen>/<variant>/<id>` -> seq of the last non-LLM transaction that touched the element */
  private readonly humanSeq = new Map<string, number>();
  private pendingHuman = new Set<string>();

  constructor(
    readonly name: string,
    readonly ydoc: Y.Doc,
  ) {
    this.sync = new SyncDoc(ydoc);
    // Observers run before the "update" event of the same transaction: collect here, stamp there.
    ydoc.getMap("screens").observeDeep((events, tr) => {
      if (isLlmOrigin(tr.origin)) return;
      for (const ev of events) {
        const path = ev.path as Array<string | number>;
        if (path[1] !== "variants" || path[3] !== "elements" || path.length < 4) continue;
        const prefix = `${String(path[0])}/${String(path[2])}/`;
        if (path.length === 4) {
          for (const k of (ev as Y.YMapEvent<unknown>).keysChanged) this.pendingHuman.add(prefix + k);
        } else this.pendingHuman.add(prefix + String(path[4]));
      }
    });
    ydoc.on("update", () => {
      this.seq++;
      for (const k of this.pendingHuman) this.humanSeq.set(k, this.seq);
      this.pendingHuman = new Set();
    });
  }

  /** D11: seq of the last human (non-LLM) change to this element; 0 if none since the host started. */
  lastHumanSeq(screenId: string, variantId: string, id: string): number {
    return this.humanSeq.get(`${screenId}/${variantId}/${id}`) ?? 0;
  }

  /** number of connected WebSocket clients (browser tabs) */
  get clients(): number {
    return this.sync.conns.size;
  }
}

export interface DocHostOptions {
  /** preferred port (D60); default 7357 */
  port?: number;
  webRoot?: string;
  /** OQ-33 */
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

  /** The doc, created if new (OQ-36: one screen `Screen 1`, variant `main`, phone, sketch). */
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

  /** `http://127.0.0.1:<port>/?doc=<docId>&token=<token>`; the server must be running. */
  url(name: string): string {
    if (!this.http) throw new Error("server not started");
    const { host, port, token } = this.http;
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
