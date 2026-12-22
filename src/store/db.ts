import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import * as Y from "yjs";

/** Spec 12 / D48: the values of the `origin_kinds` lookup table. */
export type OriginKind =
  | "edit"
  | "llm_edit"
  | "llm_wf_write"
  | "suggestion_apply"
  | "restore"
  | "undo"
  | "file_import"
  | "variant_copy"
  | "structure_delete"
  | "system";

export const ORIGIN_KINDS: ReadonlyArray<{ kind: OriginKind; bulk: 0 | 1; description: string }> = [
  { kind: "edit", bulk: 0, description: "A person edited elements in the browser" },
  { kind: "llm_edit", bulk: 0, description: "The LLM changed elements with edit_elements" },
  { kind: "llm_wf_write", bulk: 0, description: "The LLM wrote a screen with write_wf" },
  { kind: "suggestion_apply", bulk: 0, description: "A person applied a suggestion" },
  { kind: "restore", bulk: 0, description: "Elements were brought back from a checkpoint or an earlier entry" },
  { kind: "undo", bulk: 0, description: "An undo or redo" },
  { kind: "file_import", bulk: 0, description: "A mirror file edited outside the app was imported" },
  { kind: "variant_copy", bulk: 1, description: "A variant was created or a screen duplicated (copy of a container)" },
  { kind: "structure_delete", bulk: 1, description: "A variant, screen or part was deleted" },
  { kind: "system", bulk: 0, description: "Comments, statuses, renames and repairs" },
];

export type CheckpointKind = "manual" | "auto" | "pre_llm_edit";

/** The fixed local owner of every doc (v1 is single-user storage). */
export const LOCAL_OWNER = "human:local";
export const LOCAL_OWNER_NAME = "Local owner";

/** Thrown when the state before an entry is gone (compacted away). */
export class NotUndoable extends Error {
  constructor(message = "that point is older than the stored history (compacted)") {
    super(message);
    this.name = "NotUndoable";
  }
}

export interface CompactionOptions {
  /** compact when more rows than this sit after `compacted_through` (default 1000) */
  maxRows: number;
  /** ... or when the oldest of them is older than this (default 24 h) */
  maxAgeMs: number;
  /** the cutoff keeps this many of the newest rows (default 200) */
  keepRows: number;
  /** ... and every row younger than this (default 24 h) */
  keepAgeMs: number;
}

export const DEFAULT_COMPACTION: CompactionOptions = {
  maxRows: 1000,
  maxAgeMs: 24 * 3600_000,
  keepRows: 200,
  keepAgeMs: 24 * 3600_000,
};

export interface StoreOptions {
  /** where the data dir is (mirrors live under it); unset for `:memory:` */
  home?: string;
  compaction?: Partial<CompactionOptions>;
  /** shown in every MCP result (the lock fallback sets it) */
  warning?: string;
  /** `PRAGMA locking_mode = EXCLUSIVE`: only the lock owner (the host) may have the file open */
  exclusive?: boolean;
}

export interface UserRow {
  id: string;
  kind: "human" | "llm";
  displayName: string;
  color: string | null;
  createdAt: number;
  deletedAt: number | null;
}

export interface DocRow {
  id: string;
  ownerId: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  lastSeq: number;
  compactedThrough: number;
  elementEditsSeq: number;
  mirrorDir: string | null;
  iwVersion: string | null;
}

export interface UpdateRow {
  seq: number;
  update: Uint8Array;
  authorId: string;
  originKind: OriginKind;
  sessionId: string | null;
  createdAt: number;
}

export interface TimelineRow {
  entry: number;
  authorId: string;
  originKind: OriginKind;
  at: number;
  screenId: string | null;
  variantId: string | null;
  summary: string | null;
  fromSeq: number;
  toSeq: number;
}

/**
 * The `doc_updates.session_id` of the rows of an undo / redo is `undo-of:<entry>`: the entry the undo reverted (for a
 * redo, the undo entry it reverted). The schema has no column for that link, and this one is unused for people;
 * `Store.undoMarks` reads it back, so "already undone" survives a restart.
 */
export const UNDO_OF_PREFIX = "undo-of:";

/** The timeline entry a row belongs to; `appendUpdate` inserts it on the first row and extends `to_seq` after that. */
export interface EntryRef {
  entry: number;
  authorId: string;
  originKind: OriginKind;
  at: number;
  screenId: string | null;
  variantId: string | null;
  summary: string | null;
  fromSeq: number;
}

export interface AppendInput {
  docId: string;
  /** seq of the last update merged into this row */
  seq: number;
  update: Uint8Array;
  authorId: string;
  originKind: OriginKind;
  sessionId: string | null;
  at: number;
  entry: EntryRef;
}

export interface ElementEditRow {
  screenId: string;
  variantId: string;
  elementId: string;
  lastSeq: number;
  lastAuthorId: string;
  lastHumanSeq: number | null;
}

/** One step of the write-behind transaction, in the order the updates happened. */
export type WriteOp =
  | { t: "edit"; screen: string; variant: string; id: string; lastSeq: number; authorId: string; humanSeq: number | null }
  | { t: "del"; screen: string; variant: string; id: string }
  /** variant copy (bulk): INSERT ... SELECT of the source rows, keeping their seqs and authors */
  | { t: "copy"; from: { screen: string; variant: string }; to: { screen: string; variant: string } }
  /** structure delete (bulk): the rows of a variant, or of a whole screen (`variant` unset) */
  | { t: "drop"; screen: string; variant?: string };

export interface WriteBehindInput {
  docId: string;
  /** `docs.element_edits_seq` becomes this */
  upToSeq: number;
  ops: WriteOp[];
  /** `timeline_elements` rows */
  entryElements: Array<{ entry: number; screen: string; variant: string; id: string }>;
}

export interface CheckpointRow {
  id: string;
  docId: string;
  name: string | null;
  authorId: string;
  kind: CheckpointKind;
  pinned: boolean;
  createdAt: number;
  atSeq: number;
}

export interface AddCheckpoint {
  id?: string;
  docId: string;
  name: string | null;
  authorId: string;
  kind: CheckpointKind;
  pinned?: boolean;
  at?: number;
  atSeq: number;
  state: Uint8Array;
}

const SCHEMA_V1 = `
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('human','llm')),
  display_name TEXT NOT NULL,
  color TEXT,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE TABLE origin_kinds (
  kind TEXT PRIMARY KEY,
  bulk INTEGER NOT NULL DEFAULT 0,
  description TEXT NOT NULL
);
CREATE TABLE docs (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0,
  compacted_through INTEGER NOT NULL DEFAULT 0,
  element_edits_seq INTEGER NOT NULL DEFAULT 0,
  base_state BLOB,
  mirror_dir TEXT,
  iw_version TEXT,
  UNIQUE (owner_id, name)
);
CREATE TABLE doc_updates (
  doc_id TEXT NOT NULL REFERENCES docs (id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  "update" BLOB NOT NULL,
  author_id TEXT NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  origin_kind TEXT NOT NULL REFERENCES origin_kinds (kind),
  session_id TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (doc_id, seq)
);
CREATE INDEX doc_updates_author ON doc_updates (doc_id, author_id, seq);
CREATE TABLE timeline (
  doc_id TEXT NOT NULL REFERENCES docs (id) ON DELETE CASCADE,
  entry INTEGER NOT NULL,
  author_id TEXT NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  origin_kind TEXT NOT NULL REFERENCES origin_kinds (kind),
  at INTEGER NOT NULL,
  screen_id TEXT,
  variant_id TEXT,
  summary TEXT,
  from_seq INTEGER NOT NULL,
  to_seq INTEGER NOT NULL,
  PRIMARY KEY (doc_id, entry)
);
CREATE INDEX timeline_author ON timeline (doc_id, author_id, to_seq);
CREATE TABLE timeline_elements (
  doc_id TEXT NOT NULL,
  entry INTEGER NOT NULL,
  screen_id TEXT NOT NULL,
  variant_id TEXT NOT NULL,
  element_id TEXT NOT NULL,
  PRIMARY KEY (doc_id, entry, screen_id, variant_id, element_id),
  FOREIGN KEY (doc_id, entry) REFERENCES timeline (doc_id, entry) ON DELETE CASCADE
);
CREATE INDEX timeline_elements_element ON timeline_elements (doc_id, screen_id, variant_id, element_id, entry);
CREATE TABLE element_edits (
  doc_id TEXT NOT NULL REFERENCES docs (id) ON DELETE CASCADE,
  screen_id TEXT NOT NULL,
  variant_id TEXT NOT NULL,
  element_id TEXT NOT NULL,
  last_seq INTEGER NOT NULL,
  last_author_id TEXT NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  last_human_seq INTEGER,
  PRIMARY KEY (doc_id, screen_id, variant_id, element_id)
);
CREATE INDEX element_edits_human ON element_edits (doc_id, screen_id, variant_id, last_human_seq);
CREATE TABLE checkpoints (
  id TEXT PRIMARY KEY,
  doc_id TEXT NOT NULL REFERENCES docs (id) ON DELETE CASCADE,
  name TEXT,
  author_id TEXT NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('manual','auto','pre_llm_edit')),
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  at_seq INTEGER NOT NULL,
  state BLOB NOT NULL
);
CREATE INDEX checkpoints_kind ON checkpoints (doc_id, kind, created_at);
CREATE TABLE mirror_files (
  doc_id TEXT NOT NULL REFERENCES docs (id) ON DELETE CASCADE,
  screen_id TEXT NOT NULL,
  variant_id TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE,
  content_hash TEXT NOT NULL,
  synced_update_seq INTEGER NOT NULL,
  written_at INTEGER NOT NULL,
  PRIMARY KEY (doc_id, screen_id, variant_id)
);
`;

/** Migrations by `PRAGMA user_version`; index + 1 is the version a step brings the db to. */
const MIGRATIONS: Array<(db: DatabaseSync) => void> = [
  (db) => {
    db.exec(SCHEMA_V1);
    const ins = db.prepare("INSERT INTO origin_kinds (kind, bulk, description) VALUES (?, ?, ?)");
    for (const k of ORIGIN_KINDS) ins.run(k.kind, k.bulk, k.description);
  },
];

export const SCHEMA_VERSION = MIGRATIONS.length;

const DAY_MS = 24 * 3600_000;

type Row = Record<string, unknown>;

function num(v: unknown): number {
  return typeof v === "bigint" ? Number(v) : (v as number);
}

function userOf(r: Row): UserRow {
  return {
    id: r.id as string,
    kind: r.kind as "human" | "llm",
    displayName: r.display_name as string,
    color: (r.color as string | null) ?? null,
    createdAt: num(r.created_at),
    deletedAt: r.deleted_at === null ? null : num(r.deleted_at),
  };
}

function docOf(r: Row): DocRow {
  return {
    id: r.id as string,
    ownerId: r.owner_id as string,
    name: r.name as string,
    createdAt: num(r.created_at),
    updatedAt: num(r.updated_at),
    lastSeq: num(r.last_seq),
    compactedThrough: num(r.compacted_through),
    elementEditsSeq: num(r.element_edits_seq),
    mirrorDir: (r.mirror_dir as string | null) ?? null,
    iwVersion: (r.iw_version as string | null) ?? null,
  };
}

function timelineOf(r: Row): TimelineRow {
  return {
    entry: num(r.entry),
    authorId: r.author_id as string,
    originKind: r.origin_kind as OriginKind,
    at: num(r.at),
    screenId: (r.screen_id as string | null) ?? null,
    variantId: (r.variant_id as string | null) ?? null,
    summary: (r.summary as string | null) ?? null,
    fromSeq: num(r.from_seq),
    toSeq: num(r.to_seq),
  };
}

function checkpointOf(r: Row): CheckpointRow {
  return {
    id: r.id as string,
    docId: r.doc_id as string,
    name: (r.name as string | null) ?? null,
    authorId: r.author_id as string,
    kind: r.kind as CheckpointKind,
    pinned: num(r.pinned) === 1,
    createdAt: num(r.created_at),
    atSeq: num(r.at_seq),
  };
}

/** `~/.cw`, or `CW_HOME` */
export function defaultHome(): string {
  return process.env.CW_HOME && process.env.CW_HOME !== "" ? process.env.CW_HOME : join(homedir(), ".cw");
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * POSIX: the data dir must be ours (it holds the token and the rpc secret). Another owner: refuse; group/other
 * bits on our own dir: chmod 0700. No-op where there are no uids.
 */
export function secureHome(home: string): void {
  if (process.platform === "win32" || typeof process.getuid !== "function") return;
  const st = statSync(home);
  if (st.uid !== process.getuid()) throw new Error(`${home} is not owned by this user; refusing to use it (set CW_HOME to a directory you own)`);
  if ((st.mode & 0o077) !== 0) chmodSync(home, 0o700);
}

/** The pid text in a lock file, or NaN. */
function lockPid(path: string): number {
  try {
    return Number.parseInt(readFileSync(path, "utf8").trim(), 10);
  } catch {
    return Number.NaN;
  }
}

/**
 * Takes `<home>/host.lock`; false when a live process holds it (a stale lock of a dead pid is taken over).
 * `hooks.stalePid`: the caller found that this live pid is not a cw host any more (a reused pid after a crash),
 * so a lock naming it is stale too.
 */
export function takeLock(path: string, hooks: { afterRead?: () => void; stalePid?: number } = {}): boolean {
  // `wx` creates the file atomically; a dead owner's lock is moved away once and `wx` tried again
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      if (attempt > 0) return false;
      let pid = NaN;
      let raw: string | undefined;
      try {
        raw = readFileSync(path, "utf8");
        pid = Number.parseInt(raw.trim(), 10);
      } catch {
        // gone in between: try again
      }
      hooks.afterRead?.();
      if (Number.isFinite(pid) && pidAlive(pid) && pid !== hooks.stalePid) return false;
      // a lock whose pid is not written yet (the owner is between create and write) is not stale
      if (!Number.isFinite(pid)) {
        try {
          if (Date.now() - statSync(path).mtimeMs < 2000) return false;
        } catch {
          // gone in between
        }
      }
      // Takeover: rename is atomic, so only one process moves the stale file away. If what was moved is not
      // the stale lock we read (another process already took over), put it back and give up.
      const tmp = `${path}.stale-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      try {
        renameSync(path, tmp);
      } catch {
        continue; // someone else moved it first: `wx` below decides (only one process can create it)
      }
      let moved: string | undefined;
      try {
        moved = readFileSync(tmp, "utf8");
      } catch {
        // unreadable
      }
      if (raw !== undefined && moved !== raw) {
        try {
          linkSync(tmp, path); // fails when yet another lock exists: then that one stays
        } catch {
          // keep the newer lock
        }
        try {
          unlinkSync(tmp);
        } catch {
          // gone
        }
        return false;
      }
      try {
        unlinkSync(tmp);
      } catch {
        // gone
      }
    }
  }
  return false;
}

/** SQLite storage of spec 12 (`<CW_HOME>/cw.db`, or `:memory:`). */
export class Store {
  readonly db: DatabaseSync;
  readonly home: string | undefined;
  readonly compaction: CompactionOptions;
  /** set when this store is the in-memory fallback of the lock (every MCP result carries it) */
  readonly warning: string | undefined;
  private lockPath: string | undefined;
  private closed = false;
  private readonly pending = new Set<() => void>();

  constructor(file: string = ":memory:", opts: StoreOptions = {}) {
    this.home = opts.home;
    this.warning = opts.warning;
    this.compaction = { ...DEFAULT_COMPACTION, ...opts.compaction };
    this.db = new DatabaseSync(file);
    // backstop for the host lock: a second process cannot open the same file while the host holds it
    if (opts.exclusive) this.db.exec("PRAGMA locking_mode = EXCLUSIVE");
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.migrate();
    this.upsertUser({ id: LOCAL_OWNER, kind: "human", displayName: LOCAL_OWNER_NAME, color: null });
  }

  /**
   * The real store of `cw mcp`: `<home>/cw.db` under the lock `<home>/host.lock`. When another live process
   * holds the lock this is an in-memory store with a `warning` (OQ-81).
   */
  static open(opts: { home?: string; compaction?: Partial<CompactionOptions> } = {}): Store {
    const home = opts.home ?? defaultHome();
    return (
      Store.tryOpen(opts) ??
      new Store(":memory:", {
        ...(opts.compaction ? { compaction: opts.compaction } : {}),
        warning: `another cw process owns ${home}; this session is not saved`,
      })
    );
  }

  /** Like `open`, but undefined (no store made) when a live process holds `<home>/host.lock`. The caller is then a follower (D19). */
  static tryOpen(
    opts: {
      home?: string;
      compaction?: Partial<CompactionOptions>;
      stalePid?: number;
      /** test seams: run right after the lock was taken / after the store was opened */
      hooks?: { afterLock?: () => void; afterOpen?: () => void };
    } = {},
  ): Store | undefined {
    const home = opts.home ?? defaultHome();
    mkdirSync(home, { recursive: true, mode: 0o700 });
    secureHome(home);
    const lock = join(home, "host.lock");
    // what the lock said before we took it: put back when the store cannot be opened (the old holder is alive)
    let previous: string | undefined;
    try {
      previous = readFileSync(lock, "utf8");
    } catch {
      // no lock yet
    }
    if (!takeLock(lock, opts.stalePid !== undefined ? { stalePid: opts.stalePid } : {})) return undefined;
    // three processes taking over one stale lock: be sure the file names us before anything is opened
    opts.hooks?.afterLock?.();
    if (lockPid(lock) !== process.pid) return undefined;
    try {
      const store = new Store(join(home, "cw.db"), { home, exclusive: true, ...(opts.compaction ? { compaction: opts.compaction } : {}) });
      store.lockPath = lock;
      opts.hooks?.afterOpen?.();
      if (lockPid(lock) !== process.pid) {
        // lost the lock while opening: we are not the host (close() leaves a lock that is not ours alone)
        store.close();
        return undefined;
      }
      return store;
    } catch (e) {
      // Give the previous holder's pid back (only when the lock is still ours); a locked db means a live holder still
      // has it: be no host (the caller follows or runs in memory). Any other error (a newer schema) is thrown.
      if (lockPid(lock) === process.pid) {
        try {
          if (previous !== undefined && /locked|busy/i.test(String(e))) writeFileSync(lock, previous);
          else unlinkSync(lock);
        } catch {
          // already gone
        }
      }
      if (/locked|busy/i.test(String(e))) return undefined;
      throw e;
    }
  }

  /** true when data is written to a file */
  get persistent(): boolean {
    return this.home !== undefined;
  }

  /** Runs `fn` when the store closes (the host flushes its buffers). */
  onClose(fn: () => void): void {
    this.pending.add(fn);
  }

  close(): void {
    if (this.closed) return;
    for (const fn of [...this.pending]) {
      try {
        fn();
      } catch {
        // closing goes on
      }
    }
    this.closed = true;
    try {
      this.db.close();
    } finally {
      // only a lock that still holds our pid is ours to remove
      if (this.lockPath && existsSync(this.lockPath)) {
        try {
          if (Number.parseInt(readFileSync(this.lockPath, "utf8").trim(), 10) === process.pid) unlinkSync(this.lockPath);
        } catch {
          // gone
        }
      }
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private migrate(): void {
    const v = num((this.db.prepare("PRAGMA user_version").get() as Row).user_version);
    if (v > MIGRATIONS.length) {
      this.db.close();
      throw new Error(`cw.db was written by a newer cw (schema v${v}); update cw`);
    }
    for (let i = v; i < MIGRATIONS.length; i++) {
      this.tx(() => {
        MIGRATIONS[i]!(this.db);
        this.db.exec(`PRAGMA user_version = ${i + 1}`);
      });
    }
  }

  /** One write transaction; rolls back when `fn` throws. */
  tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // already rolled back
      }
      throw e;
    }
  }

  private all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.db.prepare(sql).all(...params) as Row[];
  }

  private one(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.db.prepare(sql).get(...params) as Row | undefined;
  }

  private run(sql: string, ...params: SQLInputValue[]): void {
    this.db.prepare(sql).run(...params);
  }

  // ---- users ----

  /** Inserts the user, or updates its name and colour (and clears a soft-delete). */
  upsertUser(u: { id: string; kind: "human" | "llm"; displayName: string; color?: string | null; now?: number }): void {
    this.run(
      `INSERT INTO users (id, kind, display_name, color, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET display_name = excluded.display_name, color = COALESCE(excluded.color, users.color), deleted_at = NULL`,
      u.id,
      u.kind,
      u.displayName,
      u.color ?? null,
      u.now ?? Date.now(),
    );
  }

  /** Inserts the user when it is new; an existing row (its name) stays. */
  ensureUser(u: { id: string; kind: "human" | "llm"; displayName: string; color?: string | null }): void {
    this.run(
      "INSERT OR IGNORE INTO users (id, kind, display_name, color, created_at) VALUES (?, ?, ?, ?, ?)",
      u.id,
      u.kind,
      u.displayName,
      u.color ?? null,
      Date.now(),
    );
  }

  getUser(id: string): UserRow | undefined {
    const r = this.one("SELECT * FROM users WHERE id = ?", id);
    return r ? userOf(r) : undefined;
  }

  /** D49: the row stays, history keeps showing the author */
  softDeleteUser(id: string, now: number = Date.now()): void {
    this.run("UPDATE users SET deleted_at = ? WHERE id = ?", now, id);
  }

  // ---- docs ----

  listDocs(): DocRow[] {
    return this.all("SELECT * FROM docs WHERE owner_id = ? ORDER BY name", LOCAL_OWNER).map(docOf);
  }

  getDoc(name: string): DocRow | undefined {
    const r = this.one("SELECT * FROM docs WHERE owner_id = ? AND name = ?", LOCAL_OWNER, name);
    return r ? docOf(r) : undefined;
  }

  getDocById(id: string): DocRow | undefined {
    const r = this.one("SELECT * FROM docs WHERE id = ?", id);
    return r ? docOf(r) : undefined;
  }

  /** A new doc with its initial state as `base_state` (seq 0). */
  createDoc(input: { name: string; baseState: Uint8Array; now?: number }): DocRow {
    const now = input.now ?? Date.now();
    const id = randomUUID();
    this.run(
      "INSERT INTO docs (id, owner_id, name, created_at, updated_at, base_state) VALUES (?, ?, ?, ?, ?, ?)",
      id,
      LOCAL_OWNER,
      input.name,
      now,
      now,
      input.baseState,
    );
    return this.getDocById(id)!;
  }

  deleteDoc(docId: string): void {
    this.run("DELETE FROM docs WHERE id = ?", docId);
  }

  /** The stored doc: its row, the base state and every update row after the base, oldest first. */
  loadDoc(name: string): { meta: DocRow; baseState: Uint8Array | null; updates: UpdateRow[] } | undefined {
    const meta = this.getDoc(name);
    if (!meta) return undefined;
    return { meta, baseState: this.baseState(meta.id), updates: this.updatesAfter(meta.id, 0) };
  }

  private baseState(docId: string): Uint8Array | null {
    const r = this.one("SELECT base_state FROM docs WHERE id = ?", docId);
    return (r?.base_state as Uint8Array | null | undefined) ?? null;
  }

  /** Rows with `seq > after` (and `<= upTo` when given), oldest first. */
  updatesAfter(docId: string, after: number, upTo?: number): UpdateRow[] {
    const rows =
      upTo === undefined
        ? this.all(`SELECT * FROM doc_updates WHERE doc_id = ? AND seq > ? ORDER BY seq`, docId, after)
        : this.all(`SELECT * FROM doc_updates WHERE doc_id = ? AND seq > ? AND seq <= ? ORDER BY seq`, docId, after, upTo);
    return rows.map((r) => ({
      seq: num(r.seq),
      update: r.update as Uint8Array,
      authorId: r.author_id as string,
      originKind: r.origin_kind as OriginKind,
      sessionId: (r.session_id as string | null) ?? null,
      createdAt: num(r.created_at),
    }));
  }

  /** The row count and the age of the oldest row after `compacted_through` */
  private pendingRows(docId: string): { rows: number; oldest: number | null } {
    const r = this.one("SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM doc_updates WHERE doc_id = ?", docId)!;
    return { rows: num(r.n), oldest: r.oldest === null ? null : num(r.oldest) };
  }

  setMirror(docId: string, dir: string | null, iwVersion: string | null): void {
    this.run("UPDATE docs SET mirror_dir = ?, iw_version = ? WHERE id = ?", dir, iwVersion, docId);
  }

  // ---- history rows ----

  /** One transaction: the `doc_updates` row, `docs.last_seq` / `updated_at`, and the timeline entry (inserted or extended). */
  appendUpdate(a: AppendInput): void {
    this.tx(() => {
      this.run(
        `INSERT INTO doc_updates (doc_id, seq, "update", author_id, origin_kind, session_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        a.docId,
        a.seq,
        a.update,
        a.authorId,
        a.originKind,
        a.sessionId,
        a.at,
      );
      this.run("UPDATE docs SET last_seq = MAX(last_seq, ?), updated_at = ? WHERE id = ?", a.seq, a.at, a.docId);
      const e = a.entry;
      this.run(
        `INSERT INTO timeline (doc_id, entry, author_id, origin_kind, at, screen_id, variant_id, summary, from_seq, to_seq)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (doc_id, entry) DO UPDATE SET to_seq = MAX(timeline.to_seq, excluded.to_seq),
           screen_id = excluded.screen_id, variant_id = excluded.variant_id, summary = COALESCE(excluded.summary, timeline.summary)`,
        a.docId,
        e.entry,
        e.authorId,
        e.originKind,
        e.at,
        e.screenId,
        e.variantId,
        e.summary,
        e.fromSeq,
        a.seq,
      );
    });
  }

  /** Second transaction after `appendUpdate`: `element_edits`, `timeline_elements` and `docs.element_edits_seq`. */
  writeBehind(w: WriteBehindInput): void {
    this.tx(() => {
      for (const op of w.ops) {
        if (op.t === "edit") {
          this.run(
            `INSERT INTO element_edits (doc_id, screen_id, variant_id, element_id, last_seq, last_author_id, last_human_seq)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (doc_id, screen_id, variant_id, element_id) DO UPDATE SET
               last_seq = excluded.last_seq, last_author_id = excluded.last_author_id, last_human_seq = excluded.last_human_seq`,
            w.docId,
            op.screen,
            op.variant,
            op.id,
            op.lastSeq,
            op.authorId,
            op.humanSeq,
          );
        } else if (op.t === "del") {
          this.run(
            "DELETE FROM element_edits WHERE doc_id = ? AND screen_id = ? AND variant_id = ? AND element_id = ?",
            w.docId,
            op.screen,
            op.variant,
            op.id,
          );
        } else if (op.t === "copy") {
          this.run(
            `INSERT OR IGNORE INTO element_edits (doc_id, screen_id, variant_id, element_id, last_seq, last_author_id, last_human_seq)
             SELECT doc_id, ?, ?, element_id, last_seq, last_author_id, last_human_seq FROM element_edits
             WHERE doc_id = ? AND screen_id = ? AND variant_id = ?`,
            op.to.screen,
            op.to.variant,
            w.docId,
            op.from.screen,
            op.from.variant,
          );
        } else if (op.variant === undefined) {
          this.run("DELETE FROM element_edits WHERE doc_id = ? AND screen_id = ?", w.docId, op.screen);
        } else {
          this.run("DELETE FROM element_edits WHERE doc_id = ? AND screen_id = ? AND variant_id = ?", w.docId, op.screen, op.variant);
        }
      }
      for (const e of w.entryElements) {
        this.run(
          "INSERT OR IGNORE INTO timeline_elements (doc_id, entry, screen_id, variant_id, element_id) VALUES (?, ?, ?, ?, ?)",
          w.docId,
          e.entry,
          e.screen,
          e.variant,
          e.id,
        );
      }
      this.run("UPDATE docs SET element_edits_seq = MAX(element_edits_seq, ?) WHERE id = ?", w.upToSeq, w.docId);
    });
  }

  elementEdits(docId: string): ElementEditRow[] {
    return this.all("SELECT * FROM element_edits WHERE doc_id = ?", docId).map((r) => ({
      screenId: r.screen_id as string,
      variantId: r.variant_id as string,
      elementId: r.element_id as string,
      lastSeq: num(r.last_seq),
      lastAuthorId: r.last_author_id as string,
      lastHumanSeq: r.last_human_seq === null ? null : num(r.last_human_seq),
    }));
  }

  /** Newest timeline entries first. */
  listTimeline(docId: string, opts: { limit?: number; beforeEntry?: number } = {}): TimelineRow[] {
    const limit = opts.limit ?? 1000;
    const rows =
      opts.beforeEntry === undefined
        ? this.all("SELECT * FROM timeline WHERE doc_id = ? ORDER BY entry DESC LIMIT ?", docId, limit)
        : this.all("SELECT * FROM timeline WHERE doc_id = ? AND entry < ? ORDER BY entry DESC LIMIT ?", docId, opts.beforeEntry, limit);
    return rows.map(timelineOf);
  }

  getEntry(docId: string, entry: number): TimelineRow | undefined {
    const r = this.one("SELECT * FROM timeline WHERE doc_id = ? AND entry = ?", docId, entry);
    return r ? timelineOf(r) : undefined;
  }

  /**
   * The entry that holds `seq` (`from_seq <= seq <= to_seq`). Entries of different authors interleave, so pass the
   * author of the row to get the right one (one author's entries never overlap).
   */
  entryAt(docId: string, seq: number, authorId?: string): TimelineRow | undefined {
    const r =
      authorId === undefined
        ? this.one("SELECT * FROM timeline WHERE doc_id = ? AND from_seq <= ? AND to_seq >= ? ORDER BY entry DESC LIMIT 1", docId, seq, seq)
        : this.one(
            "SELECT * FROM timeline WHERE doc_id = ? AND author_id = ? AND from_seq <= ? AND to_seq >= ? ORDER BY entry DESC LIMIT 1",
            docId,
            authorId,
            seq,
            seq,
          );
    return r ? timelineOf(r) : undefined;
  }

  /** The undo / redo rows (`UNDO_OF_PREFIX` in `session_id`), oldest first: which entry each reverted. */
  undoMarks(docId: string): Array<{ seq: number; authorId: string; target: number }> {
    const out: Array<{ seq: number; authorId: string; target: number }> = [];
    for (const r of this.all(
      "SELECT seq, author_id, session_id FROM doc_updates WHERE doc_id = ? AND origin_kind = 'undo' AND session_id LIKE ? ORDER BY seq",
      docId,
      `${UNDO_OF_PREFIX}%`,
    )) {
      const target = Number((r.session_id as string).slice(UNDO_OF_PREFIX.length));
      if (Number.isInteger(target)) out.push({ seq: num(r.seq), authorId: r.author_id as string, target });
    }
    return out;
  }

  /** Highest entry number, 0 when there is none. */
  lastEntry(docId: string): number {
    return num(this.one("SELECT COALESCE(MAX(entry), 0) AS n FROM timeline WHERE doc_id = ?", docId)!.n);
  }

  entryElements(docId: string, entry: number): Array<{ screenId: string; variantId: string; elementId: string }> {
    return this.all(
      "SELECT screen_id, variant_id, element_id FROM timeline_elements WHERE doc_id = ? AND entry = ? ORDER BY screen_id, variant_id, element_id",
      docId,
      entry,
    ).map((r) => ({ screenId: r.screen_id as string, variantId: r.variant_id as string, elementId: r.element_id as string }));
  }

  /** Entry number -> how many elements it touched, for the entries `>= from` that have `timeline_elements` rows. */
  entryElementCounts(docId: string, from = 0): Map<number, number> {
    const out = new Map<number, number>();
    for (const r of this.all(
      "SELECT entry, COUNT(*) AS n FROM timeline_elements WHERE doc_id = ? AND entry >= ? AND element_id <> '@canvas' GROUP BY entry",
      docId,
      from,
    )) {
      out.set(num(r.entry), num(r.n));
    }
    return out;
  }

  /** Entries (newest first) that touched the element. */
  elementHistory(docId: string, screen: string, variant: string, id: string): number[] {
    return this.all(
      "SELECT entry FROM timeline_elements WHERE doc_id = ? AND screen_id = ? AND variant_id = ? AND element_id = ? ORDER BY entry DESC",
      docId,
      screen,
      variant,
      id,
    ).map((r) => num(r.entry));
  }

  // ---- checkpoints ----

  addCheckpoint(c: AddCheckpoint): string {
    const id = c.id ?? randomUUID();
    this.run(
      `INSERT INTO checkpoints (id, doc_id, name, author_id, kind, pinned, created_at, at_seq, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      c.docId,
      c.name,
      c.authorId,
      c.kind,
      c.pinned ? 1 : 0,
      c.at ?? Date.now(),
      c.atSeq,
      c.state,
    );
    if (c.kind !== "manual") this.pruneCheckpoints(c.docId, c.at ?? Date.now());
    return id;
  }

  /** Without the `state` blobs, newest first. */
  listCheckpoints(docId: string): CheckpointRow[] {
    return this.all(
      "SELECT id, doc_id, name, author_id, kind, pinned, created_at, at_seq FROM checkpoints WHERE doc_id = ? ORDER BY created_at DESC, rowid DESC",
      docId,
    ).map(checkpointOf);
  }

  getCheckpoint(docId: string, id: string): (CheckpointRow & { state: Uint8Array }) | undefined {
    const r = this.one("SELECT * FROM checkpoints WHERE doc_id = ? AND id = ?", docId, id);
    return r ? { ...checkpointOf(r), state: r.state as Uint8Array } : undefined;
  }

  setCheckpointPinned(docId: string, id: string, pinned: boolean): void {
    this.run("UPDATE checkpoints SET pinned = ? WHERE doc_id = ? AND id = ?", pinned ? 1 : 0, docId, id);
  }

  /**
   * Spec 12 retention: `manual` and `pinned` stay; of `auto` and `pre_llm_edit` the newest 20 stay, plus the
   * newest one of each day for 30 days. Returns the ids deleted.
   */
  pruneCheckpoints(docId: string, now: number = Date.now()): string[] {
    const rows = this.all(
      "SELECT id, created_at FROM checkpoints WHERE doc_id = ? AND pinned = 0 AND kind IN ('auto','pre_llm_edit') ORDER BY created_at DESC, rowid DESC",
      docId,
    );
    const keep = new Set<string>();
    const days = new Set<number>();
    rows.forEach((r, i) => {
      const at = num(r.created_at);
      if (i < 20) keep.add(r.id as string);
      const day = Math.floor(at / DAY_MS);
      if (now - at <= 30 * DAY_MS && !days.has(day)) {
        days.add(day);
        keep.add(r.id as string);
      }
    });
    const doomed = rows.map((r) => r.id as string).filter((id) => !keep.has(id));
    for (const id of doomed) this.run("DELETE FROM checkpoints WHERE id = ?", id);
    return doomed;
  }

  // ---- compaction + rebuild ----

  /**
   * Spec 12 compaction. Runs when more than `maxRows` rows (or rows older than `maxAgeMs`) sit after
   * `compacted_through` (or `force`). The cutoff keeps the newest `keepRows` rows and every row younger than
   * `keepAgeMs`, never passes `element_edits_seq`, and is moved down to the `to_seq` of the last whole entry.
   * Returns the new cutoff, or null when nothing was compacted.
   */
  compact(docId: string, opts: { now?: number; force?: boolean } = {}): number | null {
    const now = opts.now ?? Date.now();
    const doc = this.getDocById(docId);
    if (!doc) return null;
    const c = this.compaction;
    const { rows, oldest } = this.pendingRows(docId);
    if (rows === 0) return null;
    if (!opts.force && rows <= c.maxRows && (oldest === null || now - oldest <= c.maxAgeMs)) return null;
    const seqs = this.all("SELECT seq, created_at FROM doc_updates WHERE doc_id = ? ORDER BY seq", docId);
    let cutoff = doc.elementEditsSeq;
    // by count: everything except the newest `keepRows` rows
    const byCount = rows > c.keepRows ? num(seqs[rows - c.keepRows - 1]!.seq) : 0;
    cutoff = Math.min(cutoff, byCount);
    // by age: nothing younger than `keepAgeMs`
    const old = seqs.filter((r) => now - num(r.created_at) >= c.keepAgeMs);
    const byAge = old.length > 0 ? num(old[old.length - 1]!.seq) : 0;
    // rows are ordered by seq and age grows with the seq, so the old ones are a prefix
    cutoff = Math.min(cutoff, byAge);
    if (cutoff <= doc.compactedThrough) return null;
    // Entries of different authors interleave in seq: never cut inside any entry. While an entry spans the cutoff
    // (`from_seq <= cutoff < to_seq`) the cutoff moves below the earliest such entry; that can expose another one.
    for (let guard = 0; guard < 10_000; guard++) {
      const span = this.one("SELECT MIN(from_seq) AS f FROM timeline WHERE doc_id = ? AND from_seq <= ? AND to_seq > ?", docId, cutoff, cutoff);
      if (span?.f === null || span?.f === undefined) break;
      cutoff = num(span.f) - 1;
      if (cutoff <= doc.compactedThrough) return null;
    }
    // a row is whole: it lies in one entry, so the newest row at or below the cutoff ends at a boundary
    const rowEnd = this.one("SELECT MAX(seq) AS s FROM doc_updates WHERE doc_id = ? AND seq <= ?", docId, cutoff);
    cutoff = rowEnd?.s === null || rowEnd?.s === undefined ? 0 : num(rowEnd.s);
    if (cutoff <= doc.compactedThrough) return null;
    this.tx(() => {
      const ydoc = this.build(docId, cutoff);
      const state = Y.encodeStateAsUpdate(ydoc);
      ydoc.destroy();
      this.run("DELETE FROM doc_updates WHERE doc_id = ? AND seq <= ?", docId, cutoff);
      this.run("UPDATE docs SET base_state = ?, compacted_through = ? WHERE id = ?", state, cutoff, docId);
    });
    return cutoff;
  }

  private build(docId: string, upTo: number): Y.Doc {
    const ydoc = new Y.Doc();
    const base = this.baseState(docId);
    if (base) Y.applyUpdate(ydoc, base);
    for (const u of this.updatesAfter(docId, 0, upTo)) Y.applyUpdate(ydoc, u.update);
    return ydoc;
  }

  /** The doc as it was after update `seq`: `base_state` + rows `<= seq`. Throws NotUndoable when `seq < compacted_through`. */
  rebuildAt(docId: string, seq: number): Y.Doc {
    const doc = this.getDocById(docId);
    if (!doc) throw new Error(`unknown doc ${docId}`);
    if (seq < doc.compactedThrough) throw new NotUndoable();
    return this.build(docId, seq);
  }

  // ---- mirror rows ----

  setMirrorFile(f: { docId: string; screenId: string; variantId: string; path: string; hash: string; seq: number; at?: number }): void {
    this.run(
      `INSERT INTO mirror_files (doc_id, screen_id, variant_id, path, content_hash, synced_update_seq, written_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (doc_id, screen_id, variant_id) DO UPDATE SET path = excluded.path, content_hash = excluded.content_hash,
         synced_update_seq = excluded.synced_update_seq, written_at = excluded.written_at`,
      f.docId,
      f.screenId,
      f.variantId,
      f.path,
      f.hash,
      f.seq,
      f.at ?? Date.now(),
    );
  }

  mirrorFiles(docId: string): Array<{ screenId: string; variantId: string; path: string; hash: string; seq: number }> {
    return this.all("SELECT * FROM mirror_files WHERE doc_id = ?", docId).map((r) => ({
      screenId: r.screen_id as string,
      variantId: r.variant_id as string,
      path: r.path as string,
      hash: r.content_hash as string,
      seq: num(r.synced_update_seq),
    }));
  }

  deleteMirrorFile(docId: string, screenId: string, variantId: string): void {
    this.run("DELETE FROM mirror_files WHERE doc_id = ? AND screen_id = ? AND variant_id = ?", docId, screenId, variantId);
  }
}
