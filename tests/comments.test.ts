import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  addReply,
  addSuggestion,
  applySuggestion,
  createComment,
  dismissSuggestion,
  idsInRegion,
  isOrphaned,
  isSuggestionStale,
  pinNumbers,
  readComments,
  readSuggestions,
  setCommentStatus,
  type AuthorRef,
  type CommentPlain,
} from "../src/model/comments.js";
import { getVariant, getVariantElements, listElements } from "../src/model/doc.js";
import { applyOps, type EditOp } from "../src/model/ops.js";
import { SCREEN, VARIANT, docWith } from "./helpers/doc.js";

const ana: AuthorRef = { id: "u1", name: "Ana", kind: "human" };
const claude: AuthorRef = { id: "llm", name: "Claude", kind: "llm" };
const canvas = { preset: "phone", style: "clean" };

function setup() {
  const t = docWith(canvas, []);
  const res = applyOps(
    t.doc,
    SCREEN,
    VARIANT,
    [
      { op: "add", type: "btn", x: 20, y: 20, w: 100, h: 40, props: { label: "Go" } },
      { op: "add", type: "b", x: 20, y: 200, w: 100, h: 40 },
    ],
    "human:test",
  );
  return { ...t, ids: res.addedIds as [string, string] };
}

function newComment(doc: Y.Doc, extra: Partial<Parameters<typeof createComment>[1]> = {}): string {
  return createComment(
    doc,
    {
      screen: SCREEN,
      variant: VARIANT,
      region: { x: 0, y: 0, w: 50, h: 50 },
      elementIds: [],
      author: ana,
      body: "Make it bigger",
      ...extra,
    },
    "human:ana",
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T10:00:00Z"));
});
afterEach(() => vi.useRealTimers());

describe("createComment / readComments", () => {
  it("stores and reads back a comment", () => {
    const { doc } = setup();
    const id = newComment(doc, { elementIds: ["abc123"], assignee: "human" });
    expect(readComments(doc)).toEqual([
      {
        id,
        screen: SCREEN,
        variant: VARIANT,
        region: { x: 0, y: 0, w: 50, h: 50 },
        elementIds: ["abc123"],
        author: ana,
        body: "Make it bigger",
        status: "open",
        assignee: "human",
        replies: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
        seq: 1,
      },
    ]);
  });

  it("assignee defaults to llm and the doc root map holds a Y.Map", () => {
    const { doc } = setup();
    const id = newComment(doc);
    expect(readComments(doc)[0]!.assignee).toBe("llm");
    expect(doc.getMap("comments").get(id)).toBeInstanceOf(Y.Map);
  });

  it("syncs to another doc", () => {
    const { doc } = setup();
    newComment(doc);
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
    expect(readComments(other)).toEqual(readComments(doc));
  });
});

describe("addReply / setCommentStatus", () => {
  it("a reply appends and touches updatedAt", () => {
    const { doc } = setup();
    const id = newComment(doc);
    vi.setSystemTime(Date.now() + 5000);
    addReply(doc, id, claude, "Done", "llm:s1");
    const c = readComments(doc)[0]!;
    expect(c.replies).toMatchObject([{ author: claude, body: "Done", at: Date.now() }]);
    expect(c.status).toBe("open");
    expect(c.updatedAt).toBe(Date.now());
    expect(c.updatedAt).toBeGreaterThan(c.createdAt);
  });

  it("a human reply on a resolved comment reopens it, in one transaction", () => {
    const { doc } = setup();
    const id = newComment(doc);
    setCommentStatus(doc, id, "resolved", "llm:s1");
    let txs = 0;
    doc.on("afterTransaction", () => txs++);
    addReply(doc, id, ana, "Not quite", "human:ana");
    expect(txs).toBe(1);
    expect(readComments(doc)[0]!.status).toBe("open");
  });

  it("an LLM reply does not reopen a resolved comment", () => {
    const { doc } = setup();
    const id = newComment(doc);
    setCommentStatus(doc, id, "resolved", "llm:s1");
    addReply(doc, id, claude, "Thanks", "llm:s1");
    expect(readComments(doc)[0]!.status).toBe("resolved");
  });

  it("a human reply keeps working as working", () => {
    const { doc } = setup();
    const id = newComment(doc);
    setCommentStatus(doc, id, "working", "llm:s1");
    addReply(doc, id, ana, "also this", "human:ana");
    expect(readComments(doc)[0]!.status).toBe("working");
  });

  it("unknown comment throws", () => {
    const { doc } = setup();
    expect(() => addReply(doc, "nope00", ana, "x", "o")).toThrow(/unknown comment/);
    expect(() => setCommentStatus(doc, "nope00", "open", "o")).toThrow(/unknown comment/);
  });
});

describe("pinNumbers / isOrphaned", () => {
  it("ranks per screen/variant by (createdAt, id)", () => {
    const { doc } = setup();
    const a = newComment(doc);
    const b = newComment(doc); // same millisecond: seq breaks the tie
    vi.setSystemTime(Date.now() + 1000);
    const c = newComment(doc);
    const d = newComment(doc, { variant: "other" });
    const pins = pinNumbers(readComments(doc));
    expect(pins.get(a)).toBe(1);
    expect(pins.get(b)).toBe(2);
    expect(pins.get(c)).toBe(3);
    expect(pins.get(d)).toBe(1);
  });

  it("orphaned only when it had ids and none exists", () => {
    const base = { elementIds: [] } as unknown as CommentPlain;
    expect(isOrphaned(base, new Set(["a"]))).toBe(false);
    expect(isOrphaned({ ...base, elementIds: ["x", "y"] }, new Set(["y"]))).toBe(false);
    expect(isOrphaned({ ...base, elementIds: ["x", "y"] }, new Set(["z"]))).toBe(true);
    expect(isOrphaned({ ...base, elementIds: ["x"] }, new Set())).toBe(true);
  });
});

describe("idsInRegion", () => {
  it("returns elements whose rect overlaps the region", () => {
    const { elements, ids } = setup();
    const [btn, box] = ids;
    expect(idsInRegion(elements(), canvas, { x: 0, y: 0, w: 50, h: 50 })).toEqual([btn]);
    expect(idsInRegion(elements(), canvas, { x: 100, y: 195, w: 10, h: 10 })).toEqual([box]);
    expect(idsInRegion(elements(), canvas, { x: 200, y: 100, w: 10, h: 10 })).toEqual([]);
    expect(idsInRegion(elements(), canvas, { x: 0, y: 0, w: 300, h: 300 })).toEqual([btn, box]);
  });

  it("uses the text estimate for point types and skips full-canvas types", () => {
    const t = docWith(canvas, []);
    const res = applyOps(
      t.doc,
      SCREEN,
      VARIANT,
      [
        { op: "add", type: "t", x: 100, y: 100, props: { label: "Hello" } },
        { op: "add", type: "dim", x: 0, y: 0 },
      ],
      "x",
    );
    expect(idsInRegion(t.elements(), canvas, { x: 100, y: 100, w: 4, h: 4 })).toEqual([res.addedIds[0]]);
    expect(idsInRegion(t.elements(), canvas, { x: 300, y: 500, w: 4, h: 4 })).toEqual([]);
  });
});

describe("suggestions", () => {
  function suggest(t: ReturnType<typeof setup>, ops: EditOp[], ids: string[], commentId: string | null = null): string {
    const before = Object.fromEntries(t.elements().filter((e) => ids.includes(e.id)).map((e) => [e.id, e]));
    return addSuggestion(
      t.doc,
      { author: claude, screen: SCREEN, variant: VARIANT, summary: "Bigger button", ops, before, base: 3, commentId },
      "llm:s1",
    );
  }

  it("stores a pending suggestion", () => {
    const t = setup();
    const cid = newComment(t.doc);
    const id = suggest(t, [{ op: "update", id: t.ids[0], set: { w: 160 } }], [t.ids[0]], cid);
    expect(readSuggestions(t.doc)).toEqual([
      expect.objectContaining({
        id,
        status: "pending",
        commentId: cid,
        base: 3,
        decidedBy: null,
        decidedAt: null,
        author: claude,
        createdAt: Date.now(),
        ops: [{ op: "update", id: t.ids[0], set: { w: 160 } }],
        before: { [t.ids[0]]: t.elements().find((e) => e.id === t.ids[0]) },
      }),
    ]);
  });

  it("applies in one transaction and records who decided", () => {
    const t = setup();
    const id = suggest(t, [{ op: "update", id: t.ids[0], set: { w: 160 } }], [t.ids[0]]);
    expect(isSuggestionStale(t.doc, readSuggestions(t.doc)[0]!)).toBe(false);
    let txs = 0;
    t.doc.on("afterTransaction", () => txs++);
    expect(applySuggestion(t.doc, id, ana, "human:ana")).toBe("applied");
    expect(txs).toBe(1);
    expect(t.elements().find((e) => e.id === t.ids[0])!.w).toBe(160);
    expect(readSuggestions(t.doc)[0]).toMatchObject({ status: "applied", decidedBy: ana, decidedAt: Date.now() });
  });

  it("apply is idempotent", () => {
    const t = setup();
    const id = suggest(t, [{ op: "add", type: "b", x: 0, y: 300, w: 10, h: 10 }], []);
    expect(applySuggestion(t.doc, id, ana, "human:ana")).toBe("applied");
    expect(applySuggestion(t.doc, id, ana, "human:ana")).toBe("applied");
    expect(t.elements()).toHaveLength(3);
  });

  it("is stale when a before element changed or is gone, and then applies nothing", () => {
    const t = setup();
    const id = suggest(t, [{ op: "update", id: t.ids[0], set: { w: 160 } }], [t.ids[0]]);
    applyOps(t.doc, SCREEN, VARIANT, [{ op: "update", id: t.ids[0], set: { x: 60 } }], "human:bob");
    expect(isSuggestionStale(t.doc, readSuggestions(t.doc)[0]!)).toBe(true);
    expect(applySuggestion(t.doc, id, ana, "human:ana")).toBe("stale");
    expect(readSuggestions(t.doc)[0]).toMatchObject({ status: "stale", decidedBy: null });
    expect(t.elements().find((e) => e.id === t.ids[0])!.w).toBe(100);

    const t2 = setup();
    suggest(t2, [{ op: "delete", id: t2.ids[1] }], [t2.ids[1]]);
    applyOps(t2.doc, SCREEN, VARIANT, [{ op: "delete", id: t2.ids[1] }], "human:bob");
    expect(isSuggestionStale(t2.doc, readSuggestions(t2.doc)[0]!)).toBe(true);
  });

  it("a change to another element does not make it stale", () => {
    const t = setup();
    suggest(t, [{ op: "update", id: t.ids[0], set: { w: 160 } }], [t.ids[0]]);
    applyOps(t.doc, SCREEN, VARIANT, [{ op: "update", id: t.ids[1], set: { x: 60 } }], "human:bob");
    expect(isSuggestionStale(t.doc, readSuggestions(t.doc)[0]!)).toBe(false);
  });

  it("dismiss sets status and decider, and leaves the doc alone", () => {
    const t = setup();
    const id = suggest(t, [{ op: "delete", id: t.ids[0] }], [t.ids[0]]);
    dismissSuggestion(t.doc, id, ana, "human:ana");
    expect(readSuggestions(t.doc)[0]).toMatchObject({ status: "dismissed", decidedBy: ana, decidedAt: Date.now() });
    expect(t.elements()).toHaveLength(2);
    expect(applySuggestion(t.doc, id, ana, "human:ana")).toBe("stale");
    expect(t.elements()).toHaveLength(2);
    expect(readSuggestions(t.doc)[0]!.status).toBe("dismissed");
  });

  it("a stale check on a removed variant is stale", () => {
    const t = setup();
    suggest(t, [{ op: "delete", id: t.ids[0] }], [t.ids[0]]);
    const s = { ...readSuggestions(t.doc)[0]!, variant: "gone" };
    expect(isSuggestionStale(t.doc, s)).toBe(true);
  });

  it("keeps the suggested element ids", () => {
    const t = setup();
    const id = suggest(t, [{ op: "add", id: "fixed1", type: "b", x: 0, y: 300, w: 10, h: 10 }], []);
    applySuggestion(t.doc, id, ana, "human:ana");
    const els = listElements(getVariantElements(getVariant(t.doc, SCREEN, VARIANT)!));
    expect(els.map((e) => e.id)).toContain("fixed1");
  });
});
