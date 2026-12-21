import { COLOR_FLAGS, DEFAULT_TEXT_SIZE, getEntry } from "../../src/catalog/catalog";

/** Labels for the boolean flags (IW wf-language 6.6). */
export const FLAG_LABELS: Readonly<Record<string, string>> = {
  ".s": "Secondary",
  ".f": "Fill",
  ".o": "Surface",
  ".d": "Dashed",
  ".on": "On",
  ".x": "No chevron",
  ".b": "Bold",
  ".c": "Centre",
  ".r": "Right",
  ".m": "Muted",
  ".n": "Ink arrow",
};

export const COLOR_NAMES: Readonly<Record<string, string>> = {
  ".red": "Red",
  ".green": "Green",
  ".blue": "Blue",
  ".orange": "Orange",
  ".gray": "Gray",
};

/** Boolean flags the catalog lists for a type (typed amounts such as `.rN` are steppers, see `numericFlags`). */
export function booleanFlags(type: string): string[] {
  return (getEntry(type)?.flags ?? []).filter((f) => /^\.[a-z]+$/.test(f));
}

/** A numeric flag (`.rN` radius, `.nN` count, `.pN` percent), stored verbatim in `props.flags` as e.g. ".r8". */
export interface NumSpec {
  key: "r" | "n" | "p";
  label: string;
  /** value of the first + on an absent flag */
  def: number;
  step: number;
  min: number;
  max: number;
}

const NUM_SPECS: Readonly<Record<string, NumSpec>> = {
  r: { key: "r", label: "Radius", def: 8, step: 2, min: 0, max: 40 },
  n: { key: "n", label: "Count", def: 3, step: 1, min: 1, max: 20 },
  p: { key: "p", label: "Percent", def: 50, step: 10, min: 0, max: 100 },
};

/** Numeric flags the catalog lists for a type (D75). */
export function numericFlags(type: string): NumSpec[] {
  const out: NumSpec[] = [];
  for (const f of getEntry(type)?.flags ?? []) {
    const m = /^\.([rnp])N$/.exec(f);
    if (m) out.push(NUM_SPECS[m[1]!]!);
  }
  return out;
}

/** Current value of a numeric flag; null when absent (= off). */
export function getNum(flags: readonly string[], key: NumSpec["key"]): number | null {
  const re = new RegExp(`^\\.${key}(\\d+(?:\\.\\d+)?)$`);
  for (const f of flags) {
    const m = re.exec(f);
    if (m) return Number(m[1]);
  }
  return null;
}

/** Sets (or, with null, removes) a numeric flag; other flags keep their place. */
export function setNum(flags: readonly string[], key: NumSpec["key"], value: number | null): string[] {
  const re = new RegExp(`^\\.${key}\\d+(?:\\.\\d+)?$`);
  const word = value === null ? null : `.${key}${value}`;
  let done = false;
  const out: string[] = [];
  for (const f of flags) {
    if (!re.test(f)) out.push(f);
    else if (word && !done) {
      out.push(word);
      done = true;
    }
  }
  if (word && !done) out.push(word);
  return out;
}

/** One stepper press: absent + gives the default, stepping below the minimum turns the flag off. */
export function stepNum(spec: NumSpec, cur: number | null, dir: 1 | -1): number | null {
  if (cur === null) return dir > 0 ? spec.def : null;
  const v = cur + dir * spec.step;
  if (v < spec.min) return null;
  return Math.min(spec.max, v);
}

/** Text size stepper (`.N`, D75): types with a size; absent shows the type's default. */
export const SIZE_STEP = { min: 6, max: 96 } as const;

export function hasSize(type: string): boolean {
  return getEntry(type)?.size ?? false;
}

export function currentSize(type: string, size: number | undefined): number {
  return size ?? DEFAULT_TEXT_SIZE[type] ?? 15;
}

export function stepSize(cur: number, dir: 1 | -1): number {
  return Math.min(SIZE_STEP.max, Math.max(SIZE_STEP.min, Math.round(cur) + dir));
}

export function colorFlags(type: string): readonly string[] {
  return getEntry(type)?.kind === "full" ? [] : COLOR_FLAGS;
}

/** Flag on/off. */
export function toggleFlag(flags: readonly string[], flag: string): string[] {
  return flags.includes(flag) ? flags.filter((f) => f !== flag) : [...flags, flag];
}

/** At most one colour flag; `null` clears it. */
export function setColorFlag(flags: readonly string[], color: string | null): string[] {
  const rest = flags.filter((f) => !COLOR_FLAGS.includes(f));
  return color ? [...rest, color] : rest;
}

export function currentColor(flags: readonly string[]): string | null {
  return flags.find((f) => COLOR_FLAGS.includes(f)) ?? null;
}
