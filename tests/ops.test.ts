import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { listElements, getVariant, getVariantElements } from "../src/model/doc.js";
import { applyOps, diffToOps, OpError, type EditOp } from "../src/model/ops.js";
import type { Element } from "../src/model/types.js";
import { SCREEN, VARIANT, docWith } from "./helpers/doc.js";

function start(ops: EditOp[] = []) {
  const t = docWith({ preset: "phone", style: "clean" }, []);
  const res = applyOps(t.doc, SCREEN, VARIANT, ops, "human:test");
  return { ...t, ids: res.addedIds };
}

function read(doc: Y.Doc): Element[] {
  return listElements(getVariantElements(getVariant(doc, SCREEN, VARIANT)!));
}

/** What a diff must reproduce: everything but createdBy/createdAt/order; the paint sequence is the array order. */
function shape(els: Element[]) {
  return els.map((e) => ({ id: e.id, type: e.type, x: e.x, y: e.y, w: e.w, h: e.h, layer: e.layer, props: e.props }));
}

function clone(doc: Y.Doc): Y.Doc {
  const c = new Y.Doc();
  Y.applyUpdate(c, Y.encodeStateAsUpdate(doc));
  return c;
}

const A: EditOp = { op: "add", type: "btn", x: 10, y: 10, w: 100, h: 40, props: { label: "A" } };
const B: EditOp = { op: "add", type: "b", x: 10, y: 100, w: 100, h: 40 };
const C: EditOp = { op: "add", type: "t", x: 10, y: 200, props: { label: "C" } };

describe("applyOps", () => {
  it("adds, updates, reorders and deletes, reporting ids per kind", () => {
    const { doc, ids } = start([A, B, C]);
    const [a, b, c] = ids as [string, string, string];
    const res = applyOps(
      doc,
      SCREEN,
      VARIANT,
      [
        { op: "update", id: a, set: { x: 30, props: { label: "A2" } } },
        { op: "reorder", id: a },
        { op: "delete", id: b },
      ],
      "llm:s1",
    );
    expect(res.updatedIds).toEqual([a]);
    expect(res.reorderedIds).toEqual([a]);
    expect(res.deletedIds).toEqual([b]);
    expect(res.addedIds).toEqual([]);
    expect(res.outcomes.every((o) => !o.error)).toBe(true);
    const els = read(doc);
    expect(els.map((e) => e.id)).toEqual([c, a]);
    expect(els[1]).toMatchObject({ x: 30, props: { label: "A2" } });
  });

  it("uses the id of an add only when it is valid and free", () => {
    const { doc, ids } = start([A]);
    const res = applyOps(
      doc,
      SCREEN,
      VARIANT,
      [
        { ...B, id: "zzzzzz" },
        { ...B, id: ids[0]! },
        { ...B, id: "no" },
      ],
      "human:test",
    );
    expect(res.addedIds[0]).toBe("zzzzzz");
    expect(res.addedIds[1]).not.toBe(ids[0]);
    expect(res.addedIds[2]).not.toBe("no");
    expect(new Set(res.addedIds).size).toBe(3);
  });

  it("can reuse the id of an element deleted earlier in the batch", () => {
    const { doc, ids } = start([A]);
    const res = applyOps(doc, SCREEN, VARIANT, [{ op: "delete", id: ids[0]! }, { ...A, id: ids[0]! }], "human:test");
    expect(res.addedIds).toEqual(ids);
  });

  it("rejects one op and applies the others", () => {
    const { doc, ids } = start([A]);
    const res = applyOps(
      doc,
      SCREEN,
      VARIANT,
      [{ op: "update", id: "nope00", set: { x: 1 } }, { op: "update", id: ids[0]!, set: { x: 50 } }],
      "human:test",
    );
    expect(res.outcomes[0]!.error).toBeInstanceOf(OpError);
    expect(res.outcomes[1]).toMatchObject({ op: "update", id: ids[0] });
    expect(read(doc)[0]!.x).toBe(50);
  });

  it("guard and resolveRef run on the bare id", () => {
    const { doc, ids } = start([A, B]);
    const seen: string[] = [];
    const res = applyOps(
      doc,
      SCREEN,
      VARIANT,
      [{ op: "update", id: `s/v/${ids[0]}`, set: { x: 1 } }, { op: "delete", id: `s/v/${ids[1]}` }],
      "llm:s1",
      {
        resolveRef: (r) => r.split("/").pop()!,
        guard: (id) => {
          seen.push(id);
          if (id === ids[1]) throw new OpError("held");
        },
      },
    );
    expect(seen).toEqual(ids);
    expect(res.outcomes[1]!.error?.message).toBe("held");
    expect(read(doc)).toHaveLength(2);
  });

  it("createdBy defaults to the origin", () => {
    const { doc } = start([A]);
    applyOps(doc, SCREEN, VARIANT, [B], "llm:s9");
    applyOps(doc, SCREEN, VARIANT, [C], "llm:s9", { createdBy: "someone" });
    expect(read(doc).map((e) => e.createdBy)).toEqual(["human:test", "llm:s9", "someone"]);
  });

  it("throws on an unknown screen", () => {
    const { doc } = start();
    expect(() => applyOps(doc, "nope", VARIANT, [A], "x")).toThrow(/unknown screen/);
  });
});

describe("diffToOps", () => {
  /** Applies the diff of before -> after to a copy of `before` and expects `after` back. */
  function roundTrip(setup: EditOp[], change: (doc: Y.Doc, ids: string[]) => void): EditOp[] {
    const { doc, ids } = start(setup);
    const before = read(doc);
    const target = clone(doc);
    change(target, ids);
    const after = read(target);
    const ops = diffToOps(before, after);
    const res = applyOps(doc, SCREEN, VARIANT, ops, "human:test");
    expect(res.outcomes.filter((o) => o.error)).toEqual([]);
    expect(shape(read(doc))).toEqual(shape(after));
    return ops;
  }

  it("is empty for equal states", () => {
    const { doc } = start([A, B]);
    expect(diffToOps(read(doc), read(doc))).toEqual([]);
  });

  it("add keeps the id", () => {
    const ops = roundTrip([A], (d) => applyOps(d, SCREEN, VARIANT, [{ ...B, id: "newone" }], "x"));
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ op: "add", id: "newone", type: "b" });
  });

  it("update carries only the changed fields", () => {
    const ops = roundTrip([A, B], (d, ids) =>
      applyOps(d, SCREEN, VARIANT, [{ op: "update", id: ids[0]!, set: { x: 40, props: { label: "Z", flags: [".d"] } } }], "x"),
    );
    expect(ops).toEqual([{ op: "update", id: expect.any(String), set: { x: 40, props: { label: "Z", flags: [".d"] } } }]);
  });

  it("clears a label and a size", () => {
    roundTrip([{ op: "add", type: "t", x: 5, y: 5, props: { label: "Hi", size: 20 } }], (d, ids) =>
      applyOps(d, SCREEN, VARIANT, [{ op: "update", id: ids[0]!, set: { props: { label: "", size: null } } }], "x"),
    );
  });

  it("delete", () => {
    const ops = roundTrip([A, B, C], (d, ids) => applyOps(d, SCREEN, VARIANT, [{ op: "delete", id: ids[1]! }], "x"));
    expect(ops.map((o) => o.op)).toEqual(["delete"]);
  });

  it("order change becomes reorder", () => {
    const ops = roundTrip([A, B, C], (d, ids) => applyOps(d, SCREEN, VARIANT, [{ op: "reorder", id: ids[0]! }], "x"));
    expect(ops.some((o) => o.op === "reorder")).toBe(true);
  });

  it("reorder without above_id means top; diffToOps leaves the exact final paint order", () => {
    const D: EditOp = { op: "add", type: "b", x: 10, y: 300, w: 100, h: 40 };
    // last to the bottom (via above_id), middle to the top, a swap, and a full reversal
    const moves: Array<(ids: string[]) => EditOp[]> = [
      (ids) => [{ op: "reorder", id: ids[1]! }],
      (ids) => [{ op: "reorder", id: ids[3]!, above_id: ids[0]! }],
      (ids) => [{ op: "reorder", id: ids[0]!, above_id: ids[2]! }],
      (ids) => [...ids.slice(0, 3).reverse(), ids[3]!].map((id) => ({ op: "reorder" as const, id })),
    ];
    for (const move of moves) {
      roundTrip([A, B, C, D], (d, ids) => {
        applyOps(d, SCREEN, VARIANT, move(ids), "x");
      });
    }
  });

  it("reorder together with an add and a delete", () => {
    roundTrip([A, B, C, { op: "add", type: "b", x: 10, y: 300, w: 100, h: 40 }], (d, ids) =>
      applyOps(
        d,
        SCREEN,
        VARIANT,
        [
          { op: "reorder", id: ids[2]! },
          { op: "delete", id: ids[0]! },
          { op: "add", id: "mid111", type: "b", x: 0, y: 0, w: 20, h: 20, above_id: ids[1]! },
          { op: "reorder", id: ids[1]! },
        ],
        "x",
      ),
    );
  });

  it("mixed change with a new element in the middle of the order", () => {
    roundTrip([A, B, C], (d, ids) =>
      applyOps(
        d,
        SCREEN,
        VARIANT,
        [
          { op: "delete", id: ids[0]! },
          { op: "add", id: "mid000", type: "b", x: 0, y: 0, w: 20, h: 20, above_id: ids[1]! },
          { op: "update", id: ids[2]!, set: { y: 220 } },
        ],
        "x",
      ),
    );
  });

  it("a layer change", () => {
    roundTrip([A, B], (d, ids) => applyOps(d, SCREEN, VARIANT, [{ op: "update", id: ids[0]!, set: { layer: 2 } }], "x"));
  });
});
