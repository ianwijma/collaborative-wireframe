import { z } from "zod";
import { createVariant, deleteVariant, listScreens, promoteVariant, renameVariant, setRecommended, variantToScreen } from "../../model/structure.js";
import { checkBase, originOf, rejectIfHumanEdited, requireDoc, resolveTarget, touchLlm, type ToolContext } from "../context.js";

export const manageVariantsDescription =
  'Create, rename, promote, delete or recommend the variants (alternative versions) of a screen, or turn one into its own screen, in one transaction. action "create": a copy of `from` (default: the main variant), named `name` (default B, C, ...); returns the new variant id; for 3 options call it 3 times. "rename": variant, name. "promote": variant becomes the main variant. "delete": variant (never the main or the last one); needs `base`. "recommend": variant gets the "Claude prefers" badge (the others lose it); without `variant` the badge is removed. "to_screen": variant becomes a new screen after this one and leaves this screen; needs `base`. delete and to_screen need the `base` of your last read_canvas and are rejected when a human changed an element in that variant after it. Returns {ok, action, screen, variant?, new_screen?, variants, base}.';

export const manageVariantsShape = {
  action: z.enum(["create", "rename", "promote", "delete", "recommend", "to_screen"]),
  screen: z.string().describe("Screen id or name"),
  variant: z.string().optional().describe("Variant id or name (rename, promote, delete, recommend, to_screen)"),
  from: z.string().optional().describe("create: variant to copy; default: the main variant"),
  name: z.string().min(1).optional().describe("Name (create, rename)"),
  base: z.number().int().optional().describe("`base` of your last read_canvas; required for delete and to_screen"),
  summary: z.string().describe("One line: what this change does"),
};

export interface ManageVariantsResult {
  ok: true;
  action: string;
  screen: string;
  /** the variant that was created or changed */
  variant?: string;
  /** to_screen: the new screen */
  new_screen?: string;
  variants: Array<{ id: string; name: string; main: boolean; recommended: boolean }>;
  base: number;
}

function need<T>(value: T | undefined, what: string, action: string): T {
  if (value === undefined) throw new Error(`${action} needs \`${what}\``);
  return value;
}

export function manageVariants(
  ctx: ToolContext,
  args: {
    action: "create" | "rename" | "promote" | "delete" | "recommend" | "to_screen";
    screen: string;
    variant?: string | undefined;
    from?: string | undefined;
    name?: string | undefined;
    base?: number | undefined;
    summary: string;
  },
): ManageVariantsResult {
  const doc = requireDoc(ctx);
  const origin = originOf(ctx);
  const ydoc = doc.ydoc;
  const screen = resolveTarget(doc, args.screen).screenId;
  const variantOf = (action: string): string => resolveTarget(doc, screen, need(args.variant, "variant", action)).variantId;
  let variant: string | undefined;
  let newScreen: string | undefined;
  switch (args.action) {
    case "create": {
      const from = resolveTarget(doc, screen, args.from).variantId;
      variant = createVariant(ydoc, screen, from, args.name === undefined ? {} : { name: args.name }, origin);
      break;
    }
    case "rename": {
      variant = variantOf("rename");
      renameVariant(ydoc, screen, variant, need(args.name, "name", "rename"), origin);
      break;
    }
    case "promote": {
      variant = variantOf("promote");
      promoteVariant(ydoc, screen, variant, origin);
      break;
    }
    case "delete": {
      variant = variantOf("delete");
      const base = need(args.base, "base", "delete");
      checkBase(doc, base);
      rejectIfHumanEdited(doc, base, { prefixes: [`${screen}/${variant}/`] });
      deleteVariant(ydoc, screen, variant, origin);
      break;
    }
    case "recommend": {
      if (args.variant !== undefined) variant = variantOf("recommend");
      setRecommended(ydoc, screen, variant ?? null, origin);
      break;
    }
    case "to_screen": {
      variant = variantOf("to_screen");
      const base = need(args.base, "base", "to_screen");
      checkBase(doc, base);
      rejectIfHumanEdited(doc, base, { prefixes: [`${screen}/${variant}/`] });
      newScreen = variantToScreen(ydoc, screen, variant, origin);
      break;
    }
  }
  touchLlm({ doc });
  const info = listScreens(ydoc).find((s) => s.id === screen);
  return {
    ok: true,
    action: args.action,
    screen,
    ...(variant !== undefined ? { variant } : {}),
    ...(newScreen !== undefined ? { new_screen: newScreen } : {}),
    variants: (info?.variants ?? []).map((v) => ({ id: v.id, name: v.name, main: v.id === info?.main, recommended: v.recommended })),
    base: doc.seq,
  };
}
