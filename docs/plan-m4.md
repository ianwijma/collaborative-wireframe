# Plan: M4 (screens, variants, parts, responsive)

Scope: spec §14 M4, §3 (layout), §3.1 (ids), §3.3 (parts), §8 (variants), §9 (screens), §9a (phone, single menu), §11 (`manage_screens`, `manage_variants`, `manage_parts`), §12 (part sentinels, bulk ops); D16, D17, D21, D32, D33, D37, D46, D47, D58, D66. Wireframes: desktop `03-variants`, `05-menu`, `06-wf-drawer`, `08-screens`; phone `m4-menu`. Not in M4: timeline, undo, checkpoints, export, SQLite (M5); share link, QR, pinch (M6); flow arrows, merging variants (not v1).

## Ground rules for every coder

- Never change Instant Wireframe (IW). Never touch `/home/ian/.t3/**` or `~/.cache/cw/**`. If IW seems to need a change: stop, report `QUESTION:`.
- Create/edit files only with Read/Edit/Write tools, never via shell redirects, sed, heredocs or scripts.
- Run only the tests you touched (`pnpm vitest run <file>`, `pnpm playwright test <file>`). Build with `pnpm run build` before e2e. Typecheck: `pnpm exec tsc --noEmit -p tsconfig.json` and the web tsconfig.
- Don't edit `docs/decisions.md`. A new undecided choice: report `QUESTION:` with a default, use the default, keep going.
- Plain UI (D32, D57). Every touch control ≥ 44×44 CSS px (D33). Desktop and phone.
- Don't commit; the architect commits.

## Terms (fixed for M4)

- **Container**: anything with `canvas` + `elements` maps: a screen variant, or a part. Addressed by the pair `(screenId, variantId)`. A part uses the §12 sentinels: `screenId = "@part:<partId>"`, `variantId = "@part"`. So every existing per-variant path (ops, applyWf, element index, comments, suggestions, web `Target`) works on a part unchanged.
- **Part instance**: an element `{type: "part", props: {partId}}` in a screen variant. Its rect is `x, y` + the part canvas size (`w, h` stored, kept in sync on insert; not resizable). No nesting: a part cannot contain a part instance.
- **Inlined element**: a part's element as written into a screen's `.wf`: translated by the instance `x, y`, written with the instance's `layer`, at the instance's paint position, in the part's paint order. Exposed id `<screen>/<variant>/<partId>:<id>`; read-only on the screen.
- **Recommended**: optional boolean `recommended` on a variant map ("Claude prefers" badge, wireframe 03). At most one per screen; setting it clears the others in the same transaction.

## 1. Shared model (step 1, coder S)

New `src/model/structure.ts` (pure Yjs, used by server and web; every function is one `doc.transact(fn, origin)`):

| Function | Does |
| --- | --- |
| `listScreens(doc)` | `[{id, name, order, main, variants: [{id, name, parent, createdAt, recommended}]}]` sorted by `(order, id)`; variants by `(createdAt, id)`. `main` falls back to the first variant when the stored main is gone. |
| `listParts(doc)` | `[{id, name, canvas, usedBy: [{screen, variant, instanceIds}]}]` sorted by `(name, id)`. |
| `renameScreen / reorderScreen(doc, id, beforeId \| null, origin)` | `order` = fractional key between neighbours (`src/model/order.ts`). |
| `duplicateScreen(doc, id, origin)` | New screen right after, name `"<name> copy"`, deep copy of **every** variant (same element ids, same variant ids, `parent` kept), `main` kept. |
| `deleteScreen(doc, id, origin)` | Throws if it is the last screen. |
| `createVariant(doc, screenId, fromVariantId?, {name?, recommended?}, origin)` | Deep copy of the source variant's canvas + elements (ids kept, §3.1), `parent = from`. Default source = main. Default name = next free letter `B, C, …` (main is `A`-ranked by `createdAt`). Returns new variant id (`newId`). |
| `renameVariant`, `setRecommended(doc, screenId, variantId \| null)` | |
| `promoteVariant(doc, screenId, variantId)` | `main = variantId`. |
| `deleteVariant(doc, screenId, variantId)` | Throws for the main variant or the last variant. |
| `variantToScreen(doc, screenId, variantId, origin)` | New screen after `screenId`, named `"<screen> - <variant>"`, holding a copy of that variant as its `main`; removes the variant from the source. ("Keep all as screens".) |
| `createPart(doc, {name, canvas?}, origin)` | Default canvas `{w: 390, h: 96}`, style of the first screen. Returns part id. |
| `renamePart`, `deletePart(doc, partId, origin)` | Delete also removes every instance of it from every variant, same transaction. |
| `addPartInstance(doc, screenId, variantId, partId, {x?, y?, aboveId?}, origin)` | Element `type "part"`, `props.partId`, `w/h` = part canvas size, default `x = 0, y = 0`, `order` on top. Rejects parts. |
| `containerOf(doc, screenId, variantId)` | Variant map or part map (sentinel). |

- `getVariant` in `src/model/doc.ts` resolves the sentinel (`@part:<id>` → `parts.get(id)`), so `applyOps`, `applyWf`, the host index and the web keep working for parts. `allIds` already covers parts.
- Copies are deep (`plainToElement(elementToPlain(m))`), never moving a Y type.
- Concurrency: a dangling `main` falls back (above); a part instance whose part is gone is skipped by the generator and reported by `read_canvas` as a warning; ordering ties break by id; duplicated keys never collide (random ids).

`src/wf/generate.ts`: `GenerateInput` gets `parts?: ReadonlyMap<string, {canvas, elements}>`. A part instance is replaced by its inlined elements; the line map entry is `{line, elementId: "<partId>:<id>", instanceId}`. A missing part writes nothing. `generateWf` stays deterministic. New helper `generateFor(doc, screenId, variantId)` that collects the parts.

Catalog: `part` is not an IW type; add a non-picker catalog entry (or a guard) so `getEntry("part")`, `rectOf`, ops validation, hit-testing and `diffToOps` handle it (box kind, no label/flags).

Unit tests: `tests/structure.test.ts` (every function, last-screen/main-variant guards, deep copy keeps ids, recommended exclusivity, delete part removes instances, concurrent: two docs, promote vs delete of the same variant → fallback main; delete part vs insert instance → skipped). `tests/generate.test.ts`: flattening, offsets, layers, missing part, line map.

## A. Server + MCP (step 2, coder A)

Host (`src/server/host.ts`):
- Observe `parts` too: element keys `@part:<partId>/@part/<id>`, same records as screens.
- Bulk ops (§12): when a variant/screen copy happens, copy `elementEdits`/`humanEdits` records of the source prefix to the new prefix (the copy is not a human edit). The copy itself must **not** be recorded as an element add: the observer skips events on a newly added variant/part map (path length ≤ 3).
- Structure delete: drop all records (and `humanDeleted`) under the removed prefix.
- D87: comments of a deleted **variant** move to the main variant at the same region, `elementIds` cleared (area comments); comments of a deleted **screen** (or part) are set `resolved` and stay readable in the thread list ("Screen deleted"). Both done in the same transaction as the delete (`structure.ts`, so the web and MCP behave alike). A pending suggestion whose container is deleted becomes `stale`.

`src/mcp/context.ts`: `resolveTarget(doc, screen?, variant?, part?)`. `part` (id or name) is exclusive with `screen`/`variant`. `screen: "@part:<id>"` also works. Default screen stays as today. `localId` rejects `<partId>:<id>` refs with "this element belongs to part X; edit it with part: X". `snapshot()` uses `generateFor` (flattened).

Tools:
- `manage_screens({action: add|rename|reorder|duplicate|delete, screen?, name?, before?, preset?, base?, summary})`. `add` default canvas like D66; `reorder` moves before `before` (omit = last).
- `manage_variants({action: create|rename|promote|delete|recommend|to_screen, screen, variant?, from?, name?, base?, summary})`. `create` returns the new id; "3 options" = 3 calls.
- `manage_parts({action: create|rename|delete|place, part?, name?, w?, h?, screen?, variant?, x?, y?, base?, summary})`. `place` adds an instance.
- Stale-base rule for structure: `delete` (screen, variant, part) and `to_screen` need `base`; rejected with `HumanEditedError`-style message if a human changed any element in the removed container(s) after `base` (for a part: also any instance). Other actions need no base.
- `read_canvas`, `edit_elements`, `write_wf`, `suggest`: add `part?`. `read_canvas` output adds `part?`, `instances: [{id, partId, rect}]` and inlined elements with `readOnly: true` and id `<screen>/<variant>/<partId>:<id>`; `variant: "*"` with format `elements` returns `{variants: [...]}` (one entry per variant, for compare).
- `edit_elements` `add {type: "part", props: {partId}}` places an instance; ops on inlined ids are rejected per op with the message above.
- `write_wf` on a screen with instances (OQ-61): before matching, each instance's inlined lines are looked up by exact D50 stage-1 match. All found → lines consumed, instance kept (moved if all lines are offset by the same dx, dy). None found → instance deleted. Some → whole write rejected with a diagnostic naming the part. Remaining lines go through the normal matcher.
- `get_context`: adds `screens` (from `listScreens`, with `elementCount`) and `parts` (id, name, usedBy count); each human's entry shows `part` when they are in a part.
- Tool descriptions in `src/mcp/guidance.ts` mention parts and variants briefly.

Unit tests: extend `tests/mcp-tools.test.ts` (or new `tests/mcp-structure.test.ts`): each action, error texts, part read/edit/write round trip, flattening in `read_canvas`, write_wf part rules, stale-base delete rejection, copied records (a human edit before the copy still rejects an LLM op on the copy with an old base).

## B. Web app (step 2, coder B, parallel with A)

State: `ViewWant` gains `mode: "edit" | "board" | "variants"`; a part is just a `ViewWant` with the sentinel ids. `useView` returns `screens`, `parts`, and the parts map for rendering. Rendering uses the flattened `.wf`.

Desktop (wireframes 05, 08, 03, 06):
- **Screen switcher** in the top bar: `"<name> - i of n"` with chevron (08). Lists screens, then `+ Screen`. Each row has a ⋯ button (D90) with Rename, Duplicate, Move up, Move down, Delete (confirm). In a part: `"Part: <name>"` and a `Back to <screen>` button.
- **Menu** (hamburger, 05): All screens, Variants, Parts, View .wf, then disabled "Timeline", "Export", "Share public link" (title "Coming in M5/M6").
- **Board view** (§9): all screens side by side in `order`, each rendered as its own SVG at its own canvas size (scaled to a common height), name under it, main variant. Per card: Open, Rename, Duplicate, Delete (confirm), Move left/right. `+ Screen` card at the end.
- **Variant tabs**: a tab strip above the canvas when the screen has ≥ 2 variants; the main tab marked "main"; `+ Variant` tab (copy of the current one).
- **Variants view** (03, D85): title "Variants of <screen>"; one column per variant (`<letter> - <name>`, "Claude prefers" badge, "main" badge), rendered SVG; a checkbox per column (≥ 44 px) and one **Pick** button. The first ticked variant (tick order) becomes main, the other ticked ones stay as variants, the unticked ones are deleted after a confirm ("Delete N variants?"). One transaction (`pickVariants` in `structure.ts`). Hint: "The first one you tick becomes main. Unticked variants are deleted." **Compare** (D88): pick two variants, shown side by side at the same scale, no highlighting. Per column: Rename. No "Keep all as screens" / "Discard all".
- **Parts panel** (from menu): list of parts (name, "used on n screens"), Open (edit in its own canvas), Rename, Delete (confirm, says how many instances go), `+ Part`. Elements panel gets a **Parts** group at the end: tap/drag inserts an instance.
- **Part instance on a canvas**: drawn as one dashed group with the part name; select / move / delete / layer like an element; no resize, label or flags; property bar shows "Part: <name>" + **Edit part** (opens the part). Inlined elements are not hit-tested separately.
- **.wf drawer** (06, D46): right-side panel, title ".wf" + "Read only" badge, the generated text with line numbers, clicking a line selects its element (inlined lines select the instance), IW diagnostics listed under it, "Read only. Change it on the canvas or ask Claude.", **Copy**. Closed by default (D21).

Phone (m4-menu, D32): canvas stays full screen; same screen switcher in the top bar. The single menu holds: All screens, Variants, Parts, View .wf, disabled Timeline and "Undo my last change" (M5). Board, Variants, Parts and `.wf` open as full-height bottom sheets; variants show one column at a time with horizontal scroll-snap. All targets ≥ 44 px.

Unit tests: `tests/web-model.test.ts` (screen/part view reading, compare diff helper), `tests/web-structure.test.ts` if new pure helpers.

## C. E2E (step 3, coder C, after A and B)

`tests/e2e/m4.spec.ts` (keep m1–m3 green), both projects, real MCP client + two browser contexts (Ana, Bob):
1. Ana adds a screen from the switcher; Bob sees "… - 2 of 2"; MCP `get_context` lists both. Rename, duplicate, reorder, delete from the board view; MCP sees each.
2. MCP `manage_screens add` + `edit_elements` → Ana's board shows the new screen rendered.
3. MCP `manage_variants create` ×2 + `recommend` → Variants view shows 3 columns and the badge; Compare shows two side by side; tick C then A, Pick, confirm → main = C, A kept, B deleted (`read_canvas`); a comment on B moved to main as an area comment (D87). Deleting a screen with a comment → thread resolved, still listed.
4. Variant tabs: Ana edits variant B, main untouched (`read_canvas` both).
5. Parts: MCP `manage_parts create` + `edit_elements` on `part` + `place` on two screens; both screens render it; Ana edits the part (Open part, move element) → both screens update live; `read_canvas` shows inlined read-only ids; `edit_elements` on an inlined id is rejected.
6. `.wf` drawer: open from the menu, text matches `read_canvas`, Copy works (clipboard permission on desktop only), click line selects.
7. Stale base: Ana edits an element in variant B after the LLM read; `manage_variants delete` with the old base is rejected.
8. Phone: menu holds the items; board, variants and parts sheets work by touch; tap targets ≥ 44 px. Screenshots to `/tmp/cw-shots/m4-*.png`.

## Work split

1. architect → coder S: shared model (`structure.ts`, `getVariant` sentinel, generator flattening, catalog `part`, unit tests).
2. architect → coder A: server + MCP (section A) ‖ architect → coder B: web (section B).
3. architect: review diffs + screenshots.
4. architect → coder C: e2e (section C), fix bugs found.
5. architect: review pass (correctness, Yjs concurrency, stale-base), full suites, commit, PR.

## Open questions (OQ-53+), with the default we build on

Answered 2026-12-22, recorded as D85–D92. Changed from the default: OQ-53 (D85), OQ-57 (D90), OQ-63 (D87), OQ-65 (D88). The rest stay as written (D86, D89, D91, D92). Rows below show the decision.

| OQ | Question | Decision |
| --- | --- | --- |
| OQ-53 | Wireframe 03 has Pick / Keep all as screens / Discard all; spec §8 says tabs, compare, make main, delete. | **D85:** tick one or more variants, then Pick: first ticked = main, other ticked stay, unticked are deleted (confirm). No "Keep all as screens" / "Discard all" in the UI. Variant tabs stay in the editor. MCP: `manage_variants pick {variants: [ids], base}` does the same (deletes need `base`, OQ-62). |
| OQ-54 | "Claude prefers" badge: where is it stored? | Variant key `recommended: boolean`, at most one per screen, set with `manage_variants recommend`; humans can't set it. |
| OQ-55 | `.wf` drawer: under the canvas (D21, §4) or on the right (approved wireframe 06, D58)? | Right side panel on desktop as in 06, bottom sheet on phone; closed by default (D21). Plain `<pre>` with line numbers, no CodeMirror in M4. |
| OQ-56 | Phone menu contents: m4-menu shows Timeline, Variants, Undo my last change. | All screens, Variants, Parts, View .wf; Timeline and Undo my last change shown disabled until M5. Desktop menu (05): same items plus disabled Export and Share public link. |
| OQ-57 | Where do rename / duplicate / reorder / delete of screens live? | **D90:** board view cards (Open, Rename, Duplicate, Delete, Move left/right) **and** a ⋯ menu per row in the top-bar switcher. |
| OQ-58 | Part instance geometry and layering. | Instance at `x, y`, size = part canvas, not resizable; inlined elements translated, written with the instance's layer at its paint position. No nested parts. |
| OQ-59 | Deleting a part that screens use. | Allowed with confirm; removes all instances in the same transaction. A concurrently inserted instance of a deleted part renders nothing and `read_canvas` warns. |
| OQ-60 | How tools address a part. | `part` param (id or name) on `read_canvas`, `edit_elements`, `write_wf`, `suggest`; also `screen: "@part:<id>"`. Exposed ids of part content: `@part:<partId>/@part/<id>`; inlined on a screen: `<screen>/<variant>/<partId>:<id>` (read-only). |
| OQ-61 | `write_wf` on a screen with part instances. | Inlined lines are consumed by exact match; all present → instance kept (moved if uniformly offset); none → instance deleted; some → write rejected with a diagnostic naming the part. |
| OQ-62 | Stale-base rule for structure changes by the LLM. | `delete` (screen, variant, part) and `to_screen` need `base` and are rejected if a human changed an element inside after `base`. Rename, reorder, add, duplicate, create, promote, recommend, place need none. |
| OQ-63 | Comments and suggestions of a deleted screen/variant/part. | **D87:** deleted variant → its comments move to main at the same region as area comments (`elementIds` cleared); deleted screen (or part) → comments set resolved, still readable ("Screen deleted"); pending suggestions there → `stale`. Comments are never copied to a new variant (§8). |
| OQ-64 | Default variant name. | Letters by creation order: main is A, new ones B, C, …; shown as `<letter> - <name>` in the Variants view; default name = the letter. |
| OQ-65 | Compare in M4. | **D88:** two variants side by side, no highlighting. |
| OQ-66 | Inserting a part from the UI. | A "Parts" group at the end of the Elements panel; no "make part from selection" in M4. |
| OQ-67 | `read_canvas` across variants. | `variant: "*"` with format `elements` returns every variant of the screen. |
