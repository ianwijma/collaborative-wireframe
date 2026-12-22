import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type * as Y from "yjs";
import { PART_VARIANT, partContainerId } from "../model/doc.js";
import { listParts, listScreens } from "../model/structure.js";
import { generateFor } from "../wf/generate.js";
import type { Store } from "./db.js";

/** A mirror file whose content no longer matches what the app wrote (edited outside the app). */
export interface MirrorChange {
  screen: string;
  variant: string;
  /** set for a part file (`screen` is then `@part:<id>`) */
  part?: string;
  /** absolute path */
  path: string;
}

interface Target {
  screen: string;
  variant: string;
  part?: string;
  path: string;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** File-name part of a name: lowercase letters and digits, `-` between; never empty. */
export function slug(name: string, fallback: string): string {
  const s = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return s === "" ? fallback : s;
}

let iwVersionCache: string | null | undefined;

/** Version of the IW package the mirrors are generated with (D54); null when it cannot be found (published bundle). */
export function iwVersion(): string | null {
  if (iwVersionCache !== undefined) return iwVersionCache;
  iwVersionCache = null;
  try {
    let dir = dirname(fileURLToPath(import.meta.resolve("@ianwijma/instant-wireframe/svg")));
    for (let i = 0; i < 6; i++) {
      const p = join(dir, "package.json");
      if (existsSync(p)) {
        const pkg = JSON.parse(readFileSync(p, "utf8")) as { name?: string; version?: string };
        if (pkg.name === "@ianwijma/instant-wireframe" && pkg.version) {
          iwVersionCache = pkg.version;
          break;
        }
      }
      dir = dirname(dir);
    }
  } catch {
    // no linked package
  }
  return iwVersionCache;
}

export interface MirrorOptions {
  store: Store;
  docId: string;
  docName: string;
  ydoc: Y.Doc;
  /** the data dir; files go to `<root>/mirrors/<doc>/` */
  root: string;
  /** the seq the host is at (stored as `synced_update_seq`) */
  seq: () => number;
  /** default 1000 ms */
  debounceMs?: number;
  /** default true: `fs.watch` the mirror dir */
  watch?: boolean;
  /** called when the set of changed files may have changed */
  onChange?: () => void;
}

/** Spec 12: generated `.wf` files per screen/variant (and `parts/`), debounced, with a content hash per file. */
export class Mirror {
  readonly dir: string;
  private readonly o: MirrorOptions;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private watcher: FSWatcher | undefined;
  private watchTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly flagged = new Map<string, MirrorChange>();
  /** edited files whose screen was renamed or deleted: never deleted or overwritten, still listed as changed */
  private readonly orphans = new Map<string, MirrorChange>();
  private disposed = false;

  constructor(o: MirrorOptions) {
    this.o = o;
    this.dir = join(o.root, "mirrors", o.docName);
    o.store.setMirror(o.docId, this.dir, iwVersion());
  }

  /** Writes what is missing or outdated, flags files edited outside the app, starts the file watch. */
  start(): void {
    mkdirSync(this.dir, { recursive: true });
    this.check();
    this.writeNow();
    if (this.o.watch !== false) {
      try {
        this.watcher = watch(this.dir, { recursive: true }, () => {
          clearTimeout(this.watchTimer);
          this.watchTimer = setTimeout(() => {
            if (this.disposed) return;
            this.check();
            this.o.onChange?.();
          }, 150);
          this.watchTimer.unref();
        });
        this.watcher.on("error", () => undefined);
        this.watcher.unref();
      } catch {
        // no file watch here (the check on load and on every write still runs)
      }
    }
  }

  /** The model changed: write the files in `debounceMs`. */
  schedule(): void {
    if (this.disposed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      try {
        this.writeNow();
      } catch (e) {
        // a timer must never take the process down: the next change writes again
        process.stderr.write(`cw: mirror write failed: ${e instanceof Error ? e.message : String(e)}\n`);
      }
    }, this.o.debounceMs ?? 1000);
    this.timer.unref();
  }

  /** Every file the model should have, with its path. Slug clashes get `-<id>`. */
  targets(): Target[] {
    // a container that already owns a file name keeps it; the clashing one gets the stable `-<id>` suffix
    const owned = new Map<string, string>();
    try {
      for (const r of this.o.store.mirrorFiles(this.o.docId)) owned.set(r.path, `${r.screenId}/${r.variantId}`);
    } catch {
      // no rows to go by: the plain order decides
    }
    interface Item {
      screen: string;
      variant: string;
      part?: string;
      base: string;
      id: string;
      dir: string;
      path?: string;
    }
    const items: Item[] = [];
    for (const s of listScreens(this.o.ydoc)) {
      const sslug = slug(s.name, "screen");
      for (const v of s.variants) {
        items.push(
          v.id === s.main
            ? { screen: s.id, variant: v.id, base: sslug, id: s.id, dir: this.dir }
            : { screen: s.id, variant: v.id, base: `${sslug}.${slug(v.name, "variant")}`, id: `${s.id}-${v.id}`, dir: this.dir },
        );
      }
    }
    for (const p of listParts(this.o.ydoc)) {
      items.push({ screen: partContainerId(p.id), variant: PART_VARIANT, part: p.id, base: slug(p.name, "part"), id: p.id, dir: join(this.dir, "parts") });
    }
    const used = new Set<string>(this.orphans.keys());
    const claim = (it: Item): void => {
      let name = it.base;
      if (used.has(join(it.dir, `${name}.wf`))) name = `${it.base}-${it.id}`;
      for (let i = 2; used.has(join(it.dir, `${name}.wf`)); i++) name = `${it.base}-${it.id}-${i}`;
      it.path = join(it.dir, `${name}.wf`);
      used.add(it.path);
    };
    // first the containers that already own their plain name, then the rest in document order
    for (const it of items) if (owned.get(join(it.dir, `${it.base}.wf`)) === `${it.screen}/${it.variant}`) claim(it);
    for (const it of items) if (it.path === undefined) claim(it);
    return items.map((it) => ({ screen: it.screen, variant: it.variant, ...(it.part !== undefined ? { part: it.part } : {}), path: it.path! }));
  }

  private hashOf(path: string): string | undefined {
    try {
      return sha256(readFileSync(path, "utf8"));
    } catch {
      return undefined;
    }
  }

  /** Hashes the files and flags the ones that differ from what the app wrote. Returns the flagged list. */
  check(): MirrorChange[] {
    const rows = new Map(this.o.store.mirrorFiles(this.o.docId).map((r) => [`${r.screenId}/${r.variantId}`, r]));
    this.flagged.clear();
    for (const p of [...this.orphans.keys()]) if (!existsSync(p)) this.orphans.delete(p);
    for (const t of this.targets()) {
      const row = rows.get(`${t.screen}/${t.variant}`);
      if (!row || row.path !== t.path) continue;
      const h = this.hashOf(row.path);
      if (h !== undefined && h !== row.hash) {
        this.flagged.set(row.path, { screen: t.screen, variant: t.variant, ...(t.part ? { part: t.part } : {}), path: row.path });
      }
    }
    return this.changed();
  }

  /** Files edited outside the app, waiting for Import or Ignore. */
  changed(): MirrorChange[] {
    return [...this.flagged.values(), ...this.orphans.values()];
  }

  /** Writes every file whose text changed, renames/removes the ones of renamed or deleted screens. A flagged file is left alone. */
  writeNow(): void {
    if (this.disposed || this.o.store.isClosed) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    const store = this.o.store;
    const rows = new Map(store.mirrorFiles(this.o.docId).map((r) => [`${r.screenId}/${r.variantId}`, r]));
    const wanted = this.targets();
    const keys = new Set<string>();
    const seq = this.o.seq();
    // First release every file that moves (rename, new slug) or whose container is gone: its path may be the new
    // path of another container, and `mirror_files.path` is unique. A file is never written over another row's file.
    const wantedPath = new Map(wanted.map((t) => [`${t.screen}/${t.variant}`, t.path]));
    for (const [key, row] of rows) {
      const to = wantedPath.get(key);
      if (to === row.path) continue;
      this.releaseFile(row);
      rows.delete(key);
    }
    for (const t of wanted) {
      const key = `${t.screen}/${t.variant}`;
      keys.add(key);
      const row = rows.get(key);
      const flagged = row && row.path === t.path && this.flagged.has(t.path);
      if (flagged) continue;
      let text: string;
      try {
        text = generateFor(this.o.ydoc, t.screen, t.variant).text;
      } catch {
        continue;
      }
      const hash = sha256(text);
      const onDisk = this.hashOf(t.path);
      if (row && row.path === t.path && row.hash === hash && onDisk === hash) continue;
      // an existing file the app did not write (no row yet, or edited since): keep it for the person to decide
      if (onDisk !== undefined && onDisk !== hash && row && row.path === t.path && onDisk !== row.hash) {
        this.flagged.set(t.path, { screen: t.screen, variant: t.variant, ...(t.part ? { part: t.part } : {}), path: t.path });
        continue;
      }
      mkdirSync(dirname(t.path), { recursive: true });
      writeFileSync(t.path, text);
      store.setMirrorFile({ docId: this.o.docId, screenId: t.screen, variantId: t.variant, path: t.path, hash, seq });
    }
    for (const [key, row] of rows) {
      if (keys.has(key)) continue;
      this.releaseFile(row);
    }
  }

  /** The container no longer owns this file: delete it, unless it was edited outside the app (then it stays, listed as changed). */
  private releaseFile(row: { screenId: string; variantId: string; path: string; hash: string }): void {
    const h = this.hashOf(row.path);
    if (h !== undefined && (h !== row.hash || this.flagged.has(row.path))) {
      const f = this.flagged.get(row.path);
      this.orphans.set(row.path, f ?? { screen: row.screenId, variant: row.variantId, path: row.path });
      this.flagged.delete(row.path);
    } else {
      this.removeFile(row.path);
    }
    this.o.store.deleteMirrorFile(this.o.docId, row.screenId, row.variantId);
  }

  private removeFile(path: string): void {
    try {
      rmSync(path, { force: true });
    } catch {
      // not writable: the next write tries again
    }
    this.flagged.delete(path);
  }

  /** The text of a flagged file, for the import. */
  read(path: string): string | undefined {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  }

  /** Ignore: the file is written again from the model. */
  ignore(path: string): boolean {
    if (this.orphans.has(path)) {
      this.orphans.delete(path);
      this.removeFile(path);
      return true;
    }
    const f = this.flagged.get(path);
    if (!f) return false;
    this.flagged.delete(path);
    this.removeFile(path);
    this.o.store.deleteMirrorFile(this.o.docId, f.screen, f.variant);
    this.writeNow();
    return true;
  }

  /** After an import: the file as it is now counts as synced (the next model write replaces it with the generated text). */
  markImported(path: string): boolean {
    if (this.orphans.delete(path)) return true;
    const f = this.flagged.get(path);
    const h = this.hashOf(path);
    if (!f || h === undefined) return false;
    this.o.store.setMirrorFile({ docId: this.o.docId, screenId: f.screen, variantId: f.variant, path, hash: h, seq: this.o.seq() });
    this.flagged.delete(path);
    return true;
  }

  /** Relative path inside the mirror dir (for messages). */
  rel(path: string): string {
    return relative(this.dir, path);
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    clearTimeout(this.watchTimer);
    this.watcher?.close();
    this.watcher = undefined;
  }
}
