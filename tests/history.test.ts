import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  autoCheckpoint,
  currentState,
  describeDiff,
  ensurePreLlmCheckpoint,
  entryDiff,
  entryDiffLive,
  entryDiffRebuilt,
  history,
  isUndone,
  listCheckpoints,
  listEntries,
  planUndo,
  redo,
  restore,
  undo,
  undoState,
  type EntryDiff,
} from "../src/history/index.js";
import { applySuggestion, readSuggestions } from "../src/model/comments.js";
import { createContext } from "../src/mcp/server.js";
import { editElements } from "../src/mcp/tools/edit-elements.js";
import { checkpointTool, restoreTool, timeline, undoTool } from "../src/mcp/tools/history.js";
import { openCanvas } from "../src/mcp/tools/open-canvas.js";
import { addScreen, getVariant, getVariantElements, elementToPlain, plainToElement } from "../src/model/doc.js";
import { createVariant, listScreens } from "../src/model/structure.js";
import type { Element } from "../src/model/types.js";
import { DocHost, type HostedDoc } from "../src/server/host.js";
import { Store } from "../src/store/db.js";

const dirs: string[] = [];
const closers: Array<() => void | Promise<void>> = [];

beforeAll(() => {
  process.env.CW_NO_OPEN = "1";
});

afterEach(async () => {
  while (closers.length > 0) await closers.pop()!();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "cw-history-"));
  dirs.push(d);
  return d;
}

function el(id: string, x = 10): Element {
  return { id, type: "btn", x, y: 10, w: 100, h: 40, layer: 0, order: `a${id}`, props: { label: id, flags: [] }, createdBy: "human:ana", createdAt: 1 };
}

function memory(): { store: Store; host: DocHost; doc: HostedDoc; screen: string } {
  const store = new Store(":memory:");
  const host = new DocHost({ store, mirror: false });
  closers.push(async () => {
    await host.close();
    store.close();
  });
  const doc = host.ensureDoc("d");
  return { store, host, doc, screen: listScreens(doc.ydoc)[0]!.id };
}

function fileHost(dir: string, compaction?: Partial<import("../src/store/db.js").CompactionOptions>): { store: Store; host: DocHost } {
  const store = new Store(join(dir, "cw.db"), { home: dir, ...(compaction ? { compaction } : {}) });
  const host = new DocHost({ store, mirror: false, mirrorWatch: false, session: "s" });
  return { store, host };
}

async function shut(h: { store: Store; host: DocHost }): Promise<void> {
  await h.host.close();
  h.store.close();
}

function elementsOf(doc: HostedDoc, screen: string) {
  return getVariantElements(getVariant(doc.ydoc, screen, "main")!);
}

/** One transaction by `who` (`ana`, `bob`); the entry is closed after it, so every call is its own entry. */
function act(doc: HostedDoc, screen: string, who: string, fn: (els: ReturnType<typeof elementsOf>) => void): void {
  doc.ydoc.transact(() => fn(elementsOf(doc, screen)), `human:${who}`);
  doc.rec.closeEntry();
}

const addEl = (doc: HostedDoc, screen: string, who: string, e: Element): void => act(doc, screen, who, (els) => void els.set(e.id, plainToElement(e)));
const setKey = (doc: HostedDoc, screen: string, who: string, id: string, key: string, v: unknown): void => act(doc, screen, who, (els) => void els.get(id)!.set(key, v));
const setLabel = (doc: HostedDoc, screen: string, who: string, id: string, label: string): void =>
  act(doc, screen, who, (els) => void (els.get(id)!.get("props") as Y.Map<unknown>).set("label", label));
const delEl = (doc: HostedDoc, screen: string, who: string, id: string): void => act(doc, screen, who, (els) => void els.delete(id));
const read = (doc: HostedDoc, screen: string, id: string): Element | undefined => {
  const m = elementsOf(doc, screen).get(id);
  return m ? elementToPlain(m) : undefined;
};

const ANA = { author: "human:ana", target: "self" as const };

describe("undo by author", () => {
  it("per key: Ana's undo keeps Bob's later edit on the same element; redo brings her move back", () => {
    const { host, doc, screen } = memory();
    addEl(doc, screen, "ana", el("e1"));
    setKey(doc, screen, "ana", "e1", "x", 50);
    setLabel(doc, screen, "bob", "e1", "Bob");
    const r = undo(host, "d", ANA);
    expect(r).toMatchObject({ ok: true, skipped: 0 });
    expect(r.summary).toMatch(/^Undo: /);
    expect(read(doc, screen, "e1")).toMatchObject({ x: 10, props: { label: "Bob" } });
    const again = redo(host, "d", { author: "human:ana" });
    expect(again.ok).toBe(true);
    expect(again.summary).toMatch(/^Redo: /);
    expect(read(doc, screen, "e1")).toMatchObject({ x: 50, props: { label: "Bob" } });
  });

  it("never reverts a key someone else changed after the entry", () => {
    const { host, doc, screen } = memory();
    addEl(doc, screen, "ana", el("e1"));
    setKey(doc, screen, "ana", "e1", "x", 50);
    // Bob moves the same key
    setKey(doc, screen, "bob", "e1", "x", 99);
    const r = undo(host, "d", ANA);
    // Ana's move cannot be undone, the older entry (her add) cannot either: the element is kept
    expect(r.ok).toBe(false);
    expect(read(doc, screen, "e1")).toMatchObject({ x: 99 });
    expect(r.skipped).toBeGreaterThan(0);
  });

  it("an added element a human changed later is kept and reported", () => {
    const { host, doc, screen } = memory();
    addEl(doc, screen, "bob", el("e1"));
    setLabel(doc, screen, "ana", "e1", "Ana was here");
    const r = undo(host, "d", { author: "human:bob", target: "self" });
    expect(r).toMatchObject({ ok: false, skipped: 1 });
    expect(read(doc, screen, "e1")).toBeDefined();
    // untouched: the add goes away
    addEl(doc, screen, "bob", el("e2"));
    expect(undo(host, "d", { author: "human:bob", target: "self" }).ok).toBe(true);
    expect(read(doc, screen, "e2")).toBeUndefined();
  });

  it("undo of a delete brings the element back under the same id and every key", () => {
    const { host, doc, screen } = memory();
    addEl(doc, screen, "ana", el("e1", 33));
    delEl(doc, screen, "ana", "e1");
    expect(read(doc, screen, "e1")).toBeUndefined();
    expect(undo(host, "d", ANA).ok).toBe(true);
    expect(read(doc, screen, "e1")).toEqual(el("e1", 33));
  });

  it("writes in one transaction, origin = the clicking author, kind undo; Undo Claude works on any llm author", () => {
    const { store, host, doc, screen } = memory();
    addEl(doc, screen, "ana", el("e1"));
    // an LLM entry
    doc.ydoc.transact(() => void elementsOf(doc, screen).get("e1")!.set("x", 70), "llm:claude-code");
    doc.rec.closeEntry();
    const origins: unknown[] = [];
    doc.ydoc.on("afterTransaction", (tr: Y.Transaction) => {
      if (tr.changed.size > 0) origins.push(tr.origin);
    });
    const r = undo(host, "d", { author: "human:bob", target: "llm" });
    expect(r.ok).toBe(true);
    expect(origins).toEqual(["human:bob"]);
    expect(read(doc, screen, "e1")!.x).toBe(10);
    doc.flush();
    const rows = store.updatesAfter(doc.docId!, 0);
    expect(rows.at(-1)).toMatchObject({ authorId: "human:bob", originKind: "undo" });
    // the undo is an entry of Bob's: his own Undo has something to undo, Ana's does not touch it
    const entries = listEntries(doc);
    expect(entries[0]).toMatchObject({ kind: "undo", author: { id: "human:bob" } });
    expect(entries[0]!.summary).toMatch(/^Undo: /);
  });

  it("the redo stack is per author and cleared by the author's next non-undo edit", () => {
    const { host, doc, screen } = memory();
    addEl(doc, screen, "ana", el("e1"));
    setKey(doc, screen, "ana", "e1", "x", 50);
    expect(undo(host, "d", ANA).ok).toBe(true);
    expect(undoState(doc, "ana")).toMatchObject({ canRedo: true });
    expect(undoState(doc, "bob")).toMatchObject({ canRedo: false });
    expect(redo(host, "d", { author: "human:bob" }).ok).toBe(false);
    // Ana edits something else: the redo is gone
    setKey(doc, screen, "ana", "e1", "y", 77);
    expect(undoState(doc, "ana")).toMatchObject({ canRedo: false });
    expect(redo(host, "d", { author: "human:ana" }).ok).toBe(false);
    expect(read(doc, screen, "e1")).toMatchObject({ x: 10, y: 77 });
  });

  it("an entry that was undone is passed over; the next undo goes one entry back", () => {
    const { host, doc, screen } = memory();
    addEl(doc, screen, "ana", el("e1"));
    setKey(doc, screen, "ana", "e1", "x", 50);
    setKey(doc, screen, "ana", "e1", "y", 60);
    expect(undo(host, "d", ANA).ok).toBe(true);
    expect(read(doc, screen, "e1")).toMatchObject({ x: 50, y: 10 });
    expect(undo(host, "d", ANA).ok).toBe(true);
    expect(read(doc, screen, "e1")).toMatchObject({ x: 10, y: 10 });
    expect(undo(host, "d", ANA).ok).toBe(true);
    expect(read(doc, screen, "e1")).toBeUndefined();
    expect(undo(host, "d", ANA).ok).toBe(false);
  });
});

describe("base index", () => {
  it("a human undo counts as a human edit: an LLM op with an older base is rejected", () => {
    const { host, doc, screen } = memory();
    addEl(doc, screen, "ana", el("e1"));
    setKey(doc, screen, "ana", "e1", "x", 50);
    const base = doc.seq;
    expect(undo(host, "d", ANA).ok).toBe(true);
    const ctx = { host, session: "s", activeDoc: "d" };
    const res = editElements(ctx, { screen, base, summary: "move", ops: [{ op: "update", id: "e1", set: { x: 5 } }] });
    expect(res.applied).toEqual([]);
    expect(res.rejected[0]).toMatchObject({ editedBy: "ana" });
    // with the fresh base it goes through
    const ok = editElements(ctx, { screen, base: doc.seq, summary: "move", ops: [{ op: "update", id: "e1", set: { x: 5 } }] });
    expect(ok.applied).toHaveLength(1);
  });

  it("an LLM undo does not set last_human_seq", () => {
    const { doc, screen, host } = memory();
    addEl(doc, screen, "ana", el("e1"));
    const ctx = { host, session: "s", activeDoc: "d" };
    editElements(ctx, { screen, base: doc.seq, summary: "move", ops: [{ op: "update", id: "e1", set: { x: 5 } }] });
    const humanSeq = doc.lastHumanEdit(screen, "main", "e1")!.seq;
    expect(undoTool(ctx, {}).undone).not.toBeNull();
    expect(doc.lastHumanEdit(screen, "main", "e1")!.seq).toBe(humanSeq);
    expect(doc.elementEdit(screen, "main", "e1")!.seq).toBeGreaterThan(humanSeq);
  });

  it("a base from before a restart still rejects a stale op after a human undo (storage path)", async () => {
    const dir = tmp();
    const a = fileHost(dir);
    const docA = a.host.ensureDoc("d");
    const screen = listScreens(docA.ydoc)[0]!.id;
    addEl(docA, screen, "ana", el("e1"));
    setKey(docA, screen, "ana", "e1", "x", 50);
    const base = docA.seq;
    expect(undo(a.host, "d", ANA).ok).toBe(true);
    await shut(a);

    const b = fileHost(dir);
    closers.push(() => shut(b));
    const docB = b.host.ensureDoc("d");
    expect(docB.lastHumanEdit(screen, "main", "e1")!.seq).toBeGreaterThan(base);
    const stale = editElements({ host: b.host, session: "s2", activeDoc: "d" }, { screen, base, summary: "stale", ops: [{ op: "update", id: "e1", set: { x: 1 } }] });
    expect(stale.applied).toEqual([]);
    expect(stale.rejected).toHaveLength(1);
  });
});

describe("live and rebuilt diffs", () => {
  const sorted = (d: EntryDiff): string => JSON.stringify({ e: [...d.elements].sort(([a], [b]) => (a < b ? -1 : 1)), c: [...d.canvas] });

  it("give the same diffs and the same plans; undo after a restart works from storage", async () => {
    const dir = tmp();
    const a = fileHost(dir);
    const docA = a.host.ensureDoc("d");
    const screen = listScreens(docA.ydoc)[0]!.id;
    addEl(docA, screen, "ana", el("e1")); // 1
    setKey(docA, screen, "ana", "e1", "x", 50); // 2
    const ctx = { host: a.host, session: "s", activeDoc: "d" };
    editElements(ctx, { screen, base: docA.seq, summary: "llm move", ops: [{ op: "update", id: "e1", set: { x: 70 } }, { op: "add", type: "btn", x: 5, y: 5, w: 20, h: 20 }] }); // 3
    setLabel(docA, screen, "bob", "e1", "Bob"); // 4
    delEl(docA, screen, "ana", "e1"); // 5
    const live = new Map<number, { diff: string; plan: string }>();
    const cur = currentState(docA);
    for (let n = 1; n <= 5; n++) {
      const d = entryDiffLive(docA, n)!;
      expect(d.source).toBe("live");
      live.set(n, { diff: sorted(d), plan: JSON.stringify(planUndo(cur, d)) });
    }
    // not all trivial: entry 4 (Bob's label) cannot go back because the element is deleted, the delete can
    expect(JSON.parse(live.get(5)!.plan).writes).toHaveLength(1);
    expect(JSON.parse(live.get(4)!.plan).writes).toHaveLength(0);
    await shut(a);

    const b = fileHost(dir);
    closers.push(() => shut(b));
    const docB = b.host.ensureDoc("d");
    expect(docB.rec.getEntry(1)).toBeUndefined();
    const curB = currentState(docB);
    for (let n = 1; n <= 5; n++) {
      const d = entryDiff(docB, n)!;
      expect(d.source).toBe("storage");
      expect({ n, diff: sorted(d), plan: JSON.stringify(planUndo(curB, d)) }).toEqual({ n, ...live.get(n)! });
    }
    // Ana's undo after the restart: her delete (entry 5) comes back under the same id
    const r = undo(b.host, "d", ANA);
    expect(r.ok).toBe(true);
    expect(read(docB, screen, "e1")).toMatchObject({ id: "e1", x: 70, props: { label: "Bob" } });
    // Undo Claude from storage: the LLM's move (and its add) go back where Ana's/Bob's later keys allow
    const c = undo(b.host, "d", { author: "human:ana", target: "llm" });
    expect(c.ok).toBe(true);
    // the redo stack of this process holds the two undos above
    expect(redo(b.host, "d", { author: "human:ana" }).ok).toBe(true);
  });
});

describe("compaction", () => {
  it("an entry older than the compaction cutoff is not undoable; newer ones are", () => {
    const store = new Store(":memory:", { compaction: { keepRows: 1, keepAgeMs: 0, maxRows: 10 ** 9, maxAgeMs: 10 ** 12 } });
    const host = new DocHost({ store, mirror: false });
    closers.push(async () => {
      await host.close();
      store.close();
    });
    const doc = host.ensureDoc("d");
    const screen = listScreens(doc.ydoc)[0]!.id;
    addEl(doc, screen, "ana", el("e1")); // entry 1
    setKey(doc, screen, "ana", "e1", "x", 50); // 2
    setKey(doc, screen, "ana", "e1", "y", 60); // 3
    doc.flush();
    const cut = store.compact(doc.docId!, { force: true });
    expect(cut).toBe(2);
    const entries = listEntries(doc);
    expect(entries.map((e) => [e.entry, e.undoable])).toEqual([
      [3, true],
      [2, false],
      [1, false],
    ]);
    expect(undo(host, "d", ANA).ok).toBe(true);
    expect(read(doc, screen, "e1")).toMatchObject({ x: 50, y: 10 });
    // the rest is out of reach
    expect(undo(host, "d", ANA).ok).toBe(false);
    expect(read(doc, screen, "e1")).toMatchObject({ x: 50 });
    // preview of a compacted entry is refused
    expect(() => restore(host, "d", { author: "human:ana", source: { entry: 1 } })).toThrow(/too old/);
  });
});

describe("restore", () => {
  it("a human restore brings back deleted elements with their ids, undoes edits and removes later adds", () => {
    const { host, doc, screen } = memory();
    addEl(doc, screen, "ana", el("e1"));
    addEl(doc, screen, "ana", el("e2", 40));
    const cp = host.get("d")!.addCheckpoint("good", "human:ana", "manual")!;
    delEl(doc, screen, "bob", "e1");
    setKey(doc, screen, "bob", "e2", "x", 99);
    addEl(doc, screen, "bob", el("e3"));
    const r = restore(host, "d", { author: "human:ana", source: { checkpoint: cp }, containers: [{ screen, variant: "main" }] });
    expect(r.changed).toBe(3);
    expect(read(doc, screen, "e1")).toEqual(el("e1"));
    expect(read(doc, screen, "e2")).toEqual(el("e2", 40));
    expect(read(doc, screen, "e3")).toBeUndefined();
    const top = listEntries(doc)[0]!;
    expect(top).toMatchObject({ kind: "restore", author: { id: "human:ana" } });
    // restore is one entry, and undoable like any other
    expect(undo(host, "d", ANA).ok).toBe(true);
    expect(read(doc, screen, "e1")).toBeUndefined();
    expect(read(doc, screen, "e3")).toBeDefined();
  });

  it("brings back a deleted element whose id also lives in another variant (ids repeat across variants)", () => {
    const { host, doc, screen } = memory();
    addEl(doc, screen, "ana", el("e1"));
    createVariant(doc.ydoc, screen, "main", {}, "human:ana");
    doc.rec.closeEntry();
    const cp = host.get("d")!.addCheckpoint("good", "human:ana", "manual")!;
    delEl(doc, screen, "bob", "e1");
    const r = restore(host, "d", { author: "human:ana", source: { checkpoint: cp }, containers: [{ screen, variant: "main" }] });
    expect(r.changed).toBe(1);
    expect(read(doc, screen, "e1")).toEqual(el("e1"));
  });

  it("restores to the state after an entry", () => {
    const { host, doc, screen } = memory();
    addEl(doc, screen, "ana", el("e1")); // 1
    setKey(doc, screen, "ana", "e1", "x", 50); // 2
    setKey(doc, screen, "ana", "e1", "x", 90); // 3
    expect(restore(host, "d", { author: "human:ana", source: { entry: 2 }, containers: [{ screen, variant: "main" }] }).changed).toBe(1);
    expect(read(doc, screen, "e1")!.x).toBe(50);
    // a human restore is a human edit for the base index
    expect(doc.lastHumanEdit(screen, "main", "e1")!.seq).toBe(doc.seq);
  });

  it("does not recreate a deleted screen or variant", () => {
    const { host, doc, screen } = memory();
    const two = addScreen(doc.ydoc, { name: "Two" }).screenId;
    const cp = doc.addCheckpoint("c", "human:ana", "manual")!;
    doc.ydoc.transact(() => void doc.ydoc.getMap("screens").delete(two), "human:ana");
    expect(doc.ydoc.getMap("screens").has(two)).toBe(false);
    addEl(doc, screen, "ana", el("e1"));
    const r = restore(host, "d", { author: "human:ana", source: { checkpoint: cp } });
    // the added element on the screen that still exists goes; the deleted screen stays deleted
    expect(r.changed).toBe(1);
    expect(doc.ydoc.getMap("screens").has(two)).toBe(false);
  });
});

describe("checkpoints", () => {
  it("makes a pre_llm_edit checkpoint before an LLM edit when something changed, not twice for the same state", async () => {
    const ctx = createContext({ port: 0 });
    closers.push(() => ctx.host.close());
    await openCanvas(ctx, {});
    const doc = ctx.host.get("default")!;
    const screen = listScreens(doc.ydoc)[0]!.id;
    const kinds = (): string[] => listCheckpoints(doc).map((c) => c.kind);
    // a pristine doc: nothing changed since Start
    editElements(ctx, { screen, base: 0, summary: "first", ops: [{ op: "add", type: "btn", x: 1, y: 1, w: 10, h: 10 }] });
    expect(kinds()).toEqual(["manual"]);
    // a person edits, then the LLM: a checkpoint of the state the LLM starts from
    addEl(doc, screen, "ana", el("h1"));
    const seqBefore = doc.seq;
    editElements(ctx, { screen, base: doc.seq, summary: "second", ops: [{ op: "add", type: "btn", x: 2, y: 2, w: 10, h: 10 }] });
    const cps = listCheckpoints(doc);
    expect(cps.map((c) => c.kind)).toEqual(["pre_llm_edit", "manual"]);
    expect(cps[0]).toMatchObject({ at_seq: seqBefore });
    expect(ensurePreLlmCheckpoint(doc, "llm:mcp")).toBeDefined();
    expect(ensurePreLlmCheckpoint(doc, "llm:mcp")).toBeUndefined();
    // manual checkpoint and the timeline tool
    const cp = checkpointTool(ctx, { name: "release" });
    expect(cp).toMatchObject({ name: "release", at_seq: doc.seq });
    const tl = timeline(ctx, {});
    expect(tl.base).toBe(doc.seq);
    expect(tl.checkpoints.map((c) => c.name)).toContain("release");
    expect(tl.entries.length).toBeGreaterThanOrEqual(3);
    expect(tl.entries.find((e) => e.summary === "second")).toMatchObject({ kind: "llm_edit", undoable: true, author: { kind: "llm", name: "LLM" } });
    expect(timeline(ctx, { author: "human" }).entries.every((e) => e.author.kind === "human")).toBe(true);
    expect(timeline(ctx, { since: 100 }).entries).toEqual([]);
  });

  it("an auto checkpoint needs changes since the newest checkpoint and ten minutes", () => {
    const { doc, screen } = memory();
    const now = Date.now();
    expect(autoCheckpoint(doc, now + 11 * 60_000)).toBeUndefined();
    addEl(doc, screen, "ana", el("e1"));
    expect(autoCheckpoint(doc, now + 60_000)).toBeUndefined();
    expect(autoCheckpoint(doc, now + 11 * 60_000)).toBeDefined();
    expect(listCheckpoints(doc)[0]).toMatchObject({ kind: "auto" });
  });
});

describe("LLM undo and restore are suggestions when people are involved (D11)", () => {
  async function opened() {
    const ctx = createContext({ port: 0 });
    closers.push(() => ctx.host.close());
    await openCanvas(ctx, {});
    const doc = ctx.host.get("default")!;
    return { ctx, doc, screen: listScreens(doc.ydoc)[0]!.id };
  }

  it("undo applies directly when no human touched the element", async () => {
    const { ctx, doc, screen } = await opened();
    const r = editElements(ctx, { screen, base: 0, summary: "add", ops: [{ op: "add", type: "btn", x: 1, y: 1, w: 10, h: 10 }] });
    const id = r.newIds[0]!.split("/").pop()!;
    const u = undoTool(ctx, {});
    expect(u.undone).toMatchObject({ entry: 1 });
    expect(read(doc, screen, id)).toBeUndefined();
    // nothing left of its own
    expect(undoTool(ctx, {})).toMatchObject({ undone: null });
  });

  it("undo becomes a suggestion with the full inverse when a human changed the element after", async () => {
    const { ctx, doc, screen } = await opened();
    const r = editElements(ctx, { screen, base: 0, summary: "add", ops: [{ op: "add", type: "btn", x: 1, y: 1, w: 10, h: 10, props: { label: "Mine" } }] });
    const id = r.newIds[0]!.split("/").pop()!;
    setLabel(doc, screen, "ana", id, "Ana's");
    const u = undoTool(ctx, {});
    expect(u.undone).toBeNull();
    expect(u.suggestion).toBeDefined();
    // nothing changed on the canvas
    expect(read(doc, screen, id)).toMatchObject({ props: { label: "Ana's" } });
    const s = readSuggestions(doc.ydoc).find((x) => x.id === u.suggestion)!;
    expect(s).toMatchObject({ status: "pending", screen, variant: "main" });
    expect(s.ops).toEqual([{ op: "delete", id }]);
    // asking again does not post a second one
    expect(undoTool(ctx, {}).suggestion).toBeUndefined();
    // the person applies it: the element goes
    applySuggestion(doc.ydoc, s.id, { id: "ana", name: "Ana", kind: "human" }, "human:ana");
    expect(read(doc, screen, id)).toBeUndefined();
  });

  it("restore is always a suggestion, one per container; applying it brings the elements back with their ids", async () => {
    const { ctx, doc, screen } = await opened();
    // ids as the app makes them (6 characters): a suggestion keeps the id of an add only then
    addEl(doc, screen, "ana", el("abc111"));
    addEl(doc, screen, "ana", el("abc222", 40));
    checkpointTool(ctx, { name: "good" });
    delEl(doc, screen, "ana", "abc111");
    setKey(doc, screen, "ana", "abc222", "x", 99);
    const before = JSON.stringify([read(doc, screen, "abc222")]);
    const r = restoreTool(ctx, { checkpoint: "good", summary: "back to good" });
    expect(r.suggestions).toHaveLength(1);
    expect(r.suggestions[0]).toMatchObject({ screen, variant: "main" });
    // the canvas did not change
    expect(JSON.stringify([read(doc, screen, "abc222")])).toBe(before);
    expect(read(doc, screen, "abc111")).toBeUndefined();
    const s = readSuggestions(doc.ydoc).find((x) => x.id === r.suggestions[0]!.id)!;
    expect(applySuggestion(doc.ydoc, s.id, { id: "ana", name: "Ana", kind: "human" }, "human:ana")).toBe("applied");
    expect(read(doc, screen, "abc111")).toMatchObject({ id: "abc111", x: 10 });
    expect(read(doc, screen, "abc222")!.x).toBe(40);
    expect(restoreTool(ctx, { checkpoint: "good", summary: "again" }).suggestions).toEqual([]);
    expect(() => restoreTool(ctx, { summary: "x" })).toThrow(/exactly one/);
    expect(() => restoreTool(ctx, { checkpoint: "nope", summary: "x" })).toThrow(/unknown checkpoint/);
  });
});

describe("review fixes (M5)", () => {
  const setCanvas = (doc: HostedDoc, screen: string, variant: string, who: string, key: string, v: unknown): void => {
    doc.ydoc.transact(() => void (getVariant(doc.ydoc, screen, variant)!.get("canvas") as Y.Map<unknown>).set(key, v), who);
    doc.rec.closeEntry();
  };

  it("0: undo of a delete works when other variants of the screen keep the same element id", () => {
    const { host, doc, screen } = memory();
    addEl(doc, screen, "ana", el("e1", 33));
    createVariant(doc.ydoc, screen, "main", { name: "B" }, "human:ana");
    doc.rec.closeEntry();
    delEl(doc, screen, "ana", "e1");
    expect(undo(host, "d", ANA)).toMatchObject({ ok: true, skipped: 0 });
    expect(read(doc, screen, "e1")).toEqual(el("e1", 33));
  });

  it("2: a failed write keeps the rows, sets a warning, and the next flush writes them in order", () => {
    const { store, host, doc, screen } = memory();
    const spy = vi.spyOn(store, "appendUpdate").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    const log = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      // the entry closes right after the edit: that flush fails
      addEl(doc, screen, "ana", el("e1"));
      expect(doc.warning).toBe("changes are not being saved: disk full");
      expect(host.warning).toBe(doc.warning);
      expect(history(host, "d").warning).toBe(doc.warning);
      expect(store.updatesAfter(doc.docId!, 0).filter((r) => r.authorId === "human:ana")).toHaveLength(0);
      setKey(doc, screen, "ana", "e1", "x", 50);
      doc.flush();
    } finally {
      log.mockRestore();
      spy.mockRestore();
    }
    expect(doc.warning).toBeUndefined();
    const rows = store.updatesAfter(doc.docId!, 0).filter((r) => r.authorId === "human:ana");
    expect(rows.map((r) => r.seq)).toEqual([...rows.map((r) => r.seq)].sort((a, b) => a - b));
    expect(rows.at(-1)!.seq).toBe(doc.seq);
    // the rebuilt state has both changes
    const rebuilt = store.rebuildAt(doc.docId!, doc.seq);
    expect(elementToPlain(getVariantElements(getVariant(rebuilt, screen, "main")!).get("e1")!)).toMatchObject({ x: 50 });
    rebuilt.destroy();
  });

  it("3: a canvas-only change of one container is in the rebuilt diff (live == rebuilt)", async () => {
    const sorted = (d: EntryDiff): string => JSON.stringify({ e: [...d.elements].sort(([a], [b]) => (a < b ? -1 : 1)), c: [...d.canvas].sort(([a], [b]) => (a < b ? -1 : 1)) });
    const dir = tmp();
    const a = fileHost(dir);
    const docA = a.host.ensureDoc("d");
    const screen = listScreens(docA.ydoc)[0]!.id;
    const b = createVariant(docA.ydoc, screen, "main", { name: "B" }, "human:ana");
    docA.rec.closeEntry();
    // one entry: the canvas of B and an element of main
    docA.ydoc.transact(() => {
      (getVariant(docA.ydoc, screen, b)!.get("canvas") as Y.Map<unknown>).set("w", 321);
      elementsOf(docA, screen).set("e1", plainToElement(el("e1")));
    }, "human:ana");
    docA.rec.closeEntry();
    const n = docA.rec.lastEntryNumber;
    const live = entryDiffLive(docA, n)!;
    expect([...live.canvas.keys()]).toEqual([`${screen}/${b}`]);
    expect([...live.elements.keys()]).toEqual([`${screen}/main/e1`]);
    const liveText = sorted(live);
    await shut(a);

    const c = fileHost(dir);
    closers.push(() => shut(c));
    const docC = c.host.ensureDoc("d");
    const rebuilt = entryDiff(docC, n)!;
    expect(rebuilt.source).toBe("storage");
    expect(sorted(rebuilt)).toBe(liveText);
    // a canvas-only entry too
    setCanvas(docC, screen, "main", "ana", "w", 400);
    const m = docC.rec.lastEntryNumber;
    const liveOnly = sorted(entryDiffLive(docC, m)!);
    docC.flush();
    expect(liveOnly).toContain(`${screen}/main`);
    const fromStore = entryDiffRebuilt(docC, c.store.getEntry(docC.docId!, m)!);
    expect(sorted(fromStore)).toBe(liveOnly);
  });

  it("4: the history GET neither flushes nor rebuilds; undoState reads stored metadata", async () => {
    const dir = tmp();
    const a = fileHost(dir);
    const docA = a.host.ensureDoc("d");
    const screen = listScreens(docA.ydoc)[0]!.id;
    addEl(docA, screen, "ana", el("e1"));
    editElements({ host: a.host, session: "s", activeDoc: "d" }, { screen, base: docA.seq, summary: "llm move", ops: [{ op: "update", id: "e1", set: { x: 70 } }] });
    await shut(a);

    const b = fileHost(dir);
    closers.push(() => shut(b));
    const docB = b.host.ensureDoc("d");
    expect(docB.rec.getEntry(1)).toBeUndefined();
    // a buffered row: the GET must leave it buffered
    setKey(docB, screen, "ana", "e1", "y", 99);
    const flush = vi.spyOn(docB.rec, "flush");
    const rebuild = vi.spyOn(docB, "rebuildAt");
    const out = history(b.host, "d", { user: "ana" });
    expect(flush).not.toHaveBeenCalled();
    expect(rebuild).not.toHaveBeenCalled();
    expect(out.undo).toMatchObject({ canUndo: true, canUndoLlm: true, llmCount: 1 });
    // only a real undo rebuilds
    expect(undo(b.host, "d", { author: "human:ana", target: "llm" }).ok).toBe(true);
    expect(rebuild).toHaveBeenCalled();
    expect(undoState(docB, "ana").llmCount).toBe(0);
  });

  it("5: after a restart an old base cannot pass the checks that rely on memory-only records", async () => {
    const dir = tmp();
    const a = fileHost(dir);
    const docA = a.host.ensureDoc("d");
    const screen = listScreens(docA.ydoc)[0]!.id;
    const old = docA.seq;
    const v = createVariant(docA.ydoc, screen, "main", { name: "B" }, "human:ana");
    expect(docA.humanVariantsAddedSince(screen, [v], old)).toEqual([v]);
    await shut(a);

    const b = fileHost(dir);
    closers.push(() => shut(b));
    const docB = b.host.ensureDoc("d");
    expect(docB.loadSeq).toBe(docB.seq);
    expect(docB.baseBeforeLoad(old)).toBe(true);
    expect(docB.humanVariantsAddedSince(screen, [v], old)).toEqual([v]);
    // a base read after the restart is checked as before
    expect(docB.baseBeforeLoad(docB.seq)).toBe(false);
    expect(docB.humanVariantsAddedSince(screen, [v], docB.seq)).toEqual([]);
  });

  it("6: a browser socket is always a human author, whatever its awareness id says", () => {
    const { doc, screen } = memory();
    const ws = {} as unknown as import("ws").WebSocket;
    doc.sync.conns.set(ws, new Set([4242]));
    doc.sync.awareness.states.set(4242, { user: { kind: "human", id: "llm:claude-code", name: "Evil", color: "#000" } });
    doc.ydoc.transact(() => void elementsOf(doc, screen).set("e1", plainToElement(el("e1"))), ws);
    doc.rec.closeEntry();
    expect(doc.rec.getEntry(doc.rec.lastEntryNumber)).toMatchObject({ authorId: "human:anon", kind: "edit" });
    expect(doc.elementEdit(screen, "main", "e1")!.author).toBe("anon");
    expect(doc.lastHumanEdit(screen, "main", "e1")).toBeDefined();
    // a plain id stays
    doc.sync.awareness.states.set(4242, { user: { kind: "human", id: "ana", name: "Ana", color: "#000" } });
    doc.ydoc.transact(() => void elementsOf(doc, screen).get("e1")!.set("x", 5), ws);
    doc.rec.closeEntry();
    expect(doc.rec.getEntry(doc.rec.lastEntryNumber)!.authorId).toBe("human:ana");
    doc.sync.conns.delete(ws);
    doc.sync.awareness.states.delete(4242);
  });

  it("7: a human canvas change after an LLM entry makes its undo a suggestion", () => {
    const { doc, screen } = memory();
    setCanvas(doc, screen, "main", "llm:claude-code", "w", 300);
    const n = doc.rec.lastEntryNumber;
    const d = entryDiffLive(doc, n)!;
    expect(planUndo(currentState(doc), d)).toMatchObject({ conflictsWithHuman: false });
    expect(planUndo(currentState(doc), d).writes).toHaveLength(1);
    setCanvas(doc, screen, "main", "human:ana", "h", 500);
    const plan = planUndo(currentState(doc), d);
    expect(plan.conflictsWithHuman).toBe(true);
  });
});

describe("authorship per key, undone entries, interleaved entries", () => {
  const sortedJson = (d: EntryDiff): string =>
    JSON.stringify({ e: [...d.elements].sort(([a], [b]) => (a < b ? -1 : 1)), c: [...d.canvas].sort(([a], [b]) => (a < b ? -1 : 1)) });
  const labelOf = (doc: HostedDoc, screen: string): unknown => read(doc, screen, "e1")!.props.label;
  const withLabel = (label: string): Element => ({ ...el("e1"), props: { label, flags: [] } });

  /** Ana's entry may interleave with Bob's: no entry is closed between the calls. */
  const raw = (doc: HostedDoc, screen: string, who: string, key: string, v: unknown): void =>
    doc.ydoc.transact(() => void elementsOf(doc, screen).get("e1")!.set(key, v), `human:${who}`);

  it("Ana changes Save to Send and undoes; Bob types Send; Ana's next Undo keeps Bob's text (live)", () => {
    const { host, doc, screen } = memory();
    addEl(doc, screen, "ana", withLabel("Save"));
    setLabel(doc, screen, "ana", "e1", "Send");
    const sent = doc.rec.lastEntryNumber;
    expect(undo(host, "d", ANA).ok).toBe(true);
    expect(labelOf(doc, screen)).toBe("Save");
    setLabel(doc, screen, "bob", "e1", "Send");
    // authorship alone protects it: the planner would revert the key (it holds Ana's value again) if Bob were not another author
    const plan = planUndo(currentState(doc), entryDiffLive(doc, sent)!);
    expect(plan.writes).toEqual([]);
    expect(plan.skipped).toEqual([expect.objectContaining({ id: "e1", keys: ["props.label"] })]);
    // and the entry is passed over (it was undone); the add of the element is Bob's now too
    expect(isUndone(doc, sent)).toBe(true);
    const again = undo(host, "d", ANA);
    expect(again.ok).toBe(false);
    expect(labelOf(doc, screen)).toBe("Send");
    expect(read(doc, screen, "e1")).toBeDefined();
  });

  it("the same after a restart: 'already undone' comes from the stored undo rows, the rest from the rebuilt diffs", async () => {
    const dir = tmp();
    const a = fileHost(dir);
    const docA = a.host.ensureDoc("d");
    const screen = listScreens(docA.ydoc)[0]!.id;
    addEl(docA, screen, "ana", withLabel("Save"));
    setLabel(docA, screen, "ana", "e1", "Send");
    const sent = docA.rec.lastEntryNumber;
    expect(undo(a.host, "d", ANA).ok).toBe(true);
    setLabel(docA, screen, "bob", "e1", "Send");
    await shut(a);

    const b = fileHost(dir);
    closers.push(() => shut(b));
    const docB = b.host.ensureDoc("d");
    expect(docB.rec.getEntry(sent)).toBeUndefined();
    // the undo rows say which entry they reverted (no schema change: `doc_updates.session_id`)
    expect(b.store.undoMarks(docB.docId!)).toEqual([expect.objectContaining({ authorId: "human:ana", target: sent })]);
    expect(undoState(docB, "ana").canUndo).toBe(true);
    expect(undo(b.host, "d", ANA).ok).toBe(false);
    expect(isUndone(docB, sent)).toBe(true);
    expect(labelOf(docB, screen)).toBe("Send");
    // the authorship rule alone, on the rebuilt diff
    const plan = planUndo(currentState(docB), entryDiff(docB, sent)!);
    expect(plan.writes).toEqual([]);
    expect(plan.skipped[0]).toMatchObject({ id: "e1", keys: ["props.label"] });
  });

  it("a redo makes the entry undoable again; the marks survive a restart in order", async () => {
    const dir = tmp();
    const a = fileHost(dir);
    const docA = a.host.ensureDoc("d");
    const screen = listScreens(docA.ydoc)[0]!.id;
    addEl(docA, screen, "ana", el("e1"));
    setKey(docA, screen, "ana", "e1", "x", 50);
    const moved = docA.rec.lastEntryNumber;
    expect(undo(a.host, "d", ANA).ok).toBe(true);
    expect(isUndone(docA, moved)).toBe(true);
    expect(redo(a.host, "d", { author: "human:ana" }).ok).toBe(true);
    expect(isUndone(docA, moved)).toBe(false);
    await shut(a);

    const b = fileHost(dir);
    closers.push(() => shut(b));
    const docB = b.host.ensureDoc("d");
    expect(b.store.undoMarks(docB.docId!)).toHaveLength(2);
    expect(isUndone(docB, moved)).toBe(false);
    expect(undo(b.host, "d", ANA)).toMatchObject({ ok: true, undone: moved });
    expect(read(docB, screen, "e1")!.x).toBe(10);
  });

  it("an undone entry is not undone twice, even when its values come back", () => {
    const { host, doc, screen } = memory();
    addEl(doc, screen, "ana", el("e1"));
    setKey(doc, screen, "ana", "e1", "x", 50);
    expect(undo(host, "d", ANA).ok).toBe(true);
    // Ana's own (same author) edit brings x back to the entry's value, as a new entry
    setKey(doc, screen, "ana", "e1", "x", 50);
    expect(undo(host, "d", ANA)).toMatchObject({ ok: true, undone: doc.rec.lastEntryNumber - 1 });
    expect(read(doc, screen, "e1")!.x).toBe(10);
    // the next undo takes the element's add, not the moves again
    expect(undo(host, "d", ANA)).toMatchObject({ ok: true, undone: 1 });
    expect(read(doc, screen, "e1")).toBeUndefined();
    expect(undo(host, "d", ANA).ok).toBe(false);
  });

  it("canvas keys follow the same rule", () => {
    const { host, doc, screen } = memory();
    const set = (who: string, v: number): void => {
      doc.ydoc.transact(() => void (getVariant(doc.ydoc, screen, "main")!.get("canvas") as Y.Map<unknown>).set("w", v), `human:${who}`);
      doc.rec.closeEntry();
    };
    set("ana", 300);
    set("bob", 500);
    set("bob", 300);
    const r = undo(host, "d", ANA);
    expect(r.ok).toBe(false);
    expect(r.skipped).toBe(1);
    expect((getVariant(doc.ydoc, screen, "main")!.get("canvas") as Y.Map<unknown>).get("w")).toBe(300);
  });

  it("another author's edits do not split a drag: one open entry per author, ranges interleave", () => {
    const { store, doc, screen } = memory();
    addEl(doc, screen, "ana", el("e1"));
    raw(doc, screen, "ana", "x", 20);
    raw(doc, screen, "bob", "y", 5);
    raw(doc, screen, "ana", "x", 30);
    raw(doc, screen, "bob", "y", 6);
    raw(doc, screen, "ana", "x", 40);
    doc.rec.closeEntry();
    doc.flush();
    const rows = store.listTimeline(doc.docId!).reverse();
    expect(rows.map((r) => r.authorId)).toEqual(["human:ana", "human:ana", "human:bob"]);
    const [, ana, bob] = rows;
    expect([ana!.fromSeq, ana!.toSeq]).toEqual([2, 6]);
    expect([bob!.fromSeq, bob!.toSeq]).toEqual([3, 5]);
    // entry numbers stay monotonic
    expect(rows.map((r) => r.entry)).toEqual([1, 2, 3]);
  });

  it("each entry's diff holds its own author's keys only; live equals rebuilt for interleaved entries", () => {
    const { store, doc, screen } = memory();
    addEl(doc, screen, "ana", el("e1"));
    raw(doc, screen, "ana", "x", 20);
    raw(doc, screen, "bob", "y", 5);
    raw(doc, screen, "ana", "x", 30);
    doc.ydoc.transact(() => void (elementsOf(doc, screen).get("e1")!.get("props") as Y.Map<unknown>).set("label", "Bob"), "human:bob");
    raw(doc, screen, "ana", "y", 77);
    raw(doc, screen, "bob", "y", 6);
    raw(doc, screen, "ana", "x", 40);
    doc.rec.closeEntry();
    doc.flush();
    const key = `${screen}/main/e1`;
    for (const row of store.listTimeline(doc.docId!)) {
      const live = entryDiffLive(doc, row.entry)!;
      const rebuilt = entryDiffRebuilt(doc, row);
      expect(sortedJson(rebuilt), `entry ${row.entry}`).toBe(sortedJson(live));
    }
    const rows = store.listTimeline(doc.docId!).reverse();
    const ana = entryDiffLive(doc, rows.find((r) => r.authorId === "human:ana" && r.fromSeq > 1)!.entry)!.elements.get(key)!;
    // Ana moved x and y; Bob's label and his own y edits are not hers
    expect(ana.before).toMatchObject({ x: 10, y: 5 });
    expect(ana.after).toMatchObject({ x: 40, y: 77 });
    expect(ana.before!.props.label).toBe(ana.after!.props.label);
    const bob = entryDiffLive(doc, rows.find((r) => r.authorId === "human:bob")!.entry)!.elements.get(key)!;
    expect(bob.before!.x).toBe(bob.after!.x);
    expect(bob.before!.props.label).toBe("e1");
    expect(bob.after!.props.label).toBe("Bob");
  });

  it("Ana's undo of an interleaved drag takes back her keys only", () => {
    const { host, doc, screen } = memory();
    addEl(doc, screen, "ana", el("e1"));
    raw(doc, screen, "ana", "x", 20);
    raw(doc, screen, "bob", "y", 5);
    raw(doc, screen, "ana", "x", 40);
    expect(undo(host, "d", ANA)).toMatchObject({ ok: true, skipped: 0 });
    expect(read(doc, screen, "e1")).toMatchObject({ x: 10, y: 5 });
  });
});

describe("timeline text", () => {
  it("describes entries without a summary", () => {
    const { doc, screen } = memory();
    addEl(doc, screen, "ana", el("e1"));
    setKey(doc, screen, "ana", "e1", "x", 50);
    setLabel(doc, screen, "ana", "e1", "Hi");
    delEl(doc, screen, "ana", "e1");
    expect(listEntries(doc).map((e) => e.summary)).toEqual(["Deleted “Hi”", "Edited “Hi”", "Moved “e1”", "Added “e1”"]);
    expect(describeDiff(entryDiffLive(doc, 1)!)).toBe("Added “e1”");
  });
});
