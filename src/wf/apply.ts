import * as Y from "yjs";
import { generateKeyBetween } from "fractional-indexing";
import { estimateTextSize, getEntry } from "../catalog/catalog.js";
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
import { formatDiagnostics } from "./diagnostics.js";
import { canvasLine, type LineMapEntry } from "./generate.js";
import { matchElements } from "./match.js";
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

export type DiagnosticWithElement = Diagnostic & { elementId: string | null };

/** D55: IW diagnostics of `text`, each with the id of the element on its line (null: none). */
export function diagnosticsWithElementIds(text: string, lines: readonly LineMapEntry[]): DiagnosticWithElement[] {
  const byLine = new Map(lines.map((l) => [l.line, l.elementId]));
  return checkWf(text).diagnostics.map((d) => ({ ...d, elementId: byLine.get(d.line) ?? null }));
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
  guard?: (touchedIds: string[], added: readonly ParsedElement[]) => void,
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
  const existing = listElements(elementsMap);
  const match = matchElements(existing, parsed.elements);
  const byId = new Map(existing.map((e) => [e.id, e]));
  const idFor = new Map<ParsedElement, string>(match.matched.map(([id, p]) => [p, id]));
  if (guard) {
    const changing = match.matched.filter(([id, p]) => wouldChange(byId.get(id)!, p)).map(([id]) => id);
    guard([...changing, ...match.deleted], match.added);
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

    for (const id of match.deleted) elementsMap.delete(id);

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
    const byLayer = new Map<number, ParsedElement[]>();
    for (const p of parsed.elements) {
      const g = byLayer.get(p.layer) ?? [];
      g.push(p);
      byLayer.set(p.layer, g);
    }
    for (const group of byLayer.values()) {
      const keys = group.map((p) => {
        const id = idFor.get(p)!;
        return byId.get(id)?.order || undefined;
      });
      const keep = keepIncreasing(keys);
      let prevKey: string | null = null;
      group.forEach((p, i) => {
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
        const id = idFor.get(p)!;
        const fresh = created.get(p);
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
    applied: { updated, added: newIds.length, deleted: match.deleted.length },
    newIds,
    deleted: match.deleted,
  };
}
