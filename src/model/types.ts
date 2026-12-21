/** Plain (non-Yjs) mirror of the document model, spec section 3. */

export interface ElementProps {
  label?: string;
  flags: string[];
  size?: number;
  [key: string]: unknown;
}

export interface Element {
  id: string;
  /** canonical IW command name, never an alias */
  type: string;
  x: number;
  y: number;
  /** box types only */
  w?: number;
  h?: number;
  layer: number;
  /** fractional index; paint order = (layer, order, id) */
  order: string;
  props: ElementProps;
  createdBy: string;
  createdAt: number;
}

/** Either a preset name (e.g. "phone") or explicit w and h. */
export interface Canvas {
  preset?: string;
  w?: number;
  h?: number;
  style?: string;
}

export interface Variant {
  id: string;
  name: string;
  /** parent variant id, "" for none */
  parent: string;
  createdAt: number;
  canvas: Canvas;
  elements: Element[];
}

export interface Screen {
  id: string;
  name: string;
  order: string;
  /** id of the main variant */
  main: string;
  variants: Variant[];
}
