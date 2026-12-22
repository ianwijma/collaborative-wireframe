import { z } from "zod";
import {
  createVariant,
  deleteVariant,
  listScreens,
  pickVariants,
  promoteVariant,
  renameVariant,
  setRecommended,
  variantToScreen,
} from "../../model/structure.js";
import type { HostedDoc } from "../../server/host.js";
import { checkBase, originOf, rejectIfHumanEdited, requireDoc, resolveTarget, touchLlm, withCall, type ToolContext } from "../context.js";

export const manageVariantsDescription =
  'Create, rename, promote, delete or recommend the variants (alternative versions) of a screen, or turn one into its own screen, in one transaction. action "create": a copy of `from` (default: the main variant), named `name` (default B, C, ...); returns the new variant id; for 3 options call it 3 times. "rename": variant, name. "promote": variant becomes the main variant. "delete": variant (never the main or the last one); needs `base`. "recommend": variant gets the "Claude prefers" badge (the others lose it); without `variant` the badge is removed. "to_screen": variant becomes a new screen after this one and leaves this screen; needs `base`. "pick": `variants` lists the ones to keep; the first becomes main, the others stay, every other variant of the screen is deleted; needs `base`. delete, pick and to_screen need the `base` of your last read_canvas and are rejected when a human changed an element in a variant they would delete after it; delete and pick are also rejected when a human created a variant they would delete after it. Comments of a deleted variant move to the main variant as area comments. Returns {ok, action, screen, variant?, new_screen?, variants, base}.';

export const manageVariantsShape = {
  action: z.enum(["create", "rename", "promote", "delete", "recommend", "to_screen", "pick"]),
  screen: z.string().describe("Screen id or name"),
  variant: z.string().optional().describe("Variant id or name (rename, promote, delete, recommend, to_screen)"),
  variants: z.array(z.string()).optional().describe("pick: variants (ids or names) to keep; the first becomes main"),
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

/** D11 for structure: variants a human created after `base` were never seen by the LLM; deleting them is refused. */
export function rejectIfHumanVariants(doc: HostedDoc, base: number, screen: string, variantIds: readonly string[]): void {
  const hit = doc.humanVariantsAddedSince(screen, variantIds, base);
  if (hit.length > 0 && doc.baseBeforeLoad(base)) {
    throw new Error(
      `base ${base} is from before the server restarted, so it cannot be checked for variants a human created. Nothing was applied. Call read_canvas again and work from the current version.`,
    );
  }
  if (hit.length > 0) {
    throw new Error(
      `${hit.length === 1 ? "variant was" : "variants were"} created by a human after your last read: ${hit.join(", ")}. Nothing was applied. Call read_canvas again and work from the current version.`,
    );
  }
}

function need<T>(value: T | undefined, what: string, action: string): T {
  if (value === undefined) throw new Error(`${action} needs \`${what}\``);
  return value;
}

/** One call = one timeline entry with the `summary` (copies and deletes get their bulk kind from the host). */
export function manageVariants(ctx: ToolContext, args: Parameters<typeof manageVariantsBody>[1]): ManageVariantsResult {
  return withCall(ctx, requireDoc(ctx), null, args.summary, () => manageVariantsBody(ctx, args));
}

function manageVariantsBody(
  ctx: ToolContext,
  args: {
    action: "create" | "rename" | "promote" | "delete" | "recommend" | "to_screen" | "pick";
    screen: string;
    variant?: string | undefined;
    variants?: string[] | undefined;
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
      rejectIfHumanVariants(doc, base, screen, [variant]);
      deleteVariant(ydoc, screen, variant, origin);
      break;
    }
    case "recommend": {
      if (args.variant !== undefined) variant = variantOf("recommend");
      setRecommended(ydoc, screen, variant ?? null, origin);
      break;
    }
    case "pick": {
      const names = need(args.variants, "variants", "pick");
      if (names.length === 0) throw new Error("pick needs at least one variant in `variants`");
      const ids = names.map((n) => resolveTarget(doc, screen, n).variantId);
      const base = need(args.base, "base", "pick");
      checkBase(doc, base);
      const keep = new Set(ids);
      const doomed = (listScreens(ydoc).find((s) => s.id === screen)?.variants ?? []).filter((v) => !keep.has(v.id));
      rejectIfHumanEdited(doc, base, { prefixes: doomed.map((v) => `${screen}/${v.id}/`) });
      rejectIfHumanVariants(doc, base, screen, doomed.map((v) => v.id));
      pickVariants(ydoc, screen, ids, origin);
      variant = ids[0];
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
    base: doc.baseSeq,
  };
}
