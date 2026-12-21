import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  PART_VARIANT,
  addScreen,
  createDoc,
  getVariant,
  getVariantCanvas,
  getVariantElements,
  listElements,
  parsePartContainer,
  partContainerId,
  plainToElement,
} from "../src/model/doc.js";
import { createComment, readComments, setCommentStatus } from "../src/model/comments.js";
import { applyOps } from "../src/model/ops.js";
import {
  addPartInstance,
  containerOf,
  createPart,
  createVariant,
  deletePart,
  deleteScreen,
  deleteVariant,
  duplicateScreen,
  listParts,
  listScreens,
  pickVariants,
  promoteVariant,
  renamePart,
  renameScreen,
  renameVariant,
  reorderScreen,
  setRecommended,
  variantToScreen,
} from "../src/model/structure.js";
import type { Element } from "../src/model/types.js";

const O = "test";

function el(id: string, order: string, extra: Partial<Element> = {}): Element {
  return {
    id,
    type: "btn",
    x: 10,
    y: 20,
    w: 100,
    h: 40,
    layer: 0,
    order,
    props: { label: id, flags: [".d"] },
    createdBy: "test",
    createdAt: 1,
    ...extra,
  };
}

function seed(): { doc: Y.Doc; s1: string } {
  const doc = createDoc("t", 1);
  const { screenId } = addScreen(doc, { screenId: "scr001", variantId: "main", name: "Home", canvas: { preset: "phone", style: "clean" } });
  doc.transact(() => {
    const map = getVariantElements(getVariant(doc, screenId, "main")!);
    map.set("aaaaaa", plainToElement(el("aaaaaa", "a0")));
    map.set("bbbbbb", plainToElement(el("bbbbbb", "a1", { type: "t", w: undefined, h: undefined })));
  });
  return { doc, s1: screenId };
}

/** Sync both ways until the docs agree. */
function sync(a: Y.Doc, b: Y.Doc): void {
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)));
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)));
}

function fork(doc: Y.Doc): Y.Doc {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  return copy;
}

describe("part sentinels", () => {
  it("builds and parses the container id", () => {
    expect(partContainerId("abc123")).toBe("@part:abc123");
    expect(parsePartContainer("@part:abc123")).toBe("abc123");
    expect(parsePartContainer("scr001")).toBeUndefined();
    expect(parsePartContainer("@part:")).toBeUndefined();
    expect(PART_VARIANT).toBe("@part");
  });

  it("getVariant resolves a part, so applyOps works on it", () => {
    const { doc } = seed();
    const pid = createPart(doc, { name: "Header" }, O);
    expect(getVariant(doc, partContainerId(pid), PART_VARIANT)).toBe(doc.getMap<Y.Map<unknown>>("parts").get(pid));
    expect(getVariant(doc, partContainerId(pid))).toBeDefined();
    expect(getVariant(doc, partContainerId(pid), "main")).toBeUndefined();
    expect(getVariant(doc, "@part:nope", PART_VARIANT)).toBeUndefined();
    const r = applyOps(doc, partContainerId(pid), PART_VARIANT, [{ op: "add", type: "btn", x: 1, y: 2 }], O);
    expect(r.outcomes[0]?.error).toBeUndefined();
    expect(listElements(getVariantElements(getVariant(doc, partContainerId(pid), PART_VARIANT)!))).toHaveLength(1);
  });
});

describe("screens", () => {
  it("lists screens by (order, id) with variants and main", () => {
    const { doc, s1 } = seed();
    const s2 = duplicateScreen(doc, s1, O);
    const list = listScreens(doc);
    expect(list.map((s) => s.id)).toEqual([s1, s2]);
    expect(list[0]).toMatchObject({ name: "Home", main: "main" });
    expect(list[0]!.variants).toEqual([{ id: "main", name: "main", parent: "", createdAt: expect.any(Number), recommended: false }]);
  });

  it("renames", () => {
    const { doc, s1 } = seed();
    renameScreen(doc, s1, "Start", O);
    expect(listScreens(doc)[0]!.name).toBe("Start");
  });

  it("reorders before another screen, and to the end", () => {
    const { doc, s1 } = seed();
    const s2 = duplicateScreen(doc, s1, O);
    const s3 = duplicateScreen(doc, s2, O);
    expect(listScreens(doc).map((s) => s.id)).toEqual([s1, s2, s3]);
    reorderScreen(doc, s3, s1, O);
    expect(listScreens(doc).map((s) => s.id)).toEqual([s3, s1, s2]);
    reorderScreen(doc, s3, null, O);
    expect(listScreens(doc).map((s) => s.id)).toEqual([s1, s2, s3]);
    reorderScreen(doc, s1, s3, O);
    expect(listScreens(doc).map((s) => s.id)).toEqual([s2, s1, s3]);
    expect(() => reorderScreen(doc, s1, "nope", O)).toThrow(/unknown screen/);
  });

  it("reorder renumbers when neighbours have equal keys", () => {
    const { doc, s1 } = seed();
    const s2 = duplicateScreen(doc, s1, O);
    const s3 = duplicateScreen(doc, s2, O);
    doc.transact(() => {
      const screens = doc.getMap<Y.Map<unknown>>("screens");
      screens.get(s1)!.set("order", "a5");
      screens.get(s2)!.set("order", "a5");
    });
    reorderScreen(doc, s3, s2, O);
    const ids = listScreens(doc).map((s) => s.id);
    expect(ids.indexOf(s3)).toBe(ids.indexOf(s2) - 1);
  });

  it("duplicates every variant: same ids, parent kept, main kept, deep copy", () => {
    const { doc, s1 } = seed();
    const vb = createVariant(doc, s1, null, {}, O);
    promoteVariant(doc, s1, vb, O);
    const copy = duplicateScreen(doc, s1, O);
    const list = listScreens(doc);
    expect(list.map((s) => s.id)).toEqual([s1, copy]);
    const c = list[1]!;
    expect(c.name).toBe("Home copy");
    expect(c.main).toBe(vb);
    expect(c.variants.map((v) => [v.id, v.parent])).toEqual(list[0]!.variants.map((v) => [v.id, v.parent]));
    for (const v of c.variants) {
      const a = listElements(getVariantElements(getVariant(doc, s1, v.id)!));
      const b = listElements(getVariantElements(getVariant(doc, copy, v.id)!));
      expect(b).toEqual(a);
      expect(b.map((e) => e.id)).toEqual(["aaaaaa", "bbbbbb"]);
    }
    // deep: editing the copy leaves the source alone
    applyOps(doc, copy, vb, [{ op: "update", id: "aaaaaa", set: { x: 99 } }], O);
    expect(listElements(getVariantElements(getVariant(doc, s1, vb)!))[0]!.x).toBe(10);
    expect(getVariantCanvas(getVariant(doc, copy, vb)!)).toEqual({ preset: "phone", style: "clean" });
  });

  it("deletes, but not the last screen", () => {
    const { doc, s1 } = seed();
    expect(() => deleteScreen(doc, s1, O)).toThrow(/last screen/);
    const s2 = duplicateScreen(doc, s1, O);
    deleteScreen(doc, s1, O);
    expect(listScreens(doc).map((s) => s.id)).toEqual([s2]);
  });
});

describe("variants", () => {
  it("creates a deep copy of main with parent, ids kept, letters B, C", () => {
    const { doc, s1 } = seed();
    const b = createVariant(doc, s1, undefined, {}, O);
    const c = createVariant(doc, s1, b, {}, O);
    const info = listScreens(doc)[0]!.variants;
    expect(info.map((v) => v.id)).toEqual(["main", b, c]);
    expect(info.map((v) => v.name)).toEqual(["main", "B", "C"]);
    expect(info.map((v) => v.parent)).toEqual(["", "main", b]);
    expect(listElements(getVariantElements(getVariant(doc, s1, b)!))).toEqual(listElements(getVariantElements(getVariant(doc, s1, "main")!)));
    applyOps(doc, s1, b, [{ op: "delete", id: "aaaaaa" }], O);
    expect(getVariantElements(getVariant(doc, s1, "main")!).has("aaaaaa")).toBe(true);
    expect(getVariantElements(getVariant(doc, s1, c)!).has("aaaaaa")).toBe(true);
  });

  it("uses a given name and source", () => {
    const { doc, s1 } = seed();
    const b = createVariant(doc, s1, "main", { name: "Dense", recommended: true }, O);
    expect(listScreens(doc)[0]!.variants.find((v) => v.id === b)).toMatchObject({ name: "Dense", recommended: true });
    expect(() => createVariant(doc, s1, "nope", {}, O)).toThrow(/unknown variant/);
  });

  it("renames", () => {
    const { doc, s1 } = seed();
    renameVariant(doc, s1, "main", "Base", O);
    expect(listScreens(doc)[0]!.variants[0]!.name).toBe("Base");
  });

  it("recommended is exclusive and can be cleared", () => {
    const { doc, s1 } = seed();
    const b = createVariant(doc, s1, null, {}, O);
    const c = createVariant(doc, s1, null, {}, O);
    const rec = () => listScreens(doc)[0]!.variants.filter((v) => v.recommended).map((v) => v.id);
    setRecommended(doc, s1, b, O);
    expect(rec()).toEqual([b]);
    setRecommended(doc, s1, c, O);
    expect(rec()).toEqual([c]);
    createVariant(doc, s1, null, { recommended: true }, O);
    expect(rec()).toHaveLength(1);
    expect(rec()).not.toContain(c);
    setRecommended(doc, s1, null, O);
    expect(rec()).toEqual([]);
    expect(() => setRecommended(doc, s1, "nope", O)).toThrow(/unknown variant/);
  });

  it("promotes", () => {
    const { doc, s1 } = seed();
    const b = createVariant(doc, s1, null, {}, O);
    promoteVariant(doc, s1, b, O);
    expect(listScreens(doc)[0]!.main).toBe(b);
    expect(getVariant(doc, s1)).toBe(getVariant(doc, s1, b));
  });

  it("deletes, but not main or the last variant", () => {
    const { doc, s1 } = seed();
    expect(() => deleteVariant(doc, s1, "main", O)).toThrow(/last variant/);
    const b = createVariant(doc, s1, null, {}, O);
    expect(() => deleteVariant(doc, s1, "main", O)).toThrow(/main/);
    deleteVariant(doc, s1, b, O);
    expect(listScreens(doc)[0]!.variants.map((v) => v.id)).toEqual(["main"]);
  });

  it("pickVariants: first = main, others in the list stay, the rest is deleted, one transaction", () => {
    const { doc, s1 } = seed();
    const b = createVariant(doc, s1, null, {}, O);
    const c = createVariant(doc, s1, null, {}, O);
    let txs = 0;
    doc.on("afterTransaction", () => txs++);
    const deleted = pickVariants(doc, s1, [c, "main"], O);
    expect(txs).toBe(1);
    expect(deleted).toEqual([b]);
    const info = listScreens(doc)[0]!;
    expect(info.main).toBe(c);
    expect(info.variants.map((v) => v.id)).toEqual(["main", c]);
  });

  it("pickVariants: one variant = delete all others; all = only a new main; errors change nothing", () => {
    const { doc, s1 } = seed();
    const b = createVariant(doc, s1, null, {}, O);
    expect(() => pickVariants(doc, s1, [], O)).toThrow(/at least one/);
    expect(() => pickVariants(doc, s1, [b, "nope"], O)).toThrow(/unknown variant/);
    expect(() => pickVariants(doc, "nope", [b], O)).toThrow(/unknown screen/);
    expect(listScreens(doc)[0]!.variants).toHaveLength(2);
    expect(listScreens(doc)[0]!.main).toBe("main");
    expect(pickVariants(doc, s1, ["main", b], O)).toEqual([]);
    expect(pickVariants(doc, s1, [b], O)).toEqual(["main"]);
    expect(listScreens(doc)[0]).toMatchObject({ main: b });
    expect(listScreens(doc)[0]!.variants.map((v) => v.id)).toEqual([b]);
  });

  describe("comments of removed containers (D87)", () => {
    const ana = { id: "u-ana", name: "Ana", kind: "human" as const };
    const mk = (doc: Y.Doc, screen: string, variant: string, elementIds: string[] = ["aaaaaa"]) =>
      createComment(doc, { screen, variant, region: { x: 5, y: 6, w: 40, h: 30 }, elementIds, author: ana, body: "hi" }, "human:ana");
    const find = (doc: Y.Doc, id: string) => readComments(doc).find((c) => c.id === id)!;

    it("deleteVariant moves its comments to main: region kept, elementIds cleared, status kept", () => {
      const { doc, s1 } = seed();
      const b = createVariant(doc, s1, null, {}, O);
      const onB = mk(doc, s1, b);
      const onMain = mk(doc, s1, "main");
      setCommentStatus(doc, onB, "working", O);
      deleteVariant(doc, s1, b, O);
      expect(find(doc, onB)).toMatchObject({ screen: s1, variant: "main", region: { x: 5, y: 6, w: 40, h: 30 }, elementIds: [], status: "working" });
      expect(find(doc, onMain).elementIds).toEqual(["aaaaaa"]);
    });

    it("pickVariants moves the comments of every deleted variant to the new main", () => {
      const { doc, s1 } = seed();
      const b = createVariant(doc, s1, null, {}, O);
      const c = createVariant(doc, s1, null, {}, O);
      const onB = mk(doc, s1, b);
      const onC = mk(doc, s1, c);
      const onMain = mk(doc, s1, "main");
      pickVariants(doc, s1, [c], O);
      expect(find(doc, onB)).toMatchObject({ variant: c, elementIds: [] });
      expect(find(doc, onC)).toMatchObject({ variant: c, elementIds: ["aaaaaa"] });
      expect(find(doc, onMain)).toMatchObject({ variant: c, elementIds: [] });
    });

    it("deleteScreen resolves its comments (kept, readable); other screens are not touched", () => {
      const { doc, s1 } = seed();
      const s2 = duplicateScreen(doc, s1, O);
      const gone = mk(doc, s2, "main");
      const keep = mk(doc, s1, "main");
      deleteScreen(doc, s2, O);
      expect(find(doc, gone)).toMatchObject({ screen: s2, status: "resolved", body: "hi", elementIds: ["aaaaaa"] });
      expect(find(doc, keep).status).toBe("open");
    });

    it("deletePart resolves the comments of the part", () => {
      const { doc } = seed();
      const pid = createPart(doc, { name: "Header" }, O);
      const c = mk(doc, partContainerId(pid), PART_VARIANT, []);
      deletePart(doc, pid, O);
      expect(find(doc, c).status).toBe("resolved");
    });

    it("variantToScreen takes the comments of the variant to the new screen", () => {
      const { doc, s1 } = seed();
      const b = createVariant(doc, s1, null, {}, O);
      const c = mk(doc, s1, b);
      const ns = variantToScreen(doc, s1, b, O);
      expect(find(doc, c)).toMatchObject({ screen: ns, variant: b, elementIds: ["aaaaaa"], status: "open" });
    });
  });

  it("variantToScreen moves a copy into a new screen after the source", () => {
    const { doc, s1 } = seed();
    const s2 = duplicateScreen(doc, s1, O);
    const b = createVariant(doc, s1, null, { name: "Dense" }, O);
    applyOps(doc, s1, b, [{ op: "update", id: "aaaaaa", set: { x: 77 } }], O);
    const ns = variantToScreen(doc, s1, b, O);
    const list = listScreens(doc);
    expect(list.map((s) => s.id)).toEqual([s1, ns, s2]);
    expect(list[0]!.variants.map((v) => v.id)).toEqual(["main"]);
    expect(list[1]).toMatchObject({ name: "Home - Dense", main: b });
    expect(list[1]!.variants).toHaveLength(1);
    expect(listElements(getVariantElements(getVariant(doc, ns)!))[0]!.x).toBe(77);
    expect(() => variantToScreen(doc, s1, "main", O)).toThrow();
  });
});

describe("parts", () => {
  it("creates with default canvas and the style of the first screen", () => {
    const { doc } = seed();
    const pid = createPart(doc, { name: "Header" }, O);
    expect(listParts(doc)).toEqual([{ id: pid, name: "Header", canvas: { w: 390, h: 96, style: "clean" }, usedBy: [] }]);
    const p2 = createPart(doc, { name: "Footer", canvas: { w: 200, h: 50, style: "sketch" } }, O);
    expect(listParts(doc).find((p) => p.id === p2)!.canvas).toEqual({ w: 200, h: 50, style: "sketch" });
    expect(listParts(doc).map((p) => p.name)).toEqual(["Footer", "Header"]);
  });

  it("renames", () => {
    const { doc } = seed();
    const pid = createPart(doc, { name: "Header" }, O);
    renamePart(doc, pid, "Top", O);
    expect(listParts(doc)[0]!.name).toBe("Top");
  });

  it("adds instances with the part size, on top, and lists usedBy", () => {
    const { doc, s1 } = seed();
    const pid = createPart(doc, { name: "Header", canvas: { w: 300, h: 60 } }, O);
    const i1 = addPartInstance(doc, s1, "main", pid, {}, O);
    const i2 = addPartInstance(doc, s1, "main", pid, { x: 5, y: 7, aboveId: "aaaaaa" }, O);
    const els = listElements(getVariantElements(getVariant(doc, s1, "main")!));
    const inst = els.find((e) => e.id === i1)!;
    expect(inst).toMatchObject({ type: "part", x: 0, y: 0, w: 300, h: 60, layer: 0, props: { flags: [], partId: pid } });
    expect(els.map((e) => e.id)).toEqual(["aaaaaa", i2, "bbbbbb", i1]);
    expect(els.find((e) => e.id === i2)).toMatchObject({ x: 5, y: 7 });
    expect(listParts(doc)[0]!.usedBy).toEqual([{ screen: s1, variant: "main", instanceIds: [i1, i2].sort() }]);
    expect(() => addPartInstance(doc, s1, "main", "nope", {}, O)).toThrow(/unknown part/);
    expect(() => addPartInstance(doc, s1, "main", pid, { aboveId: "zzzzzz" }, O)).toThrow(/above_id/);
  });

  it("rejects an instance inside a part", () => {
    const { doc } = seed();
    const pid = createPart(doc, { name: "Header" }, O);
    const other = createPart(doc, { name: "Other" }, O);
    expect(() => addPartInstance(doc, partContainerId(pid), PART_VARIANT, other, {}, O)).toThrow(/part/);
    expect(containerOf(doc, partContainerId(pid), PART_VARIANT)).toBe(getVariant(doc, partContainerId(pid)));
  });

  it("delete removes every instance in every variant, same transaction", () => {
    const { doc, s1 } = seed();
    const s2 = duplicateScreen(doc, s1, O);
    const b = createVariant(doc, s1, null, {}, O);
    const pid = createPart(doc, { name: "Header" }, O);
    const keep = createPart(doc, { name: "Keep" }, O);
    addPartInstance(doc, s1, "main", pid, {}, O);
    addPartInstance(doc, s1, b, pid, {}, O);
    addPartInstance(doc, s2, "main", pid, {}, O);
    const kept = addPartInstance(doc, s2, "main", keep, {}, O);
    let txs = 0;
    doc.on("afterTransaction", () => txs++);
    deletePart(doc, pid, O);
    expect(txs).toBe(1);
    expect(listParts(doc).map((p) => p.id)).toEqual([keep]);
    expect(listElements(getVariantElements(getVariant(doc, s1, "main")!)).map((e) => e.type)).toEqual(["btn", "t"]);
    expect(listElements(getVariantElements(getVariant(doc, s1, b)!)).map((e) => e.type)).toEqual(["btn", "t"]);
    expect(listElements(getVariantElements(getVariant(doc, s2, "main")!)).map((e) => e.id)).toContain(kept);
    expect(getVariantElements(getVariant(doc, s2, "main")!).size).toBe(3);
  });

  it("part elements keep ids unique across the doc", () => {
    const { doc, s1 } = seed();
    const pid = createPart(doc, { name: "Header" }, O);
    const r = applyOps(doc, partContainerId(pid), PART_VARIANT, [{ op: "add", type: "btn", x: 1, y: 1 }], O);
    const id = r.addedIds[0]!;
    expect(["aaaaaa", "bbbbbb"]).not.toContain(id);
    expect(getVariantElements(getVariant(doc, s1, "main")!).has(id)).toBe(false);
  });
});

describe("transactions", () => {
  it("every writer is one transaction", () => {
    const { doc, s1 } = seed();
    const pid = createPart(doc, { name: "P" }, O);
    const counts: number[] = [];
    let txs = 0;
    doc.on("afterTransaction", () => txs++);
    const run = (fn: () => unknown) => {
      txs = 0;
      fn();
      counts.push(txs);
    };
    let b = "";
    run(() => renameScreen(doc, s1, "X", O));
    run(() => (b = createVariant(doc, s1, null, { recommended: true }, O)));
    run(() => setRecommended(doc, s1, null, O));
    run(() => renameVariant(doc, s1, b, "Y", O));
    run(() => promoteVariant(doc, s1, b, O));
    run(() => addPartInstance(doc, s1, b, pid, {}, O));
    run(() => renamePart(doc, pid, "Q", O));
    run(() => duplicateScreen(doc, s1, O));
    expect(counts).toEqual(counts.map(() => 1));
  });
});

describe("concurrency", () => {
  it("promote vs delete of the same variant: main falls back", () => {
    const { doc: a, s1 } = seed();
    const b = createVariant(a, s1, null, {}, O);
    const bob = fork(a);
    // A promotes the variant; B deletes it (it is not main on B's side)
    promoteVariant(a, s1, b, O);
    deleteVariant(bob, s1, b, O);
    sync(a, bob);
    for (const d of [a, bob]) {
      const s = listScreens(d)[0]!;
      expect(s.variants.map((v) => v.id)).toEqual(["main"]);
      expect(s.main).toBe("main");
      expect(getVariant(d, s1)).toBeDefined();
    }
    expect(listScreens(a)).toEqual(listScreens(bob));
  });

  it("delete part vs insert instance: the dangling instance is skipped by the lister and the generator", () => {
    const { doc: a, s1 } = seed();
    const pid = createPart(a, { name: "Header" }, O);
    const bob = fork(a);
    deletePart(a, pid, O);
    const inst = addPartInstance(bob, s1, "main", pid, {}, "bob");
    sync(a, bob);
    for (const d of [a, bob]) {
      expect(listParts(d)).toEqual([]);
      // the instance survived the merge, but its part is gone
      expect(getVariantElements(getVariant(d, s1, "main")!).has(inst)).toBe(true);
    }
    expect(listScreens(a)).toEqual(listScreens(bob));
  });

  it("two docs creating variants and screens never collide", () => {
    const { doc: a, s1 } = seed();
    const bob = fork(a);
    const va = createVariant(a, s1, null, {}, "ana");
    const vb = createVariant(bob, s1, null, {}, "bob");
    const sa = duplicateScreen(a, s1, "ana");
    const sb = duplicateScreen(bob, s1, "bob");
    sync(a, bob);
    expect(va).not.toBe(vb);
    expect(sa).not.toBe(sb);
    expect(listScreens(a)).toEqual(listScreens(bob));
    expect(listScreens(a)).toHaveLength(3);
    expect(listScreens(a)[0]!.variants).toHaveLength(3);
  });

  it("concurrent setRecommended shows at most one badge", () => {
    const { doc: a, s1 } = seed();
    const b = createVariant(a, s1, null, {}, O);
    const c = createVariant(a, s1, null, {}, O);
    const bob = fork(a);
    setRecommended(a, s1, b, "ana");
    setRecommended(bob, s1, c, "bob");
    sync(a, bob);
    expect(listScreens(a)[0]!.variants.filter((v) => v.recommended)).toHaveLength(1);
    expect(listScreens(a)).toEqual(listScreens(bob));
  });
});
