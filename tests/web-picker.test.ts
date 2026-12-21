import { describe, expect, it } from "vitest";
import { CATALOG } from "../src/catalog/catalog";
import {
  booleanFlags,
  colorFlags,
  currentColor,
  currentSize,
  getNum,
  hasSize,
  numericFlags,
  setColorFlag,
  setNum,
  stepNum,
  stepSize,
  toggleFlag,
} from "../web/src/flags";
import { layerRows, PICKER_NAMES, pickerGroups, pickerName, pickerTypes } from "../web/src/picker";

describe("picker", () => {
  it("names every catalog type", () => {
    for (const e of CATALOG) expect(PICKER_NAMES[e.type], e.type).toBeTruthy();
    expect(pickerName("btn")).toBe("Button");
    expect(pickerName("h")).toBe("Heading");
  });

  it("lists all catalog types, each once, in the six groups (D77)", () => {
    const groups = pickerGroups("");
    expect(groups.map((g) => g.title)).toEqual(["Basic", "Form", "Bars", "Overlays", "Text", "Full-screen"]);
    const all = groups.flatMap((g) => g.types);
    expect(all).toHaveLength(CATALOG.length);
    expect(new Set(all)).toEqual(new Set(CATALOG.map((e) => e.type)));
    expect(groups.find((g) => g.title === "Bars")!.types).toEqual(["status", "nav", "tabs", "kbd"]);
    expect(groups.find((g) => g.title === "Full-screen")!.types).toEqual(["dim", "blur"]);
    expect(groups.find((g) => g.title === "Form")!.types).toContain("btn");
  });

  it("filters over name, type and alias, dropping empty groups", () => {
    expect(pickerTypes("drop")).toEqual(["sel"]);
    expect(pickerGroups("drop").map((g) => g.title)).toEqual(["Form"]);
    expect(pickerTypes("toggle")).toContain("tog");
    expect(pickerTypes("note")).toContain("n");
    expect(pickerTypes("avatar")).toContain("av");
    expect(pickerTypes("zzzz")).toEqual([]);
  });

  it("D73: layer rows are top first with name and label", () => {
    const base = { x: 0, y: 0, layer: 0, props: { flags: [] }, createdBy: "", createdAt: 0 };
    const rows = layerRows([
      { ...base, id: "aaaaaa", type: "btn", order: "a0", props: { flags: [], label: "Go" } },
      { ...base, id: "bbbbbb", type: "dim", order: "a1" },
      { ...base, id: "cccccc", type: "b", order: "a0", layer: 1 },
    ]);
    expect(rows.map((r) => r.id)).toEqual(["cccccc", "bbbbbb", "aaaaaa"]);
    expect(rows[1]).toEqual({ id: "bbbbbb", name: "Dim", label: "" });
    expect(rows[2]).toEqual({ id: "aaaaaa", name: "Button", label: "Go" });
  });
});

describe("flags", () => {
  it("lists boolean flags of a type, without typed amounts", () => {
    expect(booleanFlags("btn")).toEqual([".s"]);
    expect(booleanFlags("b")).toEqual([".f", ".o", ".d"]);
    expect(booleanFlags("t")).toEqual([".b", ".c", ".r", ".m"]);
    expect(booleanFlags("dim")).toEqual([]);
    expect(colorFlags("dim")).toEqual([]);
    expect(colorFlags("btn")).toHaveLength(5);
  });

  it("toggles a flag and keeps one colour at most", () => {
    expect(toggleFlag([".f"], ".d")).toEqual([".f", ".d"]);
    expect(toggleFlag([".f", ".d"], ".f")).toEqual([".d"]);
    expect(setColorFlag([".f", ".red"], ".blue")).toEqual([".f", ".blue"]);
    expect(setColorFlag([".f", ".red"], null)).toEqual([".f"]);
    expect(currentColor([".f", ".green"])).toBe(".green");
    expect(currentColor([".f"])).toBeNull();
  });
});

describe("number steppers (D75)", () => {
  it("lists the numeric flags and the size of a type", () => {
    expect(numericFlags("btn").map((s) => s.key)).toEqual(["r"]);
    expect(numericFlags("slider").map((s) => s.key)).toEqual(["p"]);
    expect(numericFlags("table").map((s) => s.key)).toEqual(["n"]);
    expect(numericFlags("chk")).toEqual([]);
    expect(hasSize("t")).toBe(true);
    expect(hasSize("b")).toBe(true);
    expect(hasSize("btn")).toBe(false);
    expect(currentSize("h", undefined)).toBe(24);
    expect(currentSize("h", 30)).toBe(30);
  });

  it("reads and writes `.rN` verbatim, keeping the other flags", () => {
    expect(getNum([".s", ".r8"], "r")).toBe(8);
    expect(getNum([".s", ".red"], "r")).toBeNull();
    expect(setNum([".s"], "r", 8)).toEqual([".s", ".r8"]);
    expect(setNum([".r8", ".s"], "r", 10)).toEqual([".r10", ".s"]);
    expect(setNum([".r8", ".s"], "r", null)).toEqual([".s"]);
    // `.r` (Right) and `.red` are not `.rN`
    expect(setNum([".r", ".red"], "r", 4)).toEqual([".r", ".red", ".r4"]);
  });

  it("first + gives the default, stepping under the minimum turns it off", () => {
    const [r] = numericFlags("btn");
    const [p] = numericFlags("slider");
    const [n] = numericFlags("table");
    expect(stepNum(r!, null, 1)).toBe(8);
    expect(stepNum(r!, null, -1)).toBeNull();
    expect(stepNum(r!, 8, 1)).toBe(10);
    expect(stepNum(r!, 0, -1)).toBeNull();
    expect(stepNum(p!, null, 1)).toBe(50);
    expect(stepNum(p!, 50, 1)).toBe(60);
    expect(stepNum(p!, 100, 1)).toBe(100);
    expect(stepNum(p!, 0, -1)).toBeNull();
    expect(stepNum(n!, null, 1)).toBe(3);
    expect(stepNum(n!, 1, -1)).toBeNull();
  });

  it("text size steps by 1 within 6..96", () => {
    expect(stepSize(15, 1)).toBe(16);
    expect(stepSize(6, -1)).toBe(6);
    expect(stepSize(96, 1)).toBe(96);
  });
});
