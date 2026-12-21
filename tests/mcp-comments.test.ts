import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { LoggingMessageNotificationSchema, ResourceUpdatedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import WebSocket from "ws";
import { WebsocketProvider } from "y-websocket";
import * as Y from "yjs";
import { createContext, createMcpServer } from "../src/mcp/server.js";
import type { ToolContext } from "../src/mcp/context.js";
import { listComments, replyComment, setCommentStatusTool } from "../src/mcp/tools/comments.js";
import { editElements } from "../src/mcp/tools/edit-elements.js";
import { getContext } from "../src/mcp/tools/get-context.js";
import { openCanvas } from "../src/mcp/tools/open-canvas.js";
import { readCanvas } from "../src/mcp/tools/read-canvas.js";
import { listSuggestions, suggest } from "../src/mcp/tools/suggest.js";
import { waitForComments } from "../src/mcp/tools/wait-for-comments.js";
import {
  addReply,
  applySuggestion,
  createComment,
  dismissSuggestion,
  readComments,
  readSuggestions,
  setCommentStatus,
  type AuthorRef,
} from "../src/model/comments.js";
import { addScreen, getVariant, getVariantElements, listElements } from "../src/model/doc.js";
import { createVariant, deleteScreen, deleteVariant } from "../src/model/structure.js";
import { LISTENING_GRACE_MS, type HostedDoc } from "../src/server/host.js";

const cleanup: Array<() => Promise<void> | void> = [];
const ana: AuthorRef = { id: "u-ana", name: "Ana", kind: "human" };

beforeAll(() => {
  process.env.CW_NO_OPEN = "1";
});

afterEach(async () => {
  vi.useRealTimers();
  while (cleanup.length > 0) await cleanup.pop()!();
});

async function open(): Promise<{ ctx: ToolContext; doc: HostedDoc; screen: string }> {
  const ctx = createContext({ port: 0 });
  cleanup.push(() => ctx.host.close());
  await openCanvas(ctx, {});
  return { ctx, doc: ctx.host.get("default")!, screen: readCanvas(ctx, {}).screen };
}

/** A comment by a human (non-LLM origin). */
function comment(doc: HostedDoc, screen: string, extra: Partial<Parameters<typeof createComment>[1]> = {}): string {
  return createComment(
    doc.ydoc,
    { screen, variant: "main", region: { x: 0, y: 0, w: 50, h: 50 }, elementIds: [], author: ana, body: "make it bigger", ...extra },
    "human:ana",
  );
}

const kinds = (doc: HostedDoc, since = 0) => doc.eventsSince(since).map((e) => e.kind);

async function until(fn: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function addButton(ctx: ToolContext, screen: string, label = "Go"): { id: string; bare: string; base: number } {
  const res = editElements(ctx, {
    screen,
    base: readCanvas(ctx, {}).base,
    summary: "button",
    ops: [{ op: "add", type: "btn", x: 20, y: 20, w: 100, h: 40, props: { label } }],
  });
  return { id: res.newIds[0]!, bare: res.newIds[0]!.split("/")[2]!, base: res.base };
}

describe("comment events (§6.1)", () => {
  it("makes an event per kind for a non-LLM transaction", async () => {
    const { doc, screen } = await open();
    const id = comment(doc, screen);
    expect(kinds(doc)).toEqual(["new"]);

    // a human reply on an llm comment
    addReply(doc.ydoc, id, ana, "and bolder", "human:ana");
    expect(kinds(doc)).toEqual(["new", "reply"]);

    // resolved by Claude, then reopened by a human reply (status open + reply: reopened)
    setCommentStatus(doc.ydoc, id, "resolved", "llm:x");
    expect(kinds(doc)).toEqual(["new", "reply"]);
    addReply(doc.ydoc, id, ana, "not done", "human:ana");
    expect(kinds(doc).slice(2)).toEqual(["reopened"]);

    // a human sets working -> open
    setCommentStatus(doc.ydoc, id, "working", "llm:x");
    setCommentStatus(doc.ydoc, id, "open", "human:ana");
    expect(kinds(doc).slice(3)).toEqual(["reopened"]);

    // assignee human: nothing; changed to llm: new
    const h = comment(doc, screen, { assignee: "human" });
    addReply(doc.ydoc, h, ana, "note to self", "human:ana");
    expect(doc.commentCursor).toBe(4);
    doc.ydoc.transact(() => doc.ydoc.getMap<Y.Map<unknown>>("comments").get(h)!.set("assignee", "llm"), "human:ana");
    expect(kinds(doc).slice(4)).toEqual(["new"]);
    expect(doc.eventsSince(0).map((e) => e.cursor)).toEqual([1, 2, 3, 4, 5]);
  });

  it("makes no event for an LLM-origin change", async () => {
    const { ctx, doc, screen } = await open();
    const id = comment(doc, screen);
    const cursor = doc.commentCursor;
    replyComment(ctx, { comment_id: id, body: "done", status: "resolved" });
    setCommentStatusTool(ctx, { comment_id: id, status: "working" });
    expect(doc.commentCursor).toBe(cursor);
  });

  it("makes events for the decision on an LLM suggestion", async () => {
    const { ctx, doc, screen } = await open();
    const a = addButton(ctx, screen);
    const mk = (x: number) =>
      (suggest(ctx, { base: doc.seq, summary: `x ${x}`, ops: [{ op: "update", id: a.id, set: { x } }] }) as { suggestion_id: string }).suggestion_id;
    const s1 = mk(40);
    expect(doc.commentCursor).toBe(0);
    expect(applySuggestion(doc.ydoc, s1, ana, "human:ana")).toBe("applied");
    const s2 = mk(60);
    dismissSuggestion(doc.ydoc, s2, ana, "human:ana");
    expect(kinds(doc)).toEqual(["suggestion_applied", "suggestion_dismissed"]);
    expect(doc.eventsSince(0).map((e) => e.suggestionId)).toEqual([s1, s2]);
  });

  it("marks a pending suggestion stale when a human changes its element, and tells the LLM", async () => {
    const { ctx, doc, screen } = await open();
    const a = addButton(ctx, screen);
    const sid = (suggest(ctx, { base: doc.seq, summary: "move", ops: [{ op: "update", id: a.id, set: { x: 80 } }] }) as { suggestion_id: string })
      .suggestion_id;
    const map = getVariantElements(getVariant(doc.ydoc, screen, "main")!);
    doc.ydoc.transact(() => map.get(a.bare)!.set("y", 300), "human:ana");
    expect(readSuggestions(doc.ydoc)[0]!.status).toBe("stale");
    expect(kinds(doc)).toEqual(["suggestion_stale"]);
    const r = await waitForComments(ctx, { since: 0, timeout_s: 1 });
    expect(r.events.map((e) => [e.kind, e.suggestion?.id])).toEqual([["suggestion_stale", sid]]);
    // an element the suggestion does not depend on does not make it stale
    const b = addButton(ctx, screen, "Other");
    const s2 = (suggest(ctx, { base: doc.seq, summary: "move", ops: [{ op: "update", id: b.id, set: { x: 80 } }] }) as { suggestion_id: string })
      .suggestion_id;
    doc.ydoc.transact(() => map.get(a.bare)!.set("y", 10), "human:ana");
    expect(readSuggestions(doc.ydoc).find((s) => s.id === s2)!.status).toBe("pending");
  });
});

/** A second doc that starts as a copy of the host's: it plays a browser tab. Its clientID picks who wins a Yjs tie. */
function peerDoc(doc: HostedDoc, clientID: number): Y.Doc {
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc.ydoc));
  peer.clientID = clientID;
  cleanup.push(() => peer.destroy());
  return peer;
}

/** Both directions, twice: the host's repairs (origin `system`) reach the peer too. */
function sync(a: Y.Doc, b: Y.Doc): void {
  for (let i = 0; i < 2; i++) {
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)), "remote");
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)), "remote");
  }
}

// a low and a high clientID: both orders in which Yjs can settle a concurrent write
const IDS = [1, 2 ** 30] as const;

describe("races between two docs (§6.1)", () => {
  it.each(IDS)("a concurrent human reply is not lost whatever the order (client %i)", async (cid) => {
    const { ctx, doc, screen } = await open();
    const id = comment(doc, screen);
    const peer = peerDoc(doc, cid);
    const cursor = doc.commentCursor;
    // Claude replies on the host at the same moment as a human on the peer
    replyComment(ctx, { comment_id: id, body: "working on it" });
    addReply(peer, id, ana, "also make it red", "human:ana");
    sync(doc.ydoc, peer);
    const replies = readComments(doc.ydoc)[0]!.replies;
    expect(replies.map((r) => r.body).sort()).toEqual(["also make it red", "working on it"]);
    // the human reply made an event, even when Yjs put it before Claude's
    expect(kinds(doc, cursor)).toEqual(["reply"]);
    expect(readComments(peer)[0]!.replies).toHaveLength(2);
  });

  it.each(IDS)("a human reply on a thread Claude resolved at the same moment reopens it (client %i)", async (cid) => {
    const { doc, screen } = await open();
    const id = comment(doc, screen);
    const peer = peerDoc(doc, cid);
    const cursor = doc.commentCursor;
    setCommentStatus(doc.ydoc, id, "resolved", "llm:x");
    addReply(peer, id, ana, "not done yet", "human:ana");
    sync(doc.ydoc, peer);
    expect(readComments(doc.ydoc)[0]!.status).toBe("open");
    expect(readComments(peer)[0]!.status).toBe("open");
    // one thing for Claude to look at: the thread is back, not a lost reply
    expect(kinds(doc, cursor)).toEqual(["reopened"]);
  });

  it.each(IDS)("an apply racing a human edit of the element stays applied (client %i)", async (cid) => {
    const { ctx, doc, screen } = await open();
    const a = addButton(ctx, screen);
    const sid = (suggest(ctx, { base: doc.seq, summary: "move", ops: [{ op: "update", id: a.id, set: { x: 80 } }] }) as { suggestion_id: string })
      .suggestion_id;
    const peer = peerDoc(doc, cid);
    // the peer applies; at the same moment someone edits the element on the host (-> stale)
    expect(applySuggestion(peer, sid, ana, "human:ana")).toBe("applied");
    const map = getVariantElements(getVariant(doc.ydoc, screen, "main")!);
    doc.ydoc.transact(() => map.get(a.bare)!.set("y", 300), "human:bob");
    expect(readSuggestions(doc.ydoc)[0]!.status).toBe("stale");
    sync(doc.ydoc, peer);
    for (const d of [doc.ydoc, peer]) {
      const s = readSuggestions(d)[0]!;
      expect(s.status).toBe("applied");
      expect(s.decidedBy?.id).toBe("u-ana");
      expect(getVariantElements(getVariant(d, screen, "main")!).get(a.bare)!.get("x")).toBe(80);
    }
    // Claude learns that it was applied (the stale event came first, from the edit alone)
    expect(kinds(doc).at(-1)).toBe("suggestion_applied");
    const r = await waitForComments(ctx, { since: 0, timeout_s: 1 });
    expect(r.events.at(-1)).toMatchObject({ kind: "suggestion_applied" });
  });

  it.each(IDS)("an apply racing a dismiss stays applied: its ops are in the doc (client %i)", async (cid) => {
    const { ctx, doc, screen } = await open();
    const a = addButton(ctx, screen);
    const sid = (suggest(ctx, { base: doc.seq, summary: "move", ops: [{ op: "update", id: a.id, set: { x: 80 } }] }) as { suggestion_id: string })
      .suggestion_id;
    const peer = peerDoc(doc, cid);
    applySuggestion(peer, sid, ana, "human:ana");
    dismissSuggestion(doc.ydoc, sid, { id: "u-bob", name: "Bob", kind: "human" }, "human:bob");
    sync(doc.ydoc, peer);
    for (const d of [doc.ydoc, peer]) {
      expect(readSuggestions(d)[0]!.status).toBe("applied");
      expect(getVariantElements(getVariant(d, screen, "main")!).get(a.bare)!.get("x")).toBe(80);
    }
  });

  it.each(IDS)("a dismiss racing a human edit stays dismissed, not stale (client %i)", async (cid) => {
    const { ctx, doc, screen } = await open();
    const a = addButton(ctx, screen);
    const sid = (suggest(ctx, { base: doc.seq, summary: "move", ops: [{ op: "update", id: a.id, set: { x: 80 } }] }) as { suggestion_id: string })
      .suggestion_id;
    const peer = peerDoc(doc, cid);
    dismissSuggestion(peer, sid, ana, "human:ana");
    const map = getVariantElements(getVariant(doc.ydoc, screen, "main")!);
    doc.ydoc.transact(() => map.get(a.bare)!.set("y", 300), "human:bob");
    sync(doc.ydoc, peer);
    for (const d of [doc.ydoc, peer]) expect(readSuggestions(d)[0]!.status).toBe("dismissed");
    expect(kinds(doc).at(-1)).toBe("suggestion_dismissed");
  });
});

describe("wait_for_comments", () => {
  it("the first call returns the backlog at once, the next ones continue from its cursor", async () => {
    const { ctx, doc, screen } = await open();
    const open1 = comment(doc, screen, { body: "one" });
    const working = comment(doc, screen, { body: "two" });
    setCommentStatus(doc.ydoc, working, "working", "llm:x");
    addReply(doc.ydoc, working, { id: "llm", name: "Claude", kind: "llm" }, "on it", "llm:x");
    addReply(doc.ydoc, working, ana, "also red", "human:ana");
    const answered = comment(doc, screen, { body: "three" });
    setCommentStatus(doc.ydoc, answered, "working", "llm:x");
    comment(doc, screen, { body: "mine", assignee: "human" });
    const done = comment(doc, screen, { body: "done" });
    setCommentStatus(doc.ydoc, done, "resolved", "llm:x");

    const first = await waitForComments(ctx, {});
    expect(first.events.map((e) => [e.kind, e.comment!.id]).sort()).toEqual(
      [
        ["new", open1],
        ["new", working],
      ].sort(),
    );
    expect(first.events[0]!.comment).toMatchObject({ n: expect.any(Number), orphaned: false, screen });
    expect(first.cursor).toBe(doc.commentCursor);

    vi.useFakeTimers();
    const next = waitForComments(ctx, { timeout_s: 5 });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await next).toEqual({
      cursor: doc.commentCursor,
      events: [],
      hint: "No new comments. Call wait_for_comments again to keep listening.",
    });
  });

  it("a cursor from another doc counts as missing: the backlog is returned", async () => {
    const { ctx, doc, screen } = await open();
    const id = comment(doc, screen);
    const r = await waitForComments(ctx, { since: 9999, timeout_s: 1 });
    expect(r.events.map((e) => e.comment!.id)).toEqual([id]);
    expect(r.cursor).toBe(doc.commentCursor);
  });

  it("a screen filter does not move the session cursor", async () => {
    const { ctx, doc, screen } = await open();
    ctx.commentCursor = { doc: "default", cursor: 0 };
    const first = { cursor: 0 };
    const otherScreen = addScreen(doc.ydoc, { name: "Other" });
    const other = comment(doc, otherScreen.screenId, { variant: otherScreen.variantId });
    vi.useFakeTimers();
    const filtered = waitForComments(ctx, { screen, timeout_s: 1 });
    await vi.advanceTimersByTimeAsync(1000);
    expect((await filtered).events).toEqual([]);
    vi.useRealTimers();
    expect(ctx.commentCursor!.cursor).toBe(first.cursor);
    const all = await waitForComments(ctx, { timeout_s: 1 });
    expect(all.events.map((e) => e.comment!.id)).toEqual([other]);
  });

  it("D87: deleting a variant or a screen makes no comment event; a pending suggestion there goes stale (event)", async () => {
    const { ctx, doc, screen } = await open();
    const other = addScreen(doc.ydoc, { name: "Other" });
    const { bare: id } = addButton(ctx, screen);
    const b = createVariant(doc.ydoc, screen, "main", {}, "human:ana");
    const onB = comment(doc, screen, { variant: b, elementIds: [id] });
    const onOther = comment(doc, other.screenId, { variant: other.variantId });
    const sug = suggest(ctx, { screen, variant: b, base: doc.seq, summary: "move", comment_id: onB, ops: [{ op: "update", id, set: { x: 50 } }] });
    expect(sug.ok).toBe(true);
    const since = doc.commentCursor;
    deleteVariant(doc.ydoc, screen, b, "human:ana");
    deleteScreen(doc.ydoc, other.screenId, "human:ana");
    // a moved and a resolved comment are not new, replies or reopens; only the stale suggestion is told
    expect(kinds(doc, since)).toEqual(["suggestion_stale"]);
    expect(readComments(doc.ydoc).find((c) => c.id === onB)).toMatchObject({ variant: "main", elementIds: [], status: "open" });
    expect(readComments(doc.ydoc).find((c) => c.id === onOther)!.status).toBe("resolved");
    // list_comments still has both: the resolved one under status resolved, flagged
    expect(listComments(ctx, { status: "resolved" }).map((t) => [t.id, t.containerGone])).toEqual([[onOther, true]]);
    expect(listComments(ctx, {}).map((t) => [t.id, t.containerGone])).toEqual([[onB, false]]);
  });

  it("a comment that is new in the batch stays `new` after a reply", async () => {
    const { ctx, doc, screen } = await open();
    const cursor = 0;
    const id = comment(doc, screen);
    addReply(doc.ydoc, id, ana, "and this", "human:ana");
    const r = await waitForComments(ctx, { since: cursor });
    expect(r.events.map((e) => e.kind)).toEqual(["new"]);
    expect(r.events[0]!.comment!.replies).toHaveLength(1);
  });

  it("wakes on a human reply from a y-websocket client; dedupes per comment", async () => {
    const { ctx, doc, screen } = await open();
    const id = comment(doc, screen);
    const since = (await waitForComments(ctx, {})).cursor;
    const opened = await openCanvas(ctx, {});
    const url = new URL(opened.url);
    const clientDoc = new Y.Doc();
    const provider = new WebsocketProvider(`ws://127.0.0.1:${url.port}/sync`, "default", clientDoc, {
      WebSocketPolyfill: WebSocket as unknown as typeof globalThis.WebSocket,
      params: { token: url.searchParams.get("token")! },
      disableBc: true,
    });
    cleanup.push(() => provider.destroy());
    await new Promise<void>((resolve) => provider.once("sync", () => resolve()));

    const waiting = waitForComments(ctx, { timeout_s: 20 });
    await new Promise((r) => setTimeout(r, 50));
    addReply(clientDoc, id, ana, "more", "ws-client");
    addReply(clientDoc, id, ana, "and more", "ws-client");
    const r = await waiting;
    expect(r.cursor).toBeGreaterThan(since);
    expect(r.events).toHaveLength(1);
    expect(r.events[0]).toMatchObject({ kind: "reply", comment: { id } });
    expect(r.events[0]!.comment!.replies.length).toBeGreaterThanOrEqual(1);
    expect(r.hint).toMatch(/reply_comment/);
  });

  it("ends on abort and does not advance the session cursor", async () => {
    const { ctx, doc } = await open();
    const ac = new AbortController();
    const waiting = waitForComments(ctx, { since: 0, timeout_s: 100 }, ac.signal);
    await new Promise((r) => setTimeout(r, 20));
    ac.abort();
    const r = await waiting;
    expect(r.events).toEqual([]);
    expect(ctx.commentCursor).toBeUndefined();
    expect(doc.commentCursor).toBe(0);
  });

  it("clamps timeout_s and filters by screen", async () => {
    const { ctx, doc, screen } = await open();
    comment(doc, screen);
    comment(doc, "other-screen-id");
    const r = await waitForComments(ctx, { since: 0, screen, timeout_s: 1 });
    expect(r.events.map((e) => e.comment!.screen)).toEqual([screen]);
    vi.useFakeTimers();
    const p = waitForComments(ctx, { since: doc.commentCursor, timeout_s: 0.2 });
    await vi.advanceTimersByTimeAsync(999);
    let settled = false;
    void p.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await p).events).toEqual([]);
  });

  it("sets awareness `listening` while pending and 10 s after (D18)", async () => {
    const { ctx, doc } = await open();
    const listening = () => (doc.sync.awareness.getLocalState() as { listening?: boolean } | null)?.listening;
    expect(listening()).toBe(false);
    vi.useFakeTimers();
    const a = waitForComments(ctx, { since: 0, timeout_s: 30 });
    const b = waitForComments(ctx, { since: 0, timeout_s: 60 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(listening()).toBe(true);
    await vi.advanceTimersByTimeAsync(29_000);
    await a;
    // one call is still pending
    expect(listening()).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    await b;
    expect(listening()).toBe(true);
    // a new call inside the grace keeps it on
    const c = waitForComments(ctx, { since: 0, timeout_s: 1 });
    await vi.advanceTimersByTimeAsync(1000 + LISTENING_GRACE_MS - 1);
    await c;
    expect(listening()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(listening()).toBe(false);
  });
});

describe("comment tools", () => {
  it("list_comments, reply_comment and set_comment_status", async () => {
    const { ctx, doc, screen } = await open();
    const a = comment(doc, screen, { body: "first" });
    const b = comment(doc, screen, { body: "second" });
    expect(listComments(ctx, {}).map((t) => [t.n, t.body])).toEqual([
      [1, "first"],
      [2, "second"],
    ]);
    const r = replyComment(ctx, { comment_id: a, body: "done", status: "resolved" });
    expect(r).toMatchObject({ status: "resolved", replies: [{ body: "done", author: { id: "llm", name: "Claude", kind: "llm" } }] });
    expect(listComments(ctx, {}).map((t) => t.id)).toEqual([b]);
    expect(listComments(ctx, { status: "resolved" }).map((t) => t.id)).toEqual([a]);
    expect(setCommentStatusTool(ctx, { comment_id: b, status: "working" }).status).toBe("working");
    expect(() => replyComment(ctx, { comment_id: "nope", body: "x" })).toThrow(/unknown comment/);
    expect(getContext(ctx).openComments).toBe(1);
    expect(readComments(doc.ydoc).find((c) => c.id === a)!.replies).toHaveLength(1);
  });

  it("exposes element ids, orphaned and linked suggestions in a thread", async () => {
    const { ctx, doc, screen } = await open();
    const el = addButton(ctx, screen);
    const id = comment(doc, screen, { elementIds: [el.bare], region: { x: 10, y: 10, w: 60, h: 60 } });
    const s = suggest(ctx, { base: doc.seq, summary: "move", comment_id: id, ops: [{ op: "update", id: el.id, set: { x: 50 } }] }) as {
      suggestion_id: string;
    };
    expect(listComments(ctx, {})[0]).toMatchObject({
      elementIds: [el.id],
      orphaned: false,
      suggestions: [{ id: s.suggestion_id, status: "pending", summary: "move" }],
    });
    editElements(ctx, { screen, base: doc.seq, summary: "rm", ops: [{ op: "delete", id: el.id }] });
    expect(listComments(ctx, {})[0]!.orphaned).toBe(true);
  });

  it("edit_elements and write_wf echo a known comment_id", async () => {
    const { ctx, doc, screen } = await open();
    const id = comment(doc, screen);
    const res = editElements(ctx, {
      screen,
      base: doc.seq,
      summary: "x",
      comment_id: id,
      ops: [{ op: "add", type: "btn", x: 20, y: 20, props: { label: "Go" } }],
    });
    expect(res.comment_id).toBe(id);
    const unknown = editElements(ctx, { screen, base: doc.seq, summary: "x", comment_id: "nope", ops: [{ op: "add", type: "btn", x: 20, y: 100 }] });
    expect(unknown.comment_id).toBeUndefined();
  });

  it("read_canvas scope {comment}: elements in the area plus the anchored ones, and the thread", async () => {
    const { ctx, doc, screen } = await open();
    const near = addButton(ctx, screen, "Near");
    const far = editElements(ctx, {
      screen,
      base: doc.seq,
      summary: "far",
      ops: [{ op: "add", type: "btn", x: 20, y: 300, w: 100, h: 40, props: { label: "Far" } }],
    }).newIds[0]!;
    const anchored = editElements(ctx, {
      screen,
      base: doc.seq,
      summary: "anchored",
      ops: [{ op: "add", type: "btn", x: 20, y: 400, w: 100, h: 40, props: { label: "Anchored" } }],
    }).newIds[0]!;
    const id = comment(doc, screen, { region: { x: 0, y: 0, w: 200, h: 100 }, elementIds: [anchored.split("/")[2]!] });
    const r = readCanvas(ctx, { scope: { comment: id } });
    expect(r.elements.map((e) => e.id).sort()).toEqual([near.id, anchored].sort());
    expect(r.elements.map((e) => e.id)).not.toContain(far);
    expect(r.comment).toMatchObject({ id, n: 1, body: "make it bigger" });
    expect(r.text).toContain("Far");
    expect(() => readCanvas(ctx, { scope: { comment: "nope" } })).toThrow(/unknown comment/);
  });
});

describe("suggest", () => {
  it("ops: changes nothing until applied; stores bare ids and the before state", async () => {
    const { ctx, doc, screen } = await open();
    const a = addButton(ctx, screen);
    const before = readCanvas(ctx, {});
    const r = suggest(ctx, {
      base: before.base,
      summary: "wider",
      ops: [
        { op: "update", id: a.id, set: { w: 200 } },
        { op: "add", type: "btn", x: 20, y: 100, w: 100, h: 40, props: { label: "New" }, above_id: a.id },
      ],
    });
    expect(r).toMatchObject({ ok: true, ops_count: 2 });
    expect(readCanvas(ctx, {}).elements).toEqual(before.elements);
    const [s] = readSuggestions(doc.ydoc);
    expect(s).toMatchObject({ status: "pending", screen, variant: "main", commentId: null, author: { kind: "llm" } });
    expect(s!.ops[0]).toEqual({ op: "update", id: a.bare, set: { w: 200 } });
    expect(s!.ops[1]).toMatchObject({ op: "add", above_id: a.bare });
    expect(Object.keys(s!.before)).toEqual([a.bare]);
    expect(listSuggestions(ctx, {}).map((x) => [x.id, x.status, x.ops_count])).toEqual([[s!.id, "pending", 2]]);
    expect(listSuggestions(ctx, { status: "applied" })).toEqual([]);

    expect(applySuggestion(doc.ydoc, s!.id, ana, "human:ana")).toBe("applied");
    const els = listElements(getVariantElements(getVariant(doc.ydoc, screen, "main")!));
    expect(els).toHaveLength(2);
    expect(els.find((e) => e.id === a.bare)!.w).toBe(200);
  });

  it("uses the comment's screen/variant and links to it; rejects bad input", async () => {
    const { ctx, doc, screen } = await open();
    const a = addButton(ctx, screen);
    const id = comment(doc, screen);
    const r = suggest(ctx, { base: doc.seq, summary: "s", comment_id: id, ops: [{ op: "delete", id: a.id }] });
    expect(r).toMatchObject({ ok: true });
    expect(readSuggestions(doc.ydoc)[0]).toMatchObject({ commentId: id, screen, variant: "main" });
    expect(() => suggest(ctx, { base: doc.seq, summary: "s" })).toThrow(/exactly one/);
    expect(() => suggest(ctx, { base: doc.seq, summary: "s", ops: [{ op: "delete", id: a.id }], text: "x" })).toThrow(/exactly one/);
    expect(() => suggest(ctx, { screen, base: doc.seq, summary: "s", ops: [{ op: "delete", id: `${screen}/main/nope` }] })).toThrow(/nothing was stored/);
    expect(() => suggest(ctx, { screen, base: doc.seq + 5, summary: "s", ops: [{ op: "delete", id: a.id }] })).toThrow(/base/);
    expect(() => suggest(ctx, { screen, base: doc.seq, summary: "s", comment_id: "nope", ops: [{ op: "delete", id: a.id }] })).toThrow(/unknown comment/);
    expect(readSuggestions(doc.ydoc)).toHaveLength(1);
  });

  it("pins of comments made in the same ms follow the creation order", async () => {
    const { ctx, doc, screen } = await open();
    vi.useFakeTimers();
    const ids = Array.from({ length: 6 }, (_, i) => comment(doc, screen, { body: `c${i}` }));
    expect(listComments(ctx, {}).map((t) => [t.id, t.n])).toEqual(ids.map((id, i) => [id, i + 1]));
  });

  it("text: a canvas or style change is rejected", async () => {
    const { ctx, screen } = await open();
    addButton(ctx, screen);
    const read = readCanvas(ctx, {});
    const lines = read.text!.split("\n");
    lines[0] = "tablet";
    expect(() => suggest(ctx, { base: read.base, summary: "s", text: lines.join("\n") })).toThrow(/canvas size or style; use write_wf/);
  });

  it("an above_id target is part of `before`: deleting it makes the suggestion stale", async () => {
    const { ctx, doc, screen } = await open();
    const a = addButton(ctx, screen);
    const r = suggest(ctx, {
      base: doc.seq,
      summary: "below",
      ops: [{ op: "add", type: "btn", x: 20, y: 100, w: 100, h: 40, above_id: a.id }],
    });
    expect(r).toMatchObject({ ok: true });
    expect(Object.keys(readSuggestions(doc.ydoc)[0]!.before)).toEqual([a.bare]);
    const map = getVariantElements(getVariant(doc.ydoc, screen, "main")!);
    doc.ydoc.transact(() => map.delete(a.bare), "human:ana");
    expect(readSuggestions(doc.ydoc)[0]!.status).toBe("stale");
  });

  it("every add gets an id; a second apply of an applied add does not add twice", async () => {
    const { ctx, doc, screen } = await open();
    suggest(ctx, { base: doc.seq, summary: "new", ops: [{ op: "add", type: "btn", x: 20, y: 100, w: 100, h: 40 }] });
    const s = readSuggestions(doc.ydoc)[0]!;
    const addId = (s.ops[0] as { id?: string }).id;
    expect(addId).toMatch(/^[a-z0-9]+$/);
    const count = () => listElements(getVariantElements(getVariant(doc.ydoc, screen, "main")!)).length;
    expect(applySuggestion(doc.ydoc, s.id, ana, "human:ana")).toBe("applied");
    // the other client had not seen it: status is pending again for it
    doc.ydoc.transact(() => doc.ydoc.getMap<Y.Map<unknown>>("suggestions").get(s.id)!.set("status", "pending"), "human:bob");
    expect(applySuggestion(doc.ydoc, s.id, ana, "human:bob")).toBe("applied");
    expect(count()).toBe(1);
    expect(readSuggestions(doc.ydoc)[0]!.status).toBe("applied");
  });

  it("rejects an op on an element a human changed after base", async () => {
    const { ctx, doc, screen } = await open();
    const a = addButton(ctx, screen);
    const base = readCanvas(ctx, {}).base;
    const map = getVariantElements(getVariant(doc.ydoc, screen, "main")!);
    doc.ydoc.transact(() => map.get(a.bare)!.set("y", 222), "human:ana");
    expect(() => suggest(ctx, { base, summary: "s", ops: [{ op: "update", id: a.id, set: { x: 1 } }] })).toThrow(/changed by a human/);
  });

  it("text: diffs the .wf against the doc, no doc change until applied", async () => {
    const { ctx, doc, screen } = await open();
    const a = addButton(ctx, screen, "Go");
    const read = readCanvas(ctx, {});
    expect(read.text).toContain("Go");
    const r = suggest(ctx, { base: read.base, summary: "rename", text: read.text!.replace("Go", "Send") });
    expect(r).toMatchObject({ ok: true, ops_count: 1 });
    const now = readCanvas(ctx, {});
    expect([now.text, now.elements]).toEqual([read.text, read.elements]);
    const [s] = readSuggestions(doc.ydoc);
    expect(s!.ops[0]).toMatchObject({ op: "update", id: a.bare, set: { props: { label: "Send" } } });
    expect(Object.keys(s!.before)).toEqual([a.bare]);
    expect(applySuggestion(doc.ydoc, s!.id, ana, "human:ana")).toBe("applied");
    expect(readCanvas(ctx, {}).text).toContain("Send");
  });

  it("text: new element, removed element; IW diagnostics reject like write_wf; no change is an error", async () => {
    const { ctx, doc, screen } = await open();
    const a = addButton(ctx, screen, "Go");
    const read = readCanvas(ctx, {});
    const withNew = suggest(ctx, { base: read.base, summary: "add", text: `${read.text!}btn 20 100 120 140 Two\n` });
    expect(withNew).toMatchObject({ ok: true });
    const s = readSuggestions(doc.ydoc)[0]!;
    expect(s.ops.map((o) => o.op)).toEqual(["add"]);
    expect(applySuggestion(doc.ydoc, s.id, ana, "human:ana")).toBe("applied");
    expect(listElements(getVariantElements(getVariant(doc.ydoc, screen, "main")!))).toHaveLength(2);

    const bad = suggest(ctx, { base: doc.seq, summary: "bad", text: "this is not wf !!!" });
    expect(bad.ok).toBe(false);
    expect(readSuggestions(doc.ydoc)).toHaveLength(1);
    const same = readCanvas(ctx, {});
    expect(() => suggest(ctx, { base: same.base, summary: "same", text: same.text! })).toThrow(/changes nothing/);
    expect(a.bare).toBeTruthy();
  });
});

describe("over MCP: instructions, prompt, resource, notifications (D18)", () => {
  it("serves instructions, the listen prompt and cw://comments, and notifies on events", async () => {
    const ctx = createContext({ port: 0 });
    cleanup.push(() => ctx.host.close());
    const server = createMcpServer(ctx);
    const client = new Client({ name: "test", version: "0" });
    const updated: string[] = [];
    const logs: string[] = [];
    client.setNotificationHandler(ResourceUpdatedNotificationSchema, (n) => void updated.push(n.params.uri));
    client.setNotificationHandler(LoggingMessageNotificationSchema, (n) => void logs.push(String(n.params.data)));
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    cleanup.push(() => client.close());

    expect(client.getServerCapabilities()).toMatchObject({ resources: { subscribe: true }, logging: {}, prompts: {} });
    expect(client.getInstructions()).toMatch(/wait_for_comments/);
    expect((await client.listPrompts()).prompts.map((p) => p.name)).toEqual(["listen"]);
    const prompt = await client.getPrompt({ name: "listen" });
    expect(JSON.stringify(prompt.messages)).toMatch(/wait_for_comments[\s\S]*reply_comment/);
    await client.subscribeResource({ uri: "cw://comments" });

    await client.callTool({ name: "open_canvas", arguments: {} });
    const doc = ctx.host.get("default")!;
    const screen = readCanvas(ctx, {}).screen;
    const id = comment(doc, screen, { body: "make the header bigger please, and also much more text so that it is long ".repeat(3) });
    await until(() => updated.length > 0 && logs.length > 0);
    expect(updated).toEqual(["cw://comments"]);
    expect(logs[0]).toMatch(/^New comment 1: make the header bigger/);
    expect(logs[0]!.length).toBeLessThanOrEqual("New comment 1: ".length + 80);

    const res = (await client.readResource({ uri: "cw://comments" })).contents[0] as { text: string };
    expect((JSON.parse(res.text) as Array<{ id: string }>).map((t) => t.id)).toEqual([id]);

    // an LLM-origin change makes no notification
    updated.length = 0;
    await client.callTool({ name: "reply_comment", arguments: { comment_id: id, body: "done", status: "resolved" } });
    await new Promise((r) => setTimeout(r, 50));
    expect(updated).toEqual([]);
    const wait = (await client.callTool({ name: "wait_for_comments", arguments: { since: doc.commentCursor, timeout_s: 1 } })) as {
      content: Array<{ text: string }>;
    };
    expect(JSON.parse(wait.content[0]!.text)).toMatchObject({ events: [] });
  });

  it("stops notifying for a doc after open_canvas switched to another", async () => {
    const ctx = createContext({ port: 0 });
    cleanup.push(() => ctx.host.close());
    const server = createMcpServer(ctx);
    const client = new Client({ name: "test", version: "0" });
    const logs: string[] = [];
    client.setNotificationHandler(LoggingMessageNotificationSchema, (n) => void logs.push(String(n.params.data)));
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    cleanup.push(() => client.close());

    await client.callTool({ name: "open_canvas", arguments: { doc: "one" } });
    const one = ctx.host.get("one")!;
    await client.callTool({ name: "open_canvas", arguments: { doc: "two" } });
    const two = ctx.host.get("two")!;
    const firstScreen = (d: HostedDoc) => [...d.ydoc.getMap("screens").keys()][0]!;
    comment(one, firstScreen(one));
    comment(two, firstScreen(two));
    await until(() => logs.length > 0);
    await new Promise((r) => setTimeout(r, 50));
    expect(logs).toHaveLength(1);
  });
});
