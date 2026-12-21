import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { getVariant, getVariantElements, plainToElement } from "../src/model/doc.js";
import { listScreens } from "../src/model/structure.js";
import type { Element } from "../src/model/types.js";
import { DocHost, type HostedDoc } from "../src/server/host.js";

const cleanup: Array<() => Promise<void> | void> = [];

beforeAll(() => {
  process.env.CW_NO_OPEN = "1";
});

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

function el(id: string, x = 10): Element {
  return { id, type: "btn", x, y: 10, w: 100, h: 40, layer: 0, order: `a${id}`, props: { label: id, flags: [] }, createdBy: "human:ana", createdAt: 1 };
}

async function started(): Promise<{ host: DocHost; doc: HostedDoc; screen: string; base: string; token: string }> {
  const host = new DocHost({ port: 0, bindHost: "127.0.0.1", mirror: false });
  const doc = host.ensureDoc("d");
  const http = await host.ensureServer();
  cleanup.push(() => host.close());
  return { host, doc, screen: listScreens(doc.ydoc)[0]!.id, base: `http://127.0.0.1:${http.port}`, token: http.token };
}

function act(doc: HostedDoc, screen: string, who: string, fn: (els: ReturnType<typeof getVariantElements>) => void): void {
  doc.ydoc.transact(() => fn(getVariantElements(getVariant(doc.ydoc, screen, "main")!)), `human:${who}`);
  doc.rec.closeEntry();
}

describe("history HTTP API (plan M5 section 2)", () => {
  it("needs the token and the right method", async () => {
    const { base, token } = await started();
    expect((await fetch(`${base}/api/docs/d/history`)).status).toBe(403);
    expect((await fetch(`${base}/api/docs/d/history?token=nope`)).status).toBe(403);
    expect((await fetch(`${base}/api/docs/d/undo?token=${token}`)).status).toBe(405);
    expect((await fetch(`${base}/api/docs/d/history?token=${token}`, { method: "POST" })).status).toBe(405);
    expect((await fetch(`${base}/api/docs/nope/history?token=${token}`)).status).toBe(404);
    expect((await fetch(`${base}/api/docs/d/bogus?token=${token}`)).status).toBe(404);
  });

  it("history, undo, redo, checkpoint, preview, restore", async () => {
    const { doc, screen, base, token } = await started();
    const url = (p: string, q = ""): string => `${base}/api/docs/d/${p}?token=${token}${q}`;
    const post = async (p: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> => {
      const r = await fetch(url(p), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: r.status, json: (await r.json()) as Record<string, unknown> };
    };
    const get = async (p: string, q = ""): Promise<Record<string, unknown>> => (await (await fetch(url(p, q))).json()) as Record<string, unknown>;

    act(doc, screen, "ana", (els) => void els.set("e1", plainToElement(el("e1"))));
    act(doc, screen, "ana", (els) => void els.get("e1")!.set("x", 50));
    // an LLM edit
    doc.ydoc.transact(() => void getVariantElements(getVariant(doc.ydoc, screen, "main")!).get("e1")!.set("y", 70), "llm:claude");
    doc.rec.closeEntry();

    let h = (await get("history", "&user=ana")) as {
      entries: Array<{ entry: number; kind: string; author: { id: string; kind: string }; undoable: boolean }>;
      checkpoints: Array<{ id: string; name: string; kind: string }>;
      undo: { canUndo: boolean; canRedo: boolean; llmCount: number; canUndoLlm: boolean };
      mirrorChanged: unknown[];
    };
    expect(h.entries.map((e) => e.entry)).toEqual([3, 2, 1]);
    expect(h.entries[0]).toMatchObject({ kind: "llm_edit", author: { id: "llm:claude", kind: "llm" }, undoable: true });
    expect(h.checkpoints.map((c) => c.name)).toEqual(["Start"]);
    expect(h.undo).toEqual({ canUndo: true, canRedo: false, llmCount: 1, canUndoLlm: true });
    expect(h.mirrorChanged).toEqual([]);
    // without a user only the Claude numbers
    expect(((await get("history")) as typeof h).undo).toMatchObject({ canUndo: false, canUndoLlm: true });

    // undo self (Ana's move), then redo
    expect(await post("undo", { user: "ana", target: "self" })).toMatchObject({ status: 200, json: { ok: true, skipped: 0 } });
    expect(getVariantElements(getVariant(doc.ydoc, screen, "main")!).get("e1")!.get("x")).toBe(10);
    h = (await get("history", "&user=ana")) as typeof h;
    expect(h.undo.canRedo).toBe(true);
    expect(await post("redo", { user: "ana" })).toMatchObject({ json: { ok: true } });
    expect(getVariantElements(getVariant(doc.ydoc, screen, "main")!).get("e1")!.get("x")).toBe(50);
    expect(((await post("redo", { user: "ana" })).json as { ok: boolean }).ok).toBe(false);

    // undo Claude
    expect((await post("undo", { user: "bob", target: "llm" })).json).toMatchObject({ ok: true });
    expect(getVariantElements(getVariant(doc.ydoc, screen, "main")!).get("e1")!.get("y")).toBe(10);
    expect((await post("undo", { user: "bob", target: "llm" })).json).toMatchObject({ ok: false });
    expect((await post("undo", { target: "self" })).status).toBe(400);
    expect((await post("undo", { user: "ana", target: "x" })).status).toBe(400);

    // checkpoint: default name Checkpoint HH:MM, or the given one
    const cp = (await post("checkpoint", { user: "ana" })).json as { id: string };
    expect(cp.id).toBeTruthy();
    const named = (await post("checkpoint", { user: "ana", name: "Before delete" })).json as { id: string };
    h = (await get("history", "&user=ana")) as typeof h;
    expect(h.checkpoints.find((c) => c.id === cp.id)!.name).toMatch(/^Checkpoint \d\d:\d\d$/);
    expect(h.checkpoints.find((c) => c.id === named.id)!.name).toBe("Before delete");

    // preview of a checkpoint and of an entry; a missing variant
    const pv = (await get("preview", `&checkpoint=${named.id}&screen=${screen}&variant=main`)) as { wf: string; exists: boolean; style: string; canvas: { w: number; h: number } };
    expect(pv.exists).toBe(true);
    expect(pv.wf).toContain("e1");
    expect(pv.style).toBe("clean");
    expect(pv.canvas.w).toBeGreaterThan(0);
    const first = (await get("preview", `&entry=1&screen=${screen}&variant=main`)) as { wf: string; exists: boolean };
    expect(first.exists).toBe(true);
    expect(first.wf).toContain("e1");
    expect(((await get("preview", `&entry=1&screen=gone&variant=main`)) as { exists: boolean }).exists).toBe(false);
    expect((await fetch(url("preview", `&screen=${screen}&variant=main`))).status).toBe(400);
    expect((await fetch(url("preview", `&entry=99&screen=${screen}&variant=main`))).status).toBe(404);

    // delete, restore the checkpoint
    act(doc, screen, "ana", (els) => void els.delete("e1"));
    const r = await post("restore", { user: "ana", checkpoint: named.id, screen, variant: "main" });
    expect(r).toMatchObject({ status: 200, json: { ok: true, changed: 1 } });
    expect(getVariantElements(getVariant(doc.ydoc, screen, "main")!).has("e1")).toBe(true);
    expect((await post("restore", { user: "ana", screen, variant: "main" })).status).toBe(400);
  });

  it("export downloads svg, png and wf; mirror answers", async () => {
    const { doc, screen, base, token } = await started();
    act(doc, screen, "ana", (els) => void els.set("e1", plainToElement(el("e1"))));
    const ex = (q: string): Promise<Response> => fetch(`${base}/api/docs/d/export?token=${token}&${q}`);
    const svg = await ex("format=svg");
    expect(svg.status).toBe(200);
    expect(svg.headers.get("content-type")).toBe("image/svg+xml");
    expect(svg.headers.get("content-disposition")).toMatch(/^attachment; filename="screen-1\.svg"$/);
    expect(await svg.text()).toContain("<svg");
    const png = await ex(`format=png&screen=${screen}&variant=main`);
    expect(png.headers.get("content-disposition")).toMatch(/\.png"$/);
    expect([...new Uint8Array(await png.arrayBuffer()).slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    const wf = await ex("format=wf");
    expect(wf.headers.get("content-disposition")).toMatch(/\.wf"$/);
    expect(await wf.text()).toContain("e1");
    expect((await ex("format=pdf")).status).toBe(400);
    expect((await ex("format=svg&screen=nope")).status).toBe(404);

    const mirror = await fetch(`${base}/api/docs/d/mirror?token=${token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user: "ana", path: "/etc/passwd", action: "import" }),
    });
    expect(mirror.status).toBe(200);
    expect(((await mirror.json()) as { ok: boolean }).ok).toBe(false);
  });
});
