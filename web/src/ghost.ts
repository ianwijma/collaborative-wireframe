import * as Y from "yjs";
import type { SuggestionPlain } from "../../src/model/comments";
import { applyOps } from "../../src/model/ops";
import { elementRect, type Rect } from "./geometry";
import { readView, type View } from "./model";

export interface GhostMarks {
  /** orange dashed: updated or added elements (after the change) */
  changed: Rect[];
  /** red dashed: deleted elements (where they are now) */
  removed: Rect[];
}

/** The view after the suggestion's ops, computed on a temp doc cloned from the live one (the live doc is not touched). */
export function ghostView(doc: Y.Doc, live: View, s: SuggestionPlain): { view: View; marks: GhostMarks } | undefined {
  const temp = new Y.Doc();
  try {
    Y.applyUpdate(temp, Y.encodeStateAsUpdate(doc));
    const res = applyOps(temp, s.screen, s.variant, s.ops, "ghost");
    const view = readView(temp, { screen: live.screenId, variant: live.variantId });
    if (!view || view.screenId !== live.screenId || view.variantId !== live.variantId) return undefined;
    const after = new Map(view.elements.map((e) => [e.id, e]));
    const before = new Map(live.elements.map((e) => [e.id, e]));
    const changed: Rect[] = [];
    for (const id of [...res.addedIds, ...res.updatedIds]) {
      const el = after.get(id);
      if (el) changed.push(elementRect(el, view.size));
    }
    const removed: Rect[] = [];
    for (const id of res.deletedIds) {
      const el = before.get(id);
      if (el) removed.push(elementRect(el, live.size));
    }
    return { view, marks: { changed, removed } };
  } catch {
    return undefined;
  } finally {
    temp.destroy();
  }
}
