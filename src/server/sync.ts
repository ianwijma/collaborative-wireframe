import type { WebSocket, RawData } from "ws";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import * as Y from "yjs";

/**
 * Server side of the y-websocket protocol (sync + awareness) for a plain Yjs 13 doc, so the MCP tools
 * and the WebSocket clients share one Y.Doc. `@y/websocket-server` is not used: it ships Yjs 14 and
 * creates its own doc class, which cannot share a Yjs 13 doc.
 *
 * Wire format (same as y-websocket): varUint message type, then
 *   0 sync:      varUint 0 step1 (state vector) | 1 step2 (update) | 2 update, each + varUint8Array
 *   1 awareness: varUint8Array
 */

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;
const SYNC_STEP1 = 0;
const SYNC_STEP2 = 1;
const SYNC_UPDATE = 2;
const PING_MS = 30_000;
const WS_OPEN = 1;

function writeVarUint(out: number[], n: number): void {
  let v = n;
  while (v > 0x7f) {
    out.push(0x80 | (v & 0x7f));
    v = Math.floor(v / 128);
  }
  out.push(v);
}

function frame(type: number, sub: number | undefined, payload: Uint8Array): Uint8Array {
  const head: number[] = [];
  writeVarUint(head, type);
  if (sub !== undefined) writeVarUint(head, sub);
  writeVarUint(head, payload.length);
  const out = new Uint8Array(head.length + payload.length);
  out.set(head, 0);
  out.set(payload, head.length);
  return out;
}

class Reader {
  private pos = 0;
  constructor(private readonly buf: Uint8Array) {}
  varUint(): number {
    let n = 0;
    let mul = 1;
    for (;;) {
      const b = this.buf[this.pos++];
      if (b === undefined) throw new Error("truncated message");
      n += (b & 0x7f) * mul;
      if (b < 0x80) return n;
      mul *= 128;
      if (mul > 2 ** 35) throw new Error("varint too long");
    }
  }
  varUint8Array(): Uint8Array {
    const len = this.varUint();
    if (this.pos + len > this.buf.length) throw new Error("truncated message");
    const out = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return out;
  }
}

function toBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

/** A Y.Doc with its awareness and its connected sockets. */
export class SyncDoc {
  readonly awareness: Awareness;
  /** socket -> awareness client ids it controls */
  readonly conns = new Map<WebSocket, Set<number>>();
  /** socket -> the user id of its sync URL (`&user=<id>`), when it had one */
  readonly users = new Map<WebSocket, string>();

  constructor(readonly ydoc: Y.Doc) {
    this.awareness = new Awareness(ydoc);
    this.awareness.setLocalState(null);
    ydoc.on("update", this.onUpdate);
    this.awareness.on("update", this.onAwareness);
  }

  private readonly onUpdate = (update: Uint8Array, origin: unknown): void => {
    const msg = frame(MESSAGE_SYNC, SYNC_UPDATE, update);
    for (const ws of this.conns.keys()) if (ws !== origin) this.send(ws, msg);
  };

  private readonly onAwareness = (
    { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ): void => {
    const changed = [...added, ...updated, ...removed];
    const owner = this.conns.get(origin as WebSocket);
    if (owner) {
      for (const id of added) owner.add(id);
      for (const id of removed) owner.delete(id);
    }
    const msg = frame(MESSAGE_AWARENESS, undefined, encodeAwarenessUpdate(this.awareness, changed));
    for (const ws of this.conns.keys()) this.send(ws, msg);
  };

  private send(ws: WebSocket, msg: Uint8Array): void {
    if (ws.readyState !== WS_OPEN) return void this.drop(ws);
    try {
      ws.send(msg, (err) => {
        if (err) this.drop(ws);
      });
    } catch {
      this.drop(ws);
    }
  }

  private drop(ws: WebSocket): void {
    const ids = this.conns.get(ws);
    if (!ids) return;
    this.conns.delete(ws);
    this.users.delete(ws);
    removeAwarenessStates(this.awareness, [...ids], null);
    try {
      ws.close();
    } catch {
      /* already closed */
    }
  }

  private onMessage(ws: WebSocket, data: RawData): void {
    try {
      const r = new Reader(toBytes(data));
      const type = r.varUint();
      if (type === MESSAGE_SYNC) {
        const sub = r.varUint();
        const payload = r.varUint8Array();
        if (sub === SYNC_STEP1) this.send(ws, frame(MESSAGE_SYNC, SYNC_STEP2, Y.encodeStateAsUpdate(this.ydoc, payload)));
        else if (sub === SYNC_STEP2 || sub === SYNC_UPDATE) Y.applyUpdate(this.ydoc, payload, ws);
      } else if (type === MESSAGE_AWARENESS) {
        applyAwarenessUpdate(this.awareness, r.varUint8Array(), ws);
      }
    } catch (e) {
      process.stderr.write(`cw: bad sync message: ${String(e)}\n`);
    }
  }

  /** Attach a socket: sync step 1 and the current awareness states go out first. */
  connect(ws: WebSocket, userId?: string): void {
    ws.binaryType = "nodebuffer";
    this.conns.set(ws, new Set());
    if (userId) this.users.set(ws, userId);
    ws.on("message", (data) => this.onMessage(ws, data));
    let pong = true;
    const timer = setInterval(() => {
      if (!this.conns.has(ws)) return clearInterval(timer);
      if (!pong) {
        clearInterval(timer);
        return this.drop(ws);
      }
      pong = false;
      try {
        ws.ping();
      } catch {
        clearInterval(timer);
        this.drop(ws);
      }
    }, PING_MS);
    timer.unref();
    ws.on("pong", () => {
      pong = true;
    });
    ws.on("close", () => {
      clearInterval(timer);
      this.drop(ws);
    });
    ws.on("error", () => this.drop(ws));

    this.send(ws, frame(MESSAGE_SYNC, SYNC_STEP1, Y.encodeStateVector(this.ydoc)));
    const states = [...this.awareness.getStates().keys()];
    if (states.length > 0) this.send(ws, frame(MESSAGE_AWARENESS, undefined, encodeAwarenessUpdate(this.awareness, states)));
  }

  destroy(): void {
    for (const ws of [...this.conns.keys()]) this.drop(ws);
    this.ydoc.off("update", this.onUpdate);
    this.awareness.destroy();
    this.ydoc.destroy();
  }
}
