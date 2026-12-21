import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { addScreen, createDoc, getVariant, getVariantElements, listElements, plainToElement } from "../src/model/doc.js";
import { addReply, createComment, readComments, setCommentStatus, type AuthorRef } from "../src/model/comments.js";
import { HostedDoc } from "../src/server/host.js";
import { createPart, createVariant, deletePart, deleteScreen, deleteVariant, listScreens, pickVariants } from "../src/model/structure.js";
import type { Element } from "../src/model/types.js";

const ana: AuthorRef = { id: "u-ana", name: "Ana", kind: "human" };
const bob: AuthorRef = { id: "u-bob", name: "Bob", kind: "human" };
const region = { x: 1, y: 2, w: 30, h: 30 };

function el(id: string, order: string): Element {
  return { id, type: "btn", x: 10, y: 20, w: 100, h: 40, layer: 0, order, props: { label: id, flags: [] }, createdBy: "test", createdAt: 1 };
}

function fork(doc: Y.Doc): Y.Doc {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  return copy;
}

/** merge everything `from` has into `into` (one transaction per call) */
function pull(into: Y.Doc, from: Y.Doc): void {
  Y.applyUpdate(into, Y.encodeStateAsUpdate(from));
}

/** screen scr001 with variants a (main), b, c (each with two elements) and a second screen scr002 */
function seed(): { base: Y.Doc; a: string; b: string; c: string } {
  const base = createDoc("t", 1);
  addScreen(base, { screenId: "scr001", variantId: "a", name: "Home", variantName: "A" });
  addScreen(base, { screenId: "scr002", variantId: "main", name: "Other" });
  base.transact(() => {
    const map = getVariantElements(getVariant(base, "scr001", "a")!);
    map.set("aaaaaa", plainToElement(el("aaaaaa", "a0")));
    map.set("bbbbbb", plainToElement(el("bbbbbb", "a1")));
  });
  const b = createVariant(base, "scr001", "a", {}, "test");
  const c = createVariant(base, "scr001", "a", {}, "test");
  return { base, a: "a", b, c };
}

const variantIds = (doc: Y.Doc, screen = "scr001") => listScreens(doc).find((s) => s.id === screen)?.variants.map((v) => v.id) ?? [];

describe("item 1: two picks that delete each other's variants", () => {
  it("brings the variants back from the shadow with their ids and element ids; not a human edit", () => {
    const { base, a, b, c } = seed();
    const host = new HostedDoc("h", fork(base));
    const A = fork(base);
    const B = fork(base);
    pickVariants(A, "scr001", [a], "human:a");
    pickVariants(B, "scr001", [b], "human:b");
    pull(host.ydoc, A);
    expect(variantIds(host.ydoc)).toEqual([a]);
    pull(host.ydoc, B); // the merge leaves no variant
    const info = listScreens(host.ydoc).find((s) => s.id === "scr001")!;
    expect(info.variants.map((v) => v.id)).toEqual([a]);
    expect(info.main).toBe(a);
    expect(info.variants[0]!.name).toBe("A");
    expect(listElements(getVariantElements(getVariant(host.ydoc, "scr001", a)!)).map((e) => e.id).sort()).toEqual(["aaaaaa", "bbbbbb"]);
    expect(host.lastHumanEdit("scr001", a, "aaaaaa")).toBeUndefined();
    expect(host.humanEditsUnder("scr001/", 0)).toEqual([]);
    expect(host.humanVariantsAddedSince("scr001", [a], 0)).toEqual([]);
    expect(listScreens(host.ydoc)).toHaveLength(2);
    expect(c).not.toBe(b);
  });

  it("both picks arriving in one transaction: every deleted variant comes back, main is the previous main", () => {
    const { base, a, b, c } = seed();
    const host = new HostedDoc("h", fork(base));
    const A = fork(base);
    const B = fork(base);
    pickVariants(A, "scr001", [a], "human:a");
    pickVariants(B, "scr001", [b], "human:b");
    host.ydoc.transact(() => {
      pull(host.ydoc, A);
      pull(host.ydoc, B);
    });
    const info = listScreens(host.ydoc).find((s) => s.id === "scr001")!;
    expect(info.variants.map((v) => v.id).sort()).toEqual([a, b, c].sort());
    expect(info.main).toBe(a);
    for (const id of [a, b, c]) {
      expect(listElements(getVariantElements(getVariant(host.ydoc, "scr001", id)!)).map((e) => e.id).sort()).toEqual(["aaaaaa", "bbbbbb"]);
    }
    expect(host.humanEditsUnder("scr001/", 0)).toEqual([]);
  });

  it("without a shadow the screen is removed (a screen that came without variants)", () => {
    const { base } = seed();
    const host = new HostedDoc("h", fork(base));
    host.ydoc.transact(() => {
      const s = new Y.Map<unknown>();
      host.ydoc.getMap<Y.Map<unknown>>("screens").set("zzz", s);
      s.set("name", "Ghost");
      s.set("variants", new Y.Map<unknown>());
    }, "human:x");
    expect(listScreens(host.ydoc).map((s) => s.id).sort()).toEqual(["scr001", "scr002"]);
    expect(host.ydoc.getMap("screens").has("zzz")).toBe(false);
  });
});

describe("two people delete different screens of a 2-screen doc at the same time", () => {
  const snap = (doc: Y.Doc) => listScreens(doc).map((s) => ({ id: s.id, name: s.name, order: s.order, main: s.main, variants: s.variants.map((v) => v.id) }));

  it("the most recently deleted screen comes back with its id, order, variants, main and element ids; not a human edit", () => {
    const { base, a, b, c } = seed();
    const before = snap(base).find((s) => s.id === "scr001")!;
    const host = new HostedDoc("h", fork(base));
    const A = fork(base);
    const B = fork(base);
    const C = fork(base);
    deleteScreen(A, "scr002", "human:a");
    deleteScreen(B, "scr001", "human:b");
    const open = createComment(C, { screen: "scr001", variant: a, region, elementIds: [], author: bob, body: "keep me" }, "human:c");
    pull(host.ydoc, A);
    pull(host.ydoc, C);
    expect(snap(host.ydoc).map((s) => s.id)).toEqual(["scr001"]);
    pull(host.ydoc, B); // the merge leaves no screen
    expect(snap(host.ydoc)).toEqual([before]);
    expect([...before.variants].sort()).toEqual([a, b, c].sort());
    expect(listElements(getVariantElements(getVariant(host.ydoc, "scr001", a)!)).map((e) => e.id).sort()).toEqual(["aaaaaa", "bbbbbb"]);
    expect(listElements(getVariantElements(getVariant(host.ydoc, "scr001", b)!)).map((e) => e.id).sort()).toEqual(["aaaaaa", "bbbbbb"]);
    // restored elements are a bulk copy, not human edits
    expect(host.lastHumanEdit("scr001", a, "aaaaaa")).toBeUndefined();
    expect(host.humanEditsUnder("scr001/", 0)).toEqual([]);
    expect(host.humanVariantsAddedSince("scr001", [a, b, c], 0)).toEqual([]);
    // a comment the repair did not resolve stays open
    expect(readComments(host.ydoc).find((x) => x.id === open)?.status).toBe("open");
  });

  it("both deletes in one transaction: both screens come back", () => {
    const { base } = seed();
    const before = snap(base);
    const host = new HostedDoc("h", fork(base));
    const A = fork(base);
    const B = fork(base);
    deleteScreen(A, "scr002", "human:a");
    deleteScreen(B, "scr001", "human:b");
    host.ydoc.transact(() => {
      pull(host.ydoc, A);
      pull(host.ydoc, B);
    });
    expect(snap(host.ydoc)).toEqual(before);
  });

  it("the doc keeps working after the repair (a later delete of one of two screens is fine)", () => {
    const { base } = seed();
    const host = new HostedDoc("h", fork(base));
    const A = fork(base);
    const B = fork(base);
    deleteScreen(A, "scr002", "human:a");
    deleteScreen(B, "scr001", "human:b");
    pull(host.ydoc, A);
    pull(host.ydoc, B);
    const screens = listScreens(host.ydoc);
    expect(screens).toHaveLength(1);
    expect(screens[0]!.variants.length).toBeGreaterThan(0);
    const again = addScreen(host.ydoc, { name: "New" });
    deleteScreen(host.ydoc, screens[0]!.id, "human:a");
    expect(listScreens(host.ydoc).map((s) => s.id)).toEqual([again.screenId]);
  });

  it("without any shadow (nothing to bring back) the D66 default screen comes back", () => {
    const host = new HostedDoc("h", createDoc("t", 1));
    host.ydoc.transact(() => {
      const ghost = new Y.Map<unknown>();
      host.ydoc.getMap<Y.Map<unknown>>("screens").set("ghost1", ghost);
      ghost.set("name", "Ghost");
      ghost.set("variants", new Y.Map<unknown>());
    }, "human:x");
    const screens = listScreens(host.ydoc);
    expect(screens).toHaveLength(1);
    expect(screens[0]).toMatchObject({ name: "Screen 1", main: "main" });
    expect(screens[0]!.id).not.toBe("ghost1");
  });
});

describe("item 2: comments after concurrent structure changes", () => {
  it("a comment made on a variant while it is deleted moves to main as an area comment", () => {
    const { base, a, b } = seed();
    const host = new HostedDoc("h", fork(base));
    const A = fork(base);
    const B = fork(base);
    deleteVariant(A, "scr001", b, "human:a");
    const id = createComment(B, { screen: "scr001", variant: b, region, elementIds: ["aaaaaa"], author: bob, body: "hi" }, "human:b");
    pull(host.ydoc, A);
    pull(host.ydoc, B);
    expect(readComments(host.ydoc).find((x) => x.id === id)).toMatchObject({ screen: "scr001", variant: a, region, elementIds: [], status: "open" });
  });

  it("concurrent picks: no comment is left on a deleted variant", () => {
    const { base, a, b, c } = seed();
    for (const v of [b, c]) createComment(base, { screen: "scr001", variant: v, region, elementIds: [], author: ana, body: v }, "human:a");
    const hostDoc = new HostedDoc("h", fork(base));
    const A = fork(base);
    const B = fork(base);
    pickVariants(A, "scr001", [a], "human:a");
    pickVariants(B, "scr001", [b], "human:b");
    pull(hostDoc.ydoc, A);
    pull(hostDoc.ydoc, B);
    const comments = readComments(hostDoc.ydoc);
    expect(comments).toHaveLength(2);
    for (const cm of comments) expect(variantIds(hostDoc.ydoc)).toContain(cm.variant);
  });

  it("a comment whose screen or part is gone is resolved", () => {
    const { base } = seed();
    const pid = createPart(base, { name: "Header" }, "test");
    const host = new HostedDoc("h", fork(base));
    const A = fork(base);
    const B = fork(base);
    deleteScreen(A, "scr002", "human:a");
    deletePart(A, pid, "human:a");
    const onScreen = createComment(B, { screen: "scr002", variant: "main", region, elementIds: [], author: bob, body: "s" }, "human:b");
    const onPart = createComment(B, { screen: `@part:${pid}`, variant: "@part", region, elementIds: [], author: bob, body: "p" }, "human:b");
    pull(host.ydoc, A);
    pull(host.ydoc, B);
    const all = readComments(host.ydoc);
    expect(all.find((x) => x.id === onScreen)?.status).toBe("resolved");
    expect(all.find((x) => x.id === onPart)?.status).toBe("resolved");
  });
});

describe("item 5: a reply racing a screen delete", () => {
  it("does not reopen a comment on a gone screen", () => {
    const { base } = seed();
    const id = createComment(base, { screen: "scr002", variant: "main", region, elementIds: [], author: ana, body: "q" }, "human:a");
    const host = new HostedDoc("h", fork(base));
    const A = fork(base);
    const B = fork(base);
    deleteScreen(A, "scr002", "human:a"); // resolves its comments
    addReply(B, id, bob, "but wait", "human:b");
    pull(host.ydoc, A);
    pull(host.ydoc, B);
    const c = readComments(host.ydoc).find((x) => x.id === id)!;
    expect(c.replies).toHaveLength(1);
    expect(c.status).toBe("resolved");
  });

  it("still reopens a resolved comment whose screen exists", () => {
    const { base } = seed();
    const id = createComment(base, { screen: "scr002", variant: "main", region, elementIds: [], author: ana, body: "q" }, "human:a");
    const host = new HostedDoc("h", fork(base));
    const A = fork(base);
    const B = fork(base);
    setCommentStatus(A, id, "resolved", "llm:s");
    addReply(B, id, bob, "no", "human:b");
    pull(host.ydoc, A);
    pull(host.ydoc, B);
    expect(readComments(host.ydoc).find((x) => x.id === id)?.status).toBe("open");
  });
});

describe("item 3: the host records who added a variant and when", () => {
  it("humanVariantsAddedSince counts human variants after base only", () => {
    const { base, a } = seed();
    const host = new HostedDoc("h", fork(base));
    const mark = host.seq;
    const h = createVariant(host.ydoc, "scr001", a, {}, "human:ana");
    const l = createVariant(host.ydoc, "scr001", a, {}, "llm:s1");
    expect(host.humanVariantsAddedSince("scr001", [h, l, a], mark)).toEqual([h]);
    expect(host.humanVariantsAddedSince("scr001", [h], host.seq)).toEqual([]);
    deleteVariant(host.ydoc, "scr001", h, "llm:s1");
    expect(host.humanVariantsAddedSince("scr001", [h], mark)).toEqual([]);
  });
});
