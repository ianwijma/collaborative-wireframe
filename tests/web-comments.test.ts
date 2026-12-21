import { describe, expect, it } from "vitest";
import { addSuggestion, createComment, readComments, readSuggestions, type CommentPlain } from "../src/model/comments";
import { addScreen, createDoc, getVariant, getVariantElements } from "../src/model/doc";
import {
  cardSuggestions,
  commentAt,
  notListening,
  pinLayout,
  regionFromDrag,
  regionFromTap,
  relativeTime,
  threadsFor,
} from "../web/src/comments";
import { ghostView } from "../web/src/ghost";
import { addElement, readView } from "../web/src/model";
import type { Peer } from "../web/src/presence";

const size = { w: 390, h: 844 };
const author = { id: "u1", name: "Ana", kind: "human" as const };

describe("region from drag and tap", () => {
  it("snaps both ends, normalises the corners and clamps to the canvas", () => {
    expect(regionFromDrag({ x: 102, y: 48 }, { x: 11, y: 9 }, size)).toEqual({ x: 10, y: 10, w: 90, h: 40 });
    expect(regionFromDrag({ x: -30, y: 800 }, { x: 500, y: 900 }, size)).toEqual({ x: 0, y: 800, w: 390, h: 44 });
  });
  it("never returns an empty region", () => {
    expect(regionFromDrag({ x: 100, y: 100 }, { x: 101, y: 100 }, size)).toEqual({ x: 100, y: 100, w: 5, h: 5 });
  });
  it("a tap uses the element rect, else a 40x40 box at the point", () => {
    expect(regionFromTap({ x: 50, y: 50 }, { x: 10, y: 20, w: 100, h: 30 }, size)).toEqual({ x: 10, y: 20, w: 100, h: 30 });
    expect(regionFromTap({ x: 100, y: 100 }, null, size)).toEqual({ x: 80, y: 80, w: 40, h: 40 });
    expect(regionFromTap({ x: 2, y: 840 }, null, size)).toEqual({ x: 0, y: 804, w: 40, h: 40 });
  });
});

describe("pin layout", () => {
  it("sits outside the top-left corner and stacks pins that would overlap", () => {
    const l = pinLayout(
      [
        { id: "a", region: { x: 100, y: 50, w: 20, h: 20 } },
        { id: "b", region: { x: 100, y: 50, w: 40, h: 40 } },
        { id: "c", region: { x: 300, y: 50, w: 40, h: 40 } },
      ],
      1,
    );
    expect(l.get("a")).toEqual({ x: 82, y: 64 });
    expect(l.get("b")).toEqual({ x: 82, y: 108 });
    expect(l.get("c")!.y).toBe(64);
  });
  it("keeps every pair of pins at least 44 px apart (their hit areas do not overlap)", () => {
    const l = pinLayout(
      [0, 1, 2, 3].map((i) => ({ id: `p${i}`, region: { x: 100 + i * 10, y: 50 + i * 5, w: 20, h: 20 } })),
      1,
    );
    const pts = [...l.values()];
    for (let i = 0; i < pts.length; i++) {
      for (let j = i + 1; j < pts.length; j++) {
        const far = Math.abs(pts[i]!.x - pts[j]!.x) >= 44 || Math.abs(pts[i]!.y - pts[j]!.y) >= 44;
        expect(far).toBe(true);
      }
    }
  });
  it("scales with the zoom", () => {
    expect(pinLayout([{ id: "a", region: { x: 100, y: 50, w: 20, h: 20 } }], 2).get("a")).toEqual({ x: 182, y: 114 });
  });
});

describe("commentAt", () => {
  it("returns the newest comment under the point", () => {
    const mk = (id: string, x: number): CommentPlain =>
      ({ id, region: { x, y: 0, w: 100, h: 100 } }) as unknown as CommentPlain;
    const list = [mk("old", 0), mk("new", 50)];
    expect(commentAt(list, { x: 60, y: 10 })).toBe("new");
    expect(commentAt(list, { x: 10, y: 10 })).toBe("old");
    expect(commentAt(list, { x: 300, y: 10 })).toBeNull();
  });
});

const llm = (extra: Partial<Peer> = {}): Peer => ({
  clientId: 1,
  user: { id: "llm", name: "Claude", color: "#c2410c", kind: "llm" },
  screen: "",
  variant: "",
  selection: [],
  cursor: null,
  dragging: null,
  activeAt: 0,
  cursorAt: 0,
  ...extra,
});
const cmt = (status: CommentPlain["status"], assignee: CommentPlain["assignee"] = "llm") =>
  ({ status, assignee }) as CommentPlain;

describe("not-listening banner (D18)", () => {
  it("shows with an open llm comment and no listening LLM", () => {
    expect(notListening([], [cmt("open")], 1000)).toBe(true);
    expect(notListening([llm({ listening: false })], [cmt("open")], 1000)).toBe(true);
  });
  it("hides while listening, while working, or with nothing waiting", () => {
    expect(notListening([llm({ listening: true })], [cmt("open")], 1000)).toBe(false);
    expect(notListening([llm({ working: true, activeSeenAt: 900 })], [cmt("open")], 1000)).toBe(false);
    expect(notListening([], [cmt("working"), cmt("resolved"), cmt("open", "human")], 1000)).toBe(false);
  });
  it("working that went stale counts as not working", () => {
    expect(notListening([llm({ working: true, activeSeenAt: 0 })], [cmt("open")], 60_000)).toBe(true);
  });
});

describe("relative time", () => {
  const now = 10_000_000;
  it("formats minutes, hours, days", () => {
    expect(relativeTime(now - 5_000, now)).toBe("just now");
    expect(relativeTime(now - 120_000, now)).toBe("2 min ago");
    expect(relativeTime(now - 3 * 3_600_000, now)).toBe("3 h ago");
    expect(relativeTime(now - 2 * 86_400_000, now)).toBe("2 d ago");
    expect(relativeTime(now + 5_000, now)).toBe("just now");
  });
});

describe("suggestion card list", () => {
  const s = (id: string, status: string, screen = "s1") => ({ id, status, screen, variant: "v1" }) as never;
  it("shows pending, plus stale ones this page saw pending and has not acknowledged", () => {
    const all = [s("a", "pending"), s("b", "stale"), s("c", "stale"), s("d", "applied"), s("e", "pending", "s2")];
    const out = cardSuggestions(all, "s1", "v1", new Set(["b"]), new Set());
    expect(out.map((x) => x.id)).toEqual(["a", "b"]);
    expect(cardSuggestions(all, "s1", "v1", new Set(["b"]), new Set(["b"])).map((x) => x.id)).toEqual(["a"]);
  });
});

describe("ghost view", () => {
  it("applies the ops on a clone: live doc untouched, marks for changed and deleted", () => {
    const doc = createDoc("t");
    const { screenId, variantId } = addScreen(doc, { canvas: { preset: "phone", style: "clean" } });
    const t = { doc, userId: "u1", screenId, variantId };
    const keep = addElement(t, "btn", { x: 195, y: 100 })!;
    const gone = addElement(t, "btn", { x: 195, y: 300 })!;
    const live = readView(doc)!;
    const before = Object.fromEntries(live.elements.map((e) => [e.id, e]));
    const sid = addSuggestion(
      doc,
      {
        author: { id: "llm", name: "Claude", kind: "llm" },
        screen: screenId,
        variant: variantId,
        summary: "Rename and drop",
        ops: [
          { op: "update", id: keep, set: { props: { label: "Changed" } } },
          { op: "delete", id: gone },
          { op: "add", type: "btn", x: 20, y: 400, w: 100, h: 40 },
        ],
        before: { [keep]: before[keep]!, [gone]: before[gone]! },
        base: 0,
        commentId: null,
      },
      "llm:test",
    );
    const s = readSuggestions(doc).find((x) => x.id === sid)!;
    const g = ghostView(doc, live, s)!;
    expect(g.view.elements.find((e) => e.id === keep)?.props.label).toBe("Changed");
    expect(g.view.elements.some((e) => e.id === gone)).toBe(false);
    expect(g.marks.changed).toHaveLength(2);
    expect(g.marks.removed).toHaveLength(1);
    // the live doc did not change
    const map = getVariantElements(getVariant(doc, screenId, variantId)!);
    expect(map.size).toBe(2);
    expect(map.has(gone)).toBe(true);
  });
});

describe("threadsFor", () => {
  it("keeps the comments of one screen/variant in creation order", () => {
    const doc = createDoc("t");
    const a = createComment(doc, { screen: "s1", variant: "v1", region: { x: 0, y: 0, w: 5, h: 5 }, elementIds: [], author, body: "a" }, "human:u1");
    createComment(doc, { screen: "s2", variant: "v1", region: { x: 0, y: 0, w: 5, h: 5 }, elementIds: [], author, body: "b" }, "human:u1");
    expect(threadsFor(readComments(doc), "s1", "v1").map((c) => c.id)).toEqual([a]);
  });
});
