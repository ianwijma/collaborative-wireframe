import * as Y from "yjs";
import { generateKeyBetween } from "fractional-indexing";
import { PART_TYPE, estimateTextSize, getEntry } from "../catalog/catalog.js";
import { checkWf } from "../iw/node.js";
import type { Diagnostic } from "../iw/types.js";
import {
  allIds,
  getVariant,
  getVariantCanvas,
  getVariantElements,
  listElements,
  plainToElement,
  type YElement,
} from "../model/doc.js";
import { newId } from "../model/ids.js";
import type { Element, ElementProps } from "../model/types.js";
import { formatDiagnostics, unsupportedDiagnostic } from "./diagnostics.js";
import { canvasLine, fmtNum, type LineMapEntry } from "./generate.js";
import { matchElements, matchStageOne } from "./match.js";
import { parseWf, type ParsedElement, type ParsedWf } from "./parse.js";

export interface ValidateResult {
  ok: boolean;
  /** our subset diagnostics + IW diagnostics, sorted by line */
  diagnostics: Diagnostic[];
  /** rustc-style text of all diagnostics, no colour */
  formatted: string;
  parsed: ParsedWf;
}

/** D53: our subset diagnostics + IW `check()`. Any diagnostic means not ok. */
export function validateWf(text: string): ValidateResult {
  const parsed = parseWf(text);
  const iw = checkWf(text);
  // An unknown statement is reported once: drop our diagnostic when IW already reports that line.
  // (Known-but-unsupported ones like `use`, `g`, `z` keep ours: it is an error, IW's is a warning.)
  const iwLines = new Set(iw.diagnostics.map((d) => d.line));
  const own = parsed.diagnostics.filter((d) => !(d.message.startsWith("unknown statement") && iwLines.has(d.line)));
  const diagnostics = [...own, ...iw.diagnostics].sort((a, b) => a.line - b.line || a.column - b.column);
  const ours = own.length > 0 ? formatDiagnostics(own) : "";
  const formatted = [ours, iw.formatted.trim()].filter((s) => s !== "").join("\n\n");
  return { ok: diagnostics.length === 0, diagnostics, formatted, parsed };
}

export interface ApplySummary {
  /** ids whose fields changed */
  updated: string[];
  added: number;
  deleted: number;
}

export type ApplyResult =
  | { ok: false; diagnostics: Diagnostic[]; formatted: string }
  | { ok: true; applied: ApplySummary; newIds: string[]; deleted: string[] };

/** `instanceId`: set when the line is inlined from a part (the same part can be placed twice) */
export type DiagnosticWithElement = Diagnostic & { elementId: string | null; instanceId?: string };

/** D55: IW diagnostics of `text`, each with the id of the element on its line (null: none). */
export function diagnosticsWithElementIds(text: string, lines: readonly LineMapEntry[]): DiagnosticWithElement[] {
  const byLine = new Map(lines.map((l) => [l.line, l]));
  return checkWf(text).diagnostics.map((d) => {
    const l = byLine.get(d.line);
    return { ...d, elementId: l?.elementId ?? null, ...(l?.instanceId !== undefined ? { instanceId: l.instanceId } : {}) };
  });
}

function sameFlags(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((f, i) => f === b[i]);
}

/** Whether applying `p` over `old` changes any stored field (paint order not counted). */
function wouldChange(old: Element, p: ParsedElement): boolean {
  if (old.x !== p.x || old.y !== p.y || old.layer !== p.layer) return true;
  if ((old.props.label ?? "") !== (p.props.label ?? "") || old.props.size !== p.props.size) return true;
  if (!sameFlags(old.props.flags, p.props.flags)) return true;
  const isPoint = getEntry(p.type)?.kind === "point";
  return !isPoint && (old.w !== p.w || old.h !== p.h);
}

/** Keep the indices of a longest strictly increasing run of keys (those need no new key). */
function keepIncreasing(keys: ReadonlyArray<string | undefined>): Set<number> {
  const n = keys.length;
  const len = new Array<number>(n).fill(0);
  const prev = new Array<number>(n).fill(-1);
  let best = -1;
  for (let i = 0; i < n; i++) {
    if (keys[i] === undefined) continue;
    len[i] = 1;
    for (let j = 0; j < i; j++) {
      if (keys[j] !== undefined && keys[j]! < keys[i]! && len[j]! + 1 > len[i]!) {
        len[i] = len[j]! + 1;
        prev[i] = j;
      }
    }
    if (best < 0 || len[i]! > len[best]!) best = i;
  }
  const keep = new Set<number>();
  for (let i = best; i >= 0; i = prev[i]!) keep.add(i);
  return keep;
}

function writeProps(m: YElement, props: ElementProps): boolean {
  let pm = m.get("props") as Y.Map<unknown> | undefined;
  if (!pm) {
    pm = new Y.Map<unknown>();
    m.set("props", pm);
  }
  let changed = false;
  const label = props.label;
  if (pm.get("label") !== label) {
    if (label === undefined) pm.delete("label");
    else pm.set("label", label);
    changed = true;
  }
  if (pm.get("size") !== props.size) {
    if (props.size === undefined) pm.delete("size");
    else pm.set("size", props.size);
    changed = true;
  }
  const cur = pm.get("flags");
  if (!Array.isArray(cur) || !sameFlags(cur as string[], props.flags)) {
    pm.set("flags", [...props.flags]);
    changed = true;
  }
  return changed;
}

function setIfDiff(m: YElement, key: string, value: number | undefined): boolean {
  if (m.get(key) === value) return false;
  if (value === undefined) m.delete(key);
  else m.set(key, value);
  return true;
}

/**
 * Apply `.wf` text to a variant (D38, D43, D50, D53). Strict: if validateWf finds any diagnostic,
 * nothing is applied. Otherwise one Yjs transaction with `origin`: matched elements keep their ids
 * and are updated, unmatched parsed elements are added with new ids, unmatched existing ones are
 * deleted. The paint order of the text is written into the `order` keys (keys that already fit
 * stay). The canvas size/preset is replaced when the text has one; the style only when it has a
 * `style` statement.
 */
export function applyWf(
  doc: Y.Doc,
  screenId: string,
  variantId: string,
  text: string,
  origin: unknown,
  /** D11: called with the ids of the elements the write would update or delete and the parsed elements it would add; may throw to reject the whole write */
  guard?: (touchedIds: string[], added: readonly ParsedElement[], touchedParts: readonly string[]) => void,
): ApplyResult {
  const variant = getVariant(doc, screenId, variantId);
  if (!variant) throw new Error(`unknown screen/variant: ${screenId}/${variantId}`);
  // Text without a canvas line is placed on the variant's own canvas, not on the phone default:
  // prepend the variant's canvas line (and style) so validation and parsing both see it.
  // Likewise a text without a `style` line is validated and parsed with the variant's stored style
  // (D53: text-overflow depends on the style), also when it has its own canvas line.
  let source = text;
  let offset = 0;
  const pre = parseWf(text);
  const canvas = getVariantCanvas(variant);
  const head: string[] = [];
  if (!pre.canvasDeclared) head.push(canvasLine(canvas));
  if (!pre.styleDeclared && canvas.style) head.push(`style ${canvas.style}`);
  if (!pre.canvasDeclared) {
    if (head.length > 0) {
      source = `${head.join("\n")}\n${text}`;
      offset = head.length;
    }
  } else if (head.length > 0) {
    // own canvas line, no style line: the stored style goes after the text (lines stay the LLM's)
    source = `${text.endsWith("\n") ? text : `${text}\n`}${head.join("\n")}\n`;
  }
  const v = validateWf(source);
  if (!v.ok) {
    if (offset === 0) return { ok: false, diagnostics: v.diagnostics, formatted: v.formatted };
    // Report lines of the LLM's own text, not of the prepended canvas head.
    const diagnostics = v.diagnostics.map((d) => ({ ...d, line: Math.max(1, d.line - offset) }));
    return { ok: false, diagnostics, formatted: formatDiagnostics(diagnostics) };
  }
  const parsed = v.parsed;

  const elementsMap = getVariantElements(variant);
  const all = listElements(elementsMap);
  // OQ-61: the inlined lines of part instances are looked up first; they are never matched as plain elements
  const inst = matchInstances(doc, all.filter((e) => e.type === PART_TYPE), parsed.elements, all.filter((e) => e.type !== PART_TYPE));
  if ("rejected" in inst) {
    // a human edit inside the part explains the missing lines: report that (D11) before the part diagnostic
    guard?.([], [], inst.touchedParts);
    const d = { ...inst.rejected, line: Math.max(1, inst.rejected.line - offset) };
    d.source_line = text.split("\n")[d.line - 1] ?? "";
    return { ok: false, diagnostics: [d], formatted: formatDiagnostics([d]) };
  }
  const existing = all.filter((e) => e.type !== PART_TYPE);
  const match = matchElements(existing, parsed.elements.filter((p) => !inst.consumedBy.has(p)));
  const byId = new Map(all.map((e) => [e.id, e]));
  const idFor = new Map<ParsedElement, string>(match.matched.map(([id, p]) => [p, id]));
  const deletedIds = [...match.deleted, ...inst.deleted];
  if (guard) {
    const changing = match.matched.filter(([id, p]) => wouldChange(byId.get(id)!, p)).map(([id]) => id);
    guard([...changing, ...deletedIds, ...inst.moved.keys()], match.added, inst.touchedParts);
  }

  const updated: string[] = [];
  const newIds: string[] = [];
  const createdBy = typeof origin === "string" ? origin : "";

  doc.transact(() => {
    // canvas
    const cm = variant.get("canvas") as Y.Map<unknown>;
    if (parsed.canvasDeclared) {
      for (const k of ["preset", "w", "h"]) if (!(k in parsed.canvas)) cm.delete(k);
      for (const k of ["preset", "w", "h"] as const) {
        const val = parsed.canvas[k];
        if (val !== undefined && cm.get(k) !== val) cm.set(k, val);
      }
    }
    if (parsed.styleDeclared && parsed.canvas.style !== undefined && cm.get("style") !== parsed.canvas.style) {
      cm.set("style", parsed.canvas.style);
    }

    for (const id of deletedIds) elementsMap.delete(id);
    for (const [id, d] of inst.moved) {
      const ym = elementsMap.get(id)!;
      const old = byId.get(id)!;
      ym.set("x", Number(fmtNum(old.x + d.dx)));
      ym.set("y", Number(fmtNum(old.y + d.dy)));
      updated.push(id);
    }

    // 1. fields of matched elements, new elements
    for (const [id, p] of match.matched) {
      const ym = elementsMap.get(id)!;
      const old = byId.get(id)!;
      const isPoint = getEntry(p.type)?.kind === "point";
      let changed = false;
      changed = setIfDiff(ym, "x", p.x) || changed;
      changed = setIfDiff(ym, "y", p.y) || changed;
      if (isPoint) {
        const labelOrSizeChanged = (old.props.label ?? "") !== (p.props.label ?? "") || old.props.size !== p.props.size;
        if (labelOrSizeChanged || old.w === undefined || old.h === undefined) {
          const est = estimateTextSize(p.type, p.props.label, p.props.size);
          changed = setIfDiff(ym, "w", est.w) || changed;
          changed = setIfDiff(ym, "h", est.h) || changed;
        }
      } else {
        changed = setIfDiff(ym, "w", p.w) || changed;
        changed = setIfDiff(ym, "h", p.h) || changed;
      }
      changed = setIfDiff(ym, "layer", p.layer) || changed;
      changed = writeProps(ym, p.props) || changed;
      if (changed) updated.push(id);
    }
    const created = new Map<ParsedElement, Element>();
    const taken = allIds(doc);
    for (const p of match.added) {
      const id = newId((c) => taken.has(c));
      taken.add(id);
      const el: Element = {
        id,
        type: p.type,
        x: p.x,
        y: p.y,
        layer: p.layer,
        order: "",
        props: { ...p.props, flags: [...p.props.flags] },
        createdBy,
        createdAt: Date.now(),
      };
      if (p.w !== undefined) el.w = p.w;
      if (p.h !== undefined) el.h = p.h;
      created.set(p, el);
      idFor.set(p, id);
      newIds.push(id);
    }

    // 2. paint order: per layer, text order; keep keys that already fit
    // a part instance is one entry at the place of its first inlined line, on its own layer
    interface Entry {
      id: string;
      layer: number;
      p?: ParsedElement;
    }
    const entries: Entry[] = [];
    const seenInstances = new Set<string>();
    for (const p of parsed.elements) {
      const owner = inst.consumedBy.get(p);
      if (!owner) entries.push({ id: idFor.get(p)!, layer: p.layer, p });
      else if (!seenInstances.has(owner.id)) {
        seenInstances.add(owner.id);
        entries.push({ id: owner.id, layer: owner.layer });
      }
    }
    const byLayer = new Map<number, Entry[]>();
    for (const e of entries) {
      const g = byLayer.get(e.layer) ?? [];
      g.push(e);
      byLayer.set(e.layer, g);
    }
    for (const group of byLayer.values()) {
      const keys = group.map((e) => byId.get(e.id)?.order || undefined);
      const keep = keepIncreasing(keys);
      let prevKey: string | null = null;
      group.forEach((entry, i) => {
        let key: string;
        if (keep.has(i)) key = keys[i]!;
        else {
          let next: string | null = null;
          for (let j = i + 1; j < group.length; j++) {
            if (keep.has(j)) {
              next = keys[j]!;
              break;
            }
          }
          key = generateKeyBetween(prevKey, next);
        }
        prevKey = key;
        const id = entry.id;
        const fresh = entry.p ? created.get(entry.p) : undefined;
        if (fresh) {
          fresh.order = key;
          elementsMap.set(id, plainToElement(fresh));
        } else if (byId.get(id)!.order !== key) {
          elementsMap.get(id)!.set("order", key);
          if (!updated.includes(id)) updated.push(id);
        }
      });
    }
  }, origin);

  return {
    ok: true,
    applied: { updated, added: newIds.length, deleted: deletedIds.length },
    newIds,
    deleted: deletedIds,
  };
}

interface InstanceMatch {
  /** parsed line -> the instance whose inlined line it is */
  consumedBy: Map<ParsedElement, Element>;
  /** instances with none of their lines in the text */
  deleted: string[];
  /** instances whose lines are all offset by the same dx, dy */
  moved: Map<string, { dx: number; dy: number }>;
  /** ids of the parts whose instance this write deletes or moves, or whose lines it only partly has */
  touchedParts: string[];
}

const r2 = (n: number): number => Math.round(n * 100) / 100;

/** The common offset (text line - expected line) of all pairs, or undefined when they differ. */
function uniformOffset(pairs: ReadonlyArray<[Element, ParsedElement]>): { dx: number; dy: number } | undefined {
  const [first, ...rest] = pairs;
  if (!first) return undefined;
  const dx = r2(first[1].x - first[0].x);
  const dy = r2(first[1].y - first[0].y);
  return rest.every(([e, p]) => Math.abs(r2(p.x - e.x) - dx) < 0.011 && Math.abs(r2(p.y - e.y) - dy) < 0.011) ? { dx, dy } : undefined;
}

/**
 * OQ-61: looks up the inlined lines of every part instance by D50 stage-1 match (same type, label, position).
 * All found: the lines are consumed and the instance kept (moved when all lines moved by the same dx, dy).
 * None found: the instance is deleted. Some: the whole write is rejected with a diagnostic naming the part.
 * An instance whose part is gone or empty has no lines and stays.
 */
function matchInstances(
  doc: Y.Doc,
  instances: readonly Element[],
  parsed: readonly ParsedElement[],
  plain: readonly Element[],
): InstanceMatch | { rejected: Diagnostic; touchedParts: string[] } {
  const out: InstanceMatch = { consumedBy: new Map(), deleted: [], moved: new Map(), touchedParts: [] };
  const touch = (i: Element): void => {
    const id = String(i.props.partId);
    if (!out.touchedParts.includes(id)) out.touchedParts.push(id);
  };
  if (instances.length === 0) return out;
  const parts = doc.getMap<Y.Map<unknown>>("parts");
  const expected = new Map<string, Element[]>();
  for (const i of instances) {
    const part = parts.get(String(i.props.partId));
    const lines = part ? listElements(getVariantElements(part)).filter((e) => e.type !== PART_TYPE) : [];
    expected.set(i.id, lines.map((e) => ({ ...e, x: e.x + i.x, y: e.y + i.y, layer: i.layer })));
  }
  let pool = [...parsed];
  const take = (i: Element, pairs: ReadonlyArray<[Element, ParsedElement]>): void => {
    for (const [, p] of pairs) out.consumedBy.set(p, i);
    pool = pool.filter((p) => !out.consumedBy.has(p));
  };
  // pass 1: lines where they were
  const open: Array<{ inst: Element; found: number; firstLine: number }> = [];
  for (const i of instances) {
    const exp = expected.get(i.id)!;
    if (exp.length === 0) continue;
    const pairs = matchStageOne(exp, pool);
    if (pairs.length === exp.length) {
      take(i, pairs);
      const d = uniformOffset(pairs);
      if (d && (d.dx !== 0 || d.dy !== 0)) {
        out.moved.set(i.id, d);
        touch(i);
      }
    } else open.push({ inst: i, found: pairs.length, firstLine: pairs[0]?.[1].line ?? 0 });
  }
  // pass 2: all lines moved by the same offset (found from the first line)
  for (const { inst: i, found, firstLine } of open) {
    const exp = expected.get(i.id)!;
    const e0 = exp[0]!;
    let hit: { pairs: Array<[Element, ParsedElement]>; d: { dx: number; dy: number } } | undefined;
    // a line the normal matcher gives to an element of the screen (same type, label, position) is that element, not a moved instance line
    const free = pool.filter((p) => matchStageOne(plain, [p]).length === 0);
    for (const p of free) {
      if (p.type !== e0.type || (p.props.label ?? "") !== (e0.props.label ?? "")) continue;
      const dx = r2(p.x - e0.x);
      const dy = r2(p.y - e0.y);
      if (dx === 0 && dy === 0) continue;
      const pairs = matchStageOne(exp, free, dx, dy);
      const d = pairs.length === exp.length ? uniformOffset(pairs) : undefined;
      if (d) {
        hit = { pairs, d };
        break;
      }
    }
    if (hit) {
      take(i, hit.pairs);
      out.moved.set(i.id, hit.d);
      touch(i);
    } else if (found > 0) {
      const part = parts.get(String(i.props.partId));
      const name = String(part?.get("name") ?? i.props.partId);
      touch(i);
      return {
        touchedParts: out.touchedParts,
        rejected: unsupportedDiagnostic({
          line: firstLine,
          column: 0,
          endColumn: 0,
          sourceLine: "",
          message: `part "${name}" (${String(i.props.partId)}): ${found} of its ${exp.length} lines are in the text, the rest is missing or changed`,
          label: "part line",
          help: `the lines of a part are read-only: keep all of them exactly as read_canvas shows them, or remove all of them (that deletes the instance ${i.id}); change the part itself with part: "${String(i.props.partId)}"`,
        }),
      };
    } else {
      out.deleted.push(i.id);
      touch(i);
    }
  }
  return out;
}
