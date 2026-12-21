import { COLOR_FLAGS, getEntry } from "../../src/catalog/catalog";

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

/** Boolean flags the catalog lists for a type (typed amounts such as `.rN` are not in M2). */
export function booleanFlags(type: string): string[] {
  return (getEntry(type)?.flags ?? []).filter((f) => /^\.[a-z]+$/.test(f));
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
