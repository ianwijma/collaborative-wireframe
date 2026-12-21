import type * as Y from "yjs";
import {
  addScreen,
  createDoc,
  getVariant,
  getVariantCanvas,
  getVariantElements,
  listElements,
  plainToElement,
} from "../../src/model/doc.js";
import type { Canvas, Element } from "../../src/model/types.js";

export const SCREEN = "scr001";
export const VARIANT = "main";

export interface TestDoc {
  doc: Y.Doc;
  elements(): Element[];
  canvas(): Canvas;
}

export function docWith(canvas: Canvas, elements: readonly Element[]): TestDoc {
  const doc = createDoc("test", 1);
  addScreen(doc, { screenId: SCREEN, variantId: VARIANT, canvas });
  const variant = getVariant(doc, SCREEN, VARIANT)!;
  doc.transact(() => {
    const map = getVariantElements(variant);
    for (const el of elements) map.set(el.id, plainToElement(el));
  });
  return {
    doc,
    elements: () => listElements(getVariantElements(getVariant(doc, SCREEN, VARIANT)!)),
    canvas: () => getVariantCanvas(getVariant(doc, SCREEN, VARIANT)!),
  };
}
