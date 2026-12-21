import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createContext, createMcpServer } from "../src/mcp/server.js";
import type { ToolContext } from "../src/mcp/context.js";
import { listComments } from "../src/mcp/tools/comments.js";
import { editElements, type EditOp } from "../src/mcp/tools/edit-elements.js";
import { getContext } from "../src/mcp/tools/get-context.js";
import { manageParts } from "../src/mcp/tools/manage-parts.js";
import { manageScreens } from "../src/mcp/tools/manage-screens.js";
import { manageVariants } from "../src/mcp/tools/manage-variants.js";
import { openCanvas } from "../src/mcp/tools/open-canvas.js";
import { readAllVariants, readCanvas } from "../src/mcp/tools/read-canvas.js";
import { suggest } from "../src/mcp/tools/suggest.js";
import { writeWf } from "../src/mcp/tools/write-wf.js";
import { createComment, readSuggestions, type AuthorRef } from "../src/model/comments.js";
import { getVariant, getVariantElements, listElements, partContainerId, type YElement } from "../src/model/doc.js";
import { createVariant, deleteVariant, listParts, listScreens, promoteVariant } from "../src/model/structure.js";
import * as Y from "yjs";

const cleanup: Array<() => Promise<void>> = [];
const ana: AuthorRef = { id: "u-ana", name: "Ana", kind: "human" };

beforeAll(() => {
  process.env.CW_NO_OPEN = "1";
});

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

async function open(): Promise<{ ctx: ToolContext; screen: string }> {
  const ctx = createContext({ port: 0 });
  cleanup.push(() => ctx.host.close());
  await openCanvas(ctx, {});
  return { ctx, screen: readCanvas(ctx, {}).screen };
}

const hosted = (ctx: ToolContext) => ctx.host.get("default")!;

/** A human (non-LLM origin) transaction on one element of any container. */
function humanEdit(ctx: ToolContext, screenId: string, variantId: string, id: string, fn: (m: YElement) => void): void {
  const doc = hosted(ctx).ydoc;
  const map = getVariantElements(getVariant(doc, screenId, variantId)!);
  doc.transact(() => fn(map.get(id.split("/").pop()!.split(":").pop()!)!), "human:test");
}

const add = (type: string, x: number, y: number, w?: number, h?: number, label?: string): EditOp => ({
  op: "add",
  type,
  x,
  y,
  ...(w !== undefined ? { w } : {}),
  ...(h !== undefined ? { h } : {}),
  ...(label !== undefined ? { props: { label } } : {}),
});

const bare = (id: string) => id.split("/").pop()!;

/** a screen with one button; returns its bare id and the base after the edit */
function withButton(ctx: ToolContext, screen: string, variant?: string): { id: string; base: number } {
  const r = editElements(ctx, { screen, ...(variant ? { variant } : {}), base: hosted(ctx).seq, summary: "btn", ops: [add("btn", 20, 20, 120, 44, "Go")] });
  return { id: bare(r.newIds[0]!), base: r.base };
}

/** a part "Header" (390x96) with a button and a text; returns its id */
function makeHeader(ctx: ToolContext): string {
  const { part } = manageParts(ctx, { action: "create", name: "Header", summary: "header" });
  editElements(ctx, {
    part,
    base: hosted(ctx).seq,
    summary: "fill",
    ops: [add("btn", 10, 10, 100, 40, "Go"), add("t", 120, 20, undefined, undefined, "Title")],
  });
  return part;
}

describe("manage_screens", () => {
  it("add: a clean phone by default, a preset or WxH on request, a name, errors", async () => {
    const { ctx, screen } = await open();
    const a = manageScreens(ctx, { action: "add", summary: "new" });
    expect(a.screens.map((s) => s.name)).toEqual(["Screen 1", "Screen 2"]);
    expect(readCanvas(ctx, { screen: a.screen })).toMatchObject({ size: { w: 390, h: 844 }, text: "phone\nstyle clean\n" });
    const b = manageScreens(ctx, { action: "add", name: "Dash", preset: "desktop", summary: "new" });
    expect(readCanvas(ctx, { screen: "Dash" })).toMatchObject({ screen: b.screen, size: { w: 1440, h: 900 } });
    const c = manageScreens(ctx, { action: "add", name: "Odd", preset: "500x300", summary: "new" });
    expect(readCanvas(ctx, { screen: c.screen }).size).toEqual({ w: 500, h: 300 });
    expect(() => manageScreens(ctx, { action: "add", preset: "huge", summary: "x" })).toThrow(/unknown preset "huge"/);
    expect(c.base).toBe(hosted(ctx).seq);
    expect(c.screens[0]!.id).toBe(screen);
  });

  it("is one transaction with origin llm:<session> and +1 seq", async () => {
    const { ctx } = await open();
    const doc = hosted(ctx);
    const origins: unknown[] = [];
    doc.ydoc.on("afterTransaction", (tr) => origins.push(tr.origin));
    const before = doc.seq;
    manageScreens(ctx, { action: "add", name: "Two", summary: "x" });
    manageScreens(ctx, { action: "duplicate", screen: "Two", summary: "x" });
    expect(doc.seq).toBe(before + 2);
    expect(origins).toEqual([`llm:${ctx.session}`, `llm:${ctx.session}`]);
  });

  it("rename, reorder (before / last), duplicate", async () => {
    const { ctx, screen } = await open();
    const b = manageScreens(ctx, { action: "add", name: "B", summary: "x" }).screen;
    const c = manageScreens(ctx, { action: "add", name: "C", summary: "x" }).screen;
    manageScreens(ctx, { action: "rename", screen: "B", name: "Bee", summary: "x" });
    expect(listScreens(hosted(ctx).ydoc).map((s) => s.name)).toEqual(["Screen 1", "Bee", "C"]);
    manageScreens(ctx, { action: "reorder", screen: "C", before: screen, summary: "x" });
    expect(listScreens(hosted(ctx).ydoc).map((s) => s.id)).toEqual([c, screen, b]);
    manageScreens(ctx, { action: "reorder", screen: c, summary: "x" });
    expect(listScreens(hosted(ctx).ydoc).map((s) => s.id)).toEqual([screen, b, c]);

    const { id } = withButton(ctx, screen);
    const dup = manageScreens(ctx, { action: "duplicate", screen, summary: "x" });
    expect(dup.screens.map((s) => s.name)).toEqual(["Screen 1", "Screen 1 copy", "Bee", "C"]);
    const copy = readCanvas(ctx, { screen: dup.screen });
    expect(copy.elements.map((e) => bare(e.id))).toEqual([id]);
    expect(() => manageScreens(ctx, { action: "rename", screen, summary: "x" })).toThrow(/rename needs `name`/);
    expect(() => manageScreens(ctx, { action: "reorder", screen, before: "nope", summary: "x" })).toThrow(/unknown screen "nope"/);
  });

  it("delete needs base, never removes the last screen, and is rejected after a human edit in it", async () => {
    const { ctx, screen } = await open();
    const { id, base } = withButton(ctx, screen);
    expect(() => manageScreens(ctx, { action: "delete", screen, summary: "x" })).toThrow(/delete needs `base`/);
    expect(() => manageScreens(ctx, { action: "delete", screen, base, summary: "x" })).toThrow(/last screen/);
    const two = manageScreens(ctx, { action: "add", name: "Two", summary: "x" });
    expect(() => manageScreens(ctx, { action: "delete", screen, base: 9999, summary: "x" })).toThrow(/future/);

    humanEdit(ctx, screen, "main", id, (m) => m.set("x", 40));
    expect(() => manageScreens(ctx, { action: "delete", screen, base, summary: "x" })).toThrow(
      new RegExp(`changed by a human after your last read: ${screen}/main/${id}`),
    );
    expect(listScreens(hosted(ctx).ydoc)).toHaveLength(2);
    // a fresh base works; the other screen stays
    manageScreens(ctx, { action: "delete", screen, base: hosted(ctx).seq, summary: "x" });
    expect(listScreens(hosted(ctx).ydoc).map((s) => s.id)).toEqual([two.screen]);
  });

  it("a human edit on another screen does not block the delete", async () => {
    const { ctx, screen } = await open();
    const other = manageScreens(ctx, { action: "add", name: "Two", summary: "x" }).screen;
    const { id } = withButton(ctx, other);
    const base = hosted(ctx).seq;
    humanEdit(ctx, other, "main", id, (m) => m.set("x", 40));
    manageScreens(ctx, { action: "delete", screen, base, summary: "x" });
    expect(listScreens(hosted(ctx).ydoc).map((s) => s.id)).toEqual([other]);
  });
});

describe("manage_variants", () => {
  it("create copies the main variant (ids kept), names B, C, ..., from and name work", async () => {
    const { ctx, screen } = await open();
    const { id } = withButton(ctx, screen);
    const b = manageVariants(ctx, { action: "create", screen, summary: "x" });
    const c = manageVariants(ctx, { action: "create", screen, name: "Dark", from: "B", summary: "x" });
    expect(b.variants.map((v) => v.name)).toEqual(["main", "B"]);
    expect(c.variants.map((v) => v.name)).toEqual(["main", "B", "Dark"]);
    expect(b.variants.filter((v) => v.main).map((v) => v.name)).toEqual(["main"]);
    const info = listScreens(hosted(ctx).ydoc)[0]!.variants;
    expect(info.find((v) => v.id === c.variant)!.parent).toBe(b.variant);
    expect(readCanvas(ctx, { screen, variant: "B" }).elements.map((e) => e.id)).toEqual([`${screen}/${b.variant}/${id}`]);
    // independent copies
    editElements(ctx, { screen, variant: "B", base: hosted(ctx).seq, summary: "x", ops: [{ op: "update", id, set: { x: 99 } }] });
    expect(readCanvas(ctx, { screen }).elements[0]!.rect.x).toBe(20);
    expect(readCanvas(ctx, { screen, variant: "B" }).elements[0]!.rect.x).toBe(99);
    expect(() => manageVariants(ctx, { action: "create", screen, from: "zzz", summary: "x" })).toThrow(/unknown variant "zzz"/);
  });

  it("rename, promote (read_canvas default follows), recommend is exclusive and can be cleared", async () => {
    const { ctx, screen } = await open();
    const b = manageVariants(ctx, { action: "create", screen, summary: "x" }).variant!;
    const c = manageVariants(ctx, { action: "create", screen, summary: "x" }).variant!;
    manageVariants(ctx, { action: "rename", screen, variant: "C", name: "Calm", summary: "x" });
    expect(readCanvas(ctx, { screen, variant: "Calm" }).variant).toBe(c);
    expect(readCanvas(ctx, { screen }).variant).toBe("main");
    manageVariants(ctx, { action: "promote", screen, variant: b, summary: "x" });
    expect(readCanvas(ctx, { screen }).variant).toBe(b);

    const r1 = manageVariants(ctx, { action: "recommend", screen, variant: c, summary: "x" });
    expect(r1.variants.filter((v) => v.recommended).map((v) => v.id)).toEqual([c]);
    const r2 = manageVariants(ctx, { action: "recommend", screen, variant: "main", summary: "x" });
    expect(r2.variants.filter((v) => v.recommended).map((v) => v.id)).toEqual(["main"]);
    const r3 = manageVariants(ctx, { action: "recommend", screen, summary: "x" });
    expect(r3.variants.some((v) => v.recommended)).toBe(false);
    expect(() => manageVariants(ctx, { action: "promote", screen, summary: "x" })).toThrow(/promote needs `variant`/);
  });

  it("delete: not the main or the last variant, needs base, stale after a human edit", async () => {
    const { ctx, screen } = await open();
    const { id } = withButton(ctx, screen);
    expect(() => manageVariants(ctx, { action: "delete", screen, variant: "main", base: hosted(ctx).seq, summary: "x" })).toThrow(/last variant/);
    const b = manageVariants(ctx, { action: "create", screen, summary: "x" }).variant!;
    const base = hosted(ctx).seq;
    expect(() => manageVariants(ctx, { action: "delete", screen, variant: "main", base, summary: "x" })).toThrow(/main variant/);
    expect(() => manageVariants(ctx, { action: "delete", screen, variant: b, summary: "x" })).toThrow(/delete needs `base`/);

    humanEdit(ctx, screen, b, id, (m) => m.set("y", 77));
    expect(() => manageVariants(ctx, { action: "delete", screen, variant: b, base, summary: "x" })).toThrow(
      new RegExp(`changed by a human after your last read: ${screen}/${b}/${id}`),
    );
    expect(listScreens(hosted(ctx).ydoc)[0]!.variants).toHaveLength(2);
    const done = manageVariants(ctx, { action: "delete", screen, variant: b, base: hosted(ctx).seq, summary: "x" });
    expect(done.variants.map((v) => v.id)).toEqual(["main"]);
  });

  it("a human edit in another variant does not block the delete", async () => {
    const { ctx, screen } = await open();
    const { id } = withButton(ctx, screen);
    const b = manageVariants(ctx, { action: "create", screen, summary: "x" }).variant!;
    const base = hosted(ctx).seq;
    humanEdit(ctx, screen, "main", id, (m) => m.set("y", 77));
    manageVariants(ctx, { action: "delete", screen, variant: b, base, summary: "x" });
    expect(listScreens(hosted(ctx).ydoc)[0]!.variants.map((v) => v.id)).toEqual(["main"]);
  });

  it("to_screen: a new screen after this one holds the variant, the source loses it; stale base rejects", async () => {
    const { ctx, screen } = await open();
    const { id } = withButton(ctx, screen);
    const b = manageVariants(ctx, { action: "create", screen, summary: "x" }).variant!;
    const base = hosted(ctx).seq;
    expect(() => manageVariants(ctx, { action: "to_screen", screen, variant: b, summary: "x" })).toThrow(/to_screen needs `base`/);
    humanEdit(ctx, screen, b, id, (m) => m.set("y", 77));
    expect(() => manageVariants(ctx, { action: "to_screen", screen, variant: b, base, summary: "x" })).toThrow(/changed by a human/);

    const r = manageVariants(ctx, { action: "to_screen", screen, variant: b, base: hosted(ctx).seq, summary: "x" });
    expect(r.variants.map((v) => v.id)).toEqual(["main"]);
    const screens = listScreens(hosted(ctx).ydoc);
    expect(screens.map((s) => s.id)).toEqual([screen, r.new_screen]);
    expect(screens[1]!.name).toBe("Screen 1 - B");
    expect(readCanvas(ctx, { screen: r.new_screen! }).elements.map((e) => bare(e.id))).toEqual([id]);
    expect(readCanvas(ctx, { screen: r.new_screen! }).elements[0]!.rect.y).toBe(77);
  });

  it('read_canvas variant "*" returns every variant, main first', async () => {
    const { ctx, screen } = await open();
    withButton(ctx, screen);
    const b = manageVariants(ctx, { action: "create", screen, summary: "x" }).variant!;
    manageVariants(ctx, { action: "promote", screen, variant: b, summary: "x" });
    const all = readAllVariants(ctx, { format: "elements", screen });
    expect(all.screen).toBe(screen);
    expect(all.variants.map((v) => v.variant)).toEqual([b, "main"]);
    expect(all.variants.every((v) => v.elements.length === 1 && !("text" in v))).toBe(true);
  });
});

describe("manage_parts", () => {
  it("create (default and given size), rename, place with x/y, errors", async () => {
    const { ctx, screen } = await open();
    const a = manageParts(ctx, { action: "create", name: "Header", summary: "x" });
    expect(a.parts).toEqual([{ id: a.part, name: "Header", size: { w: 390, h: 96 }, usedBy: 0 }]);
    const b = manageParts(ctx, { action: "create", name: "Side", w: 200, h: 300, summary: "x" });
    expect(b.parts.find((p) => p.id === b.part)!.size).toEqual({ w: 200, h: 300 });
    manageParts(ctx, { action: "rename", part: "side", name: "Sidebar", summary: "x" });
    expect(listParts(hosted(ctx).ydoc).map((p) => p.name)).toEqual(["Header", "Sidebar"]);

    const placed = manageParts(ctx, { action: "place", part: "Header", screen, x: 0, y: 30, summary: "x" });
    expect(placed.instance).toMatch(new RegExp(`^${screen}/main/[a-z0-9]{6}$`));
    const r = readCanvas(ctx, { screen });
    expect(r.instances).toEqual([{ id: placed.instance, partId: a.part, rect: { x: 0, y: 30, w: 390, h: 96 } }]);
    expect(placed.parts.find((p) => p.id === a.part)!.usedBy).toBe(1);

    expect(() => manageParts(ctx, { action: "place", part: "nope", summary: "x" })).toThrow(/unknown part "nope"/);
    expect(() => manageParts(ctx, { action: "create", summary: "x" })).toThrow(/create needs `name`/);
    expect(() => manageParts(ctx, { action: "place", part: a.part, screen: `@part:${b.part}`, summary: "x" })).toThrow(/cannot contain a part instance/);
  });

  it("delete: removes every instance, needs base, stale after a human edit of the part or of an instance", async () => {
    const { ctx, screen } = await open();
    const part = makeHeader(ctx);
    const two = manageScreens(ctx, { action: "add", name: "Two", summary: "x" }).screen;
    const i1 = manageParts(ctx, { action: "place", part, screen, summary: "x" }).instance!;
    manageParts(ctx, { action: "place", part, screen: two, summary: "x" });
    const base = hosted(ctx).seq;
    expect(() => manageParts(ctx, { action: "delete", part, summary: "x" })).toThrow(/delete needs `base`/);

    // a human moves an instance
    humanEdit(ctx, screen, "main", i1, (m) => m.set("x", 5));
    expect(() => manageParts(ctx, { action: "delete", part, base, summary: "x" })).toThrow(new RegExp(`changed by a human after your last read: ${screen}/main/${bare(i1)}`));
    expect(listParts(hosted(ctx).ydoc)).toHaveLength(1);

    // a human edits an element inside the part
    const base2 = hosted(ctx).seq;
    const inner = listElements(getVariantElements(getVariant(hosted(ctx).ydoc, partContainerId(part), "@part")!))[0]!;
    humanEdit(ctx, partContainerId(part), "@part", inner.id, (m) => m.set("x", 11));
    expect(() => manageParts(ctx, { action: "delete", part, base: base2, summary: "x" })).toThrow(new RegExp(`@part:${part}/@part/${inner.id}`));

    const done = manageParts(ctx, { action: "delete", part, base: hosted(ctx).seq, summary: "x" });
    expect(done.removed_instances).toBe(2);
    expect(done.parts).toEqual([]);
    expect(readCanvas(ctx, { screen }).instances).toBeUndefined();
    expect(readCanvas(ctx, { screen: two }).instances).toBeUndefined();
  });

  it("a human deleting an instance counts as a change of the part", async () => {
    const { ctx, screen } = await open();
    const part = makeHeader(ctx);
    const inst = manageParts(ctx, { action: "place", part, screen, summary: "x" }).instance!;
    const base = hosted(ctx).seq;
    const doc = hosted(ctx).ydoc;
    doc.transact(() => getVariantElements(getVariant(doc, screen, "main")!).delete(bare(inst)), "human:test");
    expect(() => manageParts(ctx, { action: "delete", part, base, summary: "x" })).toThrow(/changed by a human/);
  });
});

describe("parts in read_canvas / edit_elements", () => {
  it("a part is read and edited by id, name or screen \"@part:<id>\"; `part` excludes screen/variant", async () => {
    const { ctx, screen } = await open();
    const part = makeHeader(ctx);
    const byName = readCanvas(ctx, { part: "header" });
    expect(byName).toMatchObject({ screen: `@part:${part}`, variant: "@part", part, size: { w: 390, h: 96 } });
    expect(byName.text).toBe("390x96\nstyle clean\nbtn 10 10 110 50 Go\nt 120 20 Title\n");
    expect(byName.elements.map((e) => e.id)).toEqual(byName.elements.map((e) => `@part:${part}/@part/${bare(e.id)}`));
    expect(readCanvas(ctx, { part }).elements).toEqual(byName.elements);
    expect(readCanvas(ctx, { screen: `@part:${part}` }).elements).toEqual(byName.elements);
    expect(readCanvas(ctx, { screen: `@part:${part}/@part` }).elements).toEqual(byName.elements);
    expect(() => readCanvas(ctx, { part, screen })).toThrow(/cannot be combined/);
    expect(() => readCanvas(ctx, { part, variant: "x" })).toThrow(/cannot be combined/);
    expect(() => readCanvas(ctx, { part: "nope" })).toThrow(/unknown part/);
    expect(() => editElements(ctx, { base: 0, summary: "x", ops: [add("btn", 1, 1)] })).toThrow(/pass `screen` \(or `part`\)/);

    const btn = byName.elements[0]!.id;
    const r = editElements(ctx, { part: "Header", base: hosted(ctx).seq, summary: "x", ops: [{ op: "update", id: btn, set: { x: 30 } }, { op: "delete", id: `${screen}/main/zzzzzz` }] });
    expect(r.applied).toHaveLength(1);
    expect(r.rejected[0]!.reason).toMatch(/belongs to/);
    expect(readCanvas(ctx, { part }).elements[0]!.rect.x).toBe(30);
  });

  it("flattens the part into the screen: read-only inlined elements, instances, offsets, layer", async () => {
    const { ctx, screen } = await open();
    const part = makeHeader(ctx);
    const own = editElements(ctx, { screen, base: hosted(ctx).seq, summary: "x", ops: [add("btn", 20, 300, 100, 40, "Own")] });
    const inst = manageParts(ctx, { action: "place", part, screen, x: 0, y: 100, summary: "x" }).instance!;
    editElements(ctx, { screen, base: hosted(ctx).seq, summary: "x", ops: [{ op: "update", id: inst, set: { layer: 2 } }] });
    const r = readCanvas(ctx, { screen });
    expect(r.text).toBe("phone\nstyle clean\nbtn 20 300 120 340 Own\nbtn 10 110 110 150 Go .z2\nt 120 120 Title .z2\n");
    const inlined = r.elements.filter((e) => e.readOnly);
    expect(inlined).toHaveLength(2);
    expect(inlined.map((e) => e.id)).toEqual(inlined.map((e) => expect.stringMatching(new RegExp(`^${screen}/main/${part}:[a-z0-9]{6}$`)) as unknown as string));
    expect(inlined[0]).toMatchObject({ type: "btn", rect: { x: 10, y: 110, w: 100, h: 40 }, line: 4, props: { label: "Go" } });
    expect(r.elements.map((e) => e.line)).toEqual([3, 4, 5]);
    expect(r.elements.find((e) => e.id === own.newIds[0])).toBeDefined();
    expect(r.instances).toEqual([{ id: inst, partId: part, rect: { x: 0, y: 100, w: 390, h: 96 } }]);
    // an instance is not listed among the elements, and the screen's own element is not read-only
    expect(r.elements.find((e) => e.id === inst)).toBeUndefined();
    expect(r.elements.find((e) => e.id === own.newIds[0])!.readOnly).toBeUndefined();
    // the part changes: the screen follows
    editElements(ctx, { part, base: hosted(ctx).seq, summary: "x", ops: [{ op: "update", id: readCanvas(ctx, { part }).elements[0]!.id, set: { x: 50 } }] });
    expect(readCanvas(ctx, { screen }).text).toContain("btn 50 110 150 150 Go .z2");
    // diagnostics of inlined lines carry the inlined id
    expect(r.diagnostics).toEqual([]);
  });

  it("inlined ids are read-only: refused per op with a pointer to the part", async () => {
    const { ctx, screen } = await open();
    const part = makeHeader(ctx);
    manageParts(ctx, { action: "place", part, screen, summary: "x" });
    const inlined = readCanvas(ctx, { screen }).elements.find((e) => e.readOnly)!;
    const own = editElements(ctx, { screen, base: hosted(ctx).seq, summary: "x", ops: [add("btn", 20, 300, 100, 40, "Own")] });
    const r = editElements(ctx, {
      screen,
      base: hosted(ctx).seq,
      summary: "x",
      ops: [
        { op: "update", id: inlined.id, set: { x: 1 } },
        { op: "delete", id: bare(inlined.id) },
        { op: "reorder", id: own.newIds[0]!, above_id: inlined.id },
        { op: "update", id: own.newIds[0]!, set: { x: 30 } },
      ],
    });
    expect(r.rejected.map((x) => x.index)).toEqual([0, 1, 2]);
    for (const x of r.rejected) expect(x.reason).toMatch(new RegExp(`belongs to part ${part}.*Edit it with part: ${part}`));
    expect(r.applied.map((x) => x.index)).toEqual([3]);
    expect(readCanvas(ctx, { screen }).elements.filter((e) => e.readOnly)).toHaveLength(2);
  });

  it("edit_elements add type part places an instance with the part's size; unknown part and part-in-part are rejected", async () => {
    const { ctx, screen } = await open();
    const part = makeHeader(ctx);
    const r = editElements(ctx, {
      screen,
      base: hosted(ctx).seq,
      summary: "x",
      ops: [
        { op: "add", type: "part", x: 5, y: 7, props: { partId: part } },
        { op: "add", type: "part", x: 0, y: 0, props: { partId: "nope" } },
        { op: "add", type: "part", x: 0, y: 0 },
      ],
    });
    expect(r.applied.map((a) => a.op)).toEqual(["add"]);
    expect(r.rejected.map((x) => x.reason)).toEqual([expect.stringMatching(/unknown part "nope"/), expect.stringMatching(/needs props.partId/)]);
    expect(readCanvas(ctx, { screen }).instances).toEqual([{ id: r.newIds[0], partId: part, rect: { x: 5, y: 7, w: 390, h: 96 } }]);
    // move it
    editElements(ctx, { screen, base: r.base, summary: "x", ops: [{ op: "update", id: r.newIds[0]!, set: { x: 0, y: 40 } }] });
    expect(readCanvas(ctx, { screen }).text).toContain("btn 10 50 110 90 Go");
    // no nesting
    const inPart = editElements(ctx, { part, base: hosted(ctx).seq, summary: "x", ops: [{ op: "add", type: "part", x: 0, y: 0, props: { partId: part } }] });
    expect(inPart.rejected[0]!.reason).toMatch(/cannot contain a part instance/);
  });

  it("an instance whose part is gone writes nothing and read_canvas warns", async () => {
    const { ctx, screen } = await open();
    const part = makeHeader(ctx);
    const inst = manageParts(ctx, { action: "place", part, screen, summary: "x" }).instance!;
    // a concurrent delete: the part goes, the instance stays
    const doc = hosted(ctx).ydoc;
    doc.transact(() => doc.getMap("parts").delete(part), "human:test");
    const r = readCanvas(ctx, { screen });
    expect(r.text).toBe("phone\nstyle clean\n");
    expect(r.warnings).toEqual([expect.stringContaining(inst)]);
    expect(r.warnings![0]).toMatch(/no longer exists/);
    expect(r.instances).toHaveLength(1);
  });
});

describe("write_wf on a screen with part instances (OQ-61)", () => {
  async function setup() {
    const { ctx, screen } = await open();
    const part = makeHeader(ctx);
    const own = editElements(ctx, { screen, base: hosted(ctx).seq, summary: "x", ops: [add("btn", 20, 300, 100, 40, "Own")] });
    const inst = manageParts(ctx, { action: "place", part, screen, x: 0, y: 100, summary: "x" }).instance!;
    return { ctx, screen, part, own: own.newIds[0]!, inst };
  }
  const write = (ctx: ToolContext, screen: string, text: string) => writeWf(ctx, { screen, base: hosted(ctx).seq, summary: "x", text });

  it("all lines present: the instance is kept (and nothing is duplicated)", async () => {
    const { ctx, screen, inst, own } = await setup();
    const text = readCanvas(ctx, { screen }).text!;
    const r = write(ctx, screen, `${text}t 20 400 New\n`);
    expect(r).toMatchObject({ ok: true, applied: { updated: [], added: 1, deleted: 0 } });
    const after = readCanvas(ctx, { screen });
    expect(after.instances).toEqual([{ id: inst, partId: expect.any(String), rect: { x: 0, y: 100, w: 390, h: 96 } }]);
    expect(after.elements.filter((e) => e.readOnly)).toHaveLength(2);
    expect(after.elements.some((e) => e.id === own)).toBe(true);
    expect(after.elements).toHaveLength(4);
  });

  it("lines moved by the same offset: the instance moves; its paint place is kept", async () => {
    const { ctx, screen, inst, own } = await setup();
    const r = write(ctx, screen, "phone\nstyle clean\nbtn 20 300 120 340 Own\nbtn 40 160 140 200 Go\nt 150 170 Title\n");
    expect(r).toMatchObject({ ok: true, applied: { added: 0, deleted: 0 } });
    expect((r as { applied: { updated: string[] } }).applied.updated).toEqual([inst]);
    expect(readCanvas(ctx, { screen }).instances![0]!.rect).toEqual({ x: 30, y: 150, w: 390, h: 96 });
    expect(readCanvas(ctx, { screen }).elements.some((e) => e.id === own)).toBe(true);
    expect(readCanvas(ctx, { screen }).text).toContain("btn 40 160 140 200 Go");
  });

  it("no lines present: the instance is deleted", async () => {
    const { ctx, screen, part, inst } = await setup();
    const r = write(ctx, screen, "phone\nstyle clean\nbtn 20 300 120 340 Own\n");
    expect(r).toMatchObject({ ok: true, applied: { added: 0, deleted: 1 }, deleted: [inst] });
    const after = readCanvas(ctx, { screen });
    expect(after.instances).toBeUndefined();
    expect(after.elements).toHaveLength(1);
    // the part itself is untouched
    expect(readCanvas(ctx, { part }).elements).toHaveLength(2);
  });

  it("only some lines present: the whole write is rejected with a diagnostic naming the part", async () => {
    const { ctx, screen, part } = await setup();
    const before = hosted(ctx).seq;
    const r = write(ctx, screen, "phone\nstyle clean\nbtn 20 300 120 340 Own\nbtn 10 110 110 150 Go\nt 120 120 Renamed\n");
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.diagnostics).toHaveLength(1);
    expect(r.diagnostics[0]!.message).toContain(`part "Header" (${part})`);
    expect(r.formatted).toContain("Header");
    expect(hosted(ctx).seq).toBe(before);
    expect(readCanvas(ctx, { screen }).elements).toHaveLength(3);
  });

  it("two instances of one part are told apart; a part with no lines in its text edit stays", async () => {
    const { ctx, screen, part } = await setup();
    const second = manageParts(ctx, { action: "place", part, screen, x: 0, y: 200, summary: "x" }).instance!;
    const text = readCanvas(ctx, { screen }).text!;
    expect(text).toContain("btn 10 210 110 250 Go");
    // drop the first instance's lines (y 100..): the second stays
    const kept = text
      .split("\n")
      .filter((l) => l !== "btn 10 110 110 150 Go" && l !== "t 120 120 Title")
      .join("\n");
    const r = write(ctx, screen, kept);
    expect(r).toMatchObject({ ok: true, applied: { deleted: 1 } });
    expect(readCanvas(ctx, { screen }).instances!.map((i) => i.id)).toEqual([second]);
    // an empty part has no lines: its instance survives any write
    const empty = manageParts(ctx, { action: "create", name: "Empty", summary: "x" }).part;
    const e = manageParts(ctx, { action: "place", part: empty, screen, summary: "x" }).instance!;
    expect(write(ctx, screen, readCanvas(ctx, { screen }).text!)).toMatchObject({ ok: true, applied: { added: 0, deleted: 0 } });
    expect(readCanvas(ctx, { screen }).instances!.map((i) => i.id)).toContain(e);
  });

  it("write_wf on the part itself works as on a screen (no flattening)", async () => {
    const { ctx, part } = await setup();
    const r = writeWf(ctx, { part, base: hosted(ctx).seq, summary: "x", text: "390x96\nstyle clean\nbtn 10 10 110 50 Go\n" });
    expect(r).toMatchObject({ ok: true, applied: { deleted: 1 } });
    expect(readCanvas(ctx, { part }).elements).toHaveLength(1);
  });

  it("D11 still applies: a human moved an instance after base, a write that removes it is rejected", async () => {
    const { ctx, screen, inst } = await setup();
    const base = hosted(ctx).seq;
    humanEdit(ctx, screen, "main", inst, (m) => m.set("x", 3));
    const r = writeWf(ctx, { screen, base, summary: "x", text: "phone\nstyle clean\nbtn 20 300 120 340 Own\n" });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.humanEdited).toEqual([`${screen}/main/${bare(inst)}`]);
  });
});

describe("suggest on parts", () => {
  it("suggest with `part` stores a suggestion for the part and it becomes stale when the part is deleted", async () => {
    const { ctx } = await open();
    const part = makeHeader(ctx);
    const first = readCanvas(ctx, { part }).elements[0]!;
    const r = suggest(ctx, { part, base: hosted(ctx).seq, summary: "move", ops: [{ op: "update", id: first.id, set: { x: 40 } }] });
    expect(r.ok).toBe(true);
    const s = readSuggestions(hosted(ctx).ydoc)[0]!;
    expect(s).toMatchObject({ screen: `@part:${part}`, variant: "@part", status: "pending" });
    manageParts(ctx, { action: "delete", part, base: hosted(ctx).seq, summary: "x" });
    expect(readSuggestions(hosted(ctx).ydoc)[0]!.status).toBe("stale");
  });

  it("suggest an instance gets the part's size, so applying it later is right", async () => {
    const { ctx, screen } = await open();
    const part = makeHeader(ctx);
    const r = suggest(ctx, { screen, base: hosted(ctx).seq, summary: "place", ops: [{ op: "add", type: "part", x: 0, y: 0, props: { partId: part } }] });
    expect(r.ok).toBe(true);
    expect(readSuggestions(hosted(ctx).ydoc)[0]!.ops[0]).toMatchObject({ op: "add", type: "part", w: 390, h: 96 });
  });
});

describe("manage_variants pick (D85)", () => {
  async function three() {
    const { ctx, screen } = await open();
    const { id } = withButton(ctx, screen);
    const b = manageVariants(ctx, { action: "create", screen, summary: "x" }).variant!;
    const c = manageVariants(ctx, { action: "create", screen, summary: "x" }).variant!;
    return { ctx, screen, id, b, c };
  }

  it("the first becomes main, the others listed stay, the rest is deleted; ids or names", async () => {
    const { ctx, screen, b, c } = await three();
    const r = manageVariants(ctx, { action: "pick", screen, variants: ["C", "main"], base: hosted(ctx).seq, summary: "x" });
    expect(r.variant).toBe(c);
    expect(r.variants).toEqual([
      expect.objectContaining({ id: "main", main: false }),
      expect.objectContaining({ id: c, main: true }),
    ]);
    expect(r.variants.map((v) => v.id)).not.toContain(b);
  });

  it("needs variants and base; unknown variants and an empty list are errors", async () => {
    const { ctx, screen, b } = await three();
    const base = hosted(ctx).seq;
    expect(() => manageVariants(ctx, { action: "pick", screen, base, summary: "x" })).toThrow(/pick needs `variants`/);
    expect(() => manageVariants(ctx, { action: "pick", screen, variants: [], base, summary: "x" })).toThrow(/at least one/);
    expect(() => manageVariants(ctx, { action: "pick", screen, variants: [b], summary: "x" })).toThrow(/pick needs `base`/);
    expect(() => manageVariants(ctx, { action: "pick", screen, variants: ["nope"], base, summary: "x" })).toThrow();
    expect(listScreens(hosted(ctx).ydoc)[0]!.variants).toHaveLength(3);
  });

  it("rejected when a human changed an element of a variant it would delete after base", async () => {
    const { ctx, screen, id, b, c } = await three();
    const base = hosted(ctx).seq;
    humanEdit(ctx, screen, b, id, (m) => m.set("y", 77));
    expect(() => manageVariants(ctx, { action: "pick", screen, variants: [c], base, summary: "x" })).toThrow(
      new RegExp(`changed by a human after your last read: ${screen}/${b}/${id}`),
    );
    expect(listScreens(hosted(ctx).ydoc)[0]!.variants).toHaveLength(3);
    // that variant is kept: the human edit does not matter, and one in a variant that is kept never blocks
    manageVariants(ctx, { action: "pick", screen, variants: [c, b], base, summary: "x" });
    expect(listScreens(hosted(ctx).ydoc)[0]!.variants.map((v) => v.id)).toEqual([b, c]);
  });

  it("rejected (pick and delete) when a human created a variant it would delete after base; kept ones and its own are fine", async () => {
    const { ctx, screen, b, c } = await three();
    const base = hosted(ctx).seq;
    const h = createVariant(hosted(ctx).ydoc, screen, "main", {}, "human:test");
    const msg = new RegExp(`created by a human after your last read: ${h}`);
    expect(() => manageVariants(ctx, { action: "pick", screen, variants: [c], base, summary: "x" })).toThrow(msg);
    expect(() => manageVariants(ctx, { action: "delete", screen, variant: h, base, summary: "x" })).toThrow(msg);
    expect(listScreens(hosted(ctx).ydoc)[0]!.variants).toHaveLength(4);
    // the human variant is kept: variants the LLM created itself (b) may go
    manageVariants(ctx, { action: "pick", screen, variants: [c, h], base, summary: "x" });
    expect(listScreens(hosted(ctx).ydoc)[0]!.variants.map((v) => v.id).sort()).toEqual([c, h].sort());
    expect(b).not.toBe(h);
    // after a fresh read (base) the human variant may be deleted
    manageVariants(ctx, { action: "delete", screen, variant: h, base: hosted(ctx).seq, summary: "x" });
    expect(listScreens(hosted(ctx).ydoc)[0]!.variants.map((v) => v.id)).toEqual([c]);
  });

  it("comments of the deleted variants move to the new main as area comments", async () => {
    const { ctx, screen, id, b, c } = await three();
    const doc = hosted(ctx).ydoc;
    const cm = createComment(doc, { screen, variant: b, region: { x: 1, y: 2, w: 30, h: 30 }, elementIds: [id], author: ana, body: "hmm" }, "human:ana");
    manageVariants(ctx, { action: "pick", screen, variants: [c], base: hosted(ctx).seq, summary: "x" });
    const t = listComments(ctx, {}).find((x) => x.id === cm)!;
    expect(t).toMatchObject({ screen, variant: c, region: { x: 1, y: 2, w: 30, h: 30 }, elementIds: [], orphaned: false });
  });
});

describe("suggestions and comments of removed containers (D87)", () => {
  it("a pending suggestion on a deleted variant becomes stale; its comment moves to main as an area comment", async () => {
    const { ctx, screen } = await open();
    const { id } = withButton(ctx, screen);
    const b = manageVariants(ctx, { action: "create", screen, summary: "x" }).variant!;
    const comment = createComment(
      hosted(ctx).ydoc,
      { screen, variant: b, region: { x: 0, y: 0, w: 50, h: 50 }, elementIds: [id], author: ana, body: "hmm" },
      "human:ana",
    );
    const keep = createComment(hosted(ctx).ydoc, { screen, variant: "main", region: { x: 0, y: 0, w: 50, h: 50 }, elementIds: [], author: ana, body: "ok" }, "human:ana");
    const sug = suggest(ctx, { screen, variant: b, base: hosted(ctx).seq, summary: "move", comment_id: comment, ops: [{ op: "update", id, set: { x: 50 } }] });
    expect(sug.ok).toBe(true);
    expect(listComments(ctx, {}).map((t) => t.id).sort()).toEqual([comment, keep].sort());

    manageVariants(ctx, { action: "delete", screen, variant: b, base: hosted(ctx).seq, summary: "x" });
    expect(readSuggestions(hosted(ctx).ydoc)[0]!.status).toBe("stale");
    // both are still listed; the moved one sits on main, anchored to nothing
    const threads = listComments(ctx, {});
    expect(threads.map((t) => t.id).sort()).toEqual([comment, keep].sort());
    expect(threads.find((t) => t.id === comment)).toMatchObject({ variant: "main", elementIds: [], orphaned: false, containerGone: false });
    expect(getContext(ctx).openComments).toBe(2);
  });

  it("a deleted screen: its comment is resolved, still listed and flagged; get_context does not count it", async () => {
    const { ctx, screen } = await open();
    const two = manageScreens(ctx, { action: "add", name: "Two", summary: "x" }).screen;
    const cm = createComment(hosted(ctx).ydoc, { screen: two, variant: "main", region: { x: 0, y: 0, w: 50, h: 50 }, elementIds: [], author: ana, body: "hmm" }, "human:ana");
    expect(listComments(ctx, {})).toHaveLength(1);
    manageScreens(ctx, { action: "delete", screen: two, base: hosted(ctx).seq, summary: "x" });
    expect(listComments(ctx, {})).toHaveLength(0);
    expect(listComments(ctx, { status: "resolved" })).toEqual([expect.objectContaining({ id: cm, screen: two, status: "resolved", body: "hmm", containerGone: true })]);
    expect(getContext(ctx).openComments).toBe(0);
    expect(screen).toBeDefined();
  });
});

describe("host records (spec 12, bulk ops)", () => {
  it("part elements are tracked under `@part:<id>/@part/<id>`: a human edit rejects a stale LLM op", async () => {
    const { ctx } = await open();
    const part = makeHeader(ctx);
    const el = readCanvas(ctx, { part }).elements[0]!;
    const base = hosted(ctx).seq;
    humanEdit(ctx, partContainerId(part), "@part", el.id, (m) => m.set("x", 77));
    expect(hosted(ctx).lastHumanEdit(partContainerId(part), "@part", bare(el.id))).toMatchObject({ author: "test", kind: "update" });
    const r = editElements(ctx, { part, base, summary: "x", ops: [{ op: "update", id: el.id, set: { y: 5 } }] });
    expect(r.rejected).toHaveLength(1);
    expect(r.rejected[0]).toMatchObject({ id: `@part:${part}/@part/${bare(el.id)}`, editedBy: "test" });
    expect(r.rejected[0]!.reason).toMatch(/changed by a human/);
  });

  it("every call is +1 seq, and a copy is not recorded as an element add", async () => {
    const { ctx, screen } = await open();
    const { id } = withButton(ctx, screen);
    const doc = hosted(ctx);
    const before = doc.seq;
    const b = manageVariants(ctx, { action: "create", screen, summary: "x" }).variant!;
    expect(doc.seq).toBe(before + 1);
    // the copy has the record of its source (the LLM's add), not a new add at the copy's seq
    expect(doc.elementEdit(screen, b, id)).toEqual(doc.elementEdit(screen, "main", id));
    expect(doc.elementEdit(screen, b, id)!.seq).toBeLessThanOrEqual(before);
    const dup = manageScreens(ctx, { action: "duplicate", screen, summary: "x" }).screen;
    expect(doc.seq).toBe(before + 2);
    expect(doc.elementEdit(dup, b, id)).toEqual(doc.elementEdit(screen, b, id));
    expect(doc.elementEdit(dup, "main", id)).toEqual(doc.elementEdit(screen, "main", id));
    // a part's elements and a new part are not copies either
    const part = makeHeader(ctx);
    const inner = listElements(getVariantElements(getVariant(doc.ydoc, partContainerId(part), "@part")!))[0]!;
    expect(doc.elementEdit(partContainerId(part), "@part", inner.id)).toMatchObject({ kind: "add", author: `llm:${ctx.session}` });
  });

  it("a human edit before a variant copy still rejects a stale LLM op on the copy", async () => {
    const { ctx, screen } = await open();
    const { id } = withButton(ctx, screen);
    const base = hosted(ctx).seq;
    humanEdit(ctx, screen, "main", id, (m) => m.set("x", 90));
    const b = manageVariants(ctx, { action: "create", screen, summary: "x" }).variant!;
    const r = editElements(ctx, { screen, variant: b, base, summary: "x", ops: [{ op: "update", id, set: { y: 5 } }] });
    expect(r.rejected).toHaveLength(1);
    expect(r.rejected[0]).toMatchObject({ id: `${screen}/${b}/${id}`, editedBy: "test" });
    // with the current base it works
    const ok = editElements(ctx, { screen, variant: b, base: hosted(ctx).seq, summary: "x", ops: [{ op: "update", id, set: { y: 5 } }] });
    expect(ok.rejected).toEqual([]);
    // write_wf on the copy is guarded the same way
    const w = writeWf(ctx, { screen, variant: b, base, summary: "x", text: "phone\nstyle clean\n" });
    expect(w.ok).toBe(false);
  });

  it("the same for a duplicated screen and for to_screen", async () => {
    const { ctx, screen } = await open();
    const { id } = withButton(ctx, screen);
    const b = manageVariants(ctx, { action: "create", screen, summary: "x" }).variant!;
    const base = hosted(ctx).seq;
    humanEdit(ctx, screen, "main", id, (m) => m.set("x", 90));
    humanEdit(ctx, screen, b, id, (m) => m.set("x", 91));
    const dup = manageScreens(ctx, { action: "duplicate", screen, summary: "x" }).screen;
    for (const v of ["main", b]) {
      const r = editElements(ctx, { screen: dup, variant: v, base, summary: "x", ops: [{ op: "update", id, set: { y: 5 } }] });
      expect(r.rejected).toHaveLength(1);
      expect(r.rejected[0]!.id).toBe(`${dup}/${v}/${id}`);
    }
    const moved = manageVariants(ctx, { action: "to_screen", screen, variant: b, base: hosted(ctx).seq, summary: "x" });
    const r = editElements(ctx, { screen: moved.new_screen!, base, summary: "x", ops: [{ op: "update", id, set: { y: 5 } }] });
    expect(r.rejected).toHaveLength(1);
    expect(r.rejected[0]!.id).toBe(`${moved.new_screen}/${b}/${id}`);
    // the removed variant lost its records
    expect(hosted(ctx).elementEdit(screen, b, id)).toBeUndefined();
    expect(hosted(ctx).lastHumanEdit(screen, b, id)).toBeUndefined();
  });

  it("a structure delete drops the records under it; a human delete record of a copy is kept", async () => {
    const { ctx, screen } = await open();
    const { id } = withButton(ctx, screen);
    const doc = hosted(ctx);
    const b = manageVariants(ctx, { action: "create", screen, summary: "x" }).variant!;
    humanEdit(ctx, screen, b, id, (m) => m.set("x", 90));
    expect(doc.lastHumanEdit(screen, b, id)).toBeDefined();
    manageVariants(ctx, { action: "delete", screen, variant: b, base: doc.seq, summary: "x" });
    expect(doc.lastHumanEdit(screen, b, id)).toBeUndefined();
    expect(doc.elementEdit(screen, b, id)).toBeUndefined();

    const two = manageScreens(ctx, { action: "duplicate", screen, summary: "x" }).screen;
    humanEdit(ctx, two, "main", id, (m) => m.set("x", 5));
    manageScreens(ctx, { action: "delete", screen: two, base: doc.seq, summary: "x" });
    expect(doc.elementEdit(two, "main", id)).toBeUndefined();
    expect(doc.lastHumanEdit(two, "main", id)).toBeUndefined();
    // the source is untouched
    expect(doc.elementEdit(screen, "main", id)).toBeDefined();

    const part = makeHeader(ctx);
    const inner = listElements(getVariantElements(getVariant(doc.ydoc, partContainerId(part), "@part")!))[0]!;
    expect(doc.elementEdit(partContainerId(part), "@part", inner.id)).toBeDefined();
    manageParts(ctx, { action: "delete", part, base: doc.seq, summary: "x" });
    expect(doc.elementEdit(partContainerId(part), "@part", inner.id)).toBeUndefined();
  });

  it("a human delete before a copy is remembered on the copy (write_wf cannot bring the line back)", async () => {
    const { ctx, screen } = await open();
    const { id } = withButton(ctx, screen);
    const base = hosted(ctx).seq;
    const doc = hosted(ctx).ydoc;
    doc.transact(() => getVariantElements(getVariant(doc, screen, "main")!).delete(id), "human:test");
    const b = manageVariants(ctx, { action: "create", screen, summary: "x" }).variant!;
    const w = writeWf(ctx, { screen, variant: b, base, summary: "x", text: "phone\nstyle clean\nbtn 20 20 140 64 Go\n" });
    expect(w.ok).toBe(false);
    if (w.ok) return;
    expect(w.humanEdited).toEqual([`${screen}/${b}/${id}`]);
  });
});

describe("get_context", () => {
  it("lists screens with variants and element counts, and parts; a person in a part shows `part`", async () => {
    const { ctx, screen } = await open();
    withButton(ctx, screen);
    const b = manageVariants(ctx, { action: "create", screen, summary: "x" }).variant!;
    manageVariants(ctx, { action: "recommend", screen, variant: b, summary: "x" });
    const two = manageScreens(ctx, { action: "add", name: "Two", summary: "x" }).screen;
    const part = makeHeader(ctx);
    manageParts(ctx, { action: "place", part, screen: two, summary: "x" });
    manageParts(ctx, { action: "place", part, screen, summary: "x" });
    const c = getContext(ctx);
    expect(c.screens).toEqual([
      {
        id: screen,
        name: "Screen 1",
        main: "main",
        elementCount: 2,
        variants: [
          { id: "main", name: "main", main: true, recommended: false, elementCount: 2 },
          { id: b, name: "B", main: false, recommended: true, elementCount: 1 },
        ],
      },
      { id: two, name: "Two", main: "main", elementCount: 1, variants: [{ id: "main", name: "main", main: true, recommended: false, elementCount: 1 }] },
    ]);
    expect(c.parts).toEqual([{ id: part, name: "Header", usedBy: 2 }]);
    expect(c.online.every((u) => u.part === undefined)).toBe(true);
  });
});

describe("over MCP (in-memory transport)", () => {
  it("the three manage tools take their params and return small JSON", async () => {
    const ctx = createContext({ port: 0 });
    cleanup.push(() => ctx.host.close());
    const server = createMcpServer(ctx);
    const client = new Client({ name: "test", version: "0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    cleanup.push(async () => {
      await client.close();
    });
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as { content: Array<{ type: string; text: string }>; isError?: boolean };
      return { isError: res.isError === true, text: res.content[0]!.text };
    };
    await call("open_canvas", {});
    const s = await call("manage_screens", { action: "add", name: "Two", summary: "x" });
    expect(s.isError).toBe(false);
    const screen = (JSON.parse(s.text) as { screen: string }).screen;
    const v = JSON.parse((await call("manage_variants", { action: "create", screen, summary: "x" })).text) as { variant: string };
    const p = JSON.parse((await call("manage_parts", { action: "create", name: "Nav", summary: "x" })).text) as { part: string };
    expect(JSON.parse((await call("manage_parts", { action: "place", part: "Nav", screen, summary: "x" })).text)).toMatchObject({ ok: true, action: "place" });
    const all = JSON.parse((await call("read_canvas", { screen, variant: "*", format: "elements" })).text) as { variants: Array<{ variant: string }> };
    expect(all.variants.map((x) => x.variant)).toEqual(["main", v.variant]);
    const one = JSON.parse((await call("read_canvas", { part: p.part })).text) as { part: string };
    expect(one.part).toBe(p.part);
    const bad = await call("manage_screens", { action: "delete", screen, summary: "x" });
    expect(bad).toMatchObject({ isError: true });
    expect(bad.text).toMatch(/delete needs `base`/);
  });
});

describe("review fixes", () => {
  async function withInstance() {
    const { ctx, screen } = await open();
    const part = makeHeader(ctx);
    const inst = manageParts(ctx, { action: "place", part, screen, x: 0, y: 100, summary: "x" }).instance!;
    const text = readCanvas(ctx, { screen }).text!;
    return { ctx, screen, part, inst, text, base: hosted(ctx).seq };
  }
  const relabel = (ctx: ToolContext, part: string, label: string) => {
    const inner = listElements(getVariantElements(getVariant(hosted(ctx).ydoc, partContainerId(part), "@part")!)).find((e) => e.type === "btn")!;
    humanEdit(ctx, partContainerId(part), "@part", inner.id, (m) => (m.get("props") as Y.Map<unknown>).set("label", label));
    return inner.id;
  };

  it("1: a human edit inside the part rejects a stale write that would delete, move or break the instance", async () => {
    for (const kind of ["partial", "delete", "move"] as const) {
      const { ctx, screen, part, text, base } = await withInstance();
      const innerId = relabel(ctx, part, "Ok");
      const stale =
        kind === "partial"
          ? text
          : kind === "delete"
            ? text.replace("btn 10 110 110 150 Go\n", "").replace("t 120 120 Title\n", "")
            : text.replace("btn 10 110 110 150 Go", "btn 30 130 130 170 Go").replace("t 120 120 Title", "t 140 140 Title");
      const before = hosted(ctx).seq;
      const r = writeWf(ctx, { screen, base, summary: "x", text: stale });
      expect(r.ok, kind).toBe(false);
      if (r.ok) continue;
      expect(r.humanEdited).toEqual([`@part:${part}/@part/${innerId}`]);
      expect(hosted(ctx).seq).toBe(before);
    }
  });

  it("1: with a fresh base the same write goes through", async () => {
    const { ctx, screen, part } = await withInstance();
    relabel(ctx, part, "Ok");
    const text = readCanvas(ctx, { screen }).text!;
    const r = writeWf(ctx, { screen, base: hosted(ctx).seq, summary: "x", text: text.replace("btn 10 110 110 150 Ok\n", "").replace("t 120 120 Title\n", "") });
    expect(r).toMatchObject({ ok: true, applied: { deleted: 1 } });
  });

  it("2: a human deleted an instance after base: its lines in a stale text are not added back", async () => {
    const { ctx, screen, inst, text, base } = await withInstance();
    const doc = hosted(ctx).ydoc;
    doc.transact(() => getVariantElements(getVariant(doc, screen, "main")!).delete(bare(inst)), "human:test");
    const r = writeWf(ctx, { screen, base, summary: "x", text });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.humanEdited).toEqual([`${screen}/main/${bare(inst)}`]);
    expect(readCanvas(ctx, { screen }).elements).toHaveLength(0);
    // after reading again the text has no part lines and the write is fine
    expect(writeWf(ctx, { screen, base: hosted(ctx).seq, summary: "x", text: readCanvas(ctx, { screen }).text! }).ok).toBe(true);
  });

  it("3: two people removing the last variants of a screen at once: the host brings the last one back from its shadow", async () => {
    const { ctx, screen } = await open();
    const other = manageScreens(ctx, { action: "add", name: "Two", summary: "x" }).screen;
    const b = manageVariants(ctx, { action: "create", screen, summary: "x" }).variant!;
    const host = hosted(ctx);
    const remote = new Y.Doc();
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(host.ydoc));
    // remote: deletes B (not main, from its point of view)
    deleteVariant(remote, screen, b, "human:ana");
    // host: promotes B, deletes main
    promoteVariant(host.ydoc, screen, b, "human:bob");
    deleteVariant(host.ydoc, screen, "main", "human:bob");
    Y.applyUpdate(host.ydoc, Y.encodeStateAsUpdate(remote, Y.encodeStateVector(host.ydoc)), "remote");
    const screens = listScreens(host.ydoc);
    expect(screens.map((s) => s.id).sort()).toEqual([screen, other].sort());
    expect(screens.find((s) => s.id === screen)).toMatchObject({ main: b });
    expect(screens.find((s) => s.id === screen)!.variants.map((v) => v.id)).toEqual([b]);
  });

  it("3: the only screen goes and a variant-less one arrives: the deleted screen comes back (shadow), the ghost is dropped", async () => {
    const { ctx, screen } = await open();
    const host = hosted(ctx);
    host.ydoc.transact(() => {
      const screens = host.ydoc.getMap<Y.Map<unknown>>("screens");
      screens.delete(screen);
      const ghost = new Y.Map<unknown>();
      screens.set("ghost1", ghost);
      ghost.set("name", "Ghost");
      ghost.set("variants", new Y.Map<unknown>());
    }, "remote");
    const screens = listScreens(host.ydoc);
    expect(screens.map((s) => s.id)).toEqual([screen]);
    expect(screens[0]).toMatchObject({ name: "Screen 1", main: "main" });
    expect(readCanvas(ctx, {}).text).toBe("phone\nstyle clean\n");
  });

  it("4: a copy takes the records of the container named in `copyOf`, also between equal copies", async () => {
    const { ctx, screen } = await open();
    const { id } = withButton(ctx, screen);
    const host = hosted(ctx);
    const s2 = manageScreens(ctx, { action: "duplicate", screen, summary: "x" }).screen;
    const base = host.seq;
    humanEdit(ctx, s2, "main", id, (m) => m.set("x", 90));
    const s3 = manageScreens(ctx, { action: "duplicate", screen: s2, summary: "x" }).screen;
    const copyOf = (s: string) => getVariant(host.ydoc, s, "main")!.get("copyOf");
    expect(copyOf(s2)).toBe(`${screen}/main`);
    expect(copyOf(s3)).toBe(`${s2}/main`);
    expect(host.lastHumanEdit(s3, "main", id)).toEqual(host.lastHumanEdit(s2, "main", id));
    expect(host.lastHumanEdit(screen, "main", id)).toBeUndefined();
    const r = editElements(ctx, { screen: s3, base, summary: "x", ops: [{ op: "update", id, set: { y: 5 } }] });
    expect(r.rejected).toHaveLength(1);
    const v = manageVariants(ctx, { action: "create", screen: s2, summary: "x" }).variant!;
    expect(getVariant(host.ydoc, s2, v)!.get("copyOf")).toBe(`${s2}/main`);
  });

  it("5: a part placed twice: each inlined element has its own instanceId and line", async () => {
    const { ctx, screen, part } = await open().then(async (o) => ({ ...o, part: makeHeader(o.ctx) }));
    const a = manageParts(ctx, { action: "place", part, screen, x: 0, y: 100, summary: "x" }).instance!;
    const b = manageParts(ctx, { action: "place", part, screen, x: 0, y: 200, summary: "x" }).instance!;
    const r = readCanvas(ctx, { screen });
    const inlined = r.elements.filter((e) => e.readOnly);
    expect(inlined).toHaveLength(4);
    expect(inlined.map((e) => e.line)).toEqual([3, 4, 5, 6]);
    expect(inlined.map((e) => e.instanceId)).toEqual([a, a, b, b]);
    expect(inlined[0]!.id).toBe(inlined[2]!.id);
    expect(inlined.map((e) => e.rect.y)).toEqual([110, 120, 210, 220]);
    expect(r.instances!.map((i) => i.id)).toEqual([a, b]);
  });

  it("7: an instance has the size its part has now", async () => {
    const { ctx, screen, part } = await open().then(async (o) => ({ ...o, part: makeHeader(o.ctx) }));
    manageParts(ctx, { action: "place", part, screen, summary: "x" });
    const doc = hosted(ctx).ydoc;
    doc.transact(() => (getVariant(doc, partContainerId(part), "@part")!.get("canvas") as Y.Map<unknown>).set("h", 200), "human:test");
    expect(readCanvas(ctx, { screen }).instances![0]!.rect).toMatchObject({ w: 390, h: 200 });
  });

  it("8: a human deleted an element inside a part after base: the stale screen text is rejected, the line does not come back as a plain element", async () => {
    const { ctx, screen, part, text, base } = await withInstance();
    const doc = hosted(ctx).ydoc;
    const container = getVariant(doc, partContainerId(part), "@part")!;
    const title = listElements(getVariantElements(container)).find((e) => e.type === "t")!;
    doc.transact(() => getVariantElements(container).delete(title.id), "human:test");
    const before = hosted(ctx).seq;
    const r = writeWf(ctx, { screen, base, summary: "x", text }); // the unchanged text of the read
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.humanEdited).toEqual([`@part:${part}/@part/${title.id}`]);
    expect(hosted(ctx).seq).toBe(before);
    expect(readCanvas(ctx, { screen }).elements.filter((e) => !e.readOnly)).toHaveLength(0);
    // after a fresh read the same write is fine and adds nothing
    const fresh = writeWf(ctx, { screen, base: hosted(ctx).seq, summary: "x", text: readCanvas(ctx, { screen }).text! });
    expect(fresh).toMatchObject({ ok: true, applied: { added: 0, deleted: 0 } });
  });

  it("9: a plain button that looks like a part line stays when the LLM removes the instance", async () => {
    const { ctx, screen } = await open();
    const { part } = manageParts(ctx, { action: "create", name: "Solo", summary: "x" });
    editElements(ctx, { part, base: hosted(ctx).seq, summary: "x", ops: [add("btn", 10, 10, 100, 40, "Go")] });
    const plain = bare(editElements(ctx, { screen, base: hosted(ctx).seq, summary: "x", ops: [add("btn", 200, 400, 100, 40, "Go")] }).newIds[0]!);
    const inst = manageParts(ctx, { action: "place", part, screen, x: 0, y: 100, summary: "x" }).instance!;
    const text = readCanvas(ctx, { screen }).text!;
    expect(text).toContain("btn 10 110 110 150 Go");
    const r = writeWf(ctx, { screen, base: hosted(ctx).seq, summary: "x", text: text.split("\n").filter((l) => l !== "btn 10 110 110 150 Go").join("\n") });
    expect(r).toMatchObject({ ok: true, applied: { added: 0, deleted: 1 }, deleted: [inst] });
    const after = readCanvas(ctx, { screen });
    expect(after.instances).toBeUndefined();
    expect(after.elements.map((e) => bare(e.id))).toEqual([plain]);
    expect(after.elements[0]!.rect).toMatchObject({ x: 200, y: 400 });
  });

  it("10: the default screen is the first one on the board (code-unit order), not localeCompare order", async () => {
    const { ctx, screen } = await open();
    const second = manageScreens(ctx, { action: "add", name: "Two", summary: "x" }).screen;
    const doc = hosted(ctx).ydoc;
    const screens = doc.getMap<Y.Map<unknown>>("screens");
    doc.transact(() => {
      screens.get(screen)!.set("order", "a0");
      screens.get(second)!.set("order", "Zz");
    }, "human:test");
    expect(listScreens(doc)[0]!.id).toBe(second);
    expect(readCanvas(ctx, {}).screen).toBe(second);
  });

  it("11: deleting a screen is rejected when a human created a variant on it after base", async () => {
    const { ctx } = await open();
    const other = manageScreens(ctx, { action: "add", name: "Two", summary: "x" }).screen;
    const base = hosted(ctx).seq;
    const h = createVariant(hosted(ctx).ydoc, other, "main", {}, "human:test");
    expect(() => manageScreens(ctx, { action: "delete", screen: other, base, summary: "x" })).toThrow(new RegExp(`created by a human after your last read: ${h}`));
    expect(listScreens(hosted(ctx).ydoc)).toHaveLength(2);
    manageScreens(ctx, { action: "delete", screen: other, base: hosted(ctx).seq, summary: "x" });
    expect(listScreens(hosted(ctx).ydoc)).toHaveLength(1);
  });
});
