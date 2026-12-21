import { ALIASES, CATALOG, getEntry } from "../../src/catalog/catalog";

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
};

/** Types shown before anything is typed. */
export const DEFAULT_PICKER: readonly string[] = [
  "btn",
  "in",
  "t",
  "h",
  "i",
  "chk",
  "tog",
  "list",
  "card",
  "table",
  "nav",
  "tabs",
];

export function pickerName(type: string): string {
  return PICKER_NAMES[type] ?? getEntry(type)?.type ?? type;
}

/** Types to list: the default set for an empty query, else every catalog type matching name, type or alias. */
export function pickerTypes(query: string): string[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...DEFAULT_PICKER];
  return CATALOG.filter((e) => {
    const names = [pickerName(e.type), e.type, ...e.aliases, ...Object.keys(ALIASES).filter((a) => ALIASES[a] === e.type)];
    return names.some((n) => n.toLowerCase().includes(q));
  }).map((e) => e.type);
}
