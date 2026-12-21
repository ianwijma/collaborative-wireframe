import { describe, expect, it } from "vitest";
import { CATALOG } from "../src/catalog/catalog";
import { booleanFlags, colorFlags, currentColor, setColorFlag, toggleFlag } from "../web/src/flags";
import { DEFAULT_PICKER, PICKER_NAMES, pickerName, pickerTypes } from "../web/src/picker";

describe("picker", () => {
  it("names every catalog type", () => {
    for (const e of CATALOG) expect(PICKER_NAMES[e.type], e.type).toBeTruthy();
    expect(pickerName("btn")).toBe("Button");
    expect(pickerName("h")).toBe("Heading");
  });

  it("shows the default 12 for an empty query", () => {
    expect(pickerTypes("")).toEqual([...DEFAULT_PICKER]);
    expect(DEFAULT_PICKER).toHaveLength(12);
  });

  it("filters over name, type and alias across the whole catalog", () => {
    expect(pickerTypes("drop")).toEqual(["sel"]);
    expect(pickerTypes("toggle")).toContain("tog");
    expect(pickerTypes("note")).toContain("n");
    expect(pickerTypes("avatar")).toContain("av");
    expect(pickerTypes("zzzz")).toEqual([]);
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
