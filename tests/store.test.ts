import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { clientSlug, originOf } from "../src/mcp/context.js";
import { createContext, createMcpServer } from "../src/mcp/server.js";
import { editElements } from "../src/mcp/tools/edit-elements.js";
import { readCanvas } from "../src/mcp/tools/read-canvas.js";
import { getVariant, getVariantElements, listElements, plainToElement } from "../src/model/doc.js";
import { addScreen } from "../src/model/doc.js";
import { createPart, createVariant, listScreens, renameScreen } from "../src/model/structure.js";
import type { Element } from "../src/model/types.js";
import { DocHost, isValidDocName, type HostedDoc } from "../src/server/host.js";
import { LOCAL_OWNER, NotUndoable, ORIGIN_KINDS, SCHEMA_VERSION, Store, takeLock } from "../src/store/db.js";
import { generateFor } from "../src/wf/generate.js";

const dirs: string[] = [];
const closers: Array<() => void | Promise<void>> = [];

beforeAll(() => {
  process.env.CW_NO_OPEN = "1";
});

afterEach(async () => {
  vi.useRealTimers();
  while (closers.length > 0) await closers.pop()!();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "cw-store-"));
  dirs.push(d);
  return d;
}

function el(id: string, x = 10): Element {
  return { id, type: "btn", x, y: 10, w: 100, h: 40, layer: 0, order: `a${id}`, props: { label: id, flags: [] }, createdBy: "human:ana", createdAt: 1 };
}

function main(doc: HostedDoc): { screen: string; variant: string } {
  const s = listScreens(doc.ydoc)[0]!;
  return { screen: s.id, variant: s.main };
}

function addEl(doc: HostedDoc, e: Element, origin: string): void {
  const { screen, variant } = main(doc);
  doc.ydoc.transact(() => getVariantElements(getVariant(doc.ydoc, screen, variant)!).set(e.id, plainToElement(e)), origin);
}

function setX(doc: HostedDoc, id: string, x: number, origin: string): void {
  const { screen, variant } = main(doc);
  doc.ydoc.transact(() => getVariantElements(getVariant(doc.ydoc, screen, variant)!).get(id)!.set("x", x), origin);
}

function rowsOf(store: Store, name: string): Array<{ seq: number; authorId: string; originKind: string; sessionId: string | null }> {
  const meta = store.getDoc(name)!;
  return store.updatesAfter(meta.id, 0).map((r) => ({ seq: r.seq, authorId: r.authorId, originKind: r.originKind, sessionId: r.sessionId }));
}

/** A store on a file in a temp dir, and a host on it (no mirror files unless asked). */
function fileHost(dir: string, opts: { mirror?: boolean; session?: string } = {}): { store: Store; host: DocHost } {
  const store = new Store(join(dir, "cw.db"), { home: dir });
  const host = new DocHost({ store, mirror: opts.mirror ?? false, mirrorWatch: false, mirrorDebounceMs: 5, ...(opts.session ? { session: opts.session } : {}) });
  return { store, host };
}

async function shut(h: { store: Store; host: DocHost }): Promise<void> {
  await h.host.close();
  h.store.close();
}

describe("schema", () => {
  it("is spec 12 at user_version 1, with the origin kinds seeded and foreign keys on", () => {
    const store = new Store(":memory:");
    closers.push(() => store.close());
    expect(SCHEMA_VERSION).toBe(1);
    expect((store.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(1);
    expect((store.db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys).toBe(1);
    const tables = (store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map((t) => t.name);
    expect(tables).toEqual(["checkpoints", "doc_updates", "docs", "element_edits", "mirror_files", "origin_kinds", "timeline", "timeline_elements", "users"]);
    const kinds = store.db.prepare("SELECT kind, bulk FROM origin_kinds ORDER BY kind").all() as Array<{ kind: string; bulk: number }>;
    expect(kinds.map((k) => k.kind).sort()).toEqual(ORIGIN_KINDS.map((k) => k.kind).sort());
    expect(kinds.filter((k) => k.bulk === 1).map((k) => k.kind)).toEqual(["structure_delete", "variant_copy"]);
    // the columns of docs, exactly
    const cols = (store.db.prepare("PRAGMA table_info(docs)").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toEqual(["id", "owner_id", "name", "created_at", "updated_at", "last_seq", "compacted_through", "element_edits_seq", "base_state", "mirror_dir", "iw_version"]);
    expect(store.getUser(LOCAL_OWNER)).toMatchObject({ kind: "human", displayName: "Local owner" });
  });

  it("opens a file in WAL mode and does not migrate twice", () => {
    const dir = tmp();
    const file = join(dir, "cw.db");
    const a = new Store(file);
    expect((a.db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("wal");
    a.close();
    const b = new Store(file);
    closers.push(() => b.close());
    expect((b.db.prepare("SELECT COUNT(*) AS n FROM origin_kinds").get() as { n: number }).n).toBe(ORIGIN_KINDS.length);
    expect((b.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(1);
  });

  it("restricts deleting a user that has history; a soft-delete keeps the row", () => {
    const store = new Store(":memory:");
    closers.push(() => store.close());
    store.upsertUser({ id: "human:ana", kind: "human", displayName: "Ana", color: "#2563eb" });
    const doc = store.createDoc({ name: "d", baseState: Y.encodeStateAsUpdate(new Y.Doc()) });
    const update = Y.encodeStateAsUpdate(new Y.Doc());
    store.appendUpdate({
      docId: doc.id,
      seq: 1,
      update,
      authorId: "human:ana",
      originKind: "edit",
      sessionId: null,
      at: 10,
      entry: { entry: 1, authorId: "human:ana", originKind: "edit", at: 10, screenId: null, variantId: null, summary: null, fromSeq: 1 },
    });
    expect(() => store.db.exec("DELETE FROM users WHERE id = 'human:ana'")).toThrow(/FOREIGN KEY/);
    store.softDeleteUser("human:ana", 99);
    expect(store.getUser("human:ana")).toMatchObject({ displayName: "Ana", deletedAt: 99 });
    // an unknown author or origin kind is refused, and the whole append is rolled back
    expect(() =>
      store.appendUpdate({
        docId: doc.id,
        seq: 2,
        update,
        authorId: "nobody",
        originKind: "edit",
        sessionId: null,
        at: 11,
        entry: { entry: 1, authorId: "human:ana", originKind: "edit", at: 10, screenId: null, variantId: null, summary: null, fromSeq: 1 },
      }),
    ).toThrow(/FOREIGN KEY/);
    expect(store.getDocById(doc.id)!.lastSeq).toBe(1);
    expect(store.updatesAfter(doc.id, 0)).toHaveLength(1);
    // a doc delete takes its history along
    store.deleteDoc(doc.id);
    expect((store.db.prepare("SELECT COUNT(*) AS n FROM timeline").get() as { n: number }).n).toBe(0);
    expect((store.db.prepare("SELECT COUNT(*) AS n FROM doc_updates").get() as { n: number }).n).toBe(0);
  });
});

describe("seq and base across a restart", () => {
  it("keeps the seq, the element index and a stale base check", async () => {
    const dir = tmp();
    const a = fileHost(dir, { session: "s1" });
    const docA = a.host.ensureDoc("d");
    const { screen } = main(docA);
    addEl(docA, el("e1"), "human:ana");
    setX(docA, "e1", 20, "llm:claude");
    setX(docA, "e1", 30, "human:ana");
    expect(docA.seq).toBe(3);
    await shut(a);

    const b = fileHost(dir, { session: "s2" });
    closers.push(() => shut(b));
    expect(b.store.getDoc("d")).toMatchObject({ lastSeq: 3 });
    const docB = b.host.ensureDoc("d");
    expect(docB.seq).toBe(3);
    expect(getVariantElements(getVariant(docB.ydoc, screen, "main")!).get("e1")!.get("x")).toBe(30);
    expect(docB.lastHumanEdit(screen, "main", "e1")?.seq).toBe(3);
    expect(docB.elementEdit(screen, "main", "e1")?.seq).toBe(3);

    // a base from before the restart still rejects an op on an element a human changed after it
    const ctx = { host: b.host, session: "s2", activeDoc: "d" };
    const stale = editElements(ctx, { screen, base: 1, summary: "stale", ops: [{ op: "update", id: "e1", set: { x: 5 } }] });
    expect(stale.applied).toEqual([]);
    expect(stale.rejected[0]).toMatchObject({ editedBy: "ana", seq: 3 });
    const fresh = editElements(ctx, { screen, base: 3, summary: "fresh", ops: [{ op: "update", id: "e1", set: { x: 5 } }] });
    expect(fresh.applied).toHaveLength(1);
    // the seq goes on where it was
    expect(fresh.base).toBe(4);
    docB.flush();
    expect(b.store.getDoc("d")).toMatchObject({ lastSeq: 4 });
    expect(rowsOf(b.store, "d").at(-1)).toMatchObject({ seq: 4, authorId: "llm:mcp", originKind: "llm_edit", sessionId: "s2" });
  });

  it("a new doc is stored at once with a manual checkpoint Start", () => {
    const store = new Store(":memory:");
    closers.push(() => store.close());
    const host = new DocHost({ store, mirror: false });
    closers.push(() => host.close());
    const doc = host.ensureDoc("d");
    const meta = store.getDoc("d")!;
    expect(meta.ownerId).toBe(LOCAL_OWNER);
    expect(meta.lastSeq).toBe(0);
    const cps = store.listCheckpoints(meta.id);
    expect(cps).toHaveLength(1);
    expect(cps[0]).toMatchObject({ name: "Start", kind: "manual", atSeq: 0, authorId: LOCAL_OWNER });
    // the state of the checkpoint is the doc
    const copy = new Y.Doc();
    Y.applyUpdate(copy, store.getCheckpoint(meta.id, cps[0]!.id)!.state);
    expect([...copy.getMap("screens").keys()]).toEqual([...doc.ydoc.getMap("screens").keys()]);
  });
});

describe("coalescing", () => {
  it("writes one row per author burst, one entry per burst", () => {
    const store = new Store(":memory:");
    closers.push(() => store.close());
    const host = new DocHost({ store, mirror: false, session: "sess" });
    closers.push(() => host.close());
    const doc = host.ensureDoc("d");
    addEl(doc, el("e1"), "human:ana");
    setX(doc, "e1", 11, "human:ana");
    setX(doc, "e1", 12, "human:ana");
    // another author closes the burst of the first one
    setX(doc, "e1", 20, "llm:claude");
    setX(doc, "e1", 21, "llm:claude");
    doc.flush();
    const rows = rowsOf(store, "d");
    expect(rows.map((r) => [r.seq, r.authorId, r.originKind, r.sessionId])).toEqual([
      [3, "human:ana", "edit", null],
      [5, "llm:claude", "llm_edit", "sess"],
    ]);
    const meta = store.getDoc("d")!;
    expect(meta.lastSeq).toBe(5);
    const entries = store.listTimeline(meta.id).reverse();
    expect(entries.map((e) => [e.entry, e.authorId, e.fromSeq, e.toSeq])).toEqual([
      [1, "human:ana", 1, 3],
      [2, "llm:claude", 4, 5],
    ]);
    // the merged row replays to the same state
    const rebuilt = doc.rebuildAt(5);
    expect(listElements(getVariantElements(getVariant(rebuilt, main(doc).screen, "main")!)).map((e) => e.x)).toEqual([21]);
    expect(listElements(getVariantElements(getVariant(doc.rebuildAt(3), main(doc).screen, "main")!)).map((e) => e.x)).toEqual([12]);
  });

  it("writes a burst after 500 ms of idle, and starts a new entry after 2 s", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const store = new Store(":memory:");
    closers.push(() => store.close());
    const host = new DocHost({ store, mirror: false });
    closers.push(() => host.close());
    const doc = host.ensureDoc("d");
    const meta = store.getDoc("d")!;
    addEl(doc, el("e1"), "human:ana");
    setX(doc, "e1", 11, "human:ana");
    expect(store.updatesAfter(meta.id, 0)).toHaveLength(0);
    vi.advanceTimersByTime(600);
    expect(store.updatesAfter(meta.id, 0)).toHaveLength(1);
    vi.advanceTimersByTime(3000);
    setX(doc, "e1", 12, "human:ana");
    vi.advanceTimersByTime(600);
    expect(store.updatesAfter(meta.id, 0)).toHaveLength(2);
    expect(store.listTimeline(meta.id).map((e) => e.entry)).toEqual([2, 1]);
  });

  it("an MCP call is one entry with its summary, even for two updates", () => {
    const store = new Store(":memory:");
    closers.push(() => store.close());
    const host = new DocHost({ store, mirror: false });
    closers.push(() => host.close());
    const doc = host.ensureDoc("d");
    addEl(doc, el("e1"), "human:ana");
    doc.withCall("llm:claude", "llm_edit", "Move things", () => {
      setX(doc, "e1", 20, "llm:claude");
      setX(doc, "e1", 30, "llm:claude");
    });
    setX(doc, "e1", 40, "human:ana");
    doc.flush();
    const meta = store.getDoc("d")!;
    const entries = store.listTimeline(meta.id).reverse();
    // Claude's call does not split Ana's burst: every author has an entry of their own (entries interleave in seq)
    expect(entries.map((e) => [e.authorId, e.originKind, e.summary, e.fromSeq, e.toSeq])).toEqual([
      ["human:ana", "edit", null, 1, 4],
      ["llm:claude", "llm_edit", "Move things", 2, 3],
    ]);
    // the live entry keeps the before/after of the element
    const live = doc.rec.getEntry(2)!;
    const key = `${main(doc).screen}/main/e1`;
    expect(live.diff.get(key)).toMatchObject({ before: { x: 10 }, after: { x: 30 } });
  });

  it("tags the origin kinds: wf write, structure, comments, copies and deletes", () => {
    const store = new Store(":memory:");
    closers.push(() => store.close());
    const host = new DocHost({ store, mirror: false });
    closers.push(() => host.close());
    const doc = host.ensureDoc("d");
    const { screen } = main(doc);
    doc.withKind("llm_wf_write", () => addEl(doc, el("w1"), "llm:claude"));
    doc.flush();
    renameScreen(doc.ydoc, screen, "Home", "human:ana");
    doc.flush();
    const v = createVariant(doc.ydoc, screen, "main", {}, "llm:claude");
    doc.flush();
    const meta = store.getDoc("d")!;
    const kinds = rowsOf(store, "d").map((r) => r.originKind);
    expect(kinds).toEqual(["llm_wf_write", "system", "variant_copy"]);
    // the copy entry records the variant and has no timeline_elements rows
    const copy = store.listTimeline(meta.id)[0]!;
    expect(copy).toMatchObject({ screenId: screen, variantId: v });
    expect(store.entryElements(meta.id, copy.entry)).toEqual([]);
    expect(v).not.toBe("main");
  });
});

describe("write-behind and replay", () => {
  it("rebuilds element_edits and timeline_elements from the rows after element_edits_seq", async () => {
    const dir = tmp();
    const a = fileHost(dir);
    const docA = a.host.ensureDoc("d");
    const { screen } = main(docA);
    addEl(docA, el("e1"), "human:ana"); // seq 1, entry 1
    setX(docA, "e1", 20, "llm:claude"); // seq 2, entry 2
    docA.rec.closeEntry("human:ana");
    setX(docA, "e1", 30, "human:ana"); // seq 3, entry 3
    docA.flush();
    const id = a.store.getDoc("d")!.id;
    expect(a.store.getDoc("d")).toMatchObject({ lastSeq: 3, elementEditsSeq: 3 });
    expect(a.store.elementEdits(id)).toEqual([{ screenId: screen, variantId: "main", elementId: "e1", lastSeq: 3, lastAuthorId: "human:ana", lastHumanSeq: 3 }]);
    expect(a.store.entryElements(id, 2)).toEqual([{ screenId: screen, variantId: "main", elementId: "e1" }]);
    await a.host.close();
    // a crash between the two transactions: the derived tables are at seq 1 only
    a.store.db.exec("UPDATE docs SET element_edits_seq = 1");
    a.store.db.exec("UPDATE element_edits SET last_seq = 1, last_author_id = 'human:ana', last_human_seq = 1");
    a.store.db.exec("DELETE FROM timeline_elements WHERE entry > 1");
    a.store.close();

    const b = fileHost(dir);
    closers.push(() => shut(b));
    const docB = b.host.ensureDoc("d");
    expect(docB.seq).toBe(3);
    expect(getVariantElements(getVariant(docB.ydoc, screen, "main")!).get("e1")!.get("x")).toBe(30);
    expect(b.store.getDoc("d")).toMatchObject({ lastSeq: 3, elementEditsSeq: 3 });
    expect(b.store.elementEdits(id)).toEqual([{ screenId: screen, variantId: "main", elementId: "e1", lastSeq: 3, lastAuthorId: "human:ana", lastHumanSeq: 3 }]);
    expect(b.store.entryElements(id, 2)).toHaveLength(1);
    expect(b.store.entryElements(id, 3)).toHaveLength(1);
    // the replay is no new history
    expect(rowsOf(b.store, "d")).toHaveLength(3);
    expect(b.store.listTimeline(id)).toHaveLength(3);
    expect(docB.lastHumanEdit(screen, "main", "e1")?.seq).toBe(3);
  });

  it("an element delete removes its element_edits row; a structure delete removes the variant's rows", () => {
    const store = new Store(":memory:");
    closers.push(() => store.close());
    const host = new DocHost({ store, mirror: false });
    closers.push(() => host.close());
    const doc = host.ensureDoc("d");
    const { screen } = main(doc);
    const id = store.getDoc("d")!.id;
    addEl(doc, el("e1"), "human:ana");
    addEl(doc, el("e2"), "human:ana");
    doc.flush();
    expect(store.elementEdits(id).map((e) => e.elementId).sort()).toEqual(["e1", "e2"]);
    // the copy takes the rows of its source, with their seqs and authors
    const v = createVariant(doc.ydoc, screen, "main", {}, "llm:claude");
    doc.flush();
    const copied = store.elementEdits(id).filter((e) => e.variantId === v);
    expect(copied.map((e) => [e.elementId, e.lastSeq, e.lastAuthorId, e.lastHumanSeq])).toEqual([
      ["e1", 1, "human:ana", 1],
      ["e2", 2, "human:ana", 2],
    ]);
    doc.ydoc.transact(() => getVariantElements(getVariant(doc.ydoc, screen, "main")!).delete("e1"), "human:ana");
    doc.flush();
    expect(store.elementEdits(id).filter((e) => e.variantId === "main").map((e) => e.elementId)).toEqual(["e2"]);
    doc.ydoc.transact(() => (doc.ydoc.getMap<Y.Map<unknown>>("screens").get(screen)!.get("variants") as Y.Map<unknown>).delete(v), "human:ana");
    doc.flush();
    expect(store.elementEdits(id).filter((e) => e.variantId === v)).toEqual([]);
    expect(store.listTimeline(id)[0]).toMatchObject({ originKind: "structure_delete", screenId: screen, variantId: v });
  });
});

describe("compaction", () => {
  /** A doc of 12 stored rows in 4 entries of 3 (seq 1-3, 4-6, 7-9, 10-12). */
  function twelve(store: Store): { id: string; state: (n: number) => number[] } {
    store.upsertUser({ id: "human:ana", kind: "human", displayName: "Ana" });
    const y = new Y.Doc();
    const doc = store.createDoc({ name: "d", baseState: Y.encodeStateAsUpdate(y) });
    const ups: Uint8Array[] = [];
    y.on("update", (u: Uint8Array) => ups.push(u));
    for (let seq = 1; seq <= 12; seq++) {
      y.getMap("m").set(`k${seq}`, seq);
      const entry = Math.ceil(seq / 3);
      store.appendUpdate({
        docId: doc.id,
        seq,
        update: ups[seq - 1]!,
        authorId: "human:ana",
        originKind: "edit",
        sessionId: null,
        at: 1000 + seq,
        entry: { entry, authorId: "human:ana", originKind: "edit", at: 1000 + entry * 3, screenId: null, variantId: null, summary: null, fromSeq: (entry - 1) * 3 + 1 },
      });
    }
    store.writeBehind({ docId: doc.id, upToSeq: 12, ops: [], entryElements: [] });
    return { id: doc.id, state: (n) => [...store.rebuildAt(doc.id, n).getMap("m").keys()].map((k) => Number(k.slice(1))).sort((a, b) => a - b) };
  }

  it("cuts at the end of a whole entry, never past element_edits_seq", () => {
    const store = new Store(":memory:", { compaction: { maxRows: 5, keepRows: 3, keepAgeMs: 0, maxAgeMs: 10 ** 12 } });
    closers.push(() => store.close());
    const { id, state } = twelve(store);
    // the derived tables are at seq 8: the cutoff cannot pass 8, and the entry 4-6 ends at 6
    store.db.exec("UPDATE docs SET element_edits_seq = 8");
    expect(store.compact(id)).toBe(6);
    expect(store.getDocById(id)).toMatchObject({ compactedThrough: 6 });
    expect(store.updatesAfter(id, 0).map((r) => r.seq)).toEqual([7, 8, 9, 10, 11, 12]);
    // the rows before the cutoff are in base_state; the timeline stays
    expect(state(6)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(state(9)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(store.listTimeline(id)).toHaveLength(4);
    expect(() => store.rebuildAt(id, 5)).toThrow(NotUndoable);
    expect(store.loadDoc("d")!.baseState).not.toBeNull();
    // later: keep 3 rows, so the cutoff is 9, a whole entry
    store.db.exec("UPDATE docs SET element_edits_seq = 12");
    expect(store.compact(id)).toBe(9);
    expect(store.updatesAfter(id, 0).map((r) => r.seq)).toEqual([10, 11, 12]);
    expect(state(12)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    // nothing to do below the thresholds
    expect(store.compact(id)).toBeNull();
  });

  /** 12 rows, two authors, entries that interleave: Ana 1 = seq 1,3,5,7; Bob 2 = seq 2,4,6,8; Ana 3 = seq 9,10; Bob 4 = seq 11,12. */
  function interleaved(store: Store): { id: string; keys: (n: number) => number[] } {
    store.upsertUser({ id: "human:ana", kind: "human", displayName: "Ana" });
    store.upsertUser({ id: "human:bob", kind: "human", displayName: "Bob" });
    const y = new Y.Doc();
    const doc = store.createDoc({ name: "d", baseState: Y.encodeStateAsUpdate(y) });
    const ups: Uint8Array[] = [];
    y.on("update", (u: Uint8Array) => ups.push(u));
    const plan: Array<[number, string, number]> = [
      [1, "human:ana", 1], [2, "human:bob", 2], [1, "human:ana", 3], [2, "human:bob", 4], [1, "human:ana", 5], [2, "human:bob", 6],
      [1, "human:ana", 7], [2, "human:bob", 8], [3, "human:ana", 9], [3, "human:ana", 10], [4, "human:bob", 11], [4, "human:bob", 12],
    ];
    const from = new Map<number, number>();
    for (const [entry, author, seq] of plan) {
      y.getMap("m").set(`k${seq}`, seq);
      if (!from.has(entry)) from.set(entry, seq);
      store.appendUpdate({
        docId: doc.id,
        seq,
        update: ups[seq - 1]!,
        authorId: author,
        originKind: "edit",
        sessionId: null,
        at: 1000 + seq,
        entry: { entry, authorId: author, originKind: "edit", at: 1000 + entry, screenId: null, variantId: null, summary: null, fromSeq: from.get(entry)! },
      });
    }
    store.writeBehind({ docId: doc.id, upToSeq: 12, ops: [], entryElements: [] });
    return { id: doc.id, keys: (n) => [...store.rebuildAt(doc.id, n).getMap("m").keys()].map((k) => Number(k.slice(1))).sort((a, b) => a - b) };
  }

  it("never cuts inside an entry, also when entries of different authors interleave", () => {
    // by count the cutoff is 6, inside entries 1 (1-7) and 2 (2-8): nothing can be compacted
    const wide = new Store(":memory:", { compaction: { maxRows: 5, keepRows: 6, keepAgeMs: 0, maxAgeMs: 10 ** 12 } });
    closers.push(() => wide.close());
    const w = interleaved(wide);
    expect(wide.compact(w.id)).toBeNull();
    expect(wide.updatesAfter(w.id, 0)).toHaveLength(12);
    expect(wide.getDocById(w.id)).toMatchObject({ compactedThrough: 0 });

    // by count the cutoff is 9, inside entry 3 (9-10): it moves below that entry, to 8 where entries 1 and 2 end
    const store = new Store(":memory:", { compaction: { maxRows: 5, keepRows: 3, keepAgeMs: 0, maxAgeMs: 10 ** 12 } });
    closers.push(() => store.close());
    const { id, keys } = interleaved(store);
    expect(store.compact(id)).toBe(8);
    expect(store.updatesAfter(id, 0).map((r) => r.seq)).toEqual([9, 10, 11, 12]);
    expect(keys(8)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    // no entry spans the cutoff
    const spanning = store.listTimeline(id).filter((e) => e.fromSeq <= 8 && e.toSeq > 8);
    expect(spanning).toEqual([]);
    // the entries still in reach can be rebuilt from their start
    expect(store.rebuildAt(id, 8)).toBeDefined();
    expect(() => store.rebuildAt(id, 7)).toThrow(NotUndoable);
  });

  it("does nothing below the thresholds and with a young history", () => {
    const store = new Store(":memory:");
    closers.push(() => store.close());
    const { id } = twelve(store);
    expect(store.compact(id)).toBeNull();
    expect(store.updatesAfter(id, 0)).toHaveLength(12);
  });
});

describe("checkpoint retention", () => {
  it("keeps manual and pinned, the newest 20 auto, and the newest of each of the last 30 days", () => {
    const store = new Store(":memory:");
    closers.push(() => store.close());
    store.upsertUser({ id: "human:ana", kind: "human", displayName: "Ana" });
    const doc = store.createDoc({ name: "d", baseState: new Uint8Array() });
    const DAY = 24 * 3600_000;
    const T = Date.UTC(2026, 5, 15, 12, 0, 0);
    const add = (name: string, kind: "manual" | "auto" | "pre_llm_edit", at: number, pinned = false): string =>
      store.addCheckpoint({ docId: doc.id, name, authorId: "human:ana", kind, pinned, at, atSeq: 0, state: new Uint8Array([1]) });
    add("old pinned", "auto", T - 40 * DAY, true);
    add("old 1", "auto", T - 40 * DAY - 3600_000);
    add("old 2", "pre_llm_edit", T - 40 * DAY + 3600_000);
    add("manual", "manual", T - 39 * DAY);
    add("day5 early", "auto", T - 5 * DAY - 7200_000);
    add("day5 late", "pre_llm_edit", T - 5 * DAY);
    for (let i = 24; i >= 0; i--) add(`recent ${i}`, i % 2 ? "auto" : "pre_llm_edit", T - i * 60_000);
    const names = store.listCheckpoints(doc.id).map((c) => c.name);
    expect(names).toContain("old pinned");
    expect(names).toContain("manual");
    expect(names).toContain("day5 late");
    expect(names).not.toContain("day5 early");
    expect(names).not.toContain("old 1");
    expect(names).not.toContain("old 2");
    // the newest 20 of the 25 recent ones
    expect(names.filter((n) => n?.startsWith("recent"))).toHaveLength(20);
    expect(names).toContain("recent 0");
    expect(names).toContain("recent 19");
    expect(names).not.toContain("recent 20");
    expect(store.listCheckpoints(doc.id)).toHaveLength(23);
  });
});

describe("mirror files", () => {
  function mirrored(dir: string): { store: Store; host: DocHost; doc: HostedDoc; mdir: string } {
    const store = new Store(join(dir, "cw.db"), { home: dir });
    const host = new DocHost({ store, mirrorWatch: false, mirrorDebounceMs: 5 });
    const doc = host.ensureDoc("d");
    return { store, host, doc, mdir: join(dir, "mirrors", "d") };
  }

  it("writes a file per screen, variant and part; renames and deletes follow the model", async () => {
    const dir = tmp();
    const m = mirrored(dir);
    closers.push(() => shut(m));
    const { screen } = main(m.doc);
    const row = m.store.getDoc("d")!;
    expect(row.mirrorDir).toBe(m.mdir);
    expect(readdirSync(m.mdir)).toEqual(["screen-1.wf"]);
    addEl(m.doc, el("e1"), "human:ana");
    m.doc.mirror!.writeNow();
    const text = generateFor(m.doc.ydoc, screen, "main").text;
    expect(readFileSync(join(m.mdir, "screen-1.wf"), "utf8")).toBe(text);
    const files = m.store.mirrorFiles(row.id);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ screenId: screen, variantId: "main", path: join(m.mdir, "screen-1.wf"), seq: m.doc.seq });
    expect(files[0]!.hash).toMatch(/^[0-9a-f]{64}$/);

    renameScreen(m.doc.ydoc, screen, "Home", "human:ana");
    const v = createVariant(m.doc.ydoc, screen, "main", { name: "Dark" }, "human:ana");
    const part = createPart(m.doc.ydoc, { name: "Header" }, "human:ana");
    m.doc.mirror!.writeNow();
    expect(readdirSync(m.mdir).sort()).toEqual(["home.dark.wf", "home.wf", "parts"]);
    expect(readdirSync(join(m.mdir, "parts"))).toEqual(["header.wf"]);
    expect(m.store.mirrorFiles(row.id).map((f) => `${f.screenId}/${f.variantId}`).sort()).toEqual([`@part:${part}/@part`, `${screen}/${v}`, `${screen}/main`].sort());

    // a slug clash gets the id as a suffix
    const second = addScreen(m.doc.ydoc, { name: "Home" }).screenId;
    m.doc.mirror!.writeNow();
    expect(existsSync(join(m.mdir, `home-${second}.wf`))).toBe(true);

    // deleting removes the file
    m.doc.ydoc.transact(() => m.doc.ydoc.getMap("screens").delete(second), "human:ana");
    m.doc.mirror!.writeNow();
    expect(existsSync(join(m.mdir, `home-${second}.wf`))).toBe(false);
  });

  it("renaming a screen to the name of another screen keeps both files and never throws", async () => {
    const dir = tmp();
    const m = mirrored(dir);
    closers.push(() => shut(m));
    const { screen } = main(m.doc);
    const other = addScreen(m.doc.ydoc, { name: "B" }).screenId;
    m.doc.mirror!.writeNow();
    expect(readdirSync(m.mdir).sort()).toEqual(["b.wf", "screen-1.wf"]);
    const otherText = generateFor(m.doc.ydoc, other, "main").text;
    addEl(m.doc, el("e1"), "human:ana");
    m.doc.mirror!.writeNow();

    renameScreen(m.doc.ydoc, screen, "B", "human:ana");
    m.doc.mirror!.writeNow();
    // the screen that owned `b.wf` keeps it; the renamed one gets the id suffix
    expect(readdirSync(m.mdir).sort()).toEqual(["b-" + screen + ".wf", "b.wf"].sort());
    expect(readFileSync(join(m.mdir, "b.wf"), "utf8")).toBe(otherText);
    expect(readFileSync(join(m.mdir, `b-${screen}.wf`), "utf8")).toBe(generateFor(m.doc.ydoc, screen, "main").text);
    const paths = m.store.mirrorFiles(m.store.getDoc("d")!.id).map((f) => f.path);
    expect(new Set(paths).size).toBe(2);
  });

  it("a failing write in the debounce timer is logged and the process keeps running", async () => {
    const dir = tmp();
    const m = mirrored(dir);
    closers.push(() => shut(m));
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const set = vi.spyOn(m.store, "setMirrorFile").mockImplementation(() => {
      throw new Error("UNIQUE constraint failed");
    });
    try {
      addEl(m.doc, el("e1"), "human:ana");
      m.doc.mirror!.schedule();
      await new Promise((r) => setTimeout(r, 60));
      expect(err.mock.calls.some((c) => String(c[0]).includes("mirror write failed"))).toBe(true);
    } finally {
      set.mockRestore();
      err.mockRestore();
    }
  });

  it("flags a file edited outside the app, on load and on a check, and imports or ignores it", async () => {
    const dir = tmp();
    const a = mirrored(dir);
    const { screen } = main(a.doc);
    const path = join(a.mdir, "screen-1.wf");
    expect(a.doc.mirrorChanged()).toEqual([]);
    await shut(a);

    // edited while the app was off: flagged at load, and the app does not overwrite it
    const edited = "phone\nbtn 20 20 120 60 Go\n";
    writeFileSync(path, edited);
    const b = mirrored(dir);
    expect(b.doc.mirrorChanged()).toEqual([{ screen, variant: "main", path }]);
    b.doc.mirror!.writeNow();
    expect(readFileSync(path, "utf8")).toBe(edited);

    // import: a file_import change by the human; the file stays as it is
    expect(b.doc.importMirror(path, "bob")).toEqual({ ok: true });
    expect(b.doc.mirrorChanged()).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe(edited);
    const listed = listElements(getVariantElements(getVariant(b.doc.ydoc, screen, "main")!));
    expect(listed.map((e) => [e.type, e.props.label])).toEqual([["btn", "Go"]]);
    b.doc.flush();
    const last = rowsOf(b.store, "d").at(-1)!;
    expect(last).toMatchObject({ authorId: "human:bob", originKind: "file_import" });

    // an invalid text is not imported and comes back with diagnostics
    writeFileSync(path, "phone\nnotacommand 1 2 3\n");
    b.doc.mirror!.check();
    const bad = b.doc.importMirror(path, "bob");
    expect(bad.ok).toBe(false);

    // ignore: the file is written again from the model
    expect(b.doc.ignoreMirror(path)).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(generateFor(b.doc.ydoc, screen, "main").text);
    expect(b.doc.mirrorChanged()).toEqual([]);
    await shut(b);
  });
});

describe("lock fallback", () => {
  it("a second process on the same home runs in memory and every MCP result carries a warning", async () => {
    const home = tmp();
    const first = Store.open({ home });
    closers.push(() => first.close());
    expect(first.warning).toBeUndefined();
    expect(first.persistent).toBe(true);
    expect(readFileSync(join(home, "host.lock"), "utf8")).toBe(String(process.pid));

    const second = Store.open({ home });
    closers.push(() => second.close());
    expect(second.warning).toBe(`another cw process owns ${home}; this session is not saved`);
    expect(second.persistent).toBe(false);

    // the warning is in an object result, and as an extra block in the others
    const ctx = createContext({ store: second });
    closers.push(() => ctx.host.close());
    ctx.host.ensureDoc("default");
    ctx.activeDoc = "default";
    const server = createMcpServer(ctx);
    const client = new Client({ name: "Claude Code", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    closers.push(() => client.close());
    const res = (await client.callTool({ name: "get_context", arguments: {} })) as { content: Array<{ text: string }> };
    expect(JSON.parse(res.content[0]!.text).warning).toBe(second.warning);
    const list = (await client.callTool({ name: "list_comments", arguments: {} })) as { content: Array<{ text: string }> };
    expect(list.content.at(-1)!.text).toBe(`warning: ${second.warning}`);
    // the LLM author id comes from the client name
    expect(ctx.clientName).toBe("Claude Code");
    expect(originOf(ctx)).toBe("llm:claude-code");

    // nothing of the second process is on disk, the lock is released with the first
    expect(existsSync(join(home, "cw.db"))).toBe(true);
    first.close();
    const third = Store.open({ home });
    closers.push(() => third.close());
    expect(third.warning).toBeUndefined();
  });

  it("does not take over a lock whose pid is not written yet", () => {
    const home = tmp();
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "host.lock"), "");
    const store = Store.open({ home });
    closers.push(() => store.close());
    expect(store.persistent).toBe(false);
    expect(store.warning).toMatch(/another cw process owns/);
  });

  it("rejects doc names made only of dots", () => {
    for (const bad of [".", "..", "...", ""]) expect(isValidDocName(bad)).toBe(false);
    for (const good of ["a.b", ".hidden", "default", "a..b"]) expect(isValidDocName(good)).toBe(true);
  });

  it("takes over the lock of a dead process", () => {
    const home = tmp();
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "host.lock"), "2147483000");
    const store = Store.open({ home });
    closers.push(() => store.close());
    expect(store.warning).toBeUndefined();
    expect(readFileSync(join(home, "host.lock"), "utf8")).toBe(String(process.pid));
  });

  it("two processes taking over the same stale lock: only one wins", () => {
    const home = tmp();
    mkdirSync(home, { recursive: true });
    const lock = join(home, "host.lock");
    writeFileSync(lock, "2147483000");
    // we read the stale lock; before we move it, another process takes over and holds a live lock
    const other = String(process.ppid);
    const mine = takeLock(lock, {
      afterRead: () => {
        rmSync(lock);
        writeFileSync(lock, other);
      },
    });
    expect(mine).toBe(false);
    // the winner's lock is untouched and no stale-lock leftovers remain
    expect(readFileSync(lock, "utf8")).toBe(other);
    expect(readdirSync(home)).toEqual(["host.lock"]);
  });

  it("a gone stale lock is created by the taker", () => {
    const home = tmp();
    mkdirSync(home, { recursive: true });
    const lock = join(home, "host.lock");
    writeFileSync(lock, "2147483000");
    expect(takeLock(lock, { afterRead: () => rmSync(lock) })).toBe(true);
    expect(readFileSync(lock, "utf8")).toBe(String(process.pid));
    rmSync(lock);
  });
});

describe("newer schema", () => {
  it("refuses a cw.db written by a newer cw, and Store.open releases the lock", () => {
    const home = tmp();
    mkdirSync(home, { recursive: true });
    const file = join(home, "cw.db");
    const raw = new DatabaseSync(file);
    raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 4}`);
    raw.close();
    expect(() => new Store(file)).toThrow(/written by a newer cw \(schema v5\); update cw/);
    expect(() => Store.open({ home })).toThrow(/newer cw/);
    expect(existsSync(join(home, "host.lock"))).toBe(false);
    // the file was not touched
    const again = new DatabaseSync(file);
    expect((again.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION + 4);
    again.close();
  });
});

describe("base is durable (D11)", () => {
  it("the seq handed out as `base` is on disk: a new store on the same file has last_seq >= base without a close", () => {
    const dir = tmp();
    const a = fileHost(dir);
    closers.push(() => shut(a));
    const doc = a.host.ensureDoc("d");
    addEl(doc, el("e1"), "human:ana");
    setX(doc, "e1", 40, "human:ana");
    const base = doc.baseSeq;
    expect(base).toBe(doc.seq);
    // nothing else was flushed: read the file as a second process would after a crash
    const raw = new DatabaseSync(join(dir, "cw.db"));
    const last = (raw.prepare("SELECT last_seq FROM docs WHERE name = 'd'").get() as { last_seq: number }).last_seq;
    raw.close();
    expect(last).toBeGreaterThanOrEqual(base);
  });

  it("read_canvas returns a flushed base", async () => {
    const dir = tmp();
    const store = new Store(join(dir, "cw.db"), { home: dir });
    const ctx = createContext({ store, mirror: false });
    closers.push(async () => {
      await ctx.host.close();
      store.close();
    });
    const doc = ctx.host.ensureDoc("default");
    ctx.activeDoc = "default";
    addEl(doc, el("e1"), "human:ana");
    const res = readCanvas(ctx, {});
    const raw = new DatabaseSync(join(dir, "cw.db"));
    const last = (raw.prepare("SELECT last_seq FROM docs WHERE name = 'default'").get() as { last_seq: number }).last_seq;
    raw.close();
    expect(last).toBeGreaterThanOrEqual(res.base);
  });
});

describe("mirror import: 3-way merge", () => {
  function mirrored(dir: string): { store: Store; host: DocHost; doc: HostedDoc; mdir: string } {
    const store = new Store(join(dir, "cw.db"), { home: dir });
    const host = new DocHost({ store, mirrorWatch: false, mirrorDebounceMs: 5 });
    const doc = host.ensureDoc("d");
    return { store, host, doc, mdir: join(dir, "mirrors", "d") };
  }
  const labels = (doc: HostedDoc): Array<[string, string | undefined, number]> => {
    const { screen, variant } = main(doc);
    return listElements(getVariantElements(getVariant(doc.ydoc, screen, variant)!)).map((e) => [e.id, e.props.label, e.x]);
  };
  /** two buttons, written to the mirror, then the file edited outside the app (e1 renamed) */
  function edited(dir: string): { m: ReturnType<typeof mirrored>; path: string } {
    const m = mirrored(dir);
    closers.push(() => shut(m));
    addEl(m.doc, el("e1"), "human:ana");
    addEl(m.doc, el("e2", 200), "human:ana");
    m.doc.mirror!.writeNow();
    const path = join(m.mdir, "screen-1.wf");
    writeFileSync(path, readFileSync(path, "utf8").replace("e1", "Renamed1"));
    m.doc.mirror!.check();
    expect(m.doc.mirrorChanged().map((c) => c.path)).toEqual([path]);
    return { m, path };
  }

  it("applies only the file's own changes: an edit made in the app since stays", () => {
    const { m, path } = edited(tmp());
    setX(m.doc, "e2", 300, "human:bob");
    expect(m.doc.importMirror(path, "ana")).toEqual({ ok: true });
    expect(labels(m.doc)).toEqual([
      ["e1", "Renamed1", 10],
      ["e2", "e2", 300],
    ]);
    expect(m.doc.mirrorChanged()).toEqual([]);
  });

  it("an element changed in the app since is skipped and reported", () => {
    const { m, path } = edited(tmp());
    setX(m.doc, "e1", 50, "human:bob");
    const r = m.doc.importMirror(path, "ana");
    expect(r).toMatchObject({ ok: true, merged: { skipped: [{ id: "e1" }] } });
    expect(labels(m.doc)).toEqual([
      ["e1", "e1", 50],
      ["e2", "e2", 200],
    ]);
  });

  it("a compacted base needs a confirm; force replaces with the whole file", () => {
    const { m, path } = edited(tmp());
    setX(m.doc, "e2", 300, "human:bob");
    m.doc.flush();
    m.store.db.exec(`UPDATE docs SET compacted_through = ${m.doc.seq}`);
    const r = m.doc.importMirror(path, "ana");
    expect(r).toMatchObject({ ok: false, needsConfirm: true });
    expect((r as { error: string }).error).toMatch(/compacted/);
    // nothing was applied
    expect(labels(m.doc)).toEqual([
      ["e1", "e1", 10],
      ["e2", "e2", 300],
    ]);
    expect(m.doc.mirrorChanged()).toHaveLength(1);
    expect(m.doc.importMirror(path, "ana", true)).toEqual({ ok: true });
    expect(labels(m.doc).map((l) => l[1])).toEqual(["Renamed1", "e2"]);
  });

  it("renaming a screen keeps a file that was edited outside the app, listed as changed", () => {
    const { m, path } = edited(tmp());
    const { screen } = main(m.doc);
    const edit = readFileSync(path, "utf8");
    renameScreen(m.doc.ydoc, screen, "Home", "human:ana");
    m.doc.mirror!.writeNow();
    // the edited file stays untouched, the renamed screen writes its new path
    expect(readFileSync(path, "utf8")).toBe(edit);
    expect(readFileSync(join(m.mdir, "home.wf"), "utf8")).toBe(generateFor(m.doc.ydoc, screen, "main").text);
    expect(m.doc.mirrorChanged()).toEqual([{ screen, variant: "main", path }]);
    // a later check and write keep it
    m.doc.mirror!.check();
    m.doc.mirror!.writeNow();
    expect(readFileSync(path, "utf8")).toBe(edit);
    expect(m.doc.mirrorChanged().map((c) => c.path)).toEqual([path]);
  });
});

describe("author ids", () => {
  it("slugs the client name, with mcp as the fallback", () => {
    expect(clientSlug("Claude Code")).toBe("claude-code");
    expect(clientSlug("cw-e2e")).toBe("cw-e2e");
    expect(clientSlug(undefined)).toBe("mcp");
    expect(clientSlug("  !! ")).toBe("mcp");
  });

  it("a socket's user id books the update to that human", async () => {
    const store = new Store(":memory:");
    closers.push(() => store.close());
    const host = new DocHost({ store, mirror: false });
    closers.push(() => host.close());
    const doc = host.ensureDoc("d");
    const ws = {} as import("ws").WebSocket;
    doc.sync.users.set(ws, "ana-1");
    const { screen } = main(doc);
    doc.ydoc.transact(() => getVariantElements(getVariant(doc.ydoc, screen, "main")!).set("e1", plainToElement(el("e1"))), ws);
    doc.flush();
    expect(rowsOf(store, "d")[0]).toMatchObject({ authorId: "human:ana-1", originKind: "edit" });
    expect(store.getUser("human:ana-1")).toMatchObject({ kind: "human" });
    expect(doc.lastHumanEdit(screen, "main", "e1")?.author).toBe("ana-1");
  });
});
