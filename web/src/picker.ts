import { ALIASES, CATALOG, getEntry, type CatalogEntry } from "../../src/catalog/catalog";
import { comparePaint } from "../../src/model/doc";
import type { Element } from "../../src/model/types";

/** Short human names for the element picker, one per catalog type. */
export const PICKER_NAMES: Readonly<Record<string, string>> = {
  b: "Box",
  i: "Image",
  o: "Circle",
  av: "Avatar",
  p: "Paragraph",
  l: "Line",
  a: "Arrow",
  btn: "Button",
  in: "Input",
  search: "Search",
  chk: "Checkbox",
  radio: "Radio",
  tog: "Toggle",
  slider: "Slider",
  prog: "Progress",
  list: "List",
  card: "Card",
  video: "Video",
  seg: "Segmented",
  sel: "Dropdown",
  chip: "Chip",
  badge: "Badge",
  table: "Table",
  side: "Sidebar",
  ico: "Icon",
  chart: "Chart",
  status: "Status bar",
  nav: "Nav",
  tabs: "Tabs",
  kbd: "Keyboard",
  sheet: "Sheet",
  modal: "Dialog",
  toast: "Toast",
  t: "Text",
  n: "Note",
  h: "Heading",
  dim: "Dim",
  blur: "Blur",
  // not a catalog type (never in the picker); names a part instance in the layers list
  part: "Part",
};

/** Form types: the catalog `box` group is split in Basic and Form (the catalog has no such split). */
const FORM_TYPES: readonly string[] = ["btn", "in", "search", "chk", "radio", "tog", "slider", "seg", "sel"];

const GROUP_TITLES: ReadonlyArray<{ title: string; match: (e: CatalogEntry) => boolean }> = [
  { title: "Basic", match: (e) => e.group === "box" && !FORM_TYPES.includes(e.type) },
  { title: "Form", match: (e) => e.group === "box" && FORM_TYPES.includes(e.type) },
  { title: "Bars", match: (e) => e.group === "bar" },
  { title: "Overlays", match: (e) => e.group === "overlay" },
  { title: "Text", match: (e) => e.group === "point" },
  { title: "Full-screen", match: (e) => e.kind === "full" },
];

export function pickerName(type: string): string {
  return PICKER_NAMES[type] ?? getEntry(type)?.type ?? type;
}

export interface PickerGroup {
  title: string;
  types: string[];
}

/** All catalog types in groups (D77); a query keeps the types matching name, type or alias, and drops empty groups. */
export function pickerGroups(query: string): PickerGroup[] {
  const q = query.trim().toLowerCase();
  const hit = (e: CatalogEntry) =>
    !q ||
    [pickerName(e.type), e.type, ...e.aliases, ...Object.keys(ALIASES).filter((a) => ALIASES[a] === e.type)].some((n) =>
      n.toLowerCase().includes(q),
    );
  return GROUP_TITLES.map((g) => ({ title: g.title, types: CATALOG.filter((e) => g.match(e) && hit(e)).map((e) => e.type) })).filter(
    (g) => g.types.length > 0,
  );
}

/** Flat list of the matching types. */
export function pickerTypes(query: string): string[] {
  return pickerGroups(query).flatMap((g) => g.types);
}

export interface LayerRow {
  id: string;
  name: string;
  label: string;
}

/** D73: every element in paint order, top first. */
export function layerRows(elements: readonly Element[]): LayerRow[] {
  return [...elements]
    .sort(comparePaint)
    .reverse()
    .map((e) => ({ id: e.id, name: pickerName(e.type), label: e.props.label ?? "" }));
}
