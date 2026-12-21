import { describe, expect, it } from "vitest";
import { CATALOG, listElementTypes } from "../src/catalog/catalog.js";
import { checkWf } from "../src/iw/node.js";
import { encodeLabel } from "../src/wf/label.js";
import { generateWf } from "../src/wf/generate.js";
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
