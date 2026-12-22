# Plan: M5 (history + vision, responsive)

Scope: spec §14 M5, §6a (stale base), §7 (undo by author, timeline, checkpoints, restore), §10 (`read_canvas` png/svg + scopes), §11 (`timeline`, `checkpoint`, `restore`, `undo`, `export`), §12 (SQLite schema, mirrors, compaction, retention); D8, D11, D15, D22, D24, D25, D26, D37, D40, D48, D49, D53, D63, D83, D89. Wireframes: desktop `04-timeline`, `05-menu`; phone `m4-menu`. Not in M5: lock-file handover (D65, M6), share link, QR, pinch (M6).

## Ground rules for every coder

- Never change Instant Wireframe (IW). Never touch `/home/ian/.t3/**`, `~/.cache/cw/**`, `/home/ian/cw-test`, port 7400 or the real `~/.cw`. If IW seems to need a change: stop, report `QUESTION:`.
- Create/edit files only with Read/Edit/Write, never via shell redirects, sed, heredocs or scripts.
- Every test (unit and e2e) uses a temp data dir (`CW_HOME`), never `~/.cw`.
- Run only the tests you touched; build with `pnpm run build` before e2e. Typecheck: `pnpm exec tsc --noEmit -p tsconfig.json` and the web tsconfig.
- Don't edit `docs/decisions.md`. An undecided choice: report `QUESTION:` with a default, use the default, keep going.
- The SQLite schema is exactly spec §12 (approved, D15). No extra tables or columns.
- Plain UI (D32, D57). Touch targets ≥ 44×44 CSS px (D33). Desktop and phone.
- Don't commit; the architect commits.

## Terms (fixed for M5)

- **Author id**: human `human:<userId>` (browser profile id); LLM `llm:<client>` where `<client>` is the slug of the MCP `clientInfo.name` (fallback `mcp`). The MCP session id goes to `doc_updates.session_id`. Display name: `Claude` if the client name contains "claude", else the client name.
- **Seq**: the in-memory per-Yjs-update counter that exists today (`HostedDoc.seq`), now persisted: it starts at `docs.last_seq` on load. A `doc_updates` row stores the seq of its **last** update; `docs.last_seq` = that seq. Seqs stay monotonic (never `MAX(seq)`), so `base` values survive a restart.
- **Entry**: a timeline entry. One author's changes with gaps < 2 s; any other author's update, an MCP call start/end, or 2 s idle closes it. Entries never interleave. Each MCP mutating call is exactly one entry with the tool's `summary`.
- **Entry diff**: for every element touched by an entry, `{key: "<screen>/<variant>/<id>", before: Element | null, after: Element | null}`, plus `canvas` before/after if changed. Kept in memory for live entries (from the host's `plain` shadows); after a restart rebuilt from storage (below).
- **Undo keys**: `type, x, y, w, h, layer, order, props.label, props.flags, props.size, props.partId`, and the container `canvas`.

## 1. Storage (coder S)

New `src/store/db.ts` (`node:sqlite`, `DatabaseSync`), one class `Store`:
- Open `<CW_HOME>/cw.db` (default `~/.cw`, env `CW_HOME`) or `:memory:`. `PRAGMA journal_mode=WAL; synchronous=NORMAL; foreign_keys=ON`. Migrations by `PRAGMA user_version` (v1 = the §12 tables, indexes and seeded `origin_kinds` exactly as written).
- Users: `upsertUser({id, kind, displayName, color})`; a fixed local owner `human:local` ("Local owner") owns every doc.
- Docs: `listDocs()`, `loadDoc(name) → {meta, baseState, updates[]}`, `createDoc`.
- `appendUpdate({docId, seq, update, authorId, originKind, sessionId, at, entry})` in **one** transaction: insert `doc_updates`, `UPDATE docs SET last_seq, updated_at`, insert or extend the `timeline` row (`to_seq`).
- Write-behind (second transaction): upsert/delete `element_edits`, insert `timeline_elements`, set `docs.element_edits_seq`.
- Checkpoints: `addCheckpoint`, `listCheckpoints`, `getCheckpoint`; retention (§12) after each auto checkpoint.
- Compaction (§12) with thresholds as options (defaults 1000 rows / 24 h, keep 200 rows / 24 h), never past `element_edits_seq`, cut at a whole entry's `to_seq`.
- `rebuildAt(docId, seq) → Y.Doc` from `base_state` + rows `seq ≤ n`; throws `NotUndoable` if `n < compacted_through`.
- Lock: `<CW_HOME>/host.lock` with the pid. If another live process holds it, this process uses a `:memory:` store and every MCP result carries `warning: "another cw process owns <CW_HOME>; this session is not saved"`.

Host changes (`src/server/host.ts`, `sync.ts`):
- `DocHost({store})`; default store = `:memory:` (unit tests keep working). `src/cli.ts` opens the real store.
- Load: `ensureDoc(name)` loads from the store if present (apply `base_state` then rows), sets `seq = last_seq`, loads `element_edits` into the in-memory index; if `element_edits_seq < last_seq` replays rows `> element_edits_seq` through the observer (§12). New docs are written to the store at once, with a manual checkpoint "Start".
- Author of browser updates: the web adds `&user=<id>` to the sync URL; `sync.ts` stores it per socket; `authorOf(ws)` uses it first, then awareness. Human users are upserted from awareness name/colour.
- Origin objects: keep string origins `human:<id>` / `llm:<client>`; add an origin kind side channel (`withKind(doc, kind, fn)` or `{author, kind}` origin object) so rows get `origin_kind`: browser edits `edit`, MCP edit tools `llm_edit`, `write_wf` `llm_wf_write`, suggestion apply `suggestion_apply`, restore `restore`, undo/redo `undo`, mirror import `file_import`, variant/screen copy `variant_copy`, structure deletes `structure_delete`, everything else (comments, statuses, structure renames) `system` with the real author.
- Coalescing (§12): buffer one author's updates; flush as one row (`Y.mergeUpdates`) on 500 ms idle, change of author, entry close, end of MCP call. On `SIGINT`, `SIGTERM`, stdin end and `beforeExit`: flush synchronously, close the DB.
- Entries: only changes that touch element maps or a canvas create/extend a timeline entry; comment-only / structure-only rows get no element rows (entries with kind `system` and no `timeline_elements` are hidden in the UI timeline but kept).
- Mirrors (`src/store/mirror.ts`): `<CW_HOME>/mirrors/<doc>/<screen-slug>.wf` (main), `<screen-slug>.<variant-slug>.wf`, `parts/<part-slug>.wf`; slug clash → `-<id>` suffix. Debounced 1 s after changes; rename/delete removes the old file; `mirror_files` row with SHA-256 + `synced_update_seq`; `docs.mirror_dir`, `docs.iw_version` set. On load and on `fs.watch`: hash mismatch → `mirrorChanged` list on the history API (§3). Import = `applyWf` with kind `file_import` by the clicking human (diagnostics returned, file left as is). Ignore = rewrite the file.

Unit tests `tests/store.test.ts`: schema + `user_version`, FK restrict on users, seq persistence and `base` comparisons across a restart (new `DocHost` on the same db file), coalescing (one row per author burst), write-behind + replay rebuild when `element_edits_seq < last_seq`, compaction cutoff on entry boundary, checkpoint retention, mirror write/rename/hash-mismatch, lock fallback.

## 2. History engine + MCP (coder H, after S)

New `src/history/` (pure functions + host glue):
- `entryDiff(doc, entry)`: memory cache, else `store.rebuildAt(from_seq - 1)` and `rebuildAt(to_seq)` reading only the elements in `timeline_elements`.
- `planUndo(current, diff)`: 3-way per undo key. Updated element: a key reverts to `before` only if its current value equals `after` (others' later edits are kept). Added element: deleted only if every key still equals `after`; otherwise kept and reported. Deleted element: re-added under the same id if the id is free. Returns `{writes, skipped: [{id, keys}], conflictsWithHuman: boolean}`; an entry whose plan is empty is "already undone" and skipped.
- `undo(host, docName, {author, target: "self" | "llm"})`: target self = the author's newest undoable entry (kinds `edit, llm_edit, llm_wf_write, suggestion_apply, restore, file_import`; not bulk, not `system`, not `undo`; within undo reach `from_seq > compacted_through`), skipping already-undone ones. Target llm = the newest entry of any `llm:` author. Applies the writes directly to the Y maps in one transaction, origin = the **clicking** author, kind `undo`, summary `Undo: <summary>`. Pushes the new undo entry onto that author's redo stack (memory only; cleared on the author's next non-undo edit).
- `redo(...)`: undo of the newest undo entry on the author's redo stack (same planner), kind `undo`, summary `Redo: …`.
- LLM `undo` (D11): target = its own newest entry. If `conflictsWithHuman` (a human changed any touched element after the entry), nothing is applied; it posts a suggestion with the full inverse as ops (`diffToOps(current, target)`).
- Checkpoints: `checkpoint(name, author, kind)`; auto `pre_llm_edit` before an MCP mutating call when `last_seq` > the newest checkpoint's `at_seq`; auto `auto` every 10 min of activity.
- Restore (D25): `restore({checkpoint | entry, screen?, variant?})`: load the state (checkpoint `state` or `rebuildAt(entry.to_seq)`) into a temp `Y.Doc`; for each target container present in both, write the difference by id (elements + canvas) as one transaction, kind `restore`. Deleted screens/variants are not recreated. Human: applied. LLM: always a suggestion per changed container (D11).
- Element index: an undo/redo/restore by a human sets `last_human_seq` (it is a human edit); by the LLM only `last_seq`.

MCP tools (`src/mcp/tools/`): `timeline({since?, limit = 50, screen?, author?})` → entries `{entry, author {id, name, kind}, at, screen, variant, summary, kind, undoable}` + checkpoints `{id, name, kind, at_seq, created_at}` + `base`; `checkpoint({name})`; `restore({checkpoint? | entry?, screen?, variant?, part?, summary})` → suggestion ids; `undo({summary?})` → `{undone, skipped}` or `{suggestion}`. LLM identity from `clientInfo`. Descriptions in `guidance.ts`.

HTTP API (`src/server/api.ts`, token as for static files, JSON). Contract for the web coder:

| Method + path | Body / query | Returns |
| --- | --- | --- |
| `GET /api/docs/:doc/history` | `?user=<id>` | `{entries: Entry[], checkpoints: Checkpoint[], undo: {canUndo, canRedo, llmCount, canUndoLlm}, mirrorChanged: [{screen, variant, part?, path}], warning?}` newest first, entries without element rows left out |
| `POST /api/docs/:doc/undo` | `{user, target: "self" \| "llm"}` | `{ok, entry?, summary?, skipped: n}` |
| `POST /api/docs/:doc/redo` | `{user}` | same |
| `POST /api/docs/:doc/checkpoint` | `{user, name?}` | `{id}` (default name `Checkpoint HH:MM`) |
| `GET /api/docs/:doc/preview` | `?entry=n \| checkpoint=id&screen&variant` | `{wf, style, canvas, exists}` (flattened `.wf` at that point; `exists:false` if the screen/variant did not exist) |
| `POST /api/docs/:doc/restore` | `{user, entry? \| checkpoint?, screen, variant}` | `{ok, changed: n}` |
| `GET /api/docs/:doc/export` | `?format=svg\|png\|wf&screen&variant` | the file, `Content-Disposition: attachment` |
| `POST /api/docs/:doc/mirror` | `{user, path, action: "import" \| "ignore"}` | `{ok, diagnostics?}` |

Unit tests `tests/history.test.ts` + extend MCP tests: per-key undo keeps another author's later edit on the same element; undo of an add that a human later changed keeps the element; undo of a delete restores the same id; redo; undo after a restart (rebuild path) equals the live path; entry not undoable after compaction; LLM undo → suggestion when a human touched the element; LLM restore → suggestion; human restore with ids; auto checkpoint before an LLM edit; `base` from before a restart still rejects a stale op.

## 3. Vision + export (coder V, parallel with S)

- `read_canvas` formats `png` and `svg` (`src/mcp/tools/read-canvas.ts`): flattened `.wf` via `generateFor`, rendered with `src/iw/node.ts` (`renderSvg`, `renderPng`; resvg fallback stays). PNG returns MCP image content plus a small text block `{screen, variant, base, size, crop?}`. Scopes `selection` and `{comment}` crop to the bounding box + 16 px padding: SVG by rewriting the root `viewBox`/`width`/`height`; PNG by decode → crop → encode (`src/iw/png-crop.ts`, Node `zlib`; move the decoder from `tests/helpers/png.ts`). Empty selection → whole canvas plus a note. PNG scale 1 (2 for crops smaller than 200 px).
- `export({format: "wf" | "svg" | "png", screen?, variant?, part?, path})`: `path` absolute or relative to the MCP process cwd. With `screen`: one file; if `path` has no matching extension it is a directory. Without `screen`: every screen's main variant into directory `path` as `<screen-slug>.<ext>`. Creates directories, overwrites files. Returns the written paths.
- Shared helper `renderExport(doc, screen, variant, format)` used by the tool and the HTTP export route.

Unit tests: png/svg read (IHDR size, crop size for selection and comment), export writes files (temp dir), unknown screen errors.

## 4. Web (coder W, after H's API contract; may run parallel with H)

- Sync URL adds `&user=<id>`.
- Top bar (desktop, wireframe 04): **Undo**, **Undo Claude**, **Redo** enabled from `undo` state; Ctrl/Cmd+Z = Undo, Ctrl/Cmd+Shift+Z and Ctrl+Y = Redo (not while typing in a field).
- Menu (D89): desktop Timeline, Export enabled; Share stays disabled (M6). Phone: Timeline and **Undo my last change** enabled.
- Timeline panel (04): right panel on desktop (closes threads while open), full-height sheet on phone. Title + close; filter segmented control **All / <each human> / Claude**; entries newest first with a dot (LLM orange, human hollow, checkpoint blue), summary, "author - n min ago"; manual checkpoints and "Start" inline; auto checkpoints hidden. Rows ≥ 44 px. Bottom: "Undo keeps your edits.", **Undo Claude's changes (n)**, **Redo**, **+ Checkpoint**.
- Preview: tapping an entry or checkpoint shows the current screen/variant at that point read-only ("Preview: <summary>", "Preview only" badge, dashed frame) with **Restore this point**; Esc / close / tapping the entry again leaves preview. Too old (`undoable: false`) → row says "too old to preview", not clickable. `exists: false` → "This screen did not exist then", no restore.
- Export (desktop + phone menu): small sheet: format SVG / PNG / .wf for the current screen/variant → download via the API.
- Mirror banner: "<file> was changed outside the app" with **Import** / **Ignore**.
- History is refetched on doc updates (debounced 300 ms) and every 5 s while the tab is visible.

Unit tests: pure helpers (relative time, entry grouping/filter, menu items).

## 5. E2E (coder E, after all)

`tests/e2e/m5.spec.ts`, both projects, real MCP client (spawned with a temp `CW_HOME`) + two browser contexts (Ana, Bob). Also give m1–m4 helpers a temp `CW_HOME`.
1. Ana moves an element, Bob relabels the same element; Ana presses Undo → position back, Bob's label stays. Redo brings the move back.
2. LLM adds 2 elements (`edit_elements`); Ana clicks Undo Claude → the last one is gone; timeline shows both entries.
3. LLM `undo` after Ana moved the LLM's element → a suggestion appears; Apply works.
4. Timeline: + Checkpoint, Ana deletes elements, preview the checkpoint (read-only), Restore this point → elements back with the same ids (`read_canvas`).
5. `read_canvas png` (image content, PNG signature, size) and `svg` with `scope: selection` (cropped viewBox); `export` writes 3 formats to a temp dir; desktop Export downloads a file.
6. **Restart persistence**: edits by Ana and the LLM, close the MCP client (process exits), start a new one with the same `CW_HOME`, `open_canvas` same doc → `read_canvas` equal, browser reload shows the elements, timeline still lists the entries, Undo Claude still works (storage path), an old `base` still rejects a stale op, mirror `.wf` file exists and matches.
7. Phone: menu Timeline + Undo my last change work by touch; timeline sheet; targets ≥ 44 px. Screenshots to `/tmp/cw-shots/m5-*.png`.

## Work split

1. architect → coder S (storage + host) ‖ coder V (vision + export).
2. architect → coder H (history + MCP + HTTP API) ‖ coder W (web, against the API contract).
3. architect → coder E (e2e, fix bugs found).
4. architect + reviewer: review pass (undo by author never undoes others' edits, Yjs origins, stale base across restart, SQLite durability), full suites, commit, PR.

## Open questions (OQ-68+), with the default we build on

| OQ | Kind | Question | Default (built) |
| --- | --- | --- | --- |
| OQ-68 | user | What does one Undo step revert? | One timeline entry: your changes with gaps under 2 s (D24). |
| OQ-69 | user | Undo when someone else changed the same element later. | Per key: only keys still holding your value go back; others' later values stay. An element you added but someone else changed later is kept. |
| OQ-70 | user | "Undo Claude's changes (n)": one click undoes how much? | The newest Claude change per click; `n` = how many Claude changes can still be undone. |
| OQ-71 | user | Are structure changes (add/rename/delete screen, variant, part) and comments undoable? | No. They show in the timeline as not undoable; use Restore for elements. |
| OQ-72 | user | Which timeline points can be previewed and restored? | Every manual checkpoint, "Start", and every entry still within undo reach; older entries say "too old to preview". |
| OQ-73 | user | Restore scope in the UI. | The screen/variant being previewed; deleted screens/variants are not recreated. MCP `restore` without `screen` covers every container (as suggestions). |
| OQ-74 | user | Auto checkpoints in the timeline UI. | Hidden; only manual ones and "Start" show. MCP `timeline` lists all. |
| OQ-75 | user | Export in the UI. | Menu "Export" on desktop and phone: current screen/variant as SVG, PNG or .wf download. |
| OQ-76 | user | Mirror file edited outside the app. | Banner with Import (as a `file_import` change) / Ignore (rewrite from the model). |
| OQ-77 | user | Redo after a restart. | Redo is lost on restart (undo still works from storage). |
| OQ-78 | tech | Seq numbering vs §12 "`last_seq + 1` per row". | Keep the per-update in-memory seq; a row stores its last seq; `docs.last_seq` = that. Monotonic, survives restart. |
| OQ-79 | tech | LLM author identity. | `llm:<clientInfo.name slug>`; session id in `doc_updates.session_id`; "Undo Claude" targets any `llm:` author. |
| OQ-80 | tech | Undo engine. | Server-side 3-way per-key planner on entry diffs (memory, or rebuilt from storage), not a per-author `Y.UndoManager`; one path for live, restart, humans and the LLM. |
| OQ-81 | tech | Two `cw` processes on one `~/.cw` before the M6 lock/handover. | `host.lock` with pid; the second process runs in memory and warns in every MCP result. |
| OQ-82 | tech | Human-delete records (D83) after a restart. | Memory only; after a restart an op on a deleted id fails as "not found". |
| OQ-83 | tech | When is a `pre_llm_edit` checkpoint made? | Before an MCP mutating call only if anything changed since the newest checkpoint. |
| OQ-84 | tech | Mirror file layout. | `~/.cw/mirrors/<doc>/<screen>.wf`, `<screen>.<variant>.wf`, `parts/<part>.wf` (slugs, `-<id>` on clash). |
| OQ-85 | tech | PNG crop for scoped reads. | Render the full screen with IW's PNG build, then crop the raster in Node (zlib); SVG crop by `viewBox`. |
| OQ-86 | user | Timeline label of a human entry after a restart (live ones say "Moved X"). | "Edited N elements", so the timeline needs no full rebuild per entry. |
| OQ-87 | tech | `base` older than the server start, for checks that use memory-only records (variants a human added, D83 deletes). | Rejected as stale; the LLM re-reads. |
