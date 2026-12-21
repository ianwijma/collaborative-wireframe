# Collaborative Wireframe: v1 spec

Status: draft. Decisions: `docs/decisions.md` (D1-D61; D48-D51 settle the schema and converter follow-ups). D56 replaces D27, D31 and D34 (network binding); D59-D61 settle the Funnel timeout, the port and the Funnel on handover. D58 makes wireframes 01-08 the desktop reference. D37-D39 replace D3, D7, D20 and D23 (design pivot: our own element model, IW only renders). D40-D47 answer OQ-21 to OQ-28. `docs/iw-requirements.md` is retired (D39) except two user-approved requests: an IW `package.json` (D42) and diagnostics (D45), both **done in IW v0.2.0 (PR #15)**. D51 (interim warning strings) is **superseded by v0.2.0**. Everything else stays IW-free.

## 1. Goal

People and an LLM edit wireframes together, live, in a browser on the user's machine. The source of truth is our own element model (D37): elements with an id, type, position and props, synced with Yjs as structured data. `.wf` text is generated from the model, and Instant Wireframe (IW) only renders it (D2, D39). The LLM connects over MCP from any chat app (D6), starts the app itself (D5) and edits through structured tools or `.wf` (D38).

Two ground rules:
- **No in-app chat (D10).** In the app, the human talks to the LLM only through area comments. The LLM is driven from the user's own chat app over MCP.
- **Human edits win (D11).** The LLM accepts every human edit and never reverts or blocks one. To change human work it posts a suggestion, and the human applies or dismisses it.

Out of scope for v1: in-app chat, hosting, sharing beyond the user's own devices (the only access beyond localhost is the all-interfaces listener for LAN/Tailscale devices and the temporary "Share public link", section 2.2, D56), accounts, freehand drawing (D4), any IW change beyond the two approved requests (D39, D42, D45; any further IW change needs the user's approval first).

### 1.1 Layout (D10, D12)

```
+-----------+-------------------------------+-------------+
| Elements  | Screen / variant tabs  presence| Comment     |
| panel     +-------------------------------+ threads     |
| (picker,  |                               | (open,      |
|  search)  |           Canvas              |  working,   |
|           | (area comment boxes,          |  done)      |
|           |  suggestion ghosts)           |             |
+-----------+-------------------------------+-------------+
  Overlays: inspector for the selection, timeline drawer.
  Under the canvas: .wf text drawer, closed by default, opened from the toolbar (D21)
```

This is the desktop layout. On a phone the layout is responsive, see section 9a (D30).

Top bar (wireframe 01, D58): one slim bar with the menu, the screen switcher, the Claude chip, then **Undo**, **Undo Claude** and **Redo** buttons. Undo and Redo act on your own changes; Undo Claude undoes the LLM's last change (section 7, D26).

Design reference (D36, D58): desktop wireframes `docs/wireframes/01-editor` to `08-screens` (`01-editor`, `02-comment-thread`, `03-variants`, `04-timeline`, `05-menu`, `06-wf-drawer`, `07-share`, `08-screens`); the old versions are in `docs/wireframes/before/`. Phone wireframes `docs/wireframes/m1-editor`, `m2-elements`, `m2b-edit-element`, `m3a-comment-create`, `m3b-comment-thread`, `m4-menu`, `m4b-desktop-qr` (each `.wf` + `.png`).

## 2. Architecture

```
 Chat app (Claude, ChatGPT, ...)            Browser tab(s)
        | MCP (stdio)                         | HTTP + WebSocket (127.0.0.1)
        v                                     v
 +--------------------- cw (one Node process) ---------------------+
 |  MCP server  --->  Doc host (Y.Doc per document)  <---  Yjs sync |
 |  (tools, LLM = a Yjs peer)   |                                   |
 |                              +--> storage (section 12, D15)      |
 |  Converter: model -> .wf generator, .wf -> model parser (D38)    |
 |  Render service: linked IW package, SVG + PNG (D39, D40, D42)    |
 +------------------------------------------------------------------+

 Data flow:  element model (Yjs) --generator--> .wf --IW render_svg--> SVG on canvas
             LLM .wf --parser--> model ops --> Yjs transaction
```

| Part | Job |
| --- | --- |
| `cw` package | One npm package, one binary: `cw mcp` (MCP over stdio). Contains server, MCP tools, converter and the built browser app. |
| Doc host | Holds the authoritative `Y.Doc` per document, persists it, records the timeline, keeps the per-element edit index (section 6a). |
| Sync | Yjs sync + awareness protocol over WebSocket, using the `y-websocket` server utils embedded in `cw` (D14). Moves to Hocuspocus when hosting comes. |
| Converter | Shared TypeScript module (browser + server). **Generator:** model → `.wf`, deterministic, with a line → element id map. **Parser:** `.wf` → model, for the supported element subset (section 3.2). Both are ours; IW is not asked for a parser (D38, D39). |
| Browser app | React app (D13): elements panel (left), canvas (center), comment threads (right), inspector, suggestions, timeline, `.wf` text drawer under the canvas (closed by default, D21). No chat. After every model change: generate `.wf`, render with IW `render_svg` (0.2 ms/render, measured), draw our own selection and hit-test layer on top from model rects. |
| MCP server | Same process as the doc host. The LLM's edits are Yjs transactions with origin `llm:<session>`. |
| Render service | The linked IW package v0.2.0 (D39, D42), used only for `render_svg`, PNG (section 10, D40) and IW's `check()` diagnostics for `.wf` (D45). |

### 2.1 How the LLM starts the app

1. User adds `cw` once to the chat app's MCP config (`npx <package> mcp`, one npm package, D13; the package name is picked when the package is created).
2. Chat app spawns `cw mcp` (stdio).
3. LLM calls `open_canvas({doc})`. `cw` starts the HTTP/WS server on all interfaces by default, on port 7357 (or the next free one, D60), random token in the URL (D56; see section 2.2); opens the default browser; returns the URL.
4. A second `cw mcp` (another chat app) finds the running host through a lock file (`~/.cw/host.json`: port, token, pid) and joins it as a Yjs client instead of starting a second host.
5. Server lifetime (D19): the first chat app's `cw mcp` is the host. When that process exits, it hands over to a remaining `cw mcp` process (the lock file is updated); if none remains, the server stops. No background daemon. Document state is in storage (section 12), so a handover or stop loses nothing.

### 2.2 Network binding and security (D56; replaces D27, D31, D34)

| Access | How | Setup |
| --- | --- | --- |
| Local, LAN, Tailscale | the server listens on all interfaces by default | none; no `--lan` / `--tailscale` flags |
| Public | "Share public link" action starts a temporary Tailscale Funnel (`tailscale funnel`) | Tailscale installed and logged in |

- The server listens on all interfaces, so LAN and Tailscale work out of the box.
- **Port (D60):** fixed default `7357`. `--port <n>` changes it. If the port is taken, `cw` falls back to the next free port and the lock file records the port actually used.
- The token is in every link and QR code. It stays required: HTTP and WebSocket requests without a valid token are refused.
- The app shows a QR code with the URL plus token, so a phone can open it (section 9a).
- "Share public link" starts a temporary Tailscale Funnel and shows its public URL (with token). The app has a Stop action, which works at any time.
- **Timeout (D59):** the Funnel stops after 60 min, and any activity resets the timer.
- **Handover (D61):** the Funnel stops when the host hands over (D19). The app shows "public link stopped"; the user can start a new one.
- If Tailscale is missing or not logged in, the app shows a hint instead of starting the Funnel.
- The lock file (`~/.cw/host.json`) keeps port, token and pid, so a second `cw mcp` joins the same host.

### 2.3 IW dependency and drift guard (D39)

- IW is the package `@ianwijma/instant-wireframe`. It is private and not on npm. No shim (D42).
- **Link:** check out tag `v0.2.0` of the IW repo, run `pnpm run build` once (needs Rust + wasm-bindgen; `web/pkg` and `web/fonts` are gitignored), then `pnpm add file:<path>`.
- **Exports:** `./svg`, `./png` (`wf_wasm.js` + `wf_wasm.d.ts`), `./loader`, `./fonts/*`.
- Approved IW changes, the only ones (both **done in v0.2.0, PR #15**, see `docs/iw-requirements.md`):
  - **D42 `package.json`:** exposes the SVG and PNG WASM builds, the loader and the fonts, so IW can be linked.
  - **D45 diagnostics:** `check(src) -> { diagnostics: Diagnostic[], formatted }`. `render_svg` results also carry `diagnostics`. `formatted` is the rustc-style text.
- `Diagnostic` fields: `kind` (`"warning"` | `"overlap"` | `"outside"` | `"text-overflow"` | `"hidden"`), `severity`, `message`, `file`, `line`, `column`, `end_column` (1-based chars, 0 = none), `source_line`, `label`, `help`. Everything is a warning, never fatal, and there are no error codes.
- Used exports only: `check`, `render_svg(src, style, seed)` (result has `svg`, `width`, `height`, `diagnostics`) from `./svg`, `render_png` / `register_font` / `embedded_fonts` from `./png`, plus `./loader` and `./fonts/*`. Nothing else from IW (no `analyze`, spans, ids or catalog).
- **Pin:** pinned to tag `v0.2.0` (replaces the old commit pin). Changing the pin is a deliberate commit and must pass the drift test.
- **Drift test** (Vitest, runs in CI and on every pin change):
  1. For every supported element type (section 3.2) and every fixture screen: generate `.wf` from the model, render with the pinned IW. Expect no diagnostics, and `width`/`height` equal to the model's canvas size.
  2. Line-up: render each element alone on a blank canvas with a fixed seed and style, render PNG, take the bounding box of non-background pixels, and check it matches the model rect within a small tolerance (sketch noise). This covers the IW default spots we copy for auto-placed elements (D41). Text elements (`t`, `n`, `h`) are checked for `x`, `y` and height; width only within the wider tolerance of the fixed estimate (D44).
  3. Round trip: model → `.wf` → parser → matcher (D43) → model is identical, and every element keeps its id.
  4. Golden SVGs per fixture, refreshed only together with a pin change, so a changed render shows up in review.

## 3. Document model (Yjs) (D37)

Our element model is the source of truth. It is stored in Yjs as maps (structured data), not as text. Each screen variant is its own canvas and generates its own `.wf` (D16). A variant is a full copy of a screen's elements with a `parent` (D17).

```
Y.Doc
 meta:        Y.Map { schemaVersion, name, seed, createdAt }
 parts:       Y.Map<partId, Y.Map { name, canvas: Y.Map, elements: Y.Map<elementId, Element> }>
 screens:     Y.Map<screenId, Y.Map {
                name, order,
                main: variantId,
                variants: Y.Map<variantId, Y.Map {
                  name, parent, createdAt,
                  canvas:   Y.Map { preset | w, h, style },
                  elements: Y.Map<elementId, Element>
                }>
              }>
 comments:    Y.Map<commentId, Y.Map>          (section 6)
 suggestions: Y.Map<suggestionId, Y.Map>       (section 6a)
 timeline: handled by the doc host, not in the Y.Doc (section 7)

Element = Y.Map {
  id:    string            short random id (about 6 chars), unique per doc
  type:  string            canonical IW command name ("btn", not an alias), section 3.2
  x, y:  number            canvas px; box types also have w, h
  layer: number            IW layer (.zN), default 0
  order: string            fractional index; paint order = (layer, order, id)
  props: Y.Map { label?, flags: string[], size?, ... }   per type
  createdBy, createdAt
}
```

- Every field is its own map key, so two people changing different props of one element merge cleanly. A label is replaced whole (last writer wins), not merged by character.
- Paint order uses a fractional `order` key, not an array, so concurrent reorders never duplicate or drop an element.
- `schemaVersion` (integer) is the version of this Y.Doc layout. The doc host migrates an older doc on load, before any client syncs, and refuses a newer one.
- `seed` is fixed per doc so every client and the server render identical sketch noise.
- Coordinates are canvas px. The generator writes px and never emits a grid (`g`) statement.

### 3.1 Elements and ids

- Ids live in our model (D37), not in `.wf` syntax (D39). Exposed id: `<screen>/<variant>/<id>`.
- `cw` gives every new element an id: picker inserts, MCP adds and `.wf` imports. Ids survive moves, edits, reorders and concurrent changes.
- A variant copy keeps the element ids, so compare and suggestions can match elements across variants (the exposed id differs by variant).
- **No ids in `.wf` (D43).** The generated `.wf` is plain IW `.wf`. `read_canvas` returns the ids next to the text (element list with line numbers), so the LLM can use `edit_elements` by id.
- **Matching after a `.wf` write (D43, D50):** the parser's elements are matched to the existing elements of that screen/variant by type, position and label. Order (D50): same type + same label + same position (within 4 px on each of x, y, and w, h for boxes; D70); then same type + same label (moved); then same type + same position (relabelled). Each existing element matches at most once. Unmatched parsed elements are new (new ids); unmatched existing elements are deleted. A change of type, or of label and position at once, becomes delete + add, so comments on it may turn orphaned (section 6).
- IW diagnostics (from `check()` and `render_svg`) carry `line` and `column`. The generator's line map turns `line` into an element id, so diagnostics attach to elements.

### 3.2 Supported element subset and the picker (D4)

The picker offers only elements whose position comes from explicit coordinates. Source: IW `crates/wf-core/src/parser.rs:17-23`, `layout.rs:150-230`, `docs/wf-language.md` section 5.3.

| Group | IW commands | Position | In picker |
| --- | --- | --- | --- |
| Box | `b i o av p l a btn in search chk radio tog slider prog list card video seg sel chip badge table side ico chart` | explicit `x1 y1 x2 y2` | yes |
| Point (text) | `t n h` | explicit `x y`; width is a fixed estimate: characters × average width for the font size (D44) | yes |
| Docked bars | `status` (top, 44 px), `nav` (top, 52 px), `tabs` (bottom, 72 px), `kbd` (bottom, 260 px) | IW docks them only without coordinates; we always write explicit coordinates (D41) | yes, as boxes |
| Docked overlays | `sheet` (bottom 45%), `modal` (centred, max 340×190), `toast` (centred, above the bottom cursor) | same: explicit coordinates (D41) | yes, as boxes |
| Full canvas | `dim`, `blur` | always the whole canvas; the model stores the canvas rect | yes |
| Settings | canvas size / preset, `style` | not elements; stored in `canvas` | n/a |
| Not supported in v1 | `use` (parts are flattened by us), `g` grid units, `z` statements (use `layer`) | | no |

- Auto-placed elements (D41): IW docks the 7 docked commands only when they have no coordinates; with 4 explicit coordinates it places them there and never moves the docking cursors (`layout.rs:192`, wf-language 5.3). On insert, we give the element IW's default spot once (computed from the table in wf-language 5.3 for the current canvas and the bars already on it); after that it is a normal box. Bars do not restack when one is removed. The parser accepts them with or without coordinates and stores the resolved rect.
- The element catalog (types, default size, flags, default label) is ours, written per pinned IW version and covered by the drift test (section 2.3).

### 3.3 Shared parts (D37)

- Shared parts (header, tab bar) are stored under `parts` as their own element lists. A screen places one with a `part` element `{type: "part", partId}` at its paint position.
- The generator **flattens** parts: it inlines the part's elements into the one `.wf` per screen. No IW `use`, no file map.
- Inlined elements are exposed as `<screen>/<variant>/<partId>:<id>`; on the screen canvas they select as one group and are read-only.
- A part opens in its own canvas and is edited like a screen (D47). Every screen that uses it updates live.

## 4. Canvas editing on the model (D4, D37)

Every canvas action becomes a small Yjs transaction on element maps. No text is patched.

| Action | Model change |
| --- | --- |
| Add from picker | New element: type from the catalog, default size at the drop point, default label, `order` just above the selection (else on top). |
| Select | No change. Hit-test against model rects (topmost by paint order), drawn by our own overlay. Clicking a line in the `.wf` drawer selects the element too, via the line map. |
| Move / resize | Set `x`, `y` (and `w`, `h`). Snap to the doc grid in the UI. |
| Edit label | Set `props.label`; double-click opens an inline field. |
| Toggle flag / colour | Add or remove the flag in `props.flags` (`.s`, `.on`, `.orange`, ...). |
| Delete | Remove the element key. |
| Duplicate | New element with a new id, offset by one grid step. |
| Layer up/down | Change `order` (or `layer`). |

Rules:
- One gesture = one Yjs transaction, origin = the author (section 7).
- During a drag, render a local preview; write the model on drop (no per-frame CRDT traffic).
- No half-typed statements exist on the canvas: every element is always valid model data.
- `.wf` text drawer under the canvas shows the generated `.wf` with IW diagnostics, read-only with a copy button (D46), closed by default (D21).

## 5. Presence and selection context

Awareness state per browser: `{ user: {name, color}, screen, variant, selection: [elementId], viewport }`. Human identity (D22): name + colour, asked once on first use and kept in browser storage, together with a stable user id (UUID). The user id, not the name, is the author id in storage and the timeline.

The LLM gets this through `get_context` and through `scope: "selection"` on `read_canvas`. Requests to the LLM come as area comments (section 6), which carry their own region and element ids.

## 6. Area comments: the human's channel to the LLM (D8, D10, D12)

The human drags out a region on the canvas and types a request ("make this a tab bar", "3 options for this header"). There is no other way to message the LLM in the app. Each area comment is a **thread**: the human and the LLM both post follow-ups on it.

```
open --(LLM claims)--> working --(LLM edits + replies)--> done
  ^                        |                                |
  |                        +--(LLM asks a question)--> open (waits for human follow-up)
  +------------------- reopen (follow-up on a done thread) -+
```

Comment fields: `id, screen, variant, region {x, y, w, h}, elementIds [ids of the elements inside the region at creation], author, body, status, assignee, replies [{author, body, at}], suggestions [suggestionId], createdAt, updatedAt`.

- **Anchors (D37):** a comment is anchored to an **area** (`region`, canvas px) and to **element ids**. Ids are stable in our model, so no text positions are needed. The region stays where it was drawn; the anchored elements are highlighted wherever they move.
- **Create:** comment tool in the canvas toolbar, drag a rectangle, type. The elements whose model rects overlap the region are recorded in `elementIds`.
- **Show on canvas:** the region is a dashed box with a numbered badge (status colour). Hover or click links the box and its thread both ways.
- **Threads panel (right, D12):** one card per thread: first request, follow-ups in order (human and LLM), status, linked suggestions with Apply/Dismiss. Order: open and working first, then done. Done threads stay visible (dimmed), never hidden.
- **Follow-ups:** human and LLM post into the thread (`reply_comment` for the LLM). A follow-up on a done thread reopens it (status `open`).
- **Persistence (D12):** threads live in the server-held Y.Doc, so they survive a page reload and a second tab sees them at once. They also survive a server restart, because the Y.Doc is persisted (section 12).
- **LLM flow:** `wait_for_comments` returns new or reopened comments → `set_comment_status working` (humans see "LLM is working on this") → `read_canvas` scoped to the comment → edits or suggestions → `reply_comment` → `done`.
- **Questions:** if the request is unclear, the LLM replies with a question and sets the status back to `open`. A human reply wakes `wait_for_comments` again.
- **Reopen:** a human follow-up on a done thread reopens it; it goes back to the LLM through `wait_for_comments`.
- **Orphans:** if every anchored element is deleted, the comment keeps its region and is marked "orphaned".
- Humans can also comment for each other (D29): one comment type with `assignee: "llm" | "human"`, default `llm`. `wait_for_comments` returns only `llm` comments.

### 6.1 Receiving comments over MCP (D10)

`wait_for_comments({ since?, timeout_s = 50, screen? })` blocks until at least one comment is new, reopened or has a new human reply, then returns them (with region, anchored element ids and the thread). On timeout it returns an empty list and a cursor, so the LLM calls it again.

- MCP notifications (`notifications/resources/updated` on a `cw://comments` resource) are sent too, for clients that act on them.
- The chat app's tool timeout limits `timeout_s`; the default stays under common limits (about 50 s).
- Keeping the agent listening (D18): the LLM loops `wait_for_comments` while the chat session is active. When the loop stops (turn ended, timeout, chat closed), the app shows a "LLM not listening, say 'check comments' in your chat" banner. The MCP notifications above are sent as well.

## 6a. Human edits win; LLM suggestions (D11)

Rules the server enforces:
1. The LLM never reverts or blocks a human edit. `undo` undoes only the LLM's own changes. The LLM cannot lock elements.
2. Every LLM edit (`edit_elements`, `write_wf`) carries `base` (the timeline seq of its last read). The doc host keeps an index: element id → last change seq and author. An op on an element that a human changed after `base` is **rejected** with the element's current state. The LLM must re-read and work from the human's version. This replaces the old `expect` text guard.
3. Direct edit or suggestion (D28). The LLM edits directly for work a comment asked for and for its own elements. These are **suggestions** only: a change that would alter or revert a human edit made after the LLM's `base` read (including a rejected op), any `restore`, and unrequested changes to human-made elements.

Suggestion fields: `id, author, screen, variant, summary, ops (same shape as edit_elements ops; a write_wf suggestion is stored as the parsed ops), base, status: pending | applied | dismissed | stale, commentId?, createdAt`.

- **Show:** a ghost preview on the canvas (changed elements outlined, new ones faded) and a card with **Apply** / **Dismiss**.
- **Apply:** the human's click applies the ops as a transaction with the human as author. If a target element changed or was deleted after the suggestion's `base`, the suggestion becomes `stale` and the LLM is told through `wait_for_comments`.
- **Dismiss:** status `dismissed`, the LLM is told, nothing changes.
- Suggestions live in the Y.Doc (`suggestions: Y.Map`) so every client sees them live.

## 7. Undo by author and the timeline (D8)

- Each author has a `Y.UndoManager` scoped to the element maps (and comments) and limited to its own origin. Ctrl+Z undoes only your own changes (D26). Undo works per map key, so undoing your move does not touch someone else's label change on the same element.
- The UI also lists authors with an "undo last" button each, so anyone can undo the LLM's last change in one click (D26). After a server restart this works from storage (section 12).
- The LLM has `undo` for its own changes only (D11). If undoing its change would also remove later human work on the same elements, the server turns it into a suggestion.
- Timeline (D24): the doc host groups transactions into entries `{seq, author, at, screen, variant, summary}`. One author's changes within 2 s form one entry. Each MCP call is one entry, with the tool's `summary` argument.
- Checkpoints: full-state checkpoints (section 12), made by humans (button) or the LLM (`checkpoint`), plus automatic ones: before each LLM edit and every 10 min of activity (D24).
- Restore (D25): rebuilds the elements of a screen/variant (or the whole doc) at a checkpoint and applies the difference, matched by element id, as a new change, so nobody loses history. Preview of a checkpoint renders read-only. Humans restore directly; an LLM restore is always a suggestion (D11).

## 8. Variants (D8)

- A variant is a full copy of a screen's elements and canvas settings (D17), so it also works as versioning. Created from any variant; `parent` is recorded. Element ids are kept in the copy (section 3.1). Merging variants is not in v1.
- UI: variant tabs per screen; "compare" shows two or more side by side, and can highlight elements that differ by id; "make main" promotes one; delete.
- LLM: `manage_variants` (e.g. "give me 3 options for the header" creates 3 variants, then edits each).
- Comments, selections and undo stacks are per variant.

## 9. Multiple screens (D8)

- Board view: all screens side by side, each generated and rendered as its own SVG at its own canvas size, in `order`.
- Screen view: one screen large, for editing.
- Add, rename, reorder, duplicate, delete screens from UI and MCP.
- Flow arrows between screens: not in v1.

## 9a. Mobile (D30)

The app must work on a phone: responsive layout and touch editing. The phone reaches the server through the default all-interfaces listener and the QR code (section 2.2, D56).

**Responsive from M1 (D35)**
- Every milestone must work on a phone as well as on desktop. Responsive layout is part of each milestone, not a late add-on. M6 is touch polish only (section 14).

**Design reference (D36)**
- Approved phone design: `docs/wireframes/m1-editor`, `m2-elements`, `m2b-edit-element`, `m3a-comment-create`, `m3b-comment-thread`, `m4-menu`, `m4b-desktop-qr`.
- Desktop design (D58): `docs/wireframes/01-editor` to `08-screens`.

**Keep it simple (D32)**
- Keep the UI as simple as possible on a phone.
- Required on mobile: editing elements and commenting.
- Secondary, behind a single menu: timeline, variants and everything else (screens, checkpoints, `.wf` text drawer, and similar).

**Responsive layout**
- Canvas takes the full screen.
- The elements panel and the comment threads panel become bottom sheets or drawers, opened from the toolbar. The inspector and suggestions use the same pattern.
- The secondary features (timeline, variants, the rest) are reached only through the single menu. The `.wf` text drawer stays closed by default (D21).

**Touch editing**

| Gesture | Action |
| --- | --- |
| Tap | Select (same hit-test as click, section 4) |
| Drag on a selected element | Move (write on release, as in section 4) |
| Long-press, or a toolbar mode | Start an area comment (section 6) |
| Pinch / two-finger drag | Zoom and pan the canvas |

**Tap targets**
- Every touch control (toolbar buttons, sheet handles, Apply/Dismiss, resize handles) meets a minimum tap target size of 44×44 CSS px (D33).

## 9b. Mobile placement note

Comments, suggestions, presence and undo work the same on a phone as on desktop; only the layout and input change.

## 10. LLM reading the canvas (D8, D9)

`read_canvas({ format = "wf", screen?, variant?, scope = "all" | "selection" | {comment: id} })`

`{comment: id}` scopes to an area comment's region and anchored elements; this is the usual read when working a comment.

| Format | Returns | Cost | Use |
| --- | --- | --- | --- |
| `wf` (default) | JSON: `{screen, variant, base, size, text, elements: [{id, line, type, rect, props}], diagnostics: [Diagnostic + elementId]}`; `text` is the generated plain `.wf` (no ids in it, D43; ids are in `elements`) | fewest tokens, exact | default for reasoning and editing |
| `elements` | the same JSON without `text` | fewer tokens still | small structured edits |
| `png` | image (MCP image content) | ~70-100 ms + image tokens | check how it looks |
| `svg` | SVG text from IW `render_svg` | verbose | optional |

- Scope: one screen, one variant, or the current selection (default: the active screen/variant of the most recent human). For `selection`, `wf` returns only the selected elements plus their line numbers. `png`/`svg` are cropped by us to the selection's bounding box plus padding (we know every rect from the model; no IW clip option needed).
- `base` in every read is the timeline seq the LLM passes back with its next edit (section 6a).
- **PNG (D40):** the server loads IW's own PNG WASM build (`web/pkg/png`, resvg inside) in Node with `initSync` and the font files, so PNG matches the browser and needs no open tab. Fallback only if that fails: the server converts IW's SVG to PNG with `@resvg/resvg-js`.

## 11. MCP tools (D38)

Small changes go through structured tools; big ones through `.wf`, converted by our parser.

| Tool | Purpose |
| --- | --- |
| `open_canvas({doc?})` | Start/attach host, open browser, return URL. Creates the doc if new. |
| `list_docs()` | Known documents. |
| `get_context()` | Who is online, their screen/variant/selection, open comment count, last timeline seq. |
| `list_element_types()` | The supported subset (section 3.2): type, kind (box/point), default size, flags, example. |
| `read_canvas({format, screen?, variant?, scope?})` | Section 10. |
| `edit_elements({screen, variant?, base, summary, comment_id?, ops[]})` | Small changes. Ops: `add {type, x, y, w?, h?, props?, above_id?}`, `update {id, set: {x?, y?, w?, h?, layer?, props?}}`, `delete {id}`, `reorder {id, above_id?}`. Ops on elements a human changed after `base` are rejected (section 6a). Returns applied/rejected ops, new element ids, diagnostics. |
| `write_wf({screen, variant?, base, summary, comment_id?, text})` | Big changes: the LLM sends a full `.wf` for one screen/variant. The parser turns it into elements, the matcher maps them to existing ids (D43), and the difference is applied like `edit_elements`. All or nothing. The server runs IW `check()`. Any IW diagnostic rejects the write, including the layout kinds (`overlap`, `outside`, `text-overflow`, `hidden`) (D53). The diagnostics go back to the LLM, which fixes the `.wf` and retries. Valid `.wf` outside our subset (`use`, `g`, `z`) is rejected by us with errors in the same `Diagnostic` shape and rustc-style format (D45). Returns the same as `edit_elements`, or the diagnostics. |
| `suggest({screen, variant?, base, summary, comment_id?, ops[] \| text})` | Post a suggestion (ops or `.wf`) for the human to apply or dismiss (section 6a). |
| `list_suggestions({status?})` | Own suggestions and their status. |
| `manage_screens({action: add/rename/reorder/duplicate/delete, ...})` | Screens. |
| `manage_variants({action: create/rename/promote/delete, ...})` | Variants. |
| `manage_parts({action: create/rename/delete, ...})` | Shared parts (section 3.3). Part contents are edited with `edit_elements` / `write_wf` on the part (D47). |
| `wait_for_comments({since?, timeout_s?, screen?})` | Blocks until a comment is new, reopened or answered, or a suggestion is applied/dismissed/stale (section 6.1). |
| `list_comments({status?, screen?})` / `reply_comment` / `set_comment_status` | Comments. The LLM does not create area comments; it replies. |
| `timeline({since?})` / `checkpoint({name})` / `restore({checkpoint, screen?, variant?})` / `undo()` | History. LLM `restore` posts a suggestion; `undo` is own changes only. |
| `export({format: wf/svg/png, screen?, path})` | Write generated files to disk. |

Tool results stay small: ids, diagnostics, counts. The LLM asks for more with `read_canvas`.

## 12. Storage (D15)

SQLite file per user (`~/.cw/cw.db`) plus generated `.wf` mirror files per screen/variant (readable, git-friendly). All timestamps `INTEGER` (Unix ms). FKs to `docs` (and `timeline`) are `ON DELETE CASCADE`: deleting a doc removes its history. FKs to `users` are `ON DELETE RESTRICT`: deleting an author never deletes history. Users are removed by **soft-delete** (D49): `users.deleted_at` is set, the row stays, and history keeps showing its author. `PRAGMA foreign_keys = ON`, WAL mode. SQLite schema migrations are tracked with `PRAGMA user_version`; the Y.Doc layout has its own `meta.schemaVersion` (section 3).

| Table | Columns | Keys / indexes |
| --- | --- | --- |
| `users` | `id TEXT` (UUID, stable), `kind TEXT NOT NULL CHECK (kind IN ('human','llm'))`, `display_name TEXT NOT NULL`, `color TEXT`, `created_at INTEGER NOT NULL`, `deleted_at INTEGER NULL` (soft-delete, D49) | PK `id` |
| `docs` | `id TEXT`, `owner_id TEXT NOT NULL`, `name TEXT NOT NULL`, `created_at INTEGER NOT NULL`, `updated_at INTEGER NOT NULL`, `last_seq INTEGER NOT NULL DEFAULT 0`, `compacted_through INTEGER NOT NULL DEFAULT 0`, `element_edits_seq INTEGER NOT NULL DEFAULT 0` (highest seq reflected in `element_edits` and `timeline_elements`), `base_state BLOB NULL`, `mirror_dir TEXT NULL`, `iw_version TEXT NULL` (IW version the mirrors were last generated with, D54) | PK `id`; FK `owner_id` → `users`; UNIQUE (`owner_id`,`name`) |
| `origin_kinds` (new, lookup, D48) | `kind TEXT`, `bulk INTEGER NOT NULL DEFAULT 0` (1 = structural op, see bulk ops), `description TEXT NOT NULL` | PK `kind`. Seeded by migration: `edit`, `llm_edit`, `llm_wf_write`, `suggestion_apply`, `restore`, `undo`, `file_import`, `variant_copy` (bulk), `structure_delete` (bulk), `system`. A new kind is one `INSERT` in a migration, no table rebuild. |
| `doc_updates` | `doc_id TEXT`, `seq INTEGER`, `update BLOB NOT NULL`, `author_id TEXT NOT NULL`, `origin_kind TEXT NOT NULL`, `session_id TEXT NULL`, `created_at INTEGER NOT NULL` | PK (`doc_id`,`seq`); FK `doc_id` → `docs` (cascade); FK `author_id` → `users` (restrict); FK `origin_kind` → `origin_kinds`; INDEX (`doc_id`,`author_id`,`seq`) |
| `timeline` | `doc_id TEXT`, `entry INTEGER`, `author_id TEXT NOT NULL`, `origin_kind TEXT NOT NULL`, `at INTEGER NOT NULL`, `screen_id TEXT NULL`, `variant_id TEXT NULL`, `summary TEXT`, `from_seq INTEGER NOT NULL`, `to_seq INTEGER NOT NULL` | PK (`doc_id`,`entry`); FK `doc_id` → `docs` (cascade); FK `author_id` → `users` (restrict); FK `origin_kind` → `origin_kinds`; INDEX (`doc_id`,`author_id`,`to_seq`) |
| `timeline_elements` (new) | `doc_id TEXT`, `entry INTEGER`, `screen_id TEXT`, `variant_id TEXT`, `element_id TEXT` | PK (`doc_id`,`entry`,`screen_id`,`variant_id`,`element_id`); FK (`doc_id`,`entry`) → `timeline` (cascade); INDEX (`doc_id`,`screen_id`,`variant_id`,`element_id`,`entry`) |
| `element_edits` (new) | `doc_id TEXT`, `screen_id TEXT`, `variant_id TEXT`, `element_id TEXT`, `last_seq INTEGER NOT NULL`, `last_author_id TEXT NOT NULL`, `last_human_seq INTEGER NULL` | PK (`doc_id`,`screen_id`,`variant_id`,`element_id`); FK `doc_id` → `docs` (cascade); FK `last_author_id` → `users` (restrict); INDEX (`doc_id`,`screen_id`,`variant_id`,`last_human_seq`) |
| `checkpoints` | `id TEXT`, `doc_id TEXT NOT NULL`, `name TEXT`, `author_id TEXT NOT NULL`, `kind TEXT NOT NULL CHECK (kind IN ('manual','auto','pre_llm_edit'))`, `pinned INTEGER NOT NULL DEFAULT 0`, `created_at INTEGER NOT NULL`, `at_seq INTEGER NOT NULL`, `state BLOB NOT NULL` | PK `id`; FK `doc_id` → `docs` (cascade); FK `author_id` → `users` (restrict); INDEX (`doc_id`,`kind`,`created_at`) |
| `mirror_files` | `doc_id TEXT`, `screen_id TEXT`, `variant_id TEXT`, `path TEXT NOT NULL`, `content_hash TEXT NOT NULL` (SHA-256 of the written text), `synced_update_seq INTEGER NOT NULL`, `written_at INTEGER NOT NULL` | PK (`doc_id`,`screen_id`,`variant_id`); FK `doc_id` → `docs`; UNIQUE `path` |

Changes from the reviewed schema (D15), for review with the pivot: new tables `origin_kinds`, `timeline_elements`, `element_edits`; new columns `docs.element_edits_seq`, `docs.iw_version` (D54); `origin_kind` CHECK replaced by the lookup table (D48); FKs to `users` changed from cascade to restrict, with soft-delete via new column `users.deleted_at` (D49).

- **Identity (D22):** `author_id` and `owner_id` are stable user ids, never display names. Local v1 creates one human user per browser identity and one `llm` user per MCP client name. `owner_id` + UNIQUE (`owner_id`,`name`) is ready for hosting.
- **Seq allocation:** one SQLite write transaction does `UPDATE docs SET last_seq = last_seq + 1 ... RETURNING last_seq`, inserts the `doc_updates` row and inserts or extends the `timeline` entry (`to_seq`). Seq never comes from `MAX(seq)`, so it stays right after compaction deletes rows.
- **Element index, in memory first:** the per-element index of section 6a lives in memory on the doc host. It is updated synchronously in `observeDeep` on the element maps, in the same tick as the Yjs transaction, so the next MCP op's `base` check always sees it. Human origins set `last_human_seq`; LLM origins set only `last_seq` / `last_author_id`. The touched element ids of the current timeline entry are collected the same way.
- **Write-behind:** after the `doc_updates` row commits, a separate transaction upserts the touched `element_edits` rows, inserts the `timeline_elements` rows and sets `docs.element_edits_seq`. These two tables are derived data: **Yjs wins.** On load, if `element_edits_seq < last_seq`, the doc host rebuilds both tables by replaying `doc_updates` with `seq > element_edits_seq` through the same observer, then writes them. Compaction never moves its cutoff past `element_edits_seq`, so the replay rows always exist.
- **Parts in `element_edits`:** parts have no screen or variant, so their rows use sentinels: `screen_id = '@part:<partId>'`, `variant_id = '@part'`. The same sentinels apply in `timeline_elements`.
- **Bulk ops** (origin kinds with `bulk = 1`): the observer does not treat them as element edits.
  - `variant_copy` (variant create, screen duplicate): the new variant's rows are copied from the source rows (`INSERT ... SELECT`, keeping `last_seq`, `last_author_id`, `last_human_seq`). The copy itself is not a human edit, so it does not reset every element to "human-edited now". The timeline entry records the variant (`screen_id`, `variant_id`) and no `timeline_elements` rows.
  - `structure_delete` (variant, screen or part delete): deletes that variant's (or part's) `element_edits` rows in the write-behind transaction. Timeline history stays.
  - A single element delete removes its `element_edits` row; an undo that brings the element back writes a new row.
- **`timeline_elements`:** links each timeline entry to the elements it touched. Used for undo after a restart (which elements to diff), for the "would this undo remove later human work" check (section 7: later human entries on the same element ids), and for "history of this element" in the timeline.
- **Why tables and not Y.Doc fields:** clients cannot know the server seq, and the checks run on the server only.
- **Coalescing:** the doc host buffers one author's updates in memory and writes them as one row (`Y.mergeUpdates`) on 500 ms idle, a change of author, the end of a gesture or the end of an MCP tool call.
- **Structured origin:** `author_id` + `origin_kind` on every row. After a restart, undo by author works without the in-memory `UndoManager`: rebuild the state before and after that author's last timeline entry (`base_state` + updates), diff the elements listed in `timeline_elements` for that entry by id and key, apply the inverse as a new `undo` change.
- **Undo reach (one rule):** an entry is undoable if and only if `from_seq > compacted_through`, because the state before it must be rebuildable. Compaction never splits an entry (see below), so this is the same as `to_seq > compacted_through`.
- **Checkpoints are self-contained:** `state` is a full-state update (`Y.encodeStateAsUpdate`), not a `Y.snapshot`. A `Y.snapshot` would need `gc: false` on the live doc, which grows it forever. Restore loads `state` into a temporary `Y.Doc`, reads the elements and applies the difference by id to the live doc (D25). `at_seq` only marks the position in the timeline.
- **Compaction:** when more than 1000 rows or 24 h sit after `compacted_through`, one transaction merges `base_state` with the rows `seq <= cutoff`, deletes those rows and sets `compacted_through = cutoff`. Cutoff: keep the last 200 rows and the last 24 h, never past `element_edits_seq`, then moved down to the end of the last whole timeline entry (`to_seq` of an entry), so no entry straddles it. Timeline and `timeline_elements` rows stay as history; entries at or below the cutoff show as "not undoable" (undo reach rule above). `element_edits` rows are kept.
- **Auto checkpoint retention:** `manual` and `pinned` are kept forever. `auto` and `pre_llm_edit`: keep the newest 20 per doc, plus the newest one per day for 30 days; delete the rest. Runs with compaction.
- **Mirror files:** generated from the model after changes (debounced), with parts flattened. After every write, store `content_hash` and `synced_update_seq`. On startup and on a file-watch event, hash the file; a mismatch means it was edited outside the app. The app shows a banner and offers "import as a change": the parser and matcher (D43) turn the file into ops (`origin_kind = 'file_import'`), with the same diagnostics and subset rules as `write_wf` (D45).
- **Why blobs:** Yjs updates and states are opaque CRDT binary, append-only, never queried by content. Everything we filter on (author, kind, time, screen, seq, element) is a real column. Comment threads and suggestions live in the Y.Doc (they must sync live, D12), so they persist with `doc_updates` / `base_state`. If listing threads by status across docs is ever needed, add a derived `comments` index table.

## 13. Tech stack (D13, D14, D15)

| Area | Choice |
| --- | --- |
| Language | TypeScript everywhere, Node 22+ |
| MCP | `@modelcontextprotocol/sdk`, stdio |
| Sync | Yjs + y-protocols (`Y.Map` element model), `y-websocket` server utils embedded (D14); Hocuspocus when hosting comes |
| Frontend | Vite + React (D13); CodeMirror 6 for the `.wf` drawer (no Yjs text binding) |
| Converter | Our own TypeScript generator + parser for the supported subset (D38) |
| Render | `@ianwijma/instant-wireframe` linked locally (`file:`), pinned to tag v0.2.0 (D39, D42): SVG build in the browser; PNG build in Node (D40), `@resvg/resvg-js` only as fallback |
| Storage | SQLite (`node:sqlite`) + generated `.wf` mirror files (section 12) |
| Package | One npm package, started with `npx` (D13). IW's WASM and fonts are bundled from the v0.2.0 build; its MIT license text is included by us. |
| Tests | Vitest (unit, converter round trip, IW drift test), Playwright (two browsers + MCP client end to end) |

## 14. Milestones

Every milestone is responsive (D35): its UI works on desktop (wireframes 01-08) and on a phone (wireframes m1-m4b), with tap targets of at least 44×44 CSS px (D33). Only the touch polish is left for M6.

| # | Milestone | Done when |
| --- | --- | --- |
| M0 | Model, converter, IW link (D37-D47) | IW v0.2.0 (D42, D45) linked and pinned to its tag; element model + catalog for the subset, auto-placed elements with explicit coordinates (D41); generator, parser and matcher (D43) with round-trip tests; drift test green (section 2.3); PNG working in Node (D40); `.wf` with any `check()` diagnostic rejected (D53), unsupported `.wf` rejected with our own diagnostics in the same shape |
| M1 | Skeleton, responsive | `open_canvas` opens a tab; one screen generated and rendered on the canvas; model synced between 2 tabs and the LLM; `read_canvas wf/elements`, `edit_elements`, `write_wf`; layout works on desktop and phone (full-screen canvas on phone) |
| M2 | Canvas editing, responsive | Elements panel + canvas layout (bottom sheet on phone); select, move, resize, label, flags, delete, duplicate, layer; presence + selection; `get_context`; `base` rejection of stale LLM ops via `element_edits` |
| M3 | Area comments + suggestions, responsive | Drag-a-region comments anchored to area + element ids, full lifecycle, `wait_for_comments`, replies, orphans; `suggest` (ops or `.wf`) with ghost preview, apply/dismiss/stale; threads panel as bottom sheet on phone |
| M4 | Screens, variants, parts, responsive | Board view, screen CRUD, variant create/compare/promote, shared parts flattened into `.wf` (section 3.3), MCP tools; reachable from the single menu on phone (D32) |
| M5 | History + vision, responsive | Undo by author, timeline, checkpoints, restore by element id; `read_canvas png/svg` with scopes; `export`; timeline reachable from the single menu on phone (D32) |
| M6 | Touch polish (D30, D32, D33, D56) | All-interfaces listener behind the token on port 7357 (`--port`, next-free fallback); QR code with token in the app; "Share public link" (temporary Tailscale Funnel, Stop, 60 min timeout reset by activity, stops on handover, hint when Tailscale is missing or not logged in); touch select, move, area comment, pinch/pan-zoom; tap targets meet 44×44; Playwright run with a phone viewport and touch |

Each milestone ships with Playwright tests that drive a real MCP client alongside two browser tabs, run at a desktop and a phone viewport (D35).
