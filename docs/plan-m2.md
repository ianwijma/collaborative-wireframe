# Plan: M2 (canvas editing, responsive)

Scope: spec §14 M2, §4, §5, §6a rule 2, §9a, §10 (`scope: "selection"`), §11 (`get_context`); D11, D22, D32, D33, D35, D57, D60, D64, D66, D68. Wireframes `docs/wireframes/01-editor`, `08-screens` (top bar only), `m1-editor`, `m2-elements`, `m2b-edit-element`. Not in M2: comments (M3, matcher untouched), screens/variants UI (M4), undo (M5), QR/Funnel/pinch-zoom (M6).

## Ground rules for every coder

- Never change Instant Wireframe (IW). Never touch `/home/ian/.t3/**` or `~/.cache/cw/**`. If IW seems to need a change: stop, report `QUESTION:`.
- Create/edit files only with Read/Edit/Write tools, never via shell redirects, sed, scripts.
- Run only the tests you touched (`pnpm vitest run <file>`, `pnpm playwright test <file>`). Do not run the full suite.
- Don't edit `docs/decisions.md`. Don't touch `src/wf/match.ts`. A new undecided choice: report `QUESTION:` with a default, use the default, keep going.
- Keep the UI minimal (D32, D57). Every touch control ≥ 44×44 CSS px (D33).
- Don't commit; the architect commits.

## Shared contract: awareness state (spec §5)

Every browser tab sets (y-protocols awareness, field by field):

```ts
user:      { id: string; name: string; color: string; kind: "human" }
screen:    string            // screen id shown
variant:   string            // variant id shown
selection: string[]          // plain element ids (not exposed ids)
cursor:    { x: number; y: number } | null   // canvas px, null when the pointer is off the canvas; throttle ≥ 50 ms
dragging:  string | null     // element id being moved/resized right now
```

The server sets one state per hosted doc for the LLM (its own awareness clientID):

```ts
user:      { id: "llm", name: "Claude", color: "#c2410c", kind: "llm" }
screen, variant              // of its last edit/read
selection: string[]          // ids touched by its last edit (added/updated)
cursor:    null
dragging:  null
activeAt:  number            // ms epoch of its last tool call
```

Put the TS types in `src/model/presence.ts` (imported by server and web).

## A. Server (coder A)

Files: `src/server/host.ts`, `http.ts`, `sync.ts`, `cli.ts`, `src/model/doc.ts`, `src/model/presence.ts` (new), `src/mcp/server.ts`, `src/mcp/context.ts`, `src/mcp/tools/{open-canvas,edit-elements,write-wf,read-canvas,get-context(new)}.ts`, tests `tests/server.test.ts`, `tests/mcp-tools.test.ts`, `tests/model.test.ts`.

1. **All interfaces (D64, D60):** default bind `0.0.0.0` (keep `bindHost` option for tests). Token stays required. `url()` keeps `127.0.0.1` for the local browser. Add `lanUrls(name)`: one URL per non-internal IPv4 of `os.networkInterfaces()`. `open_canvas` returns `{url, lanUrls, doc}`; `cw mcp` logs the URLs to stderr once on start.
2. **New doc (D66):** `Screen 1`, variant `main`, preset `phone`, style **`clean`** (in `addScreen` default or in `ensureDoc`; update the doc comment and tests).
3. **element_edits index (§6a rule 2):** replace `humanSeq` with `elementEdits: Map<"<screen>/<variant>/<id>", {seq, author, kind: "add"|"update"|"delete"}>` stamped for **every** transaction that touches an element (any origin). Author: `llm:<session>` for LLM origins; for a WS update the origin is the socket → the human's `user.id` from that socket's awareness state (`"human"` if unknown). A human change = author not starting with `llm:`.
   - `edit_elements`: update/delete/reorder on an element with a human edit after `base` → op rejected with `{op index, id, reason, current: elementToPlain | null (deleted), editedBy, seq}`. Also an update/delete/reorder on an element a human **deleted** after `base` → rejected with `current: null`. `add` with `above_id` whose anchor a human changed: allowed.
   - `write_wf`: stays all-or-nothing; the rejection lists every element as above.
   - Keep the existing test behaviour green; add tests for delete-after-base and author ids.
4. **LLM presence:** `HostedDoc` owns a server-side `Awareness` (y-protocols) with its own clientID, synced to all sockets like a client's (sync.ts already relays; make it also broadcast the server's own state changes and include it in the initial awareness send). Each MCP tool call on the doc sets `activeAt`; `edit_elements`/`write_wf` set `screen`, `variant`, `selection` = ids added/updated.
5. **`get_context()` tool:** `{doc, base: seq, online: [{id, name, color, kind, screen, variant, selection: exposedIds, dragging}], openComments: 0, lastHuman: {id,name} | null}` (humans + the LLM itself, from the server awareness). "Most recent human" = the human whose awareness changed last.
6. **`read_canvas` `scope: "selection"`:** the most recent human's screen/variant and selection; returns only those elements (format `wf`/`elements`; `text` stays the full screen text, `elements` filtered). Empty selection → empty list.
7. Tests: unit for 1 (bind host default, lanUrls shape), 2, 3, 4 (a y-websocket client sees the LLM awareness state after an `edit_elements`), 5, 6.

## B. Web app (coder B)

Files: `web/src/**`, `web/index.html` if needed, new unit tests `tests/web-*.test.ts` for pure logic.

**Structure** (split into small modules; App.tsx stays thin):
- `identity.ts`: keep `cw.userId`; add `cw.userName`, `cw.userColor`. `NamePrompt.tsx` (D68): modal on first open (no name stored): name field + 8 colour swatches (44 px), "Start" button. Can't be skipped; name 1–24 chars. After that, awareness `user`.
- `sync.ts`: expose `provider.awareness`. `presence.ts`: hook that reads other states (ignore own clientID), sets own fields; cursor throttled 50 ms.
- `model.ts`: read the shown screen/variant (first screen by `order`, `main`) and its elements as plain objects, re-read on doc update. Writes (each one `ydoc.transact(fn, "human:<userId>")`): `addElement(type)`, `moveResize(id, rect)`, `setLabel`, `toggleFlag`, `setColor`, `remove`, `duplicate` (new id via `newElementId`, offset +8,+8, order just above), `layerUp/Down` (order key between the next two neighbours in paint order on the same layer, via `src/model/order.ts`). Reuse `src/model/*` and `src/catalog/*` (import paths already work for web? check vite config; if not, add an alias, don't copy code).
- `geometry.ts` (pure, unit-tested): canvas↔screen mapping from zoom + offset, hit-test topmost by paint order (`comparePaint`), snap to 8 px grid, rect of point types (D44 width estimate, reuse the catalog/generator helper if one exists), clamp min size 8×8.

**Layout** (CSS breakpoint: phone < 768 px wide):
- Top bar (wireframe 01/08): menu icon (inert), screen name, Claude chip ("Claude working" orange when LLM `activeAt` < 10 s ago, else "Claude idle" green; hidden if no LLM state), sync chip (existing), presence avatars (initial in a coloured circle, others only, max 4 + "+n"), then **Undo**, **Undo Claude**, **Redo** buttons, `disabled`, `title="Coming in M5"`. On phone: hide Undo/Undo Claude/Redo and sync chip text (keep a dot); avatars max 2.
- Desktop: left icon rail (Elements, Comment, Threads; Comment/Threads disabled, `title="Coming in M3"`), Elements panel open by default next to it (search field + list, "Click to add it. Select on canvas to edit."). Canvas fills the rest, zoom control top-right of the canvas: `-`, `NN%` (click = fit), `+`; steps 25,50,75,100,125,150,200,300,400 %; default fit. Canvas area scrolls when the screen is larger than the view.
- Phone: canvas full screen; bottom toolbar (Elements, Comment, Threads; latter two disabled) per m1. Elements → bottom sheet (m2-elements): 3-column grid of buttons, search field, hint text; tap = add + close sheet. Selected element → edit sheet (m2b): title = element's picker name, label field, flag toggles, colour row, a row Duplicate / Up / Down, Delete. Sheet closes on deselect; the sheet never covers the selected element (scroll/pan the canvas area so it stays visible above the sheet, or cap sheet height at 50 %).
- **Picker list:** default shows Button, Input, Text, Heading, Image, Checkbox, Toggle, List, Card, Table, Nav, Tabs; search filters over all catalog types (name, type, aliases). Names: a `PICKER_NAMES` map in web for every catalog type (short human names, e.g. `btn` Button, `in` Input, `h` Heading, `t` Text, `n` Note, `tog` Toggle, `sel` Dropdown, ...). Add: catalog default size, default label; position = centre of the visible part of the screen, snapped; docked/overlay types use the same default-spot logic MCP `add` uses (reuse the function, don't copy); full types use the canvas rect. Order on top (or just above the selection). Select the new element.

**Canvas interaction** (pointer events, one code path for mouse and touch; overlay `<div>`/SVG on top of IW's SVG, in canvas px scaled by zoom):
- Tap/click selects topmost element; tap on empty canvas deselects. Escape deselects.
- Mouse: press-drag on any element selects and moves. Touch: drag moves only when it starts on the already-selected element (else no-op, M6 does pan). Move threshold 4 px.
- One resize handle at the bottom-right corner of the selection: visible 12 px dot, hit area 44×44. Box types only (`kind === "box"`; `l`/`a` may resize to any sign? keep w,h ≥ 8 for M2). Point types and full types: no resize; full types no move.
- During drag/resize: local preview only (overlay outline + translated ghost), awareness `dragging = id`; on release one transaction writes x,y(,w,h) snapped. Last write wins.
- If another user's `dragging` equals an element: draw their coloured outline + tag "<name> is moving this" on it (visible to everyone else, including someone dragging the same element).
- Others' selections: coloured dashed outline + small name tag. LLM selection: same, colour from its state, tag "Claude". Others' cursors: small coloured arrow + name at `cursor` (canvas px), hidden after 10 s of no change.
- Desktop: double-click opens an inline label field over the element (Enter commits, Escape cancels). Delete/Backspace deletes (not while typing). Ctrl/Cmd+D duplicates.
- **Floating property bar (desktop, wireframe 01):** anchored just above the selection (below if no room): label input (commits on Enter/blur), boolean flag toggles from the catalog (`.s` Primary, `.f` Fill, `.o` Outline, `.d` Dashed, `.on` On, `.x` Checkboxes, `.b` Bold, `.c` Centre, `.r` Right, `.m` Muted, `.n` Arrowhead — confirm meanings from IW docs in the IW package's `docs/wf-language.md`; read-only), colour swatches (none + `COLOR_FLAGS`, one at a time), Duplicate, Layer up, Layer down, Delete (icons with `aria-label` and `title`). Numeric flags (`.rN`, `.nN`, `.pN`) and `size` are not in M2.
- If the selected element is deleted by someone else, clear the selection.

**Rendering:** keep IW SVG as the base layer; the overlay uses the model rects. Fit must use the canvas size from the model (not the IW art size) so overlay and art line up; verify with a screenshot at desktop and phone.

## C. E2E (coder C, after A and B)

`tests/e2e/m2.spec.ts` (keep m1 green; update m1 if the name prompt or new layout breaks it — fill the prompt in a helper). Runs in both Playwright projects. Real MCP client over stdio + two pages in **two browser contexts** (separate localStorage → two people, names "Ana" and "Bob"):
1. Prompt shows on first open; after Start, both pages show the other's avatar.
2. Ana adds a Button from the panel/sheet; Bob sees it; `read_canvas` lists it.
3. Ana selects + moves it (mouse drag on desktop, touch drag on phone via `page.touchscreen`/pointer events); Bob sees the new x,y; resize via the corner handle changes w,h.
4. Label edit, flag toggle, duplicate, layer up, delete: model checked via `read_canvas`.
5. Ana selects an element → `get_context` shows Ana with that selection; Bob sees Ana's selection outline.
6. Ana starts dragging (pointer down + move, not released) → Bob sees "Ana is moving this".
7. LLM `read_canvas` (base), Ana moves the element, LLM `edit_elements` update with the old base → rejected with `current` and Ana's id as `editedBy`.
8. LLM `edit_elements` → both pages show "Claude working" and the "Claude" outline on the touched element.
9. Tap targets ≥ 44 px for all visible buttons in both projects. Screenshots to `/tmp/cw-shots/m2-*.png`.

## Round 2: PR #3 review fixes + D71–D77

### Server (coder A2)
- **R1 (HIGH)** `src/mcp/context.ts:~85`, `edit-elements.ts:~170`, `write-wf.ts:~58`: `base` is not tied to the doc. Reject any edit whose `base > doc.seq` (error "base is from another doc or the future; re-read"), and make the base checks always use the target doc's index. Test: base read on doc A (high seq) used on doc B → rejected, and a human edit on B after B's real base is still caught.
- **R5 (LOW)** `host.ts:~57-63, ~107`: prune the edit-tracking maps: on element delete drop the non-human entries; keep only what rejection needs (the human-delete record, pruned once every connected LLM base is past it, or capped at the last 1000 deletes). Test.
- **D72** Claude chip: new MCP tool `set_status({working: boolean, note?: string})` → LLM awareness `working: boolean` (add to `src/model/presence.ts` contract) + `activeAt`. Other tool calls only bump `activeAt`. Tool descriptions tell the LLM to call `set_status(true)` when it starts a task and `false` when done. Test.

### Web (coder B2)
- **R2 (HIGH)** `web/src/Canvas.tsx:~75, ~139`: track the gesture by `pointerId`; ignore other pointers while a gesture runs; always clear `drag.current` and awareness `dragging` on that pointer's `pointerup`/`pointercancel`/`lostpointercapture`. Unit test on the gesture logic (extract a pure state machine if needed) + e2e: two touch points → no stuck "is moving" hint.
- **R3 (MED)** `Canvas.tsx:~131`, `model.ts:~209`: write only the fields that changed (resize from the bottom-right writes only w,h; move writes only x,y). Test.
- **R4 (LOW)** `Canvas.tsx:~120`: clear `dragging` (and `cursor`) on unmount.
- **D71** snap 5 px; Shift or Ctrl held during the gesture → 10 px. Duplicate offset = 5 px (one step). Keyboard: Ctrl+D still duplicates.
- **D72** chip: "Claude working" when the LLM state has `working: true` and its `activeAt` changed < 10 s ago (local clock, as now); else "Claude idle".
- **D73** small **layer list**: a button "Layers" (desktop: in the zoom control row / canvas corner; phone: in the bottom toolbar or top of the elements sheet) opens a list of all elements in paint order (top first, name + label); tapping one selects it. This is the only way to select `dim`/`blur`; canvas hit-test still skips them. Keep it minimal.
- **D74** `l`/`a`: two end-point handles (start = x,y; end = x+w,y+h), 44 px hit areas; w/h may be negative. No corner handle for them.
- **D75** number steppers (−, value, +; 44 px) for numeric flags of the type (`.rN` radius, `.nN` count, `.pN` percent 0–100 step 10) and text `size` (point types `t n h`, and `b` which has `size`): property bar and phone sheet. Absent flag = off; first + sets a sensible default (r 8, n 3, p 50). Check flag value format in the IW package's `docs/wf-language.md` and the generator (`src/wf/generate.ts`) for how `props.size` / `.rN` are stored.
- **D76** zoom control on the phone too (same −, %, + ; % resets to fit).
- **D77** elements panel lists all 38 catalog types, grouped (Basic, Form, Bars, Overlays, Text, Full-screen — use catalog `group` / `kind`), with search; phone sheet grid grouped the same way with headings.
- Update e2e `tests/e2e/m2.spec.ts` for the changes (layer list selects a `dim`, line end-point drag, stepper changes `.rN`, phone zoom).

## Work split

1. architect → coder A: server (section A). Parallel with 2.
2. architect → coder B: web (section B). Parallel with 1; uses the contract above.
3. architect: review A+B diffs, screenshots.
4. architect → coder C: e2e (section C), fix bugs found.
5. architect: full suite once (output to file), commit, PR.
