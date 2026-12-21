import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import * as Y from "yjs";
import { createContext, createMcpServer } from "../src/mcp/server.js";
import { editElements } from "../src/mcp/tools/edit-elements.js";
import { getContext } from "../src/mcp/tools/get-context.js";
import { listTypes } from "../src/mcp/tools/list-types.js";
import { openCanvas } from "../src/mcp/tools/open-canvas.js";
import { readCanvas } from "../src/mcp/tools/read-canvas.js";
import { setStatus } from "../src/mcp/tools/set-status.js";
import { writeWf } from "../src/mcp/tools/write-wf.js";
import { MAX_HUMAN_DELETES } from "../src/server/host.js";
import { originOf, type ToolContext } from "../src/mcp/context.js";
import { getVariant, getVariantElements, listElements, plainToElement, type YElement } from "../src/model/doc.js";

const cleanup: Array<() => Promise<void>> = [];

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

/** A human (non-LLM origin) transaction on one element; `id` may be exposed or bare. */
function humanEdit(ctx: ToolContext, screen: string, id: string, fn: (m: YElement) => void): void {
  const doc = ctx.host.get("default")!.ydoc;
  const map = getVariantElements(getVariant(doc, screen)!);
  doc.transact(() => fn(map.get(id.split("/").pop()!)!), "human:test");
}

const add = (type: string, x: number, y: number, w?: number, h?: number, label?: string) => ({
  op: "add" as const,
  type,
  x,
  y,
  ...(w !== undefined ? { w } : {}),
  ...(h !== undefined ? { h } : {}),
  ...(label !== undefined ? { props: { label } } : {}),
});

describe("open_canvas", () => {
  it("creates the default doc once and returns url + doc", async () => {
    const ctx = createContext({ port: 0 });
    cleanup.push(() => ctx.host.close());
    const a = await openCanvas(ctx, {});
    const b = await openCanvas(ctx, {});
    expect(a.doc).toBe("default");
    expect(b.url).toBe(a.url);
    expect(a.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?doc=default&token=[\w-]+$/);
    const c = await openCanvas(ctx, { doc: "other" });
    expect(c.doc).toBe("other");
    expect(ctx.activeDoc).toBe("other");
    await expect(openCanvas(ctx, { doc: "../x" })).rejects.toThrow(/invalid doc name/);
  });

  it("other tools need an open canvas", () => {
    const ctx = createContext({ port: 0 });
    expect(() => readCanvas(ctx, {})).toThrow(/open_canvas/);
  });
});

describe("list_element_types", () => {
  it("lists the supported subset", () => {
    const types = listTypes();
    const btn = types.find((t) => t.type === "btn");
    expect(btn).toMatchObject({ kind: "box", aliases: ["button"] });
    expect(types.map((t) => t.type)).toEqual(expect.arrayContaining(["t", "i", "in", "dim"]));
  });
});

describe("read_canvas", () => {
  it("returns the spec shape for a new doc", async () => {
    const { ctx, screen } = await open();
    const r = readCanvas(ctx, { format: "wf" });
    expect(r).toEqual({
      screen,
      variant: "main",
      base: 0,
      size: { w: 390, h: 844 },
      elements: [],
      diagnostics: [],
      text: "phone\nstyle clean\n",
    });
  });

  it("lists elements as <screen>/<variant>/<id> with line, type, rect, props; text only for wf", async () => {
    const { ctx, screen } = await open();
    editElements(ctx, {
      screen,
      base: 0,
      summary: "two",
      ops: [add("btn", 20, 20, 120, 44, "Go"), add("t", 20, 100, undefined, undefined, "Hello")],
    });
    const r = readCanvas(ctx, { format: "wf" });
    expect(r.text).toBe("phone\nstyle clean\nbtn 20 20 140 64 Go\nt 20 100 Hello\n");
    expect(r.elements).toHaveLength(2);
    const [btn, text] = r.elements;
    expect(btn!.id).toMatch(new RegExp(`^${screen}/main/[a-z0-9]{6}$`));
    expect(btn).toMatchObject({ line: 3, type: "btn", rect: { x: 20, y: 20, w: 120, h: 44 }, props: { label: "Go", flags: [] } });
    expect(text).toMatchObject({ line: 4, type: "t", rect: { x: 20, y: 100, h: 18 } });
    expect(text!.rect.w).toBeGreaterThan(0);

    const els = readCanvas(ctx, { format: "elements" });
    expect("text" in els).toBe(false);
    expect(els.elements).toEqual(r.elements);
  });

  it("accepts the screen as id, name, or exposed id prefix, and rejects unknown ones", async () => {
    const { ctx, screen } = await open();
    for (const ref of [screen, "Screen 1", `${screen}/main`]) expect(readCanvas(ctx, { screen: ref }).screen).toBe(screen);
    expect(() => readCanvas(ctx, { screen: "nope" })).toThrow(/unknown screen "nope"/);
    expect(() => readCanvas(ctx, { screen, variant: "nope" })).toThrow(/unknown variant/);
  });

  it("reports IW diagnostics with the id of the element on the line (D55)", async () => {
    const { ctx, screen } = await open();
    const res = editElements(ctx, { screen, base: 0, summary: "outside", ops: [add("btn", 350, 20, 100, 44, "Far")] });
    expect(res.newIds).toHaveLength(1);
    const r = readCanvas(ctx, {});
    expect(r.diagnostics.length).toBeGreaterThan(0);
    const d = r.diagnostics.find((x) => x.kind === "outside")!;
    expect(d).toMatchObject({ line: 3, elementId: res.newIds[0] });
    // the edit result carries the same diagnostics
    expect(res.diagnostics.map((x) => x.kind)).toContain("outside");
  });
});

describe("edit_elements", () => {
  it("applies add, update, reorder and delete in one transaction with origin llm:<session>", async () => {
    const { ctx, screen } = await open();
    const doc = ctx.host.get("default")!;
    const origins: unknown[] = [];
    doc.ydoc.on("afterTransaction", (tr) => origins.push(tr.origin));

    const first = editElements(ctx, {
      screen,
      base: 0,
      summary: "three",
      ops: [add("btn", 20, 20, 120, 44, "A"), add("btn", 20, 80, 120, 44, "B"), add("btn", 20, 140, 120, 44, "C")],
    });
    expect(first.applied).toHaveLength(3);
    expect(first.rejected).toEqual([]);
    expect(first.base).toBe(1);
    expect(origins).toEqual([originOf(ctx)]);
    const [a, b, c] = first.newIds as [string, string, string];

    const second = editElements(ctx, {
      screen,
      variant: "main",
      base: first.base,
      summary: "tidy",
      ops: [
        { op: "update", id: a, set: { x: 30, props: { label: "Alpha", flags: ["d"] } } },
        { op: "reorder", id: a },
        { op: "reorder", id: c, above_id: b },
        { op: "delete", id: b },
      ],
    });
    expect(second.rejected).toEqual([]);
    expect(second.base).toBe(2);
    const r = readCanvas(ctx, {});
    expect(r.text).toBe("phone\nstyle clean\nbtn 20 140 140 184 C\nbtn 30 20 150 64 Alpha .d\n");
    expect(r.elements.map((e) => e.id)).toEqual([c, a]);
  });

  it("keeps ids stable and gives point types a w/h estimate", async () => {
    const { ctx, screen } = await open();
    const res = editElements(ctx, { screen, base: 0, summary: "t", ops: [add("t", 10, 10, undefined, undefined, "abcde")] });
    const id = res.newIds[0]!;
    expect(readCanvas(ctx, {}).elements[0]!.rect).toEqual({ x: 10, y: 10, w: 45, h: 18 });
    editElements(ctx, { screen, base: 0, summary: "longer", ops: [{ op: "update", id, set: { props: { label: "abcdefghij" } } }] });
    const el = readCanvas(ctx, {}).elements[0]!;
    expect(el.id).toBe(id);
    expect(el.rect.w).toBe(90);
  });

  it("applies the valid ops and rejects the others with a reason", async () => {
    const { ctx, screen } = await open();
    const res = editElements(ctx, {
      screen,
      base: 0,
      summary: "mixed",
      ops: [
        add("btn", 20, 20, 120, 44, "Ok"),
        add("carousel", 0, 0),
        { op: "update", id: `${screen}/main/zzzzzz`, set: { x: 1 } },
        { op: "update", id: "x", set: {} },
        { op: "delete", id: "nope00" },
        { op: "add", type: "btn", x: 1, y: 1, props: { flags: [".z3"] } },
      ],
    });
    expect(res.applied.map((a) => a.index)).toEqual([0]);
    expect(res.rejected.map((r) => r.index)).toEqual([1, 2, 3, 4, 5]);
    expect(res.rejected[0]!.reason).toMatch(/unsupported type "carousel"/);
    expect(res.rejected[1]!.reason).toMatch(/unknown element/);
    expect(res.rejected[4]!.reason).toMatch(/invalid flag/);
    expect(readCanvas(ctx, {}).elements).toHaveLength(1);
  });

  it("rejects flags the parser and IW do not know", async () => {
    const { ctx, screen } = await open();
    const res = editElements(ctx, {
      screen,
      base: 0,
      summary: "flags",
      ops: [
        { op: "add", type: "t", x: 10, y: 10, props: { label: "Hi", flags: [".bold"] } },
        { op: "add", type: "t", x: 10, y: 40, props: { label: "Hi", flags: [".12"] } },
        { op: "add", type: "t", x: 10, y: 70, props: { label: "Hi", flags: [".red"] } },
      ],
    });
    expect(res.applied.map((a) => a.index)).toEqual([2]);
    expect(res.rejected.map((r) => r.reason)).toEqual([expect.stringMatching(/invalid flag ".bold"/), expect.stringMatching(/invalid flag ".12"/)]);
    const text = readCanvas(ctx, {}).text;
    expect(writeWf(ctx, { screen, base: res.base, summary: "same", text }).ok).toBe(true);
  });

  it("stores only what .wf can hold, so a round trip changes nothing", async () => {
    const { ctx, screen } = await open();
    const res = editElements(ctx, {
      screen,
      base: 0,
      summary: "odd values",
      ops: [
        add("btn", 10.333, 20.666, 100.004, 40),
        add("btn", 300, 200, -100, -40, "Back"),
        { op: "add", type: "t", x: 10, y: 300, props: { label: "Big", size: 12.5 } },
        { op: "add", type: "t", x: 10, y: 330, props: { label: "two\nlines" } },
        { op: "add", type: "t", x: 10, y: 360, props: { label: "ok" } },
      ],
    });
    expect(res.applied.map((a) => a.index)).toEqual([0, 1, 4]);
    expect(res.rejected.map((r) => r.index)).toEqual([2, 3]);
    expect(res.rejected[0]!.reason).toMatch(/size must be a whole number/);
    expect(res.rejected[1]!.reason).toMatch(/line break/);
    const [a, b] = readCanvas(ctx, {}).elements;
    expect(a!.rect).toEqual({ x: 10.33, y: 20.67, w: 100, h: 40 });
    expect(b!.rect).toEqual({ x: 200, y: 160, w: 100, h: 40 });
    // moving with a negative w keeps the box normalised too
    const moved = editElements(ctx, { screen, base: res.base, summary: "flip", ops: [{ op: "update", id: a!.id, set: { x: 100, w: -50, h: 7.239 } }] });
    expect(moved.rejected).toEqual([]);
    expect(readCanvas(ctx, {}).elements[0]!.rect).toEqual({ x: 50, y: 20.67, w: 50, h: 7.24 });
    const text = readCanvas(ctx, {}).text;
    const before = JSON.stringify(readCanvas(ctx, {}).elements.map((e) => e.rect));
    expect(writeWf(ctx, { screen, base: moved.base, summary: "same", text }).ok).toBe(true);
    expect(JSON.stringify(readCanvas(ctx, {}).elements.map((e) => e.rect))).toBe(before);
  });

  it("does not bump base when everything is rejected", async () => {
    const { ctx, screen } = await open();
    const res = editElements(ctx, { screen, base: 0, summary: "none", ops: [{ op: "delete", id: "nope00" }] });
    expect(res.applied).toEqual([]);
    expect(res.base).toBe(0);
    expect(res.diagnostics).toEqual([]);
  });

  it("accepts a stale base when no human touched the element", async () => {
    const { ctx, screen } = await open();
    editElements(ctx, { screen, base: 0, summary: "1", ops: [add("btn", 20, 20, 100, 40, "A")] });
    const res = editElements(ctx, { screen, base: 0, summary: "2", ops: [add("btn", 20, 80, 100, 40, "B")] });
    expect(res.rejected).toEqual([]);
    expect(res.base).toBe(2);
  });

  it("keeps the direction of lines and arrows (negative w/h), still normalises boxes", async () => {
    const { ctx, screen } = await open();
    const res = editElements(ctx, {
      screen,
      base: 0,
      summary: "dir",
      ops: [add("l", 200, 200, -100, -40), add("a", 300, 100, -50, 30), add("btn", 300, 200, -100, -40, "B")],
    });
    expect(res.rejected).toEqual([]);
    const stored = ctx.host.get("default")!.ydoc;
    const els = listElements(getVariantElements(getVariant(stored, screen)!));
    expect(els.map((e) => [e.type, e.x, e.y, e.w, e.h])).toEqual([
      ["l", 200, 200, -100, -40],
      ["a", 300, 100, -50, 30],
      ["btn", 200, 160, 100, 40],
    ]);
    const l = els[0]!;
    const up = editElements(ctx, { screen, base: res.base, summary: "flip", ops: [{ op: "update", id: `${screen}/main/${l.id}`, set: { w: -30, h: 10 } }] });
    expect(up.rejected).toEqual([]);
    const after = listElements(getVariantElements(getVariant(stored, screen)!))[0]!;
    expect([after.x, after.y, after.w, after.h]).toEqual([200, 200, -30, 10]);
  });

  it("rejects ops on elements a human changed after base (D11) and applies the rest", async () => {
    const { ctx, screen } = await open();
    const first = editElements(ctx, { screen, base: 0, summary: "two", ops: [add("btn", 20, 20, 100, 40, "A"), add("btn", 20, 80, 100, 40, "B")] });
    const [a, b] = first.newIds as [string, string];
    const read = readCanvas(ctx, {});
    humanEdit(ctx, screen, a, (m) => m.set("x", 99));
    const res = editElements(ctx, {
      screen,
      base: read.base,
      summary: "stale",
      ops: [
        { op: "update", id: a, set: { x: 5 } },
        { op: "delete", id: a },
        { op: "reorder", id: a },
        { op: "update", id: b, set: { x: 7 } },
      ],
    });
    expect(res.applied.map((x) => x.index)).toEqual([3]);
    expect(res.rejected.map((x) => x.index)).toEqual([0, 1, 2]);
    expect(res.rejected[0]!.reason).toContain(a);
    expect(res.rejected[0]!.reason).toMatch(/read_canvas/);
    const els = readCanvas(ctx, {}).elements;
    expect(els.find((e) => e.id === a)!.rect.x).toBe(99);
    expect(els.find((e) => e.id === b)!.rect.x).toBe(7);
    // after a fresh read the human's version can be changed
    const fresh = editElements(ctx, { screen, base: res.base, summary: "ok", ops: [{ op: "update", id: a, set: { x: 5 } }] });
    expect(fresh.rejected).toEqual([]);
  });

  it("an exposed id only resolves inside its own screen/variant", async () => {
    const { ctx, screen } = await open();
    const res = editElements(ctx, { screen, base: 0, summary: "one", ops: [add("btn", 20, 20, 100, 40, "A")] });
    const id = res.newIds[0]!;
    const bare = id.split("/")[2]!;
    const bad = editElements(ctx, {
      screen,
      base: res.base,
      summary: "wrong prefix",
      ops: [
        { op: "update", id: `other/main/${bare}`, set: { x: 1 } },
        { op: "delete", id: `${screen}/v2/${bare}` },
        { op: "reorder", id: id, above_id: `other/main/${bare}` },
        { op: "update", id: `a/b/c/${bare}`, set: { x: 1 } },
        { op: "update", id, set: { x: 2 } },
        { op: "update", id: bare, set: { x: 3 } },
      ],
    });
    expect(bad.rejected.map((r) => r.index)).toEqual([0, 1, 2, 3]);
    expect(bad.rejected[0]!.reason).toMatch(/belongs to other\/main/);
    expect(bad.applied.map((x) => x.index)).toEqual([4, 5]);
    expect(readCanvas(ctx, {}).elements).toHaveLength(1);
  });
});

describe("write_wf (D53)", () => {
  const TEXT = "phone\nstyle sketch\nbtn 20 20 140 64 Go\nt 20 100 Hello\n";

  it("accepts clean text, adds elements and returns exposed new ids", async () => {
    const { ctx, screen } = await open();
    const r = writeWf(ctx, { screen, base: 0, summary: "draw", text: TEXT });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.applied).toEqual({ updated: [], added: 2, deleted: 0 });
    expect(r.newIds).toHaveLength(2);
    expect(r.newIds[0]).toMatch(new RegExp(`^${screen}/main/[a-z0-9]{6}$`));
    expect(r.diagnostics).toEqual([]);
    expect(r.base).toBe(1);
    expect(readCanvas(ctx, {}).text).toBe(TEXT);
  });

  it("keeps ids through a rewrite: moved, relabelled, new and deleted elements", async () => {
    const { ctx, screen } = await open();
    writeWf(ctx, { screen, base: 0, summary: "draw", text: TEXT });
    const before = readCanvas(ctx, {}).elements;
    const [btnId, textId] = before.map((e) => e.id) as [string, string];

    const next = "phone\nstyle sketch\nbtn 22 21 142 65 Go\nt 20 100 Hello there\ni 20 200 140 260\n";
    const r = writeWf(ctx, { screen, base: 1, summary: "rewrite", text: next });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const after = readCanvas(ctx, {}).elements;
    expect(after.map((e) => e.type)).toEqual(["btn", "t", "i"]);
    // btn moved by 2px and t changed its label at the same spot: both keep their id
    expect(after[0]!.id).toBe(btnId);
    expect(after[1]!.id).toBe(textId);
    expect(r.newIds).toEqual([after[2]!.id]);
    expect(r.applied.updated.sort()).toEqual([btnId, textId].sort());

    const r2 = writeWf(ctx, { screen, base: r.base, summary: "drop", text: "phone\nstyle sketch\nbtn 22 21 142 65 Go\n" });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(r2.deleted.sort()).toEqual([textId, after[2]!.id].sort());
    expect(readCanvas(ctx, {}).elements.map((e) => e.id)).toEqual([btnId]);
  });

  it("rejects unsupported statements with our diagnostics and changes nothing", async () => {
    const { ctx, screen } = await open();
    writeWf(ctx, { screen, base: 0, summary: "draw", text: TEXT });
    const seq = ctx.host.get("default")!.seq;
    for (const stmt of ["use parts/x.wf", "g 10 10", "z 1"]) {
      const r = writeWf(ctx, { screen, base: seq, summary: "bad", text: `phone\n${stmt}\nbtn 20 20 140 64 New\n` });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.diagnostics.some((d) => d.kind === "unsupported" && d.severity === "error")).toBe(true);
      expect(r.formatted).toContain("-->");
    }
    expect(ctx.host.get("default")!.seq).toBe(seq);
    expect(readCanvas(ctx, {}).text).toBe(TEXT);
  });

  it("rejects any IW diagnostic, layout kinds included", async () => {
    const { ctx, screen } = await open();
    const r = writeWf(ctx, { screen, base: 0, summary: "outside", text: "phone\nbtn 300 20 500 60 A\n" });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.diagnostics.map((d) => d.kind)).toContain("outside");
    expect(r.formatted).not.toBe("");
    expect(readCanvas(ctx, {}).elements).toEqual([]);
    expect(ctx.host.get("default")!.seq).toBe(0);
  });

  it("rejects the whole write when a human changed an element it would update or delete (D11)", async () => {
    const { ctx, screen } = await open();
    writeWf(ctx, { screen, base: 0, summary: "draw", text: TEXT });
    const read = readCanvas(ctx, {});
    const [btnId, textId] = read.elements.map((e) => e.id) as [string, string];
    humanEdit(ctx, screen, btnId, (m) => m.set("x", 24));
    const seq = ctx.host.get("default")!.seq;
    // moves the human-edited button back and relabels the text: one touched element rejects all
    const r = writeWf(ctx, { screen, base: read.base, summary: "stale", text: "phone\nstyle sketch\nbtn 21 20 141 84 Go\nt 20 100 Hello there\n" });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.humanEdited).toEqual([btnId]);
    expect(r.formatted).toContain(btnId);
    expect(r.formatted).toMatch(/read_canvas/);
    expect(ctx.host.get("default")!.seq).toBe(seq);
    expect(readCanvas(ctx, {}).elements.find((e) => e.id === textId)!.props.label).toBe("Hello");
    // deleting it is rejected too; leaving it as it is (untouched) is fine
    const del = writeWf(ctx, { screen, base: read.base, summary: "del", text: "phone\nstyle sketch\nt 20 100 Hello\n" });
    expect(del.ok).toBe(false);
    const keep = writeWf(ctx, { screen, base: read.base, summary: "keep", text: "phone\nstyle sketch\nbtn 24 20 144 64 Go\nt 20 100 Hello there\n" });
    expect(keep.ok, JSON.stringify(keep)).toBe(true);
    // after a fresh read the write goes through
    const fresh = readCanvas(ctx, {});
    expect(writeWf(ctx, { screen, base: fresh.base, summary: "ok", text: "phone\nstyle sketch\nt 20 100 Hello there\n" }).ok).toBe(true);
  });

  it("writes with origin llm:<session>", async () => {
    const { ctx, screen } = await open();
    const origins: unknown[] = [];
    ctx.host.get("default")!.ydoc.on("afterTransaction", (tr) => origins.push(tr.origin));
    writeWf(ctx, { screen, base: 0, summary: "draw", text: TEXT });
    expect(origins).toEqual([originOf(ctx)]);
  });
});

/** A human tab as the server sees it: an awareness state applied from another client id. */
function fakeHuman(
  ctx: ToolContext,
  user: { id: string; name: string },
  state: { screen: string; variant?: string; selection?: string[]; dragging?: string | null },
): Awareness {
  const aw = new Awareness(new Y.Doc());
  aw.setLocalState({
    user: { ...user, color: "#2563eb", kind: "human" },
    screen: state.screen,
    variant: state.variant ?? "main",
    selection: state.selection ?? [],
    cursor: null,
    dragging: state.dragging ?? null,
  });
  applyAwarenessUpdate(ctx.host.get("default")!.sync.awareness, encodeAwarenessUpdate(aw, [aw.clientID]), "test");
  cleanup.push(async () => aw.destroy());
  return aw;
}

describe("element edits (spec 6a rule 2)", () => {
  it("stamps every transaction with seq, author and kind, whatever the origin", async () => {
    const { ctx, screen } = await open();
    const doc = ctx.host.get("default")!;
    const res = editElements(ctx, { screen, base: 0, summary: "one", ops: [add("btn", 20, 20, 100, 40, "A")] });
    const id = res.newIds[0]!.split("/")[2]!;
    expect(doc.elementEdit(screen, "main", id)).toEqual({ seq: 1, author: originOf(ctx), kind: "add" });
    expect(doc.elementEdits.get(`${screen}/main/${id}`)).toBeDefined();

    humanEdit(ctx, screen, id, (m) => m.set("x", 30));
    expect(doc.elementEdit(screen, "main", id)).toEqual({ seq: 2, author: "test", kind: "update" });
    // a nested change (props) is an update too
    doc.ydoc.transact(() => (getVariantElements(getVariant(doc.ydoc, screen)!).get(id)!.get("props") as Y.Map<unknown>).set("label", "B"), "human:ana");
    expect(doc.elementEdit(screen, "main", id)).toEqual({ seq: 3, author: "ana", kind: "update" });
    doc.ydoc.transact(() => getVariantElements(getVariant(doc.ydoc, screen)!).delete(id), "human:ana");
    expect(doc.elementEdit(screen, "main", id)).toEqual({ seq: 4, author: "ana", kind: "delete" });
    // an origin without a name is "human"
    editElements(ctx, { screen, base: 4, summary: "two", ops: [add("btn", 20, 80, 100, 40, "C")] });
    const c = listElements(getVariantElements(getVariant(doc.ydoc, screen)!))[0]!.id;
    doc.ydoc.transact(() => getVariantElements(getVariant(doc.ydoc, screen)!).get(c)!.set("y", 90));
    expect(doc.elementEdit(screen, "main", c)).toMatchObject({ author: "human", kind: "update" });
  });

  it("rejects an op on an element a human deleted after base, with current null and who did it", async () => {
    const { ctx, screen } = await open();
    const doc = ctx.host.get("default")!;
    const first = editElements(ctx, { screen, base: 0, summary: "two", ops: [add("btn", 20, 20, 100, 40, "A"), add("btn", 20, 80, 100, 40, "B")] });
    const [a, b] = first.newIds as [string, string];
    const read = readCanvas(ctx, {});
    doc.ydoc.transact(() => getVariantElements(getVariant(doc.ydoc, screen)!).delete(a.split("/")[2]!), "human:ana");
    const res = editElements(ctx, {
      screen,
      base: read.base,
      summary: "stale",
      ops: [
        { op: "update", id: a, set: { x: 5 } },
        { op: "delete", id: a },
        { op: "reorder", id: a },
        { op: "update", id: b, set: { x: 7 } },
      ],
    });
    expect(res.applied.map((x) => x.index)).toEqual([3]);
    expect(res.rejected).toHaveLength(3);
    for (const r of res.rejected) expect(r).toMatchObject({ id: a, current: null, editedBy: "ana", seq: read.base + 1 });
    expect(res.rejected[0]!.reason).toMatch(/deleted by a human/);
  });

  it("write_wf does not bring back an element a human deleted after base", async () => {
    const { ctx, screen } = await open();
    const doc = ctx.host.get("default")!;
    const first = editElements(ctx, { screen, base: 0, summary: "two", ops: [add("btn", 20, 20, 100, 40, "A"), add("btn", 20, 80, 100, 40, "B")] });
    const a = first.newIds[0]!;
    const read = readCanvas(ctx, {});
    doc.ydoc.transact(() => getVariantElements(getVariant(doc.ydoc, screen)!).delete(a.split("/")[2]!), "human:ana");
    const stale = read.text!;
    const res = writeWf(ctx, { screen, base: read.base, summary: "stale", text: stale });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.rejected).toEqual([{ id: a, current: null, editedBy: "ana", seq: read.base + 1, kind: "delete" }]);
    expect(listElements(getVariantElements(getVariant(doc.ydoc, screen)!))).toHaveLength(1);
    // after a fresh read the same text is a new element on purpose
    const fresh = writeWf(ctx, { screen, base: doc.seq, summary: "again", text: stale });
    expect(fresh.ok).toBe(true);
  });

  it("get_context defaults the fields of a peer that sent only a user", async () => {
    const { ctx } = await open();
    const peer = new Awareness(new Y.Doc());
    peer.setLocalState({ user: { id: "u-x", name: "X", color: "#000", kind: "human" } });
    applyAwarenessUpdate(ctx.host.get("default")!.sync.awareness, encodeAwarenessUpdate(peer, [peer.clientID]), "test");
    const x = getContext(ctx).online.find((u) => u.id === "u-x");
    expect(x).toMatchObject({ screen: "", variant: "", selection: [], dragging: null });
  });

  it("rejects with the current element and the editor's id after a human update", async () => {
    const { ctx, screen } = await open();
    const first = editElements(ctx, { screen, base: 0, summary: "one", ops: [add("btn", 20, 20, 100, 40, "A")] });
    const a = first.newIds[0]!;
    const read = readCanvas(ctx, {});
    ctx.host.get("default")!.ydoc.transact(() => getVariantElements(getVariant(ctx.host.get("default")!.ydoc, screen)!).get(a.split("/")[2]!)!.set("x", 99), "human:ana");
    const res = editElements(ctx, { screen, base: read.base, summary: "stale", ops: [{ op: "update", id: a, set: { x: 5 } }] });
    expect(res.rejected).toHaveLength(1);
    expect(res.rejected[0]).toMatchObject({ index: 0, op: "update", id: a, editedBy: "ana", seq: read.base + 1, current: { x: 99, type: "btn" } });
  });

  it("an LLM edit after a human edit does not hide it from an older base", async () => {
    const { ctx, screen } = await open();
    const first = editElements(ctx, { screen, base: 0, summary: "one", ops: [add("btn", 20, 20, 100, 40, "A")] });
    const a = first.newIds[0]!;
    humanEdit(ctx, screen, a, (m) => m.set("x", 99));
    editElements(ctx, { screen, base: 2, summary: "mine", ops: [{ op: "update", id: a, set: { y: 50 } }] });
    const stale = editElements(ctx, { screen, base: first.base, summary: "old", ops: [{ op: "update", id: a, set: { y: 60 } }] });
    expect(stale.rejected).toHaveLength(1);
    expect(stale.rejected[0]!.editedBy).toBe("test");
  });

  it("add with an above_id the human changed is allowed", async () => {
    const { ctx, screen } = await open();
    const first = editElements(ctx, { screen, base: 0, summary: "one", ops: [add("btn", 20, 20, 100, 40, "A")] });
    const a = first.newIds[0]!;
    humanEdit(ctx, screen, a, (m) => m.set("x", 99));
    const res = editElements(ctx, { screen, base: first.base, summary: "above", ops: [{ ...add("btn", 20, 80, 100, 40, "B"), above_id: a }] });
    expect(res.rejected).toEqual([]);
    expect(res.applied).toHaveLength(1);
  });

  it("R1: a base from another doc or the future is refused; the target doc's own index still catches human edits", async () => {
    const { ctx, screen } = await open();
    const a = editElements(ctx, { screen, base: 0, summary: "many", ops: [add("btn", 20, 20, 100, 40, "A"), add("btn", 20, 80, 100, 40, "B")] });
    for (let i = 0; i < 5; i++) editElements(ctx, { screen, base: a.base + i, summary: "more", ops: [add("t", 150, 20 + i * 30, undefined, undefined, `T${i}`)] });
    const highBase = readCanvas(ctx, {}).base;
    expect(highBase).toBeGreaterThanOrEqual(6);

    await openCanvas(ctx, { doc: "other" });
    const doc = ctx.host.get("other")!;
    const screenB = readCanvas(ctx, {}).screen;
    expect(() => editElements(ctx, { screen: screenB, base: highBase, summary: "x", ops: [add("btn", 20, 20, 100, 40, "X")] })).toThrow(/another doc or the future/);
    expect(() => writeWf(ctx, { screen: screenB, base: highBase, summary: "x", text: "phone\nstyle clean\n" })).toThrow(/another doc or the future/);
    expect(doc.seq).toBe(0);

    const first = editElements(ctx, { screen: screenB, base: 0, summary: "one", ops: [add("btn", 20, 20, 100, 40, "X")] });
    const x = first.newIds[0]!;
    const realBase = readCanvas(ctx, {}).base;
    doc.ydoc.transact(() => getVariantElements(getVariant(doc.ydoc, screenB)!).get(x.split("/")[2]!)!.set("x", 77), "human:ana");
    const res = editElements(ctx, { screen: screenB, base: realBase, summary: "stale", ops: [{ op: "update", id: x, set: { x: 5 } }] });
    expect(res.rejected[0]).toMatchObject({ id: x, editedBy: "ana" });
  });

  it("R5: LLM deletes drop their edit records; human deletes are kept but capped", async () => {
    const { ctx, screen } = await open();
    const doc = ctx.host.get("default")!;
    const first = editElements(ctx, { screen, base: 0, summary: "one", ops: [add("btn", 20, 20, 100, 40, "A")] });
    const a = first.newIds[0]!;
    expect(doc.elementEdits.size).toBe(1);
    editElements(ctx, { screen, base: first.base, summary: "gone", ops: [{ op: "delete", id: a }] });
    expect(doc.elementEdits.size).toBe(0);

    const map = getVariantElements(getVariant(doc.ydoc, screen)!);
    const total = MAX_HUMAN_DELETES + 5;
    const ids: string[] = [];
    doc.ydoc.transact(() => {
      for (let i = 0; i < total; i++) {
        const id = `e${String(i).padStart(4, "0")}`;
        ids.push(id);
        map.set(id, plainToElement({ id, type: "btn", x: 0, y: 0, w: 10, h: 10, layer: 0, order: `a${String(i).padStart(4, "0")}`, props: { flags: [] }, createdBy: "human:ana", createdAt: 0 }));
      }
    }, "human:ana");
    for (const id of ids) doc.ydoc.transact(() => map.delete(id), "human:ana");
    expect(doc.elementEdits.size).toBe(MAX_HUMAN_DELETES);
    // the newest delete is still tracked and rejects a stale op, the oldest was pruned
    const newest = ids[ids.length - 1]!;
    expect(doc.elementEdit(screen, "main", newest)).toMatchObject({ kind: "delete", author: "ana" });
    expect(doc.elementEdit(screen, "main", ids[0]!)).toBeUndefined();
    expect(doc.humanDeletedSince(screen, "main", 0)).toHaveLength(MAX_HUMAN_DELETES);
  });

  it("write_wf lists every human-edited element in its rejection", async () => {
    const { ctx, screen } = await open();
    writeWf(ctx, { screen, base: 0, summary: "draw", text: "phone\nstyle clean\nbtn 20 20 140 64 Go\nt 20 100 Hello\n" });
    const read = readCanvas(ctx, {});
    const [btnId, textId] = read.elements.map((e) => e.id) as [string, string];
    humanEdit(ctx, screen, btnId, (m) => m.set("x", 24));
    humanEdit(ctx, screen, textId, (m) => m.set("y", 120));
    const r = writeWf(ctx, { screen, base: read.base, summary: "stale", text: "phone\nstyle clean\nbtn 21 20 141 84 Go\nt 20 100 Hello there\n" });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.rejected?.map((x) => x.id)).toEqual(expect.arrayContaining([btnId, textId]));
    expect(r.rejected).toHaveLength(2);
    for (const x of r.rejected!) expect(x).toMatchObject({ editedBy: "test", current: expect.objectContaining({ type: expect.any(String) }) });
  });
});

describe("LLM presence, get_context, read_canvas scope selection", () => {
  it("sets the LLM awareness state on every tool call, selection = ids added or updated", async () => {
    const { ctx, screen } = await open();
    const doc = ctx.host.get("default")!;
    const state = () => doc.sync.awareness.getLocalState() as Record<string, unknown>;
    expect(state()).toMatchObject({ user: { id: "llm", name: "Claude", color: "#c2410c", kind: "llm" }, screen, variant: "main", selection: [], cursor: null, dragging: null });
    const t0 = state().activeAt as number;
    expect(t0).toBeGreaterThan(0);

    const res = editElements(ctx, { screen, base: 0, summary: "two", ops: [add("btn", 20, 20, 100, 40, "A"), add("btn", 20, 80, 100, 40, "B")] });
    const ids = res.newIds.map((x) => x.split("/")[2]!);
    expect(state().selection).toEqual(ids);
    expect(state().activeAt as number).toBeGreaterThanOrEqual(t0);

    editElements(ctx, { screen, base: res.base, summary: "move", ops: [{ op: "update", id: res.newIds[1]!, set: { x: 30 } }, { op: "delete", id: res.newIds[0]! }] });
    expect(state().selection).toEqual([ids[1]]);
    // a read changes screen/variant/activeAt, not the selection
    readCanvas(ctx, {});
    expect(state().selection).toEqual([ids[1]]);

    const w = writeWf(ctx, { screen, base: doc.seq, summary: "draw", text: "phone\nstyle clean\nbtn 20 20 140 64 Go\n" });
    expect(w.ok).toBe(true);
    if (!w.ok) return;
    expect(state().selection).toEqual(expect.arrayContaining(w.newIds.map((x) => x.split("/")[2]!)));
  });

  it("set_status sets working (D72); other tool calls only bump activeAt", async () => {
    const { ctx, screen } = await open();
    const doc = ctx.host.get("default")!;
    const state = () => doc.sync.awareness.getLocalState() as Record<string, unknown>;
    expect(state().working).toBe(false);
    await new Promise((r) => setTimeout(r, 5));
    const t0 = state().activeAt as number;
    expect(setStatus(ctx, { working: true, note: "drawing" })).toEqual({ working: true });
    expect(state().working).toBe(true);
    expect(state().activeAt as number).toBeGreaterThan(t0);
    const res = editElements(ctx, { screen, base: 0, summary: "one", ops: [add("btn", 20, 20, 100, 40, "A")] });
    readCanvas(ctx, {});
    getContext(ctx);
    expect(state().working).toBe(true);
    expect(state().selection).toHaveLength(1);
    expect(res.rejected).toEqual([]);
    setStatus(ctx, { working: false });
    expect(state().working).toBe(false);
    expect(state()).toMatchObject({ user: { id: "llm" }, screen, variant: "main" });
  });

  it("set_status note goes into awareness while working and is cleared when idle", async () => {
    const { ctx, screen } = await open();
    const doc = ctx.host.get("default")!;
    const state = () => doc.sync.awareness.getLocalState() as Record<string, unknown>;
    expect(state().note).toBeUndefined();
    setStatus(ctx, { working: true, note: "  drawing the header  " });
    expect(state().note).toBe("drawing the header");
    // other tool calls keep it
    editElements(ctx, { screen, base: 0, summary: "one", ops: [add("btn", 20, 20, 100, 40, "A")] });
    readCanvas(ctx, {});
    expect(state().note).toBe("drawing the header");
    // a new working without a note drops the old one
    setStatus(ctx, { working: true });
    expect(state().note).toBeUndefined();
    setStatus(ctx, { working: true, note: "again" });
    expect(state().note).toBe("again");
    setStatus(ctx, { working: false, note: "ignored" });
    expect(state().working).toBe(false);
    expect("note" in state()).toBe(false);
  });

  it("get_context lists humans and the LLM with exposed selections; lastHuman is the one who changed last", async () => {
    const { ctx, screen } = await open();
    const res = editElements(ctx, { screen, base: 0, summary: "one", ops: [add("btn", 20, 20, 100, 40, "A")] });
    const a = res.newIds[0]!;
    const bare = a.split("/")[2]!;
    const ana = fakeHuman(ctx, { id: "u-ana", name: "Ana" }, { screen, selection: [bare] });
    const bob = fakeHuman(ctx, { id: "u-bob", name: "Bob" }, { screen, dragging: bare });
    let c = getContext(ctx);
    expect(c).toMatchObject({ doc: "default", base: 1, openComments: 0, lastHuman: { id: "u-bob", name: "Bob" } });
    const by = Object.fromEntries(c.online.map((u) => [u.id, u]));
    expect(Object.keys(by).sort()).toEqual(["llm", "u-ana", "u-bob"]);
    expect(by["u-ana"]).toMatchObject({ name: "Ana", kind: "human", screen, variant: "main", selection: [a], dragging: null });
    expect(by["u-bob"]).toMatchObject({ selection: [], dragging: a });
    expect(by.llm).toMatchObject({ kind: "llm", name: "Claude", selection: [a] });

    // Ana changes her state: she is the last human now
    ana.setLocalStateField("selection", []);
    applyAwarenessUpdate(ctx.host.get("default")!.sync.awareness, encodeAwarenessUpdate(ana, [ana.clientID]), "test");
    c = getContext(ctx);
    expect(c.lastHuman).toEqual({ id: "u-ana", name: "Ana" });
    // Bob only moves his cursor: Ana stays the last human
    bob.setLocalStateField("cursor", { x: 5, y: 5 });
    applyAwarenessUpdate(ctx.host.get("default")!.sync.awareness, encodeAwarenessUpdate(bob, [bob.clientID]), "test");
    expect(getContext(ctx).lastHuman).toEqual({ id: "u-ana", name: "Ana" });
    // a human who leaves is gone
    removeAwarenessStates(ctx.host.get("default")!.sync.awareness, [ana.clientID], "test");
    expect(getContext(ctx).lastHuman).toEqual({ id: "u-bob", name: "Bob" });
    removeAwarenessStates(ctx.host.get("default")!.sync.awareness, [bob.clientID], "test");
    const alone = getContext(ctx);
    expect(alone.lastHuman).toBeNull();
    expect(alone.online.map((u) => u.id)).toEqual(["llm"]);
  });

  it("read_canvas scope selection returns only the most recent human's selected elements", async () => {
    const { ctx, screen } = await open();
    const res = editElements(ctx, { screen, base: 0, summary: "three", ops: [add("btn", 20, 20, 100, 40, "A"), add("btn", 20, 80, 100, 40, "B"), add("t", 20, 140, undefined, undefined, "C")] });
    const [a, b] = res.newIds as [string, string, string];
    // nobody online: empty list, text is still the whole screen
    const none = readCanvas(ctx, { scope: "selection" });
    expect(none.elements).toEqual([]);
    expect(none.text).toContain("btn 20 20 120 60 A");

    fakeHuman(ctx, { id: "u-ana", name: "Ana" }, { screen, selection: [a.split("/")[2]!, b.split("/")[2]!] });
    const sel = readCanvas(ctx, { scope: "selection", format: "wf" });
    expect(sel.elements.map((e) => e.id)).toEqual([a, b]);
    expect(sel.screen).toBe(screen);
    expect(sel.text).toContain("t 20 140 C");
    expect(readCanvas(ctx, { scope: "selection", format: "elements" }).text).toBeUndefined();
    // a human with an empty selection: empty list
    const bob = fakeHuman(ctx, { id: "u-bob", name: "Bob" }, { screen, selection: [] });
    expect(readCanvas(ctx, { scope: "selection" }).elements).toEqual([]);
    removeAwarenessStates(ctx.host.get("default")!.sync.awareness, [bob.clientID], "test");
    // default scope is unchanged
    expect(readCanvas(ctx, {}).elements).toHaveLength(3);
  });

  it("open_canvas returns lanUrls", async () => {
    const ctx = createContext({ port: 0, bindHost: "127.0.0.1" });
    cleanup.push(() => ctx.host.close());
    const r = await openCanvas(ctx, {});
    expect(r.lanUrls).toEqual([]);
    expect(r.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?doc=default&token=[\w-]+$/);
  });
});

describe("over MCP (in-memory transport)", () => {
  it("lists the tools and returns small JSON text", async () => {
    const ctx = createContext({ port: 0 });
    cleanup.push(() => ctx.host.close());
    const server = createMcpServer(ctx);
    const client = new Client({ name: "test", version: "0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    cleanup.push(async () => {
      await client.close();
    });

    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual([
      "checkpoint",
      "edit_elements",
      "export",
      "get_context",
      "list_comments",
      "list_element_types",
      "list_suggestions",
      "manage_parts",
      "manage_screens",
      "manage_variants",
      "open_canvas",
      "read_canvas",
      "reply_comment",
      "restore",
      "set_comment_status",
      "set_status",
      "suggest",
      "timeline",
      "undo",
      "wait_for_comments",
      "write_wf",
    ]);

    const call = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as { content: Array<{ type: string; text: string }>; isError?: boolean };
      return { isError: res.isError === true, json: res.content[0]!.text };
    };
    const opened = await call("open_canvas", {});
    expect(JSON.parse(opened.json)).toMatchObject({ doc: "default" });
    const read = JSON.parse((await call("read_canvas", {})).json) as { screen: string; base: number };
    const edit = await call("edit_elements", {
      screen: read.screen,
      base: read.base,
      summary: "x",
      ops: [{ op: "add", type: "btn", x: 20, y: 20, props: { label: "Go" } }],
    });
    expect(edit.isError).toBe(false);
    expect(JSON.parse(edit.json)).toMatchObject({ rejected: [], base: 1 });
    const bad = await call("read_canvas", { screen: "nope" });
    expect(bad.isError).toBe(true);
    expect(bad.json).toMatch(/unknown screen/);
  });
});
