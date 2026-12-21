import { describe, expect, it } from "vitest";
import { CATALOG } from "../src/catalog/catalog.js";
import { applyWf } from "../src/wf/apply.js";
import { generateWf } from "../src/wf/generate.js";
import { ID_PATTERN } from "../src/model/ids.js";
import { ALL_FIXTURES, SCREEN_FIXTURES, TYPE_FIXTURES, view } from "./fixtures/index.js";
import { SCREEN, VARIANT, docWith } from "./helpers/doc.js";

describe("round trip: model -> .wf -> parse -> match -> model", () => {
  it("covers one fixture per supported type and 3 screens", () => {
    expect(TYPE_FIXTURES).toHaveLength(CATALOG.length);
    expect(SCREEN_FIXTURES).toHaveLength(3);
  });

  for (const fx of ALL_FIXTURES) {
    it(`${fx.name}: identical model, every id kept, nothing changed`, () => {
      const t = docWith(fx.canvas, fx.elements);
      const before = t.elements().map(view);
      const g = generateWf(fx);
      const r = applyWf(t.doc, SCREEN, VARIANT, g.text, "rt");
      expect(r.ok, g.text).toBe(true);
      if (!r.ok) return;
      expect(r.newIds).toEqual([]);
      expect(r.deleted).toEqual([]);
      expect(r.applied).toEqual({ updated: [], added: 0, deleted: 0 });
      expect(t.elements().map(view)).toEqual(before);
      expect(t.canvas()).toEqual(fx.canvas);
      // and the text is stable
      expect(generateWf({ canvas: t.canvas(), elements: t.elements() }).text).toBe(g.text);
    });

    it(`${fx.name}: into an empty variant gives the same elements with new ids`, () => {
      const t = docWith(fx.canvas, []);
      const g = generateWf(fx);
      const r = applyWf(t.doc, SCREEN, VARIANT, g.text, "rt");
      expect(r.ok, g.text).toBe(true);
      if (!r.ok) return;
      expect(r.newIds).toHaveLength(fx.elements.length);
      for (const id of r.newIds) expect(id).toMatch(ID_PATTERN);
      const strip = (e: ReturnType<typeof view>) => {
        const { id: _id, order: _order, ...rest } = e as Record<string, unknown>;
        return rest;
      };
      expect(t.elements().map(view).map(strip)).toEqual(fx.elements.map(view).map(strip));
      expect(t.canvas()).toEqual(fx.canvas);
    });
  }

  it("a screen edited as text: one moved, one relabelled, one added, one deleted", () => {
    const fx = SCREEN_FIXTURES[2]!;
    const t = docWith(fx.canvas, fx.elements);
    const text = generateWf(fx)
      .text.replace("btn 372 6 464 38 Share .s", "btn 380 6 464 38 Share .s")
      .replace("h 32 72 Open on phone", "h 32 72 Open on phones")
      .replace("l 0 48 480 48\n", "")
      .concat("chip 16 292 90 316 New\n");
    const r = applyWf(t.doc, SCREEN, VARIANT, text, "rt");
    expect(r.ok, text).toBe(true);
    if (!r.ok) return;
    expect(r.deleted).toEqual(["e00003"]);
    expect(r.newIds).toHaveLength(1);
    expect(r.applied.updated.sort()).toEqual(["e00002", "e00005"]);
    expect(t.elements().find((e) => e.id === "e00002")!.x).toBe(380);
    expect(t.elements().find((e) => e.id === "e00005")!.props.label).toBe("Open on phones");
  });
});
