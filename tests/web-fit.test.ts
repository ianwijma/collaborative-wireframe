import { describe, expect, it } from "vitest";
import { fitScale, fitSize } from "../web/src/fit";

describe("fit to view", () => {
  it("scales down to the tighter side and keeps aspect", () => {
    expect(fitScale({ w: 1000, h: 400 }, { w: 430, h: 884 })).toBeCloseTo(400 / 884);
    expect(fitSize({ w: 200, h: 1000 }, { w: 400, h: 800 })).toEqual({ w: 200, h: 400 });
  });

  it("subtracts padding on every side", () => {
    expect(fitSize({ w: 120, h: 120 }, { w: 100, h: 100 }, 10)).toEqual({ w: 100, h: 100 });
  });

  it("scales up when the area is bigger", () => {
    expect(fitScale({ w: 800, h: 800 }, { w: 400, h: 400 })).toBe(2);
  });

  it("returns 0 for empty areas or sizes", () => {
    expect(fitScale({ w: 0, h: 0 }, { w: 10, h: 10 })).toBe(0);
    expect(fitScale({ w: 10, h: 10 }, { w: 0, h: 10 })).toBe(0);
    expect(fitScale({ w: 10, h: 10 }, { w: 10, h: 10 }, 5)).toBe(0);
  });
});
