import { PRESETS, canvasSize, isDockedType, resolveDocking, type DockItem } from "../catalog/docking.js";
import { estimateTextSize, getEntry, PART_TYPE, type CatalogEntry } from "../catalog/catalog.js";
import type { Diagnostic } from "../iw/types.js";
import type { Canvas, ElementProps } from "../model/types.js";
import { unsupportedDiagnostic } from "./diagnostics.js";
import { decodeLabel, isFlagShaped, stripOuterQuotes } from "./label.js";

export interface ParsedElement {
  /** canonical type (aliases resolved) */
  type: string;
  x: number;
  y: number;
  /** box and full types; for point types the D44 estimate */
  w?: number;
  h?: number;
  layer: number;
  props: ElementProps;
  /** 1-based source line of the statement */
  line: number;
}

export interface ParsedWf {
  canvas: Canvas;
  /** true when the text has a size statement (preset, WxH, s W H) */
  canvasDeclared: boolean;
  /** true when the text has a valid `style` statement */
  styleDeclared: boolean;
  elements: ParsedElement[];
  /** our own diagnostics (kind "unsupported"); IW's come from checkWf */
  diagnostics: Diagnostic[];
}

interface Statement {
  text: string;
  line: number;
  /** 1-based char column of the first char of `text` */
  column: number;
  sourceLine: string;
}

/** Split one line into statements: `;` outside quotes, comments, escapes (wf-language 6.1). */
function splitStatements(line: string, lineNo: number): Statement[] {
  const out: Statement[] = [];
  let buf = "";
  let bufStart = 0;
  let inQuote = false;
  const flush = (): void => {
    const trimmed = buf.trim();
    if (trimmed !== "") {
      const lead = buf.length - buf.trimStart().length;
      out.push({ text: trimmed, line: lineNo, column: [...line.slice(0, bufStart + lead)].length + 1, sourceLine: line });
    }
    buf = "";
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (buf === "") bufStart = i;
    if (c === "\\" && i + 1 < line.length) {
      buf += c + line[i + 1]!;
      i++;
    } else if (c === '"') {
      inQuote = !inQuote;
      buf += c;
    } else if (!inQuote && c === ";") {
      flush();
    } else if (!inQuote && c === "#" && (buf.trim() === "" || i + 1 >= line.length || /\s/.test(line[i + 1]!))) {
      break;
    } else buf += c;
  }
  flush();
  return out;
}

const NUMBER = /^-?\d+(?:\.\d+)?/;

/** Read up to `count` numbers (wf-language 6.2). Returns the numbers and the rest after them. */
function readNumbers(rest: string, count: number): { nums: number[]; rest: string } {
  const nums: number[] = [];
  let pos = 0;
  while (nums.length < count) {
    let p = pos;
    while (p < rest.length && /\s/.test(rest[p]!)) p++;
    if (rest[p] === ",") p++;
    while (p < rest.length && /\s/.test(rest[p]!)) p++;
    const m = NUMBER.exec(rest.slice(p));
    if (!m) break;
    const end = p + m[0].length;
    if (end < rest.length && !/[\s,]/.test(rest[end]!)) break;
    nums.push(Number(m[0]));
    pos = end;
  }
  return { nums, rest: rest.slice(pos) };
}

const NAMED_FLAGS = new Set(["b", "c", "r", "m", "f", "o", "d", "s", "n", "on", "x", "red", "green", "blue", "orange", "gray"]);

/** The flag words the parser (and IW) know: named flags, `.rN` `.pN` `.nN`, `.zN` (layer), `.N` (size). */
export function inFlagVocabulary(word: string): boolean {
  if (!isFlagShaped(word)) return false;
  const body = word.slice(1);
  return /^[zrpn]\d+$/.test(body) || /^\d+$/.test(body) || NAMED_FLAGS.has(body);
}

/** A plain flag: in the vocabulary, but not a layer (`.zN`) or a text size (`.N`), which have their own fields. */
export function isPlainFlag(word: string): boolean {
  return inFlagVocabulary(word) && !/^\.(z\d+|\d+)$/.test(word);
}

interface LabelParts {
  label: string;
  flags: string[];
  size?: number;
  layer: number;
}

/** Trailing flag scan from the end (wf-language 6.5), then label cleanup (6.3). */
function splitLabelAndFlags(rest: string): LabelParts {
  const words = rest.split(/\s+/).filter((w) => w !== "");
  const flagWords: string[] = [];
  while (words.length > 0 && inFlagVocabulary(words[words.length - 1]!)) flagWords.unshift(words.pop()!);
  let layer = 0;
  let layerSeen = false;
  let size: number | undefined;
  const flags: string[] = [];
  for (const w of flagWords) {
    const body = w.slice(1);
    if (/^z\d+$/.test(body)) {
      if (!layerSeen) layer = Number(body.slice(1));
      layerSeen = true;
    } else if (/^\d+$/.test(body)) {
      if (size === undefined) size = Number(body);
    } else flags.push(w);
  }
  const label = decodeLabel(stripOuterQuotes(words.join(" ")));
  return { label, flags, ...(size !== undefined ? { size } : {}), layer };
}

interface Pending {
  entry: CatalogEntry;
  line: number;
  nums: number[];
  parts: LabelParts;
  docked: boolean;
}

function unsupported(st: Statement, cmd: string, message: string, help: string): Diagnostic {
  return unsupportedDiagnostic({
    line: st.line,
    column: st.column,
    endColumn: st.column + [...st.text].length,
    sourceLine: st.sourceLine,
    message,
    label: `\`${cmd.slice(0, 24)}\` is not part of the supported subset`,
    help,
  });
}

const UNSUPPORTED_HELP: Record<string, { message: string; help: string }> = {
  use: {
    message: "`use` is not supported",
    help: "write the part's statements directly; shared parts are flattened by cw",
  },
  g: {
    message: "grid units (`g`) are not supported",
    help: "write pixel coordinates instead",
  },
  z: {
    message: "`z` layer statements are not supported",
    help: "put a `.zN` flag on the element instead (for example `btn 10 10 90 50 Go .z2`)",
  },
  menu: {
    message: "`menu` is not part of the supported element subset",
    help: "build it from `b`, `t` and `l`",
  },
  tip: {
    message: "`tip` is not part of the supported element subset",
    help: "build it from `b` and `t`",
  },
};

/** Parse `.wf` text into the supported subset (spec 3.2). */
export function parseWf(text: string): ParsedWf {
  const src = text.startsWith("﻿") ? text.slice(1) : text;
  const diagnostics: Diagnostic[] = [];
  const pending: Pending[] = [];
  const canvas: Canvas = {};
  let canvasDeclared = false;
  let styleDeclared = false;

  src.split(/\r\n|\r|\n/).forEach((line, idx) => {
    for (const st of splitStatements(line, idx + 1)) {
      const m = /^(\S+)\s*([\s\S]*)$/.exec(st.text);
      if (!m) continue;
      const cmd = m[1]!;
      const lc = /^[\x00-\x7f]*$/.test(cmd) ? cmd.toLowerCase() : cmd;
      const rest = m[2]!;

      // canvas settings
      if (PRESETS[lc]) {
        delete canvas.w;
        delete canvas.h;
        canvas.preset = lc;
        canvasDeclared = true;
        continue;
      }
      const wh = /^(\d+)x(\d+)$/.exec(lc);
      if (wh) {
        delete canvas.preset;
        canvas.w = Number(wh[1]);
        canvas.h = Number(wh[2]);
        canvasDeclared = true;
        continue;
      }
      if (lc === "s") {
        const { nums } = readNumbers(rest, 2);
        if (nums.length === 2) {
          delete canvas.preset;
          canvas.w = Math.round(nums[0]!);
          canvas.h = Math.round(nums[1]!);
          canvasDeclared = true;
        }
        continue;
      }
      if (lc === "style") {
        const name = rest.trim();
        if (name !== "" && /^[a-z]+$/.test(name)) {
          canvas.style = name;
          styleDeclared = true;
        }
        continue;
      }

      // `part` is a model type (instance of a shared part), not an IW command
      const entry = lc === PART_TYPE ? undefined : getEntry(lc);
      if (!entry) {
        const known = UNSUPPORTED_HELP[lc];
        diagnostics.push(
          known
            ? unsupported(st, lc, known.message, known.help)
            : unsupported(st, lc, `unknown statement \`${lc.slice(0, 24)}\``, "see list_element_types for the supported commands"),
        );
        continue;
      }

      let nums: number[] = [];
      let body = rest;
      let docked = false;
      if (entry.kind === "box") {
        const r = readNumbers(rest, 4);
        if (r.nums.length === 4) {
          nums = r.nums;
          body = r.rest;
        } else if (isDockedType(entry.type)) docked = true;
        else continue; // IW skips it with a warning; checkWf reports that
      } else if (entry.kind === "point") {
        const r = readNumbers(rest, 2);
        if (r.nums.length < 2) continue;
        nums = r.nums;
        body = r.rest;
      }
      pending.push({ entry, line: st.line, nums, parts: splitLabelAndFlags(body), docked });
    }
  });

  const dockItems: DockItem[] = pending.map((p, index) => ({
    type: p.entry.type,
    layer: p.parts.layer,
    index,
    docked: p.docked,
  }));
  const spots = resolveDocking(dockItems, canvas);
  const size = canvasSize(canvas);

  const elements: ParsedElement[] = pending.map((p, index) => {
    const props: ElementProps = { flags: p.parts.flags };
    if (p.parts.label !== "") props.label = p.parts.label;
    if (p.parts.size !== undefined) props.size = p.parts.size;
    const base = { type: p.entry.type, layer: p.parts.layer, props, line: p.line };
    if (p.entry.kind === "point") {
      const est = estimateTextSize(p.entry.type, props.label, props.size);
      return { ...base, x: p.nums[0]!, y: p.nums[1]!, w: est.w, h: est.h };
    }
    if (p.entry.kind === "full") return { ...base, x: 0, y: 0, w: size.w, h: size.h };
    if (p.docked) {
      const r = spots.get(index)!;
      return { ...base, x: r.x, y: r.y, w: r.w, h: r.h };
    }
    const [x1, y1, x2, y2] = p.nums as [number, number, number, number];
    const keepDirection = p.entry.type === "l" || p.entry.type === "a";
    if (keepDirection) return { ...base, x: x1, y: y1, w: round2(x2 - x1), h: round2(y2 - y1) };
    return { ...base, x: Math.min(x1, x2), y: Math.min(y1, y2), w: round2(Math.abs(x2 - x1)), h: round2(Math.abs(y2 - y1)) };
  });

  const outCanvas: Canvas = canvasDeclared ? { ...canvas } : { preset: "phone", ...(canvas.style ? { style: canvas.style } : {}) };
  return { canvas: outCanvas, canvasDeclared, styleDeclared, elements, diagnostics };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
