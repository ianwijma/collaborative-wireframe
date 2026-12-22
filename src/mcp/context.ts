import * as Y from "yjs";
import type { DocHost, HostedDoc, OriginKind } from "../server/host.js";
import { PART_TYPE } from "../catalog/catalog.js";
import { ensurePreLlmCheckpoint } from "../history/engine.js";
import { canvasSize } from "../catalog/docking.js";
import {
  PART_VARIANT,
  effectiveMain,
  elementToPlain,
  getVariant,
  getVariantCanvas,
  getVariantElements,
  listElements,
  parsePartContainer,
  partContainerId,
} from "../model/doc.js";
import { listScreens } from "../model/structure.js";
import type { Canvas, Element } from "../model/types.js";
import { generateFor, type GeneratedWf } from "../wf/generate.js";
import { diagnosticsWithElementIds, type DiagnosticWithElement } from "../wf/apply.js";

export interface ToolContext {
  /** replaced when a follower process becomes the host (D19) */
  host: DocHost;
  /** this process took over as host from a host that handed over (also `host.cameFromHandover`) */
  cameFromHandover?: boolean;
  /** id of this `cw mcp` process; it goes to `doc_updates.session_id` */
  session: string;
  /** `clientInfo.name` of the MCP client (known after `initialize`); the origin of its edits is `llm:<slug>` */
  clientName?: string;
  /** doc of the last open_canvas */
  activeDoc?: string;
  /** last cursor `wait_for_comments` returned in this session (per doc); the default `since` of the next call */
  commentCursor?: { doc: string; cursor: number };
  /** stderr logger of `cw mcp`; unset in tests */
  log?: (line: string) => void;
  /** the URLs were logged already (once per process) */
  urlsLogged?: boolean;
}

/** Slug of an MCP client name: lowercase letters and digits, `-` between; `mcp` when empty (M5 Terms). */
export function clientSlug(name: string | undefined): string {
  const s = (name ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return s === "" ? "mcp" : s;
}

/** Author id and Yjs origin of the LLM: `llm:<client slug>`. The MCP session goes to `doc_updates.session_id`. */
export function originOf(ctx: ToolContext): string {
  return `llm:${clientSlug(ctx.clientName)}`;
}

export function requireDoc(ctx: ToolContext): HostedDoc {
  const doc = ctx.activeDoc ? ctx.host.get(ctx.activeDoc) : undefined;
  if (!doc) throw new Error("no canvas is open: call open_canvas first");
  doc.nameLlm(originOf(ctx), ctx.clientName);
  return doc;
}

/**
 * One MCP mutating call = one timeline entry with `summary` (plan M5 Terms). `kind` null: each update's own kind
 * decides (manage_* tools, comments). Before an LLM edit the auto `pre_llm_edit` checkpoint is made here.
 */
export function withCall<T>(ctx: ToolContext, doc: HostedDoc, kind: OriginKind | null, summary: string | null, fn: () => T): T {
  // D24 / OQ-83: an automatic checkpoint before an LLM edit, when anything changed since the newest one (not for suggestions and comments)
  if (kind !== "system") ensurePreLlmCheckpoint(doc, originOf(ctx));
  const id = doc.beginCall(originOf(ctx), kind, summary, ctx.session);
  try {
    return fn();
  } finally {
    doc.endCall(id);
  }
}

export interface Target {
  doc: HostedDoc;
  screenId: string;
  variantId: string;
  variant: Y.Map<unknown>;
  /** set when the target is a part (`screenId` is then `@part:<partId>`, `variantId` `@part`) */
  partId?: string;
}

/**
 * The element id inside `t` for a ref: a bare id, or an exposed id `<screen>/<variant>/<id>` whose
 * screen and variant must be those of `t` (an id never resolves in another screen/variant).
 * An inlined part element (`<partId>:<id>`) is read-only on a screen: it is refused with a pointer to the part.
 * Throws an Error with a message for the LLM.
 */
export function localId(t: Pick<Target, "screenId" | "variantId">, ref: string): string {
  let id = ref;
  if (ref.includes("/")) {
    const parts = ref.split("/");
    const [screen, variant, last] = parts;
    if (parts.length !== 3 || !last) throw new Error(`bad element id "${ref}": expected "<screen>/<variant>/<id>"`);
    if (screen !== t.screenId || variant !== t.variantId) {
      throw new Error(`element id "${ref}" belongs to ${screen}/${variant}, not ${t.screenId}/${t.variantId}`);
    }
    id = last;
  }
  const colon = id.indexOf(":");
  if (colon > 0) {
    const partId = id.slice(0, colon);
    throw new Error(`element "${ref}" belongs to part ${partId}; it is read-only here. Edit it with part: ${partId}`);
  }
  return id;
}

/** Thrown when an LLM write touches elements a human changed after its `base` (D11). */
export class HumanEditedError extends Error {
  readonly ids: string[];
  constructor(readonly edits: HumanEdit[]) {
    const ids = edits.map((e) => e.id);
    super(
      `${ids.length === 1 ? "element was" : "elements were"} changed by a human after your last read: ${ids.join(", ")}. Nothing was applied. Call read_canvas again and work from the current version.`,
    );
    this.ids = ids;
  }
}

/** A rejected element: a human changed or deleted it after `base` (§6a rule 2). */
export interface HumanEdit {
  /** exposed id */
  id: string;
  /** the element as it is now; null when a human deleted it */
  current: Element | null;
  /** user id of the human who made the last change */
  editedBy: string;
  seq: number;
  kind: "add" | "update" | "delete";
}

/** The elements among `ids` (bare ids) that a human changed or deleted after `base`. */
export function humanEditsSince(t: Target, ids: Iterable<string>, base: number): HumanEdit[] {
  const out: HumanEdit[] = [];
  const map = getVariantElements(t.variant);
  for (const id of ids) {
    const edit = t.doc.lastHumanEdit(t.screenId, t.variantId, id);
    if (!edit || edit.seq <= base) continue;
    const m = map.get(id);
    out.push({ id: exposeId(t, id), current: m ? elementToPlain(m) : null, editedBy: edit.author, seq: edit.seq, kind: edit.kind });
  }
  return out;
}

/** R1: a `base` above the doc's seq comes from another doc or the future; the edit is refused. */
export function checkBase(doc: HostedDoc, base: number): void {
  if (base > doc.seq) {
    throw new Error(
      `base ${base} is from another doc or the future (this doc is at ${doc.seq}); call read_canvas again and use its base`,
    );
  }
}

/** Marks the LLM as active on the doc (awareness `activeAt`), and optionally where it looked or worked. */
export function touchLlm(
  t: Pick<Target, "doc"> & Partial<Pick<Target, "screenId" | "variantId">>,
  selection?: string[],
  working?: boolean,
  note?: string | null,
): void {
  t.doc.touchLlm({
    ...(note !== undefined ? { note } : {}),
    ...(t.screenId !== undefined ? { screen: t.screenId } : {}),
    ...(t.variantId !== undefined ? { variant: t.variantId } : {}),
    ...(selection !== undefined ? { selection } : {}),
    ...(working !== undefined ? { working } : {}),
  });
}

export function exposeId(t: Pick<Target, "screenId" | "variantId">, id: string): string {
  return `${t.screenId}/${t.variantId}/${id}`;
}

/** Screen id of a screen id or name; without a ref: the first screen by `order`. Throws an Error with a message for the LLM. */
export function resolveScreenId(doc: HostedDoc, ref?: string): string {
  const screens = doc.ydoc.getMap<Y.Map<unknown>>("screens");
  let screenId: string | undefined;
  if (ref === undefined || ref === "") {
    // the board's order (code units, ties by id), not localeCompare
    screenId = listScreens(doc.ydoc)[0]?.id;
  } else if (screens.has(ref)) {
    screenId = ref;
  } else {
    const want = ref.toLowerCase();
    screenId = [...screens.entries()].find(([, s]) => String(s.get("name")).toLowerCase() === want)?.[0];
  }
  if (!screenId) {
    const known = [...screens.entries()].map(([id, s]) => `${id} (${String(s.get("name"))})`).join(", ");
    throw new Error(`unknown screen "${ref ?? ""}"; known: ${known || "none"}`);
  }
  return screenId;
}

/** Part id of a part id or name (case-insensitive). Throws an Error with a message for the LLM. */
export function resolvePartId(doc: HostedDoc, ref: string): string {
  const parts = doc.ydoc.getMap<Y.Map<unknown>>("parts");
  const bare = parsePartContainer(ref) ?? ref;
  if (parts.has(bare)) return bare;
  const want = bare.toLowerCase();
  const byName = [...parts.entries()].filter(([, p]) => String(p.get("name")).toLowerCase() === want);
  if (byName.length === 1) return byName[0]![0];
  const known = [...parts.entries()].map(([id, p]) => `${id} (${String(p.get("name"))})`).join(", ");
  if (byName.length > 1) throw new Error(`part name "${ref}" is not unique; use the id: ${byName.map(([id]) => id).join(", ")}`);
  throw new Error(`unknown part "${ref}"; known: ${known || "none"}`);
}

/**
 * Screen and variant of a tool call. `screen` is a screen id, a screen name, or an exposed id prefix
 * (`<screen>` or `<screen>/<variant>`). Without `screen`: the first screen by `order`. Without
 * `variant`: the screen's main variant. `part` (id or name) addresses a part and excludes `screen`/`variant`;
 * `screen: "@part:<id>"` does too. Throws an Error with a message for the LLM.
 */
export function resolveTarget(doc: HostedDoc, screen?: string, variant?: string, part?: string): Target {
  let screenRef = screen;
  let variantRef = variant;
  if (screenRef !== undefined && screenRef.includes("/")) {
    const [s, v] = screenRef.split("/");
    screenRef = s;
    variantRef ??= v || undefined;
  }
  if (part !== undefined && part !== "") {
    if (screen !== undefined || variant !== undefined) throw new Error("`part` cannot be combined with `screen` or `variant`");
    screenRef = partContainerId(resolvePartId(doc, part));
    variantRef = undefined;
  }
  if (screenRef !== undefined && parsePartContainer(screenRef) !== undefined) {
    if (variantRef !== undefined && variantRef !== "" && variantRef !== PART_VARIANT) {
      throw new Error(`a part has no variants (got variant "${variantRef}")`);
    }
    const partId = resolvePartId(doc, screenRef);
    const partMap = getVariant(doc.ydoc, partContainerId(partId), PART_VARIANT)!;
    return { doc, screenId: partContainerId(partId), variantId: PART_VARIANT, variant: partMap, partId };
  }
  const screens = doc.ydoc.getMap<Y.Map<unknown>>("screens");
  const screenId = resolveScreenId(doc, screenRef);
  const screenMap = screens.get(screenId)!;
  const variants = screenMap.get("variants") as Y.Map<Y.Map<unknown>>;
  let variantId: string | undefined;
  if (variantRef === undefined || variantRef === "") variantId = effectiveMain(screenMap);
  else if (variants.has(variantRef)) variantId = variantRef;
  else {
    const want = variantRef.toLowerCase();
    variantId = [...variants.entries()].find(([, v]) => String(v.get("name")).toLowerCase() === want)?.[0];
  }
  const variantMap = variantId ? variants.get(variantId) : undefined;
  if (!variantId || !variantMap) {
    const known = [...variants.keys()].join(", ");
    throw new Error(`unknown variant "${variantRef ?? ""}" on screen ${screenId}; known: ${known}`);
  }
  return { doc, screenId, variantId, variant: variantMap };
}

export { rectOf, type Rect } from "../model/rect.js";

/** An element of a part as written into a screen: moved by the instance, on the instance's layer (read-only). */
export interface InlinedElement {
  /** `<partId>:<id>` */
  id: string;
  partId: string;
  instanceId: string;
  /** the element as the generator writes it (translated, instance layer) */
  element: Element;
}

export interface Snapshot {
  canvas: Canvas;
  /** the container's own elements, part instances included */
  elements: Element[];
  /** `.wf` with part instances flattened */
  generated: GeneratedWf;
  /** part instances among `elements` */
  instances: Element[];
  /** elements inlined from parts, in paint order */
  inlined: InlinedElement[];
  /** instances whose part is gone (they write nothing) */
  missingParts: Element[];
}

export function snapshot(t: Target): Snapshot {
  const canvas = getVariantCanvas(t.variant);
  const parts = t.doc.ydoc.getMap<Y.Map<unknown>>("parts");
  // an instance has the size of its part as it is now; the stored w/h is only the fallback when the part is gone
  const elements = listElements(getVariantElements(t.variant)).map((e) => {
    const part = e.type === PART_TYPE ? parts.get(String(e.props.partId)) : undefined;
    return part ? { ...e, ...canvasSize(getVariantCanvas(part)) } : e;
  });
  const instances = elements.filter((e) => e.type === PART_TYPE);
  const inlined: InlinedElement[] = [];
  const missingParts: Element[] = [];
  for (const inst of instances) {
    const partId = typeof inst.props.partId === "string" ? inst.props.partId : "";
    const part = parts.get(partId);
    if (!part) {
      missingParts.push(inst);
      continue;
    }
    for (const pe of listElements(getVariantElements(part))) {
      if (pe.type === PART_TYPE) continue;
      inlined.push({ id: `${partId}:${pe.id}`, partId, instanceId: inst.id, element: { ...pe, x: pe.x + inst.x, y: pe.y + inst.y, layer: inst.layer } });
    }
  }
  return { canvas, elements, generated: generateFor(t.doc.ydoc, t.screenId, t.variantId), instances, inlined, missingParts };
}

/**
 * D11 for structure (OQ-62): the human edits after `base` to the elements under `prefix` (`<screen>/` or
 * `<screen>/<variant>/`); a part also counts its instances. Throws a HumanEditedError when there are any.
 */
export function rejectIfHumanEdited(doc: HostedDoc, base: number, scopes: { prefixes: string[]; partIds?: string[] }): void {
  const edits = humanEditsIn(doc, base, scopes);
  if (edits.length > 0) throw new HumanEditedError(edits);
}

/** The human changes after `base` under the key prefixes, and to the instances of the parts (see rejectIfHumanEdited). */
export function humanEditsIn(doc: HostedDoc, base: number, scopes: { prefixes: string[]; partIds?: string[] }): HumanEdit[] {
  const hits = [
    ...scopes.prefixes.flatMap((p) => doc.humanEditsUnder(p, base)),
    ...(scopes.partIds ?? []).flatMap((id) => doc.humanEditsOnInstances(id, base)),
  ];
  const seen = new Set<string>();
  const edits: HumanEdit[] = [];
  for (const { key, edit } of hits) {
    if (seen.has(key)) continue;
    seen.add(key);
    const [s, v, id] = key.split("/") as [string, string, string];
    const m = getVariant(doc.ydoc, s, v) && getVariantElements(getVariant(doc.ydoc, s, v)!).get(id);
    edits.push({ id: key, current: m ? elementToPlain(m) : null, editedBy: edit.author, seq: edit.seq, kind: edit.kind });
  }
  return edits;
}

/** D55: IW diagnostics of the generated text, with the exposed id of the element on each line. */
export function exposedDiagnostics(t: Target, snap: Snapshot): DiagnosticWithElement[] {
  return diagnosticsWithElementIds(snap.generated.text, snap.generated.lines).map((d) => ({
    ...d,
    elementId: d.elementId === null ? null : exposeId(t, d.elementId),
    ...(d.instanceId !== undefined ? { instanceId: exposeId(t, d.instanceId) } : {}),
  }));
}
