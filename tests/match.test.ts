import { describe, expect, it } from "vitest";
import { matchElements } from "../src/wf/match.js";
import { parseWf } from "../src/wf/parse.js";
import { fixture, type Spec } from "./fixtures/index.js";

function setup(existing: Spec[], wf: string) {
  const fx = fixture("m", { preset: "phone" }, existing);
  const parsed = parseWf(`phone\n${wf}`).elements;
  return { fx, parsed, result: matchElements(fx.elements, parsed) };
}

describe("matchElements (D50)", () => {
  it("pass 1: same type, label and position keeps the id", () => {
    const { result, parsed } = setup(
      [
        ["btn", [10, 10, 110, 50], "A"],
        ["btn", [10, 60, 110, 100], "B"],
      ],
      "btn 10 60 110 100 B\nbtn 10 10 110 50 A",
    );
    expect(result.matched).toEqual([
      ["e00002", parsed[0]],
      ["e00001", parsed[1]],
    ]);
    expect(result.added).toEqual([]);
    expect(result.deleted).toEqual([]);
  });

  it("pass 1 tolerates a 4 px shift but not 5 px", () => {
    const near = setup([["btn", [10, 10, 110, 50], "A"]], "btn 13 12 113 54 A").result;
    expect(near.matched.map((m) => m[0])).toEqual(["e00001"]);
    // 5 px: no pass 1 or 3, but pass 2 (same label, moved) still keeps the id
    const moved = setup([["btn", [10, 10, 110, 50], "A"]], "btn 15 10 115 50 A").result;
    expect(moved.matched.map((m) => m[0])).toEqual(["e00001"]);
  });

  it("pass 2: same type + label, nearest wins when moved", () => {
    const { result, parsed } = setup(
      [
        ["t", [10, 10], "Same"],
        ["t", [10, 200], "Same"],
      ],
      "t 10 190 Same\nt 10 20 Same",
    );
    // parsed[0] (y=190) is nearest to e00002 (y=200); parsed[1] (y=20) to e00001
    expect(result.matched).toEqual([
      ["e00002", parsed[0]],
      ["e00001", parsed[1]],
    ]);
  });

  it("pass 3: same type + position within tolerance, relabelled", () => {
    const { result, parsed } = setup([["btn", [10, 10, 110, 50], "Old"]], "btn 10 10 110 50 New");
    expect(result.matched).toEqual([["e00001", parsed[0]]]);
  });

  it("a type change is delete + add", () => {
    const { result, parsed } = setup([["btn", [10, 10, 110, 50], "A"]], "chip 10 10 110 50 A");
    expect(result.matched).toEqual([]);
    expect(result.added).toEqual(parsed);
    expect(result.deleted).toEqual(["e00001"]);
  });

  it("label and position changed at once is delete + add", () => {
    const { result } = setup([["btn", [10, 10, 110, 50], "A"]], "btn 200 300 300 340 Z");
    expect(result.matched).toEqual([]);
    expect(result.added).toHaveLength(1);
    expect(result.deleted).toEqual(["e00001"]);
  });

  it("each existing element matches once; leftovers are added or deleted", () => {
    const { result, parsed } = setup(
      [["b", [10, 10, 110, 50], "X"]],
      "b 10 10 110 50 X\nb 10 10 110 50 X\nb 10 10 110 50 X",
    );
    expect(result.matched).toEqual([["e00001", parsed[0]]]);
    expect(result.added).toEqual([parsed[1], parsed[2]]);

    const fewer = setup(
      [
        ["b", [10, 10, 110, 50], "X"],
        ["b", [10, 10, 110, 50], "X"],
        ["b", [10, 10, 110, 50], "X"],
      ],
      "b 10 10 110 50 X",
    ).result;
    expect(fewer.matched.map((m) => m[0])).toEqual(["e00001"]);
    expect(fewer.deleted).toEqual(["e00002", "e00003"]);
  });

  it("pass order: an exact match beats a nearer relabelled one", () => {
    const { result, parsed } = setup(
      [
        ["btn", [10, 10, 110, 50], "Keep"],
        ["btn", [10, 12, 110, 52], "Other"],
      ],
      "btn 10 12 110 52 Keep",
    );
    // e1 has label Keep (pass 2); e2 is only a position match (pass 3) and is taken by nothing
    expect(result.matched).toEqual([["e00001", parsed[0]]]);
    expect(result.deleted).toEqual(["e00002"]);
  });

  it("point types compare x and y only (the width is an estimate)", () => {
    const { result } = setup([["t", [20, 20], "Hello"]], "t 22 21 Hello");
    expect(result.matched.map((m) => m[0])).toEqual(["e00001"]);
  });

  it("full-canvas dim matches dim", () => {
    const { result } = setup([["dim", [], "40"]], "dim 40");
    expect(result.matched.map((m) => m[0])).toEqual(["e00001"]);
  });

  it("is deterministic", () => {
    const a = setup([["b", [0, 0, 10, 10]], ["b", [0, 0, 10, 10]]], "b 0 0 10 10\nb 0 0 10 10");
    expect(a.result.matched.map((m) => m[0])).toEqual(["e00001", "e00002"]);
  });
});
