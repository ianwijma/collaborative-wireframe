# Decisions

Append only. Columns: # | Decision | Written into

| # | Decision | Written into |
| --- | --- | --- |
| 1 | Collaboration lives in this separate project (Collaborative Wireframe), not in Instant Wireframe. | thread "Wireframe Collaboration Scope" |
| 2 | Rendering uses only the Instant Wireframe WASM browser bundle. | — |
| 3 | The shared document is `.wf` text, synced as Yjs text. The LLM edits `.wf`; canvas edits patch the matching line using source spans from Instant Wireframe. | — |
| 4 | No freehand drawing. The human adds elements from a picker of elements the `.wf` language already supports, then moves and edits them. | — |
| 5 | Local first: the LLM starts a local server over MCP and opens the browser. Hosting and sharing come later. | — |
| 6 | The LLM connects over MCP from any chat app. | — |
| 7 | Instant Wireframe gaps get fixed upstream, through a thread in the Instant Wireframe project. No fork. | — |
| 8 | v1 includes: LLM sees the canvas (PNG) + selection as context; comment lifecycle (open → working → done, LLM replies); undo by author + timeline/checkpoints; variants + several screens per document. | — |
| 9 | The LLM can read the canvas as `.wf`, SVG or PNG (MCP read tool, `format` parameter). Default is `.wf` with element ids, positions and warnings, because it uses the fewest tokens. PNG on demand for checking how it looks. SVG optional. Each can be scoped to a screen, variant or the selection. | docs/spec-v1.md (pending) |
| 10 | No in-app chat. Layout: elements panel on the left, canvas in the center. The human talks to the LLM through area comments (drag out a region, type a request). The LLM receives them over MCP, from the user's own chat app. | docs/spec-v1.md (pending), docs/wireframes/ (pending) |
| 11 | Human edits are authoritative. The LLM accepts them and never reverts or blocks them. It may only post suggestions (apply/dismiss). | docs/spec-v1.md (pending) |
| 12 | Right panel = comment threads. Each area comment is a thread with follow-ups from the human and the LLM. Resolved threads stay visible and can get follow-ups. Comments survive a page reload (stored on the server). Final layout: elements left, canvas center, threads right. | docs/spec-v1.md (pending), docs/wireframes/ (pending) |
| 13 | (OQ-1) Stack: TypeScript, Node 22+, Vite + **React**, one npm package started with `npx`. | docs/spec-v1.md (pending) |
| 14 | (OQ-2) Sync: `y-websocket` server embedded; move to Hocuspocus when hosting comes. | docs/spec-v1.md (pending) |
| 15 | (OQ-3) Storage: SQLite (`~/.cw/cw.db`) + `.wf` mirror files, using the reviewed schema in the spec. | docs/spec-v1.md (pending) |
| 16 | (OQ-4) One `Y.Text` / `.wf` per screen, each its own IW canvas. | docs/spec-v1.md (pending) |
| 17 | (OQ-5) Variants are full copies with a `parent` (versioning); files are small. | docs/spec-v1.md (pending) |
| 18 | (OQ-6) The LLM loops `wait_for_comments` while the chat is active; the app shows a "not listening" banner when it stops; MCP notifications are sent too. | docs/spec-v1.md (pending) |
| 19 | (OQ-7) Server lifetime: the first chat app's `cw mcp` hosts; others attach through a lock file; the host hands over to a remaining process when it exits, otherwise it stops. | docs/spec-v1.md (pending) |
| 20 | (OQ-8) Elements get **stable ids** (needs IW syntax). Until IW has them: `screen/variant/n` + `expect` text guard. | docs/spec-v1.md, docs/iw-requirements.md (pending) |
| 21 | (OQ-9) `.wf` text drawer under the canvas, closed by default. | docs/spec-v1.md (pending) |
| 22 | (OQ-10) Local identity: name + colour, asked once, with a stable user id. | docs/spec-v1.md (pending) |
| 23 | (OQ-11) `use` includes are supported in v1: shared parts stored in the doc, resolved through IW (IW-12 becomes a blocker). | docs/spec-v1.md, docs/iw-requirements.md (pending) |
| 24 | (OQ-12) Timeline: one author's changes within 2 s form one entry; each MCP call is one entry; auto checkpoint before each LLM edit and every 10 min of activity. | docs/spec-v1.md (pending) |
| 25 | (OQ-13) Restore applies the old state as a new change. | docs/spec-v1.md (pending) |
| 26 | (OQ-14) Ctrl+Z undoes your own changes only; per-author "undo last" buttons let anyone undo the LLM's. | docs/spec-v1.md (pending) |
| 27 | (OQ-15) Server binds 127.0.0.1, random free port, token in the URL. | docs/spec-v1.md (pending) |
| 28 | (OQ-16) The LLM edits directly for comment requests and its own elements; changing or reverting human work unasked becomes a suggestion. | docs/spec-v1.md (pending) |
| 29 | (OQ-17) Comments have `assignee: llm | human`, default `llm`; `wait_for_comments` returns only `llm` ones. | docs/spec-v1.md (pending) |

Note (2026-12-21): D9–D29 are now written into docs/spec-v1.md (storage schema in §12), and D20/D23 into docs/iw-requirements.md (IW-13, IW-12).

| # | Decision | Written into |
| --- | --- | --- |
| 30 | The app must work on a phone (responsive layout, touch editing). | docs/spec-v1.md (pending), docs/wireframes/ (pending) |
| 31 | Phone access: opt-in LAN and Tailscale binding, still token-protected, with a QR code to open it on the phone. Default stays 127.0.0.1 (amends D27). | docs/spec-v1.md (pending) |
| 32 | Keep the UI as simple as possible. On mobile, editing elements and commenting are required; everything else is secondary, behind one menu. | docs/spec-v1.md (pending), docs/wireframes/ (pending) |
| 33 | (OQ-18) Minimum tap target 44×44 CSS px. | docs/spec-v1.md (pending) |
| 34 | (OQ-19) Network flags: `--lan` and `--tailscale`, combinable. | docs/spec-v1.md (pending) |
| 35 | (OQ-20) Responsive from M1: every milestone must work on a phone; M6 is touch polish only. | docs/spec-v1.md (pending) |
| 36 | Phone wireframes m1–m4b in docs/wireframes/ are the approved phone design reference. Desktop 01–04 are the desktop reference. | docs/wireframes/ |
| 37 | Our own element model (id, type, position, props) is the source of truth; `.wf` is generated from it; Instant Wireframe only renders. Element ids live in our model; shared parts are flattened into one `.wf` on our side. **Replaces D3, D20, D23.** | docs/spec-v1.md (pending) |
| 38 | The LLM edits through structured MCP tools for small changes and through `.wf` for big ones, using our own two-way converter (`.wf` ↔ model). | docs/spec-v1.md (pending) |
| 39 | No changes to Instant Wireframe. We install it locally as a linked package (npm/pnpm link or `file:` dependency) and use it only to render. **Replaces D7.** Any future IW change must be validated with the user first. | docs/spec-v1.md (pending); docs/iw-requirements.md retired |
| 40 | (OQ-21) LLM vision PNG: our server loads IW's own PNG WASM build + fonts in Node; resvg-js only as fallback. | docs/spec-v1.md (pending) |
| 41 | (OQ-22) Auto-placed IW elements (bars, sheet, modal, toast, dim, blur) always get explicit coordinates: IW's default spot on insert, a normal box after that. | docs/spec-v1.md (pending) |
| 42 | (OQ-23) User-approved IW change: IW gets a `package.json` so it can be linked as a local package (svg/png WASM + fonts). Replaces the shim idea. | docs/spec-v1.md (pending), IW thread |
| 43 | (OQ-24) No ids in `.wf`. After a `.wf` write, parsed elements are matched to existing ones by type, position and label. | docs/spec-v1.md (pending) |
| 44 | (OQ-25) Text element width: fixed estimate (characters × average width). | docs/spec-v1.md (pending) |
| 45 | (OQ-26) User-approved IW change: IW returns Rust-style diagnostics for invalid `.wf` (line, column, caret, what is wrong and why). Valid `.wf` outside our subset is rejected by us with per-line errors in the same style. | docs/spec-v1.md (pending), IW thread |
| 46 | (OQ-27) `.wf` drawer is read-only, with copy. | docs/spec-v1.md (pending) |
| 47 | (OQ-28) A shared part opens in its own canvas and is edited like a screen. | docs/spec-v1.md (pending) |
| 48 | `origin_kind` values are enforced by a lookup table (`origin_kinds`). | docs/spec-v1.md |
| 49 | Removing a user is a soft-delete; history keeps their name. | docs/spec-v1.md (pending) |
| 50 | Element matching after a `.wf` write follows the order in spec §3.1 (exact, then type + label nearby, then type + position within tolerance, leftovers are new). | docs/spec-v1.md |
| 51 | Until IW ships the diagnostics (D45), show IW's current warning strings for invalid `.wf`. | docs/spec-v1.md |
| 52 | IW v0.2.0 shipped D42 + D45 (PR #15). We pin tag v0.2.0 of `@ianwijma/instant-wireframe`, linked via `file:`. D51 is superseded. | docs/spec-v1.md, docs/iw-requirements.md |
| 53 | A `.wf` write by the LLM is rejected on **any** IW diagnostic (including layout kinds: overlap, outside, text-overflow, hidden); the LLM fixes and retries. | docs/spec-v1.md (pending) |
| 54 | DB column `docs.iw_commit` is renamed `iw_version` (pinned by release tag). | docs/spec-v1.md (pending) |
| 55 | `read_canvas` returns `diagnostics: [IW Diagnostic + elementId]`. | docs/spec-v1.md |
| 56 | Network: listen on all interfaces by default (LAN + Tailscale just work); a "Share public link" button starts a temporary Tailscale Funnel URL (stop button + timeout). A token is in every link and QR. **Replaces D27, D31, D34** (no `--lan` / `--tailscale` flags). | docs/spec-v1.md (pending), docs/how-it-works.html (pending) |
| 57 | Desktop UI must be simpler, while keeping all functionality. A new design round replaces wireframes 01–04. Phone wireframes are approved (D36). | docs/wireframes/ (pending) |
| 58 | Simplified desktop wireframes 01–08 approved as the desktop reference (old versions in docs/wireframes/before/). | docs/wireframes/ |
| 59 | (OQ-29) Public link (Funnel) timeout: 60 min, reset by activity; Stop any time. | docs/spec-v1.md (pending) |
| 60 | (OQ-30) Port: fixed default 7357 (`--port` to change), fallback to the next free port. | docs/spec-v1.md (pending) |
| 61 | (OQ-31) Funnel stops on host handover; the app shows "public link stopped". | docs/spec-v1.md (pending) |
| 62 | (build OQ-31) Package `collaborative-wireframe`, command `cw`. | PR #2 |
| 63 | (build OQ-32) Docs in memory only until M5; SQLite arrives with the timeline. | PR #2 |
| 64 | (build OQ-33) Listen on all interfaces (+ token) from M2, not M6. | M2 (pending) |
| 65 | (build OQ-34) Lock file + handover (D19) come with M6 networking. | — |
| 66 | (build OQ-36) A new doc starts with one empty phone screen "Screen 1", **clean** style. | M2 (pending) |
| 67 | (build OQ-37) M1 chrome: top bar (menu icon, screen name, sync chip) + canvas only. | PR #2 |
| 68 | (build OQ-38) Random stable user id in M1; the name + colour prompt comes with presence in M2. | M2 (pending) |
| 69 | Working style for comments: a comment on an element or area (even a vague one) → the LLM works out what to change, applies it quickly, marks the thread resolved; the thread stays visible. | spec §comments (pending) |
| 70 | (build OQ-35) Element tracking: **area first + best-effort match**. Comments anchor primarily to the drawn area; the type/position/label matcher (tolerance 4 px on x, y, w, h) only serves edit protection (D11) and undo by author. A missed match never breaks a comment. | spec §3.1, §comments (pending) |
| 71 | (OQ-40) Snap: 5 px by default; holding Shift or Ctrl switches to 10 px. Duplicate offset = one step. | M2 fix (pending) |
| 72 | (OQ-41) Claude chip: the LLM signals start/stop explicitly; it falls back to idle after 10 s without MCP activity. | M2 fix (pending) |
| 73 | (OQ-42) `dim`/`blur` are selected from a small layer list, not by clicking the canvas. | M2 fix (pending) |
| 74 | (OQ-43) Lines and arrows get two end-point handles. | M2 fix (pending) |
| 75 | (OQ-44) Number steppers for numeric flags (`.rN`, `.nN`, `.pN`) and text size, in the property bar and the phone sheet. | M2 fix (pending) |
| 76 | (OQ-45) Phone gets the same zoom buttons as desktop (pinch still in M6). | M2 fix (pending) |
| 77 | (OQ-46) Elements panel lists all 38 types, grouped, with search. | M2 fix (pending) |
| 78 | (OQ-47) Phone edit sheet has a Duplicate / Up / Down row. | PR #3 |
| 79 | (OQ-48) Flags use IW's names from `wf-language.md`. | PR #3 |
| 80 | (OQ-49) Touch drag moves only an already-selected element; mouse press-drag selects + moves. | PR #3 |
| 81 | (OQ-39) The build copies IW v0.2.0 WASM + fonts into `dist/iw`; the `file:` link is dev-only. | PR #2 |
| 82 | (OQ-50) The `set_status` note shows in the Claude chip tooltip (hover/tap); cleared on idle/stop. | PR #4 |
| 83 | (OQ-51) Human-delete records for `base` checks: keep the last 1000 per doc. | PR #4 |
| 84 | (OQ-52) Elements panel groups: Basic, Form, Bars, Overlays, Text, Full-screen. | PR #4 |
| 85 | (OQ-53) Variants view: tick one or more variants, then Pick. The first picked becomes main, the other picked ones stay as variants (mix and match), the unpicked ones are deleted. | plan-m4 |
| 86 | (OQ-59) Deleting a part in use is allowed after a confirm ("used on N screens"); it is removed everywhere. | plan-m4 |
| 87 | (OQ-63) Comments of a deleted variant move to the same position on the main variant, as area comments. Comments of a deleted screen are marked resolved and stay readable in the thread list, pointing to nowhere. Pending suggestions there become `stale`. | plan-m4 |
| 88 | (OQ-65) Compare in M4 = two variants side by side, no highlighting. | plan-m4 |
| 89 | (OQ-56) Phone menu: All screens, Variants, Parts, View .wf; Timeline and Undo shown disabled until M5. | plan-m4 |
| 90 | (OQ-57) Screen rename/duplicate/reorder/delete on board cards and in the top-bar switcher (⋯ per row). | plan-m4 |
| 91 | (OQ-66) Parts are inserted from a "Parts" group at the end of the Elements panel; no "make part from selection" in M4. | plan-m4 |
| 92 | (lead, OQ-54/55/58/60/61/62/64/67) Technical defaults of plan-m4 accepted as written: `recommended` flag, `.wf` drawer on the right (06) / sheet on phone, fixed-size part instances, part addressing, `write_wf` instance matching, base rules for structure deletes, letter variant names, `variant:"*"`. | plan-m4 |
| 93 | (OQ-71) Undo covers element edits only; screen/variant/part changes and comments are not undoable (use the timeline). | plan-m5 |
| 94 | (OQ-73) Timeline restore in the UI covers the current screen/variant only. | plan-m5 |
| 95 | (OQ-74) Automatic checkpoints are hidden in the timeline UI. | plan-m5 |
| 96 | (OQ-77) Redo is lost on restart; undo survives. | plan-m5 |
| 97 | (lead) Other plan-m5 defaults accepted as written: OQ-68–70, 72, 75, 76, 78–87. | plan-m5 |
| 98 | (OQ-88) The public share link is view only: its own token, one doc. | plan-m6 |
| 99 | (OQ-91) Only edits on the shared doc reset the 60-min share timer; viewer activity never does. | plan-m6 |
| 100 | (OQ-92) Viewers are invisible and see no presence. | plan-m6 |
| 101 | (OQ-93) The share card shows "Expires in N min". | plan-m6 |
| 102 | (lead) Other plan-m6 defaults accepted as written: OQ-89, 90, 94–106. | plan-m6 |

Note (2026-12-21): D40–D47 written into docs/spec-v1.md; D42 and D45 are listed under "Approved requests" in docs/iw-requirements.md.
