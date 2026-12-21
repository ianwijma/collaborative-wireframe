import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { CATALOG, getEntry, listElementTypes } from "../src/catalog/catalog.js";
import { checkWf } from "../src/iw/node.js";
import { PART_VARIANT, addScreen, createDoc, getVariant, getVariantElements, listElements, partContainerId } from "../src/model/doc.js";
import { applyOps, diffToOps } from "../src/model/ops.js";
import { rectOf } from "../src/model/rect.js";
import { addPartInstance, createPart, deletePart } from "../src/model/structure.js";
import { encodeLabel } from "../src/wf/label.js";
import { generateFor, generateWf } from "../src/wf/generate.js";
import { parseWf } from "../src/wf/parse.js";
import type { Element } from "../src/model/types.js";
import { ALL_FIXTURES, TYPE_SPECS, fixture } from "./fixtures/index.js";

describe("catalog", () => {
  it("has an entry for every supported type of spec 3.2", () => {
    const types = CATALOG.map((e) => e.type).sort();
    const expected = (
      "b i o av p l a btn in search chk radio tog slider prog list card video seg sel chip badge table side ico chart " +
      "status nav tabs kbd sheet modal toast t n h dim blur"
    )
      .split(" ")
      .sort();
    expect(types).toEqual(expected);
    expect(Object.keys(TYPE_SPECS).sort()).toEqual(expected);
  });

  it("list_element_types is JSON-safe and carries aliases", () => {
    const list = listElementTypes();
    expect(JSON.parse(JSON.stringify(list))).toEqual(list);
    expect(list.find((e) => e.type === "btn")?.aliases).toEqual(["button"]);
    expect(list.find((e) => e.type === "dim")?.colorFlags).toEqual([]);
  });
});

describe("generateWf", () => {
  const fx = fixture("g", { preset: "phone", style: "sketch" }, [
    ["btn", [20, 20, 120, 60], "Go"],
    ["t", [20, 80], "Hello world", { flags: [".b"], size: 20 }],
    ["b", [10, 100, 200, 180], undefined, { flags: [".d"], layer: 2 }],
    ["dim", [], "40"],
  ]);

  it("writes canvas, style, then elements in paint order with a line map", () => {
    const g = generateWf(fx);
    expect(g.text).toBe(
      ["phone", "style sketch", "btn 20 20 120 60 Go", "t 20 80 Hello world .b .20", "dim 40", "b 10 100 200 180 .d .z2", ""].join("\n"),
    );
    expect(g.lines).toEqual([
      { line: 3, elementId: "e00001" },
      { line: 4, elementId: "e00002" },
      { line: 5, elementId: "e00004" },
      { line: 6, elementId: "e00003" },
    ]);
  });

  it("is deterministic and sorts by layer, order, id", () => {
    const els = [...fx.elements].reverse();
    expect(generateWf({ canvas: fx.canvas, elements: els })).toEqual(generateWf(fx));
    const layered: Element[] = fx.elements.map((e) => ({ ...e }));
    layered[2]!.layer = 0;
    layered[0]!.layer = 1;
    const lines = generateWf({ canvas: fx.canvas, elements: layered }).text.split("\n");
    expect(lines.at(-2)).toBe("btn 20 20 120 60 Go .z1");
  });

  it("writes an explicit size as WxH and omits style when unset", () => {
    expect(generateWf({ canvas: { w: 480, h: 330 }, elements: [] }).text).toBe("480x330\n");
  });

  it("never emits g, z or use", () => {
    for (const f of ALL_FIXTURES) {
      for (const line of generateWf(f).text.split("\n")) expect(line).not.toMatch(/^(g|z|use)\b/);
    }
  });

  it("adds a dot to bare flags and writes the layer as digits only", () => {
    const f = fixture("f", { preset: "phone" }, [["btn", [0, 0, 50, 20], "A", { flags: ["s", ".red"], layer: -3 }]]);
    expect(generateWf(f).text).toBe("phone\nbtn 0 0 50 20 A .s .red\n");
  });

  it("every fixture generates .wf with zero IW diagnostics", () => {
    for (const f of ALL_FIXTURES) {
      const g = generateWf(f);
      const r = checkWf(g.text);
      expect(r.diagnostics, `${f.name}\n${g.text}\n${r.formatted}`).toEqual([]);
    }
  });
});

describe("generateWf: part instances", () => {
  const partEls = (): Element[] =>
    fixture("p", { w: 390, h: 96 }, [
      ["b", [0, 0, 100, 40], "Logo"],
      ["t", [10, 50], "Menu", { layer: 5 }],
    ]).elements;
  const inst = (id: string, order: string, x: number, y: number, layer = 0, partId = "pppppp"): Element => ({
    id,
    type: "part",
    x,
    y,
    w: 390,
    h: 96,
    layer,
    order,
    props: { flags: [], partId },
    createdBy: "test",
    createdAt: 1,
  });
  const screenEls = (): Element[] => {
    const [btn, txt] = fixture("s", { preset: "phone" }, [
      ["btn", [20, 300, 120, 340], "Go"],
      ["t", [20, 400], "Footer"],
    ]).elements;
    return [{ ...btn!, order: "a0" }, { ...txt!, order: "a2" }];
  };
  const parts = new Map([["pppppp", { canvas: { w: 390, h: 96 }, elements: partEls() }]]);

  it("inlines the part elements at the instance place, offset, on the instance layer, in the part's paint order", () => {
    const g = generateWf({ canvas: { preset: "phone" }, elements: [...screenEls(), inst("inst01", "a1", 5, 100)], parts });
    expect(g.text).toBe(
      ["phone", "btn 20 300 120 340 Go", "b 5 100 105 140 Logo", "t 15 150 Menu", "t 20 400 Footer", ""].join("\n"),
    );
    expect(g.lines).toEqual([
      { line: 2, elementId: "e00001" },
      { line: 3, elementId: "pppppp:e00001", instanceId: "inst01" },
      { line: 4, elementId: "pppppp:e00002", instanceId: "inst01" },
      { line: 5, elementId: "e00002" },
    ]);
  });

  it("writes the instance layer on every inlined element (part layers are replaced)", () => {
    const g = generateWf({ canvas: { preset: "phone" }, elements: [inst("inst01", "a1", 0, 0, 3)], parts });
    expect(g.text).toBe(["phone", "b 0 0 100 40 Logo .z3", "t 10 50 Menu .z3", ""].join("\n"));
    expect(checkWf(g.text).diagnostics).toEqual([]);
  });

  it("paints at the instance position: a higher layer element comes after, an instance on a higher layer after lower ones", () => {
    const els = [...screenEls(), inst("inst01", "a1", 0, 0, 1)];
    const lines = generateWf({ canvas: { preset: "phone" }, elements: els, parts }).text.split("\n");
    expect(lines.slice(1, 3)).toEqual(["btn 20 300 120 340 Go", "t 20 400 Footer"]);
    expect(lines[3]).toBe("b 0 0 100 40 Logo .z1");
  });

  it("two instances of one part inline twice, with distinct instance ids", () => {
    const g = generateWf({
      canvas: { preset: "phone" },
      elements: [inst("inst01", "a0", 0, 0), inst("inst02", "a1", 0, 200)],
      parts,
    });
    expect(g.lines.map((l) => l.instanceId)).toEqual(["inst01", "inst01", "inst02", "inst02"]);
    expect(g.text.split("\n")[3]).toBe("b 0 200 100 240 Logo");
  });

  it("a missing part (or no parts input) writes nothing", () => {
    const els = [...screenEls(), inst("inst01", "a1", 0, 0, 0, "gone00")];
    const plain = generateWf({ canvas: { preset: "phone" }, elements: screenEls() });
    expect(generateWf({ canvas: { preset: "phone" }, elements: els, parts })).toEqual(plain);
    expect(generateWf({ canvas: { preset: "phone" }, elements: els })).toEqual(plain);
  });

  it("part instances inside a part are ignored (no nesting)", () => {
    const nested = new Map([
      ["pppppp", { canvas: { w: 390, h: 96 }, elements: [...partEls(), inst("inner1", "z", 0, 0, 0, "qqqqqq")] }],
      ["qqqqqq", { canvas: { w: 10, h: 10 }, elements: partEls() }],
    ]);
    const g = generateWf({ canvas: { preset: "phone" }, elements: [inst("inst01", "a1", 0, 0)], parts: nested });
    expect(g.lines).toHaveLength(2);
  });

  it("is deterministic and unchanged for input without parts", () => {
    const els = [...screenEls(), inst("inst01", "a1", 5, 100)];
    expect(generateWf({ canvas: { preset: "phone" }, elements: [...els].reverse(), parts })).toEqual(
      generateWf({ canvas: { preset: "phone" }, elements: els, parts }),
    );
    for (const f of ALL_FIXTURES) expect(generateWf(f).lines.every((l) => l.instanceId === undefined)).toBe(true);
  });

  it("generateFor collects the parts from the doc; a part container gets no nesting; a deleted part writes nothing", () => {
    const doc = createDoc("t", 1);
    addScreen(doc, { screenId: "scr001", variantId: "main", canvas: { preset: "phone" } });
    const pid = createPart(doc, { name: "Header", canvas: { w: 390, h: 96 } }, "t");
    applyOps(doc, partContainerId(pid), PART_VARIANT, [{ op: "add", id: "abcdef", type: "btn", x: 1, y: 2, w: 10, h: 20, props: { label: "Hi" } }], "t");
    const instId = addPartInstance(doc, "scr001", "main", pid, { x: 100, y: 50 }, "t");
    const g = generateFor(doc, "scr001", "main");
    expect(g.text).toBe("phone\nbtn 101 52 111 72 Hi\n");
    expect(g.lines).toEqual([{ line: 2, elementId: `${pid}:abcdef`, instanceId: instId }]);
    expect(generateFor(doc, partContainerId(pid), PART_VARIANT).text).toBe("390x96\nbtn 1 2 11 22 Hi\n");
    expect(generateFor(doc, "scr001").text).toBe(g.text);
    expect(() => generateFor(doc, "nope", "main")).toThrow(/unknown/);
    // dangling instance (its part removed without the cleanup, as after a concurrent merge)
    doc.getMap("parts").delete(pid);
    expect(generateFor(doc, "scr001", "main")).toEqual({ text: "phone\n", lines: [] });
  });

  it("concurrent: delete part on one doc, insert instance on the other -> the generator skips the instance", () => {
    const a = createDoc("t", 1);
    addScreen(a, { screenId: "scr001", variantId: "main", canvas: { preset: "phone" } });
    const pid = createPart(a, { name: "Header" }, "t");
    applyOps(a, partContainerId(pid), PART_VARIANT, [{ op: "add", type: "btn", x: 1, y: 2 }], "t");
    const b = new Y.Doc();
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    deletePart(a, pid, "ana");
    addPartInstance(b, "scr001", "main", pid, {}, "bob");
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)));
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)));
    for (const d of [a, b]) expect(generateFor(d, "scr001", "main")).toEqual({ text: "phone\n", lines: [] });
  });
});

describe("part catalog entry", () => {
  it("is found by getEntry but is not in the picker catalog or the parser", () => {
    expect(getEntry("part")).toMatchObject({ kind: "box", usesLabel: false, flags: [] });
    expect(CATALOG.some((e) => e.type === "part")).toBe(false);
    expect(listElementTypes().some((e) => e.type === "part")).toBe(false);
    expect(parseWf("phone\npart 0 0 10 10\n").diagnostics.length).toBeGreaterThan(0);
  });

  it("rect, ops and diffToOps handle a part instance", () => {
    const doc = createDoc("t", 1);
    addScreen(doc, { screenId: "scr001", variantId: "main", canvas: { preset: "phone" } });
    const pid = createPart(doc, { name: "H", canvas: { w: 300, h: 60 } }, "t");
    const r = applyOps(doc, "scr001", "main", [{ op: "add", type: "part", x: 4, y: 6, props: { partId: pid } }], "t");
    expect(r.outcomes[0]?.error).toBeUndefined();
    const el = listElements(getVariantElements(getVariant(doc, "scr001", "main")!))[0]!;
    expect(rectOf(el, { preset: "phone" })).toEqual({ x: 4, y: 6, w: el.w, h: el.h });
    const bad = applyOps(
      doc,
      "scr001",
      "main",
      [
        { op: "add", type: "part", x: 0, y: 0 },
        { op: "add", type: "part", x: 0, y: 0, props: { partId: pid, label: "x" } },
        { op: "update", id: el.id, set: { w: 5 } },
        { op: "update", id: el.id, set: { props: { label: "x" } } },
        { op: "update", id: el.id, set: { x: 50 } },
      ],
      "t",
    );
    expect(bad.outcomes.map((o) => Boolean(o.error))).toEqual([true, true, true, true, false]);
    const moved: Element = { ...el, x: 90 };
    expect(diffToOps([el], [moved])).toEqual([{ op: "update", id: el.id, set: { x: 90 } }]);
    expect(diffToOps([], [el])).toMatchObject([{ op: "add", type: "part", props: { partId: pid } }]);
  });
});

describe("label encoding", () => {
  it.each([
    ["Hello", "Hello"],
    ["a; b", "a\\; b"],
    ["say \"hi\"", 'say \\"hi\\"'],
    ["Issue #42", "Issue #42"],
    ["done #", "done \\#"],
    ["Save .5", "Save \\.5"],
    ["Visit example .com", "Visit example \\.com"],
    ["file.png", "file.png"],
    ["  padded  ", '" padded "'],
    ["a   b", "a b"],
    ["A | *B", "A | *B"],
    ["C:\\temp", "C:\\temp"],
    ["end\\;", "end\\\\\\;"],
  ])("%j -> %j", (label, wf) => {
    expect(encodeLabel(label)).toBe(wf);
  });

  it("a quoted label ending in a backslash keeps its closing quote and round-trips", () => {
    for (const label of [" a\\", " a\\\\", "\\ "]) {
      const f = fixture("l", { preset: "phone" }, [["t", [10, 10], label]]);
      const g = generateWf(f);
      expect(checkWf(g.text).diagnostics, `${JSON.stringify(label)} -> ${g.text}`).toEqual([]);
      expect(parseWf(g.text).elements[0]!.props.label, g.text).toBe(label);
    }
  });

  it("a label with a literal backslash before a flag-shaped word round-trips", () => {
    for (const label of ["\\.5", "x \\.com", "\\\\.5", ".5"]) {
      const f = fixture("l", { preset: "phone" }, [["t", [10, 10], label]]);
      const g = generateWf(f);
      expect(checkWf(g.text).diagnostics, `${JSON.stringify(label)} -> ${g.text}`).toEqual([]);
      expect(parseWf(g.text).elements[0]!.props.label, g.text).toBe(label);
    }
  });

  it("encoded labels survive IW with no diagnostics", () => {
    for (const label of ["a; b", 'say "hi"', "Issue #42", "done #", "Save .5", "Visit .com", "  padded  ", "C:\\temp", "#fff"]) {
      const f = fixture("l", { preset: "phone" }, [["t", [10, 10], label]]);
      const g = generateWf(f);
      expect(checkWf(g.text).diagnostics, `${JSON.stringify(label)} -> ${g.text}`).toEqual([]);
    }
  });
});
