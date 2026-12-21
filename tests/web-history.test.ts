import { describe, expect, it } from "vitest";
import {
  apiUrl,
  baseName,
  exportUrl,
  filterOptions,
  matchesFilter,
  relativeTime,
  sameTarget,
  shortcutOf,
  timelineRows,
  type HistoryCheckpoint,
  type HistoryEntry,
} from "../web/src/history";
import { menuItems } from "../web/src/Menu";

const NOW = 1_700_000_000_000;
const min = 60_000;

const entry = (n: number, who: "ana" | "bob" | "claude", agoMin: number, over: Partial<HistoryEntry> = {}): HistoryEntry => ({
  entry: n,
  author:
    who === "claude"
      ? { id: "llm:claude-code", name: "Claude", kind: "llm" }
      : { id: `human:${who}`, name: who === "ana" ? "Ana" : "Bob", kind: "human" },
  at: NOW - agoMin * min,
  screen: "s1",
  variant: "v1",
  summary: `change ${n}`,
  kind: "edit",
  undoable: true,
  ...over,
});

const cp = (id: string, name: string, kind: string, agoMin: number): HistoryCheckpoint => ({
  id,
  name,
  kind,
  at_seq: 0,
  created_at: NOW - agoMin * min,
});

describe("relativeTime", () => {
  it("just now under a minute, then min, h, d", () => {
    expect(relativeTime(NOW - 5_000, NOW)).toBe("just now");
    expect(relativeTime(NOW - 59_000, NOW)).toBe("just now");
    expect(relativeTime(NOW - 2 * min, NOW)).toBe("2 min ago");
    expect(relativeTime(NOW - 59 * min, NOW)).toBe("59 min ago");
    expect(relativeTime(NOW - 3 * 60 * min, NOW)).toBe("3 h ago");
    expect(relativeTime(NOW - 49 * 60 * min, NOW)).toBe("2 d ago");
  });

  it("a time in the future is just now; epoch seconds are accepted", () => {
    expect(relativeTime(NOW + 5 * min, NOW)).toBe("just now");
    expect(relativeTime(Math.floor((NOW - 8 * min) / 1000), NOW)).toBe("8 min ago");
  });
});

describe("filters", () => {
  const entries = [entry(4, "claude", 0), entry(3, "bob", 2), entry(2, "ana", 8), entry(1, "bob", 30)];

  it("All, each human once, then Claude", () => {
    expect(filterOptions(entries)).toEqual([
      { id: "all", label: "All" },
      { id: "human:bob", label: "Bob" },
      { id: "human:ana", label: "Ana" },
      { id: "llm", label: "Claude" },
    ]);
    expect(filterOptions([]).map((o) => o.label)).toEqual(["All", "Claude"]);
  });

  it("matches by author", () => {
    const names = (f: Parameters<typeof matchesFilter>[1]) => entries.filter((e) => matchesFilter(e, f)).map((e) => e.entry);
    expect(names("all")).toEqual([4, 3, 2, 1]);
    expect(names("llm")).toEqual([4]);
    expect(names("human:bob")).toEqual([3, 1]);
    expect(names("human:ana")).toEqual([2]);
  });
});

describe("timelineRows", () => {
  const entries = [entry(3, "claude", 0), entry(2, "ana", 8, { undoable: false }), entry(1, "bob", 30)];
  const checkpoints = [cp("c3", "Checkpoint 10:00", "auto", 5), cp("c2", "Before lunch", "manual", 20), cp("c1", "Start", "manual", 60)];

  it("merges entries and manual checkpoints, newest first, hides auto ones", () => {
    const rows = timelineRows({ entries, checkpoints }, "all", NOW);
    expect(rows.map((r) => r.summary)).toEqual(["change 3", "change 2", "Before lunch", "change 1", "Start"]);
    expect(rows.map((r) => r.dot)).toEqual(["llm", "human", "checkpoint", "human", "checkpoint"]);
  });

  it("sub lines: author and time; Start is just Checkpoint", () => {
    const rows = timelineRows({ entries, checkpoints }, "all", NOW);
    expect(rows[0]!.sub).toBe("Claude - just now");
    expect(rows[1]!.sub).toBe("Ana - 8 min ago");
    expect(rows[2]!.sub).toBe("Checkpoint - 20 min ago");
    expect(rows[4]!.sub).toBe("Checkpoint");
  });

  it("too old entries are not previewable", () => {
    const rows = timelineRows({ entries, checkpoints }, "all", NOW);
    expect(rows.map((r) => r.previewable)).toEqual([true, false, true, true, true]);
  });

  it("an author filter drops checkpoints", () => {
    expect(timelineRows({ entries, checkpoints }, "llm", NOW).map((r) => r.summary)).toEqual(["change 3"]);
    expect(timelineRows({ entries, checkpoints }, "human:bob", NOW).map((r) => r.target)).toEqual([{ entry: 1 }]);
  });

  it("targets", () => {
    const rows = timelineRows({ entries, checkpoints }, "all", NOW);
    expect(rows[2]!.target).toEqual({ checkpoint: "c2" });
    expect(sameTarget(rows[2]!.target, { checkpoint: "c2" })).toBe(true);
    expect(sameTarget(rows[2]!.target, { entry: 2 })).toBe(false);
    expect(sameTarget(null, { entry: 2 })).toBe(false);
  });
});

describe("shortcuts", () => {
  const key = (k: string, o: Partial<Parameters<typeof shortcutOf>[0]> = {}) =>
    shortcutOf({ key: k, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...o });

  it("undo and redo", () => {
    expect(key("z", { ctrlKey: true })).toBe("undo");
    expect(key("z", { metaKey: true })).toBe("undo");
    expect(key("Z", { ctrlKey: true, shiftKey: true })).toBe("redo");
    expect(key("z", { metaKey: true, shiftKey: true })).toBe("redo");
    expect(key("y", { ctrlKey: true })).toBe("redo");
  });

  it("nothing else", () => {
    expect(key("z")).toBeUndefined();
    expect(key("y", { metaKey: true })).toBeUndefined();
    expect(key("d", { ctrlKey: true })).toBeUndefined();
    expect(key("z", { ctrlKey: true, altKey: true })).toBeUndefined();
  });
});

describe("urls", () => {
  const s = { docId: "my doc", token: "t k" };

  it("carry the token and the doc", () => {
    expect(apiUrl(s, "history", { user: "u1" })).toBe("/api/docs/my%20doc/history?token=t+k&user=u1");
    expect(exportUrl(s, "png", "s1", "v1")).toBe("/api/docs/my%20doc/export?token=t+k&format=png&screen=s1&variant=v1");
  });

  it("skips undefined params", () => {
    expect(apiUrl(s, "undo", { user: undefined })).toBe("/api/docs/my%20doc/undo?token=t+k");
  });

  it("baseName", () => {
    expect(baseName("/home/x/.cw/mirrors/d/home.wf")).toBe("home.wf");
    expect(baseName("a\\b\\c.wf")).toBe("c.wf");
  });
});

describe("menu items (D89, M5)", () => {
  it("desktop: Timeline and Export live, Share still disabled", () => {
    const items = menuItems(false);
    expect(items.map((i) => i.id)).toEqual(["board", "variants", "parts", "wf", "timeline", "export", "share"]);
    expect(items.filter((i) => i.soon).map((i) => i.id)).toEqual(["share"]);
  });

  it("phone: Timeline and Undo my last change live", () => {
    const items = menuItems(true);
    expect(items.find((i) => i.id === "undo")?.label).toBe("Undo my last change");
    expect(items.find((i) => i.id === "timeline")?.soon).toBeUndefined();
    expect(items.some((i) => i.soon)).toBe(false);
    expect(items.some((i) => i.id === "share")).toBe(false);
  });
});
