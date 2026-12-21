import type { Element } from "../model/types.js";

/**
 * Supported element subset of spec 3.2, written for IW v0.2.0 (covered by tests/drift.test.ts).
 * Flags are stored verbatim with their leading dot (".d", ".on", ".p70", ".red").
 * `.zN` is the element `layer` and a bare `.N` is `props.size`, so neither is a flag here.
 */

export type ElementKind = "box" | "point" | "full";
export type ElementGroup = "box" | "bar" | "overlay" | "point" | "full";

export interface CatalogEntry {
  /** canonical IW command name */
  type: string;
  /** IW aliases (wf-language 6.2) */
  aliases: string[];
  kind: ElementKind;
  group: ElementGroup;
  description: string;
  /** default size for box types; for full types the canvas size is used; absent for point types */
  defaultSize?: { w: number; h: number };
  /** flags this type uses, besides layer and colour flags. Typed amounts are patterns (".pN"). */
  flags: string[];
  /** true when a bare `.N` (props.size) sizes the text */
  size: boolean;
  /** false when IW ignores the label */
  usesLabel: boolean;
  /** true when the label is split at `|` into parts (a leading `*` marks the active part) */
  parts: boolean;
  defaultLabel: string;
  /** `.wf` example line with explicit coordinates */
  example: string;
}

export const COLOR_FLAGS: readonly string[] = [".red", ".green", ".blue", ".orange", ".gray"];

/** The 12 IW aliases (all of them belong to supported types). */
export const ALIASES: Readonly<Record<string, string>> = {
  box: "b",
  button: "btn",
  img: "i",
  avatar: "av",
  text: "t",
  toggle: "tog",
  line: "l",
  check: "chk",
  arrow: "a",
  para: "p",
  note: "n",
  input: "in",
};

function box(
  type: string,
  description: string,
  w: number,
  h: number,
  defaultLabel: string,
  example: string,
  extra: Partial<CatalogEntry> = {},
): CatalogEntry {
  return {
    type,
    aliases: Object.entries(ALIASES)
      .filter(([, v]) => v === type)
      .map(([k]) => k),
    kind: "box",
    group: "box",
    description,
    defaultSize: { w, h },
    flags: [],
    size: false,
    usesLabel: true,
    parts: false,
    defaultLabel,
    example,
    ...extra,
  };
}

export const CATALOG: readonly CatalogEntry[] = [
  box("b", "Rectangle with a centred label", 160, 80, "", "b 10 10 200 80 Label", {
    flags: [".f", ".o", ".d", ".rN"],
    size: true,
  }),
  box("i", "Image placeholder", 160, 100, "Photo", "i 10 10 200 120 Photo", { flags: [".f", ".o", ".d", ".rN"] }),
  box("o", "Ellipse", 60, 60, "", "o 10 10 60 60 Ring .f", { flags: [".f"] }),
  box("av", "Avatar disc with initials", 48, 48, "AB", "av 10 10 60 60 AB"),
  box("p", "Paragraph placeholder lines", 200, 60, "", "p 10 10 200 80", { usesLabel: false }),
  box("l", "Line from (x,y) to (x+w,y+h); w and h may be negative", 160, 0, "", "l 10 10 200 10 .d", {
    flags: [".d"],
    usesLabel: false,
  }),
  box("a", "Arrow to (x+w,y+h); w and h may be negative", 120, 0, "", "a 10 10 200 80 .n", {
    flags: [".d", ".n"],
    usesLabel: false,
  }),
  box("btn", "Button", 160, 44, "Button", "btn 16 20 374 64 Send", { flags: [".s", ".rN"] }),
  box("in", "Text field with placeholder", 240, 44, "Placeholder", "in 10 10 300 54 Email address", {
    flags: [".rN"],
  }),
  box("search", "Search field", 240, 40, "Search", "search 10 10 300 50", {}),
  box("chk", "Checkbox", 200, 30, "Option", "chk 10 10 200 40 Remember me .on", { flags: [".on"] }),
  box("radio", "Radio button", 200, 30, "Option", "radio 10 10 200 40 Option .on", { flags: [".on"] }),
  box("tog", "Switch", 260, 30, "Setting", "tog 10 10 300 40 Notifications .on", { flags: [".on"] }),
  box("slider", "Slider", 240, 20, "", "slider 10 10 300 30 .p30", { flags: [".pN"], usesLabel: false }),
  box("prog", "Progress bar", 240, 10, "", "prog 10 10 300 20 .p70", { flags: [".pN"], usesLabel: false }),
  box("list", "List of rows; parts are the rows", 280, 160, "Inbox | *Sent | Drafts", "list 10 10 300 190 Inbox | *Sent | Drafts", {
    flags: [".nN", ".x"],
    parts: true,
  }),
  box("card", "Card with image area and title", 180, 150, "Title", "card 10 10 190 160 Trip", { flags: [".rN"] }),
  box("video", "Video placeholder with play button", 190, 110, "", "video 10 10 200 120", {
    flags: [".f", ".o", ".d", ".rN"],
    usesLabel: false,
  }),
  box("seg", "Segmented control", 280, 34, "Day | *Week | Month", "seg 10 10 300 44 Day | *Week | Month", {
    flags: [".rN"],
    parts: true,
  }),
  box("sel", "Dropdown", 190, 40, "Select", "sel 10 10 200 50 Country", { flags: [".rN"] }),
  box("chip", "Pill label", 70, 28, "Tag", "chip 10 10 80 38 Tag .f", { flags: [".f"] }),
  box("badge", "Filled pill badge", 30, 18, "3", "badge 10 10 40 28 12"),
  box("table", "Table; parts are the header columns", 290, 150, "Name | Role | Team", "table 10 10 300 160 Name | Role | Team .n3", {
    flags: [".nN"],
    parts: true,
  }),
  box("side", "Sidebar panel; parts are the rows", 200, 300, "Home | *Reports | Admin", "side 0 0 200 300 Home | *Reports | Admin", {
    parts: true,
  }),
  box("ico", "Icon; the label names one of 24 icons", 40, 40, "", "ico 10 10 50 50 gear", {}),
  box("chart", "Bar chart", 180, 110, "", "chart 10 10 190 120 .n5", { flags: [".nN"], usesLabel: false }),
  // Docked bars (written with explicit coordinates, D41)
  box("status", "Phone status bar (IW dock: top, 44 px)", 390, 44, "9:41", "status 0 0 390 44 9:41", {
    group: "bar",
  }),
  box("nav", "Navigation bar (IW dock: top, 52 px); parts: title | back | action", 390, 52, "Title | Back | Done", "nav 0 44 390 96 Settings | Back | Done", {
    group: "bar",
    parts: true,
  }),
  box("tabs", "Tab bar (IW dock: bottom, 72 px)", 390, 72, "Home | *Search | Me", "tabs 0 772 390 844 Home | *Search | Me", {
    group: "bar",
    parts: true,
  }),
  box("kbd", "On-screen keyboard (IW dock: bottom, 260 px)", 390, 260, "", "kbd 0 584 390 844", {
    group: "bar",
    usesLabel: false,
  }),
  // Docked overlays
  box("sheet", "Bottom sheet (IW dock: bottom 45%)", 390, 380, "Title", "sheet 0 464.2 390 844 Share", {
    group: "overlay",
    flags: [".rN"],
  }),
  box("modal", "Dialog; parts: title | body | buttons...", 340, 190, "Title | Message | Cancel | *OK", "modal 25 327 365 517 Delete item? | This cannot be undone. | Cancel | *Delete", {
    group: "overlay",
    flags: [".rN"],
    parts: true,
  }),
  box("toast", "Toast pill (IW dock: above the bottom bars)", 320, 44, "Saved", "toast 35 768 355 812 Saved", {
    group: "overlay",
  }),
  // Point (text) types
  {
    type: "t",
    aliases: ["text"],
    kind: "point",
    group: "point",
    description: "Text line; y is the top of the line. Width is a fixed estimate (D44)",
    flags: [".b", ".c", ".r", ".m"],
    size: true,
    usesLabel: true,
    parts: false,
    defaultLabel: "Text",
    example: "t 20 20 Body text",
  },
  {
    type: "n",
    aliases: ["note"],
    kind: "point",
    group: "point",
    description: "Note or annotation text, always ink colour",
    flags: [".b", ".c", ".r"],
    size: true,
    usesLabel: true,
    parts: false,
    defaultLabel: "Note",
    example: "n 20 20 A note",
  },
  {
    type: "h",
    aliases: [],
    kind: "point",
    group: "point",
    description: "Heading, always bold",
    flags: [".c", ".r", ".m"],
    size: true,
    usesLabel: true,
    parts: false,
    defaultLabel: "Heading",
    example: "h 20 20 Heading",
  },
  // Full canvas
  {
    type: "dim",
    aliases: [],
    kind: "full",
    group: "full",
    description: "Dim everything painted before it; the label is an optional percent (dim 40)",
    flags: [],
    size: false,
    usesLabel: true,
    parts: false,
    defaultLabel: "",
    example: "dim 40",
  },
  {
    type: "blur",
    aliases: [],
    kind: "full",
    group: "full",
    description: "Blur everything painted before it; the label is an optional radius (blur 6)",
    flags: [],
    size: false,
    usesLabel: true,
    parts: false,
    defaultLabel: "",
    example: "blur 6",
  },
];

/** Element type of a shared-part instance (spec 3.3). Ours, not an IW command: never written to `.wf` as `part`. */
export const PART_TYPE = "part";

/**
 * Catalog entry of a part instance. Not in `CATALOG` (so not in the picker, `list_element_types`, the drift
 * test or the `.wf` parser), but `getEntry("part")` finds it. `props.partId` names the part; w/h = the part's
 * canvas size, set on insert.
 */
export const PART_ENTRY: CatalogEntry = {
  type: PART_TYPE,
  aliases: [],
  kind: "box",
  group: "box",
  description: "Instance of a shared part; w and h are the part's canvas size",
  defaultSize: { w: 390, h: 96 },
  flags: [],
  size: false,
  usesLabel: false,
  parts: false,
  defaultLabel: "",
  example: "(not written to .wf)",
};

const BY_TYPE = new Map<string, CatalogEntry>([...CATALOG.map((e): [string, CatalogEntry] => [e.type, e]), [PART_TYPE, PART_ENTRY]]);

/** Entry by canonical name or alias (case-insensitive, like IW). */
export function getEntry(name: string): CatalogEntry | undefined {
  const lc = name.toLowerCase();
  return BY_TYPE.get(ALIASES[lc] ?? lc);
}

export function isSupportedType(name: string): boolean {
  return getEntry(name) !== undefined;
}

export function canonicalType(name: string): string | undefined {
  return getEntry(name)?.type;
}

/** JSON-safe list for the `list_element_types` MCP tool. */
export interface ElementTypeInfo extends CatalogEntry {
  colorFlags: string[];
}

export function listElementTypes(): ElementTypeInfo[] {
  return CATALOG.map((e) => ({ ...e, colorFlags: e.kind === "full" ? [] : [...COLOR_FLAGS] }));
}

// ---- text width estimate (D44) ----

/** Nominal text sizes of IW (wf-language 6.7). */
export const DEFAULT_TEXT_SIZE: Readonly<Record<string, number>> = { t: 15, n: 12, h: 24 };

/** Average glyph width as a fraction of the nominal size (wf-language 10.1 uses 0.6). */
export const TEXT_AVG_CHAR_WIDTH = 0.6;
/** Line height as a fraction of the nominal size. */
export const TEXT_LINE_HEIGHT = 1.2;

/**
 * Fixed estimate of a point element's box (D44): chars x average width for the font size.
 * Independent of the style, so every client computes the same numbers.
 */
export function estimateTextSize(type: string, label: string | undefined, size?: number): { w: number; h: number } {
  const nominal = size ?? DEFAULT_TEXT_SIZE[type] ?? 15;
  const chars = [...(label ?? "")].length;
  return {
    w: Math.round(chars * TEXT_AVG_CHAR_WIDTH * nominal * 100) / 100,
    h: Math.round(nominal * TEXT_LINE_HEIGHT * 100) / 100,
  };
}

/**
 * Left edge of a point element's estimated box, honouring the anchor flags
 * (`.c` x is the centre, `.r` x is the end).
 */
export function textBounds(el: Pick<Element, "type" | "x" | "y" | "props">): { x: number; y: number; w: number; h: number } {
  const { w, h } = estimateTextSize(el.type, el.props.label, el.props.size);
  const flags = el.props.flags ?? [];
  const x = flags.includes(".c") ? el.x - w / 2 : flags.includes(".r") ? el.x - w : el.x;
  return { x, y: el.y, w, h };
}
