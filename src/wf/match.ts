import { getEntry } from "../catalog/catalog.js";
import type { Element } from "../model/types.js";
import type { ParsedElement } from "./parse.js";

/** OQ-35 default: 4 px on each of x, y (and w, h for boxes). */
export const DEFAULT_TOLERANCE = 4;

export interface MatchResult {
  /** [existing element id, parsed element] */
  matched: Array<[string, ParsedElement]>;
  /** parsed elements without a match: they get new ids */
  added: ParsedElement[];
  /** ids of existing elements without a match */
  deleted: string[];
}

function labelOf(e: { props: { label?: string } }): string {
  return e.props.label ?? "";
}

/** Sum of absolute differences on x, y (and w, h for box types); Infinity when beyond `tol`. */
function distance(a: Element, b: ParsedElement, tol: number): number {
  const dims = [Math.abs(a.x - b.x), Math.abs(a.y - b.y)];
  if (getEntry(a.type)?.kind === "box") {
    dims.push(Math.abs((a.w ?? 0) - (b.w ?? 0)), Math.abs((a.h ?? 0) - (b.h ?? 0)));
  }
  if (dims.some((d) => d > tol)) return Number.POSITIVE_INFINITY;
  return dims.reduce((s, d) => s + d, 0);
}

/** Distance without the tolerance cut-off (for "same label, moved"). */
function anyDistance(a: Element, b: ParsedElement): number {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}

/**
 * D50 stage 1 only: same type, same label, same position within `tolerance` (after moving `expected` by dx, dy).
 * Used to find the lines of an inlined part (OQ-61). Returns [expected element, parsed element] pairs, each side once.
 */
export function matchStageOne(
  expected: readonly Element[],
  parsed: readonly ParsedElement[],
  dx = 0,
  dy = 0,
  tolerance: number = DEFAULT_TOLERANCE,
): Array<[Element, ParsedElement]> {
  const cands: Array<{ ei: number; pi: number; d: number }> = [];
  expected.forEach((e, ei) => {
    const moved = { ...e, x: e.x + dx, y: e.y + dy };
    parsed.forEach((p, pi) => {
      if (e.type !== p.type || labelOf(e) !== labelOf(p)) return;
      const d = distance(moved, p, tolerance);
      if (Number.isFinite(d)) cands.push({ ei, pi, d });
    });
  });
  cands.sort((a, b) => a.d - b.d || a.pi - b.pi || a.ei - b.ei);
  const takenE = new Set<number>();
  const takenP = new Set<number>();
  const out: Array<[number, Element, ParsedElement]> = [];
  for (const c of cands) {
    if (takenE.has(c.ei) || takenP.has(c.pi)) continue;
    takenE.add(c.ei);
    takenP.add(c.pi);
    out.push([c.ei, expected[c.ei]!, parsed[c.pi]!]);
  }
  return out.sort((a, b) => a[0] - b[0]).map(([, e, p]) => [e, p]);
}

/**
 * D43 / D50 / spec 3.1. Existing elements are matched to the parsed ones in three passes:
 *  1. same type + same label + same position (within tolerance),
 *  2. same type + same label (nearest),
 *  3. same type + same position (within tolerance, relabelled).
 * Each existing element matches at most once. Deterministic: ties go to the earlier parsed element,
 * then to the earlier existing element.
 */
export function matchElements(
  existing: readonly Element[],
  parsed: readonly ParsedElement[],
  tolerance: number = DEFAULT_TOLERANCE,
): MatchResult {
  const takenExisting = new Set<number>();
  const takenParsed = new Set<number>();
  const pairs: Array<[number, number]> = []; // [existing index, parsed index]

  const pass = (accept: (e: Element, p: ParsedElement) => number): void => {
    const cands: Array<{ ei: number; pi: number; d: number }> = [];
    existing.forEach((e, ei) => {
      if (takenExisting.has(ei)) return;
      parsed.forEach((p, pi) => {
        if (takenParsed.has(pi) || e.type !== p.type) return;
        const d = accept(e, p);
        if (Number.isFinite(d)) cands.push({ ei, pi, d });
      });
    });
    cands.sort((a, b) => a.d - b.d || a.pi - b.pi || a.ei - b.ei);
    for (const c of cands) {
      if (takenExisting.has(c.ei) || takenParsed.has(c.pi)) continue;
      takenExisting.add(c.ei);
      takenParsed.add(c.pi);
      pairs.push([c.ei, c.pi]);
    }
  };

  pass((e, p) => (labelOf(e) === labelOf(p) ? distance(e, p, tolerance) : Number.POSITIVE_INFINITY));
  pass((e, p) => (labelOf(e) === labelOf(p) ? anyDistance(e, p) : Number.POSITIVE_INFINITY));
  pass((e, p) => distance(e, p, tolerance));

  pairs.sort((a, b) => a[1] - b[1]);
  return {
    matched: pairs.map(([ei, pi]) => [existing[ei]!.id, parsed[pi]!]),
    added: parsed.filter((_, pi) => !takenParsed.has(pi)),
    deleted: existing.filter((_, ei) => !takenExisting.has(ei)).map((e) => e.id),
  };
}
