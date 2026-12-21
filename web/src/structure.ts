import { PART_VARIANT, parsePartContainer } from "../../src/model/doc";
import type { PartInfo, ScreenInfo } from "../../src/model/structure";
import type { LineMapEntry } from "../../src/wf/generate";

/** Pure helpers for screens, variants and parts in the web app (M4). */

/** A, B, C ... by creation order (main is the first); "V27" after Z. */
export function variantLetter(index: number): string {
  return index < 26 ? String.fromCharCode(65 + index) : `V${index + 1}`;
}

/** `<letter> - <name>`; just the letter when the name is the letter itself (the default) or the seed name "main". */
export function variantTitle(letter: string, name: string): string {
  const n = name.trim();
  if (n === "" || n.toLowerCase() === letter.toLowerCase() || n.toLowerCase() === "main") return letter;
  return `${letter} - ${n}`;
}

/**
 * Order of a tick list after one more click: a ticked id leaves the list, an unticked one goes to the end.
 * The first id of the list becomes main on Pick (D85).
 */
export function toggleTick(ticks: readonly string[], id: string): string[] {
  return ticks.includes(id) ? ticks.filter((t) => t !== id) : [...ticks, id];
}

/**
 * `before` for `reorderScreen` to move `id` one step left (-1) or right (+1); `null` = to the end.
 * `undefined` when it cannot move that way.
 */
export function moveBefore(ids: readonly string[], id: string, dir: -1 | 1): { before: string | null } | undefined {
  const i = ids.indexOf(id);
  if (i < 0) return undefined;
  if (dir < 0) return i === 0 ? undefined : { before: ids[i - 1]! };
  if (i >= ids.length - 1) return undefined;
  return { before: ids[i + 2] ?? null };
}

/** How many screens and instances use a part. */
export function partUse(p: Pick<PartInfo, "usedBy">): { screens: number; instances: number } {
  return {
    screens: new Set(p.usedBy.map((u) => u.screen)).size,
    instances: p.usedBy.reduce((n, u) => n + u.instanceIds.length, 0),
  };
}

/** True when `(screenId, variantId)` is a screen variant or part that still exists. */
export function containerExists(
  screens: readonly Pick<ScreenInfo, "id" | "variants">[],
  parts: readonly Pick<PartInfo, "id">[],
  screenId: string,
  variantId: string,
): boolean {
  const partId = parsePartContainer(screenId);
  if (partId !== undefined) return variantId === PART_VARIANT && parts.some((p) => p.id === partId);
  return screens.find((s) => s.id === screenId)?.variants.some((v) => v.id === variantId) ?? false;
}

export function usedOn(n: number): string {
  return `used on ${n} screen${n === 1 ? "" : "s"}`;
}

export interface WfRow {
  /** 1-based line number */
  line: number;
  text: string;
  /** element to select when the line is clicked: the instance for an inlined line; undefined for canvas/style lines */
  selectId?: string;
}

/** The `.wf` text as numbered rows; inlined part lines select their instance. */
export function wfRows(text: string, lines: readonly LineMapEntry[]): WfRow[] {
  const byLine = new Map(lines.map((l) => [l.line, l]));
  const rows = text.split("\n");
  if (rows[rows.length - 1] === "") rows.pop();
  return rows.map((t, i) => {
    const m = byLine.get(i + 1);
    const row: WfRow = { line: i + 1, text: t };
    const id = m?.instanceId ?? m?.elementId;
    if (id !== undefined) row.selectId = id;
    return row;
  });
}
