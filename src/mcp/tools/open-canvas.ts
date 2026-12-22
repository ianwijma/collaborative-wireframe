import { z } from "zod";
import { DEFAULT_DOC } from "../../server/host.js";
import { openBrowser } from "../../server/open.js";
import { resolveTarget, touchLlm, type ToolContext } from "../context.js";

export const openCanvasDescription =
  "Start the wireframe canvas (or attach to it), open it in the user's browser and return its URL. Creates the document if it is new. Call this first; the other tools work on the document opened last. `url` is for the local browser, `lanUrls` (one per network address) for a phone or tablet on the same network.";

export const openCanvasShape = {
  doc: z.string().optional().describe(`Document name (letters, digits, . _ -). Default "${DEFAULT_DOC}".`),
};

/** `http://host:port/` of a canvas URL: no query, so no token. */
export function withoutToken(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}/`;
  } catch {
    return url.split("?")[0] ?? "";
  }
}

export async function openCanvas(
  ctx: ToolContext,
  args: { doc?: string | undefined },
): Promise<{ url: string; lanUrls: string[]; doc: string }> {
  const name = args.doc ?? DEFAULT_DOC;
  const doc = ctx.host.ensureDoc(name);
  await ctx.host.ensureServer();
  const url = ctx.host.url(name);
  const lanUrls = ctx.host.lanUrls(name);
  ctx.activeDoc = name;
  const t = resolveTarget(doc);
  touchLlm(t);
  if (!ctx.urlsLogged) {
    ctx.urlsLogged = true;
    // stderr ends up in logs: no token in these lines (the tool result carries the full URL)
    ctx.log?.(`cw: canvas at ${withoutToken(url)}`);
    for (const u of lanUrls) ctx.log?.(`cw: on your network: ${withoutToken(u)}`);
  }
  // a tab is already connected: do not open a second one
  if (doc.clients === 0) await openBrowser(url);
  return { url, lanUrls, doc: name };
}
