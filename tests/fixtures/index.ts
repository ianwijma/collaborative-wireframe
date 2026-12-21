import { generateNKeysBetween } from "fractional-indexing";
import { estimateTextSize, getEntry } from "../../src/catalog/catalog.js";
import type { Canvas, Element } from "../../src/model/types.js";

/** [type, geometry, label?, options?]. Geometry: box `x1 y1 x2 y2`, point `x y`, full `[]`. */
export type Spec = [type: string, geom: number[], label?: string, opts?: { flags?: string[]; size?: number; layer?: number }];

export interface Fixture {
  name: string;
  canvas: Canvas;
  elements: Element[];
}

const pad = (n: number): string => `e${String(n).padStart(5, "0")}`;

export const CANVAS_SIZES: Record<string, [number, number]> = { phone: [390, 844] };

function canvasWH(canvas: Canvas): [number, number] {
  if (canvas.preset) return CANVAS_SIZES[canvas.preset] ?? [390, 844];
  return [canvas.w ?? 390, canvas.h ?? 844];
}

/** Build a plain variant from compact specs, in paint order, with the D44 estimate for text. */
export function fixture(name: string, canvas: Canvas, specs: Spec[]): Fixture {
  const keys = generateNKeysBetween(null, null, specs.length);
  const [W, H] = canvasWH(canvas);
  const elements = specs.map(([type, geom, label, opts], i): Element => {
    const kind = getEntry(type)!.kind;
    const props: Element["props"] = { flags: opts?.flags ?? [] };
    if (label !== undefined && label !== "") props.label = label;
    if (opts?.size !== undefined) props.size = opts.size;
    const el: Element = {
      id: pad(i + 1),
      type,
      x: 0,
      y: 0,
      layer: opts?.layer ?? 0,
      order: keys[i]!,
      props,
      createdBy: "test",
      createdAt: 1,
    };
    if (kind === "box") {
      const [x1, y1, x2, y2] = geom as [number, number, number, number];
      const keep = type === "l" || type === "a";
      el.x = keep ? x1 : Math.min(x1, x2);
      el.y = keep ? y1 : Math.min(y1, y2);
      el.w = keep ? x2 - x1 : Math.abs(x2 - x1);
      el.h = keep ? y2 - y1 : Math.abs(y2 - y1);
    } else if (kind === "point") {
      el.x = geom[0]!;
      el.y = geom[1]!;
      const est = estimateTextSize(type, props.label, props.size);
      el.w = est.w;
      el.h = est.h;
    } else {
      el.w = W;
      el.h = H;
    }
    return el;
  });
  return { name, canvas, elements };
}

/** One element per supported type, each alone on a phone canvas (style clean). */
export const TYPE_SPECS: Record<string, Spec> = {
  b: ["b", [20, 100, 220, 180], "Label"],
  i: ["i", [20, 100, 220, 220], "Photo"],
  o: ["o", [20, 100, 80, 160], "OK"],
  av: ["av", [20, 100, 70, 150], "AB"],
  p: ["p", [20, 100, 220, 160]],
  l: ["l", [20, 100, 220, 100]],
  a: ["a", [20, 100, 220, 180]],
  btn: ["btn", [20, 100, 220, 144], "Send"],
  in: ["in", [20, 100, 320, 144], "Email"],
  search: ["search", [20, 100, 320, 140]],
  chk: ["chk", [20, 100, 220, 130], "Remember me", { flags: [".on"] }],
  radio: ["radio", [20, 100, 220, 130], "Option"],
  tog: ["tog", [20, 100, 320, 130], "Alerts"],
  slider: ["slider", [20, 100, 320, 120], undefined, { flags: [".p30"] }],
  prog: ["prog", [20, 100, 320, 110], undefined, { flags: [".p70"] }],
  list: ["list", [20, 100, 320, 260], "Inbox | *Sent | Drafts"],
  card: ["card", [20, 100, 200, 250], "Trip"],
  video: ["video", [20, 100, 210, 210]],
  seg: ["seg", [20, 100, 320, 134], "Day | *Week | Month"],
  sel: ["sel", [20, 100, 220, 140], "Country"],
  chip: ["chip", [20, 100, 90, 128], "Tag"],
  badge: ["badge", [20, 100, 50, 118], "12"],
  table: ["table", [20, 100, 320, 250], "Name | Role | Team", { flags: [".n3"] }],
  side: ["side", [20, 100, 220, 400], "Home | *Reports | Admin"],
  ico: ["ico", [20, 100, 60, 140], "gear"],
  chart: ["chart", [20, 100, 200, 210], undefined, { flags: [".n5"] }],
  status: ["status", [0, 0, 390, 44], "9:41"],
  nav: ["nav", [0, 0, 390, 52], "Settings | Back | Done"],
  tabs: ["tabs", [0, 772, 390, 844], "Home | *Search | Me"],
  kbd: ["kbd", [0, 584, 390, 844]],
  sheet: ["sheet", [0, 464.2, 390, 844], "Share"],
  modal: ["modal", [25, 327, 365, 517], "Delete item? | This cannot be undone. | Cancel | *Delete"],
  toast: ["toast", [35, 768, 355, 812], "Saved"],
  t: ["t", [20, 100], "Body text"],
  n: ["n", [20, 100], "A note"],
  h: ["h", [20, 100], "Heading"],
  dim: ["dim", [], "40"],
  blur: ["blur", [], "6"],
};

export const TYPE_FIXTURES: Fixture[] = Object.entries(TYPE_SPECS).map(([type, spec]) =>
  fixture(`type-${type}`, { preset: "phone", style: "clean" }, [spec]),
);

const chat: Spec[] = [
  ["status", [0, 0, 390, 44]],
  ["ico", [8, 52, 48, 88], "menu"],
  ["sel", [56, 52, 236, 88], "Chats - 1 of 3"],
  ["chip", [244, 56, 374, 84], "Claude working", { flags: [".f", ".orange"] }],
  ["b", [8, 100, 382, 764], undefined, { flags: [".d"] }],
  ["b", [36, 112, 354, 752], undefined, { flags: [".r8"] }],
  ["h", [52, 122], "Messages"],
  ["search", [48, 162, 342, 200], "Search"],
  ["list", [48, 212, 342, 368], "Ana | Team | Bob"],
  ["b", [52, 384, 230, 420], undefined, { flags: [".r8"] }],
  ["t", [62, 394], "Is the build ready?", { size: 13 }],
  ["b", [150, 430, 336, 466], undefined, { flags: [".r8", ".f"] }],
  ["t", [160, 440], "Yes", { size: 13 }],
];

/** Screen 1: m1-editor.wf, with the docked bars as explicit boxes (D41). */
export const SCREEN_EDITOR = fixture("screen-editor", { preset: "phone", style: "sketch" }, [
  ...chat.map((s): Spec => (s[0] === "status" ? ["status", [0, 0, 390, 44]] : s)),
  ["in", [48, 690, 270, 734], "Message"],
  ["btn", [278, 690, 342, 734], "Send"],
  ["b", [44, 116, 346, 154], undefined, { flags: [".d", ".orange"] }],
  ["o", [8, 120, 36, 148], "1", { flags: [".f", ".orange"] }],
  ["b", [44, 158, 346, 204], undefined, { flags: [".d", ".green"] }],
  ["o", [8, 160, 36, 188], "2", { flags: [".f", ".green"] }],
  ["b", [44, 380, 346, 470], undefined, { flags: [".d", ".gray"] }],
  ["o", [8, 392, 36, 420], "3", { flags: [".f", ".gray"] }],
  ["tabs", [0, 772, 390, 844], "Elements | Comment | Threads"],
]);

/** Screen 2: m3b-comment-thread.wf: dim + bottom sheet over the chat. */
export const SCREEN_THREAD = fixture("screen-thread", { preset: "phone", style: "sketch" }, [
  ...chat,
  ["b", [44, 116, 346, 154], undefined, { flags: [".d", ".orange"] }],
  ["o", [8, 120, 36, 148], "1", { flags: [".f", ".orange"] }],
  ["b", [44, 158, 346, 204], undefined, { flags: [".d", ".green"] }],
  ["o", [8, 160, 36, 188], "2", { flags: [".f", ".green"] }],
  ["dim", [], "40"],
  ["sheet", [0, 464.2, 390, 844], "Thread 1"],
  ["seg", [16, 548, 374, 580], "Open | *Working | Done"],
  ["t", [16, 590], "Rename header to Chats", { flags: [".b"] }],
  ["n", [16, 610], "Ian - 2 min ago"],
  ["b", [16, 632, 374, 668], undefined, { flags: [".r8"] }],
  ["t", [26, 642], "Claude: renaming the header", { size: 12 }],
  ["b", [16, 676, 374, 712], undefined, { flags: [".r8"] }],
  ["t", [26, 686], "Ian: also make it bold", { size: 12 }],
  ["b", [16, 720, 374, 756], undefined, { flags: [".r8"] }],
  ["t", [26, 730], "Claude: done, bold added", { size: 12 }],
  ["in", [16, 772, 304, 816], "Reply..."],
  ["btn", [312, 772, 374, 816], "Send"],
]);

/** Screen 3: m4b-desktop-qr.wf: custom canvas size, text flags, layer. */
export const SCREEN_SHARE = fixture("screen-share", { w: 480, h: 330, style: "clean" }, [
  ["t", [16, 14], "Collab Wireframe", { flags: [".b"] }],
  ["btn", [372, 6, 464, 38], "Share", { flags: [".s"] }],
  ["l", [0, 48, 480, 48]],
  ["b", [16, 60, 464, 316], undefined, { flags: [".r8"] }],
  ["h", [32, 72], "Open on phone"],
  ["i", [32, 116, 182, 266], "QR"],
  ["n", [32, 276], "192.168.1.20:5173/?t=7f3k9"],
  ["radio", [202, 116, 448, 144], "Local only (default)"],
  ["radio", [202, 152, 448, 180], "LAN (same Wi-Fi)", { flags: [".on"] }],
  ["radio", [202, 188, 448, 216], "Tailscale"],
  ["n", [202, 232], "Link has a token. Keep private.", { layer: 1 }],
]);

export const SCREEN_FIXTURES: Fixture[] = [SCREEN_EDITOR, SCREEN_THREAD, SCREEN_SHARE];
export const ALL_FIXTURES: Fixture[] = [...TYPE_FIXTURES, ...SCREEN_FIXTURES];

/** Comparable view of an element (ignores createdBy/createdAt). */
export function view(el: Element): unknown {
  return {
    id: el.id,
    type: el.type,
    x: el.x,
    y: el.y,
    w: el.w,
    h: el.h,
    layer: el.layer,
    order: el.order,
    props: el.props,
  };
}
