import { z } from "zod";
import { PRESETS } from "../../catalog/docking.js";
import { addScreen } from "../../model/doc.js";
import { deleteScreen, duplicateScreen, listScreens, renameScreen, reorderScreen } from "../../model/structure.js";
import type { Canvas } from "../../model/types.js";
import { rejectIfHumanVariants } from "./manage-variants.js";
import { checkBase, originOf, rejectIfHumanEdited, requireDoc, resolveScreenId, touchLlm, withCall, type ToolContext } from "../context.js";

export const manageScreensDescription =
  'Add, rename, reorder, duplicate or delete screens, in one transaction. action "add": new empty screen (name?, preset? = a canvas preset such as phone, tablet, desktop, or "WxH"; default a clean phone). "rename": screen, name. "reorder": move screen before `before` (a screen; omit = last). "duplicate": a copy right after the screen with all its variants. "delete": removes the screen with its variants (never the last screen); needs the `base` of your last read_canvas and is rejected when a human changed an element on that screen after it. Screens are ids or names. Returns {ok, action, screen (the new or changed screen id), screens, base}.';

export const manageScreensShape = {
  action: z.enum(["add", "rename", "reorder", "duplicate", "delete"]),
  screen: z.string().optional().describe("Screen id or name (rename, reorder, duplicate, delete)"),
  name: z.string().min(1).optional().describe("Name (add, rename)"),
  before: z.string().optional().describe("reorder: put the screen before this screen; omit to move it last"),
  preset: z.string().optional().describe('add: canvas preset (phone, tablet, desktop, laptop, watch, square) or "WxH"'),
  base: z.number().int().optional().describe("`base` of your last read_canvas; required for delete"),
  summary: z.string().describe("One line: what this change does"),
};

export interface ManageScreensResult {
  ok: true;
  action: string;
  /** the new screen (add, duplicate) or the one that was changed */
  screen: string;
  screens: Array<{ id: string; name: string; main: string; variants: Array<{ id: string; name: string }> }>;
  /** seq after the change; pass it as `base` next time */
  base: number;
}

function canvasOf(preset: string | undefined): Canvas | undefined {
  if (preset === undefined) return undefined;
  const wh = /^(\d{1,5})x(\d{1,5})$/i.exec(preset.trim());
  if (wh) return { w: Number(wh[1]), h: Number(wh[2]), style: "clean" };
  const key = preset.trim().toLowerCase();
  if (PRESETS[key]) return { preset: key, style: "clean" };
  throw new Error(`unknown preset "${preset}"; use ${Object.keys(PRESETS).join(", ")} or "WxH"`);
}

function need<T>(value: T | undefined, what: string, action: string): T {
  if (value === undefined) throw new Error(`${action} needs \`${what}\``);
  return value;
}

/** One call = one timeline entry with the `summary` (copies and deletes get their bulk kind from the host). */
export function manageScreens(ctx: ToolContext, args: Parameters<typeof manageScreensBody>[1]): ManageScreensResult {
  return withCall(ctx, requireDoc(ctx), null, args.summary, () => manageScreensBody(ctx, args));
}

function manageScreensBody(
  ctx: ToolContext,
  args: {
    action: "add" | "rename" | "reorder" | "duplicate" | "delete";
    screen?: string | undefined;
    name?: string | undefined;
    before?: string | undefined;
    preset?: string | undefined;
    base?: number | undefined;
    summary: string;
  },
): ManageScreensResult {
  const doc = requireDoc(ctx);
  const origin = originOf(ctx);
  const ydoc = doc.ydoc;
  let screen: string;
  switch (args.action) {
    case "add": {
      const canvas = canvasOf(args.preset);
      const screens = listScreens(ydoc);
      screen = "";
      ydoc.transact(() => {
        screen = addScreen(ydoc, {
          name: args.name ?? `Screen ${screens.length + 1}`,
          ...(canvas ? { canvas } : {}),
        }).screenId;
      }, origin);
      break;
    }
    case "rename": {
      screen = resolveScreenId(doc, need(args.screen, "screen", "rename"));
      renameScreen(ydoc, screen, need(args.name, "name", "rename"), origin);
      break;
    }
    case "reorder": {
      screen = resolveScreenId(doc, need(args.screen, "screen", "reorder"));
      reorderScreen(ydoc, screen, args.before === undefined ? null : resolveScreenId(doc, args.before), origin);
      break;
    }
    case "duplicate": {
      screen = duplicateScreen(ydoc, resolveScreenId(doc, need(args.screen, "screen", "duplicate")), origin);
      break;
    }
    case "delete": {
      screen = resolveScreenId(doc, need(args.screen, "screen", "delete"));
      const base = need(args.base, "base", "delete");
      checkBase(doc, base);
      rejectIfHumanEdited(doc, base, { prefixes: [`${screen}/`] });
      rejectIfHumanVariants(
        doc,
        base,
        screen,
        (listScreens(ydoc).find((s) => s.id === screen)?.variants ?? []).map((v) => v.id),
      );
      deleteScreen(ydoc, screen, origin);
      break;
    }
  }
  touchLlm({ doc });
  return {
    ok: true,
    action: args.action,
    screen,
    screens: listScreens(ydoc).map((s) => ({ id: s.id, name: s.name, main: s.main, variants: s.variants.map((v) => ({ id: v.id, name: v.name })) })),
    base: doc.baseSeq,
  };
}
