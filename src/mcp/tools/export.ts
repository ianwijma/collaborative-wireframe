import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { extensionOf, renderExport, type ExportFormat } from "../../iw/export.js";
import { listParts, listScreens } from "../../model/structure.js";
import { requireDoc, resolveTarget, touchLlm, type Target, type ToolContext } from "../context.js";

export const exportDescription =
  'Write the generated files of the canvas to disk. format "wf" (the generated .wf text), "svg" or "png". With `screen` (and optional `variant`, default the main variant) or `part`: one file. If `path` ends in the format\'s extension it is that file; otherwise it is a directory and the file is named after the screen (and variant). Without `screen`/`part`: the main variant of every screen is written into the directory `path` as <screen-name>.<ext>. `path` is absolute or relative to the working directory of the cw process; directories are created and existing files overwritten. Returns the written paths.';

export const exportShape = {
  format: z.enum(["wf", "svg", "png"]).describe("File format"),
  screen: z.string().optional().describe("Screen id or name. Omit (with no part) to export every screen's main variant."),
  variant: z.string().optional().describe("Variant id or name (with screen). Default: the main variant."),
  part: z.string().optional().describe("Part id or name: export a shared part instead of a screen."),
  path: z.string().min(1).describe("Absolute path or relative to the cw process's working directory: a file, or a directory"),
};

export interface ExportResult {
  format: ExportFormat;
  paths: string[];
}

type Args = {
  format: ExportFormat;
  screen?: string | undefined;
  variant?: string | undefined;
  part?: string | undefined;
  path: string;
};

/** A file-name safe, lower-case form of a name. */
export function slugOf(name: string): string {
  const s = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s || "untitled";
}

function write(file: string, data: Buffer): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
  return file;
}

function fileFor(t: Target, args: Args, ext: string): string {
  const target = resolve(process.cwd(), args.path);
  if (target.toLowerCase().endsWith(`.${ext}`)) return target;
  const doc = t.doc.ydoc;
  if (t.partId !== undefined) {
    const part = listParts(doc).find((p) => p.id === t.partId);
    return join(target, `${slugOf(part?.name ?? t.partId)}.${ext}`);
  }
  const screen = listScreens(doc).find((s) => s.id === t.screenId);
  const base = slugOf(screen?.name ?? t.screenId);
  const variant = screen?.variants.find((v) => v.id === t.variantId);
  // the main variant has the screen's name; another one adds its own
  const suffix = variant && variant.id !== screen?.main ? `.${slugOf(variant.name)}` : "";
  return join(target, `${base}${suffix}.${ext}`);
}

export function exportTool(ctx: ToolContext, args: Args): ExportResult {
  const doc = requireDoc(ctx);
  const ext = extensionOf(args.format);
  const paths: string[] = [];
  if (args.screen === undefined && args.part === undefined) {
    if (args.variant !== undefined) throw new Error("`variant` needs `screen`");
    const dir = resolve(process.cwd(), args.path);
    const used = new Set<string>();
    for (const s of listScreens(doc.ydoc)) {
      const t = resolveTarget(doc, s.id, s.main);
      touchLlm(t);
      let name = slugOf(s.name);
      if (used.has(name)) name = `${name}-${s.id}`;
      used.add(name);
      paths.push(write(join(dir, `${name}.${ext}`), renderExport(doc.ydoc, t.screenId, t.variantId, args.format).data));
    }
    if (paths.length === 0) throw new Error("the canvas has no screens");
    return { format: args.format, paths };
  }
  const t = resolveTarget(doc, args.screen, args.variant, args.part);
  touchLlm(t);
  paths.push(write(fileFor(t, args, ext), renderExport(doc.ydoc, t.screenId, t.variantId, args.format).data));
  return { format: args.format, paths };
}
