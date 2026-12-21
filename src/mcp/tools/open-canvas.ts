import { z } from "zod";
import { DEFAULT_DOC } from "../../server/host.js";
import { openBrowser } from "../../server/open.js";
import type { ToolContext } from "../context.js";

export const openCanvasDescription =
  "Start the wireframe canvas (or attach to it), open it in the user's browser and return its URL. Creates the document if it is new. Call this first; the other tools work on the document opened last.";

export const openCanvasShape = {
  doc: z.string().optional().describe(`Document name (letters, digits, . _ -). Default "${DEFAULT_DOC}".`),
};

export async function openCanvas(ctx: ToolContext, args: { doc?: string | undefined }): Promise<{ url: string; doc: string }> {
  const name = args.doc ?? DEFAULT_DOC;
  const doc = ctx.host.ensureDoc(name);
  await ctx.host.ensureServer();
  const url = ctx.host.url(name);
  ctx.activeDoc = name;
  // a tab is already connected: do not open a second one
  if (doc.clients === 0) await openBrowser(url);
  return { url, doc: name };
}
