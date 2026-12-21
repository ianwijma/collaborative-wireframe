import { listElementTypes, type ElementTypeInfo } from "../../catalog/catalog.js";

export const listElementTypesDescription =
  "List the supported element types: canonical name, aliases, kind (box, point, full), default size, flags, example .wf line.";

export const listElementTypesShape = {};

export function listTypes(): ElementTypeInfo[] {
  return listElementTypes();
}
