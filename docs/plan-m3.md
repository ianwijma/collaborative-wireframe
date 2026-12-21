# Plan: M3 (area comments + suggestions, responsive)

Scope: spec §14 M3, §6, §6.1, §6a, §10 (`scope: {comment}`), §11 (comment + suggestion tools); D10–D12, D16, D18, D28, D29, D32, D33, D57, D63, D69, D70. Wireframes `docs/wireframes/01-editor`, `02-comment-thread` (desktop), `m3a-comment-create`, `m3b-comment-thread` (phone). Not in M3: screens/variants UI (M4), undo/timeline/SQLite (M5, comments are in memory with the Y.Doc, D63), long-press + pinch (M6).

## Ground rules for every coder

- Never change Instant Wireframe (IW). Never touch `/home/ian/.t3/**` or `~/.cache/cw/**`. If IW seems to need a change: stop, report `QUESTION:`.
- Create/edit files only with Read/Edit/Write tools, never via shell redirects, sed, scripts.
- Run only the tests you touched (`pnpm vitest run <file>`, `pnpm playwright test <file>`). Never the full suite. Build with `pnpm run build` before e2e.
- Don't edit `docs/decisions.md`. Don't touch `src/wf/match.ts`. A new undecided choice: report `QUESTION:` with a default, use the default, keep going.
- Keep the UI minimal (D32, D57). Every touch control ≥ 44×44 CSS px (D33).
- Don't commit; the architect commits.

## Terms (fixed for M3)

- Status: `open | working | resolved` (UI labels Open / Working / Resolved; spec §6 calls it "done").
- Assignee: `llm | human`, default `llm` (D29). UI: "For Claude" / "For team".
- Anchor (D70): `region` (canvas px) is the anchor. `elementIds` = ids of elements whose model rect overlaps the region at creation; best effort, may be empty. Missing ids never break a comment. **Orphaned** (derived, not stored) = `elementIds.length > 0` and none of them exists any more.
- Pin number `n` (derived, not stored): 1-based rank of the comment within its screen/variant by `(createdAt, id)`. Comments are never deleted in M3.

## Shared contract: `src/model/comments.ts` (step 1)

Y.Doc root maps `comments` and `suggestions` already exist (`src/model/doc.ts`). No schemaVersion bump.

```ts
export type CommentStatus = "open" | "working" | "resolved";
export type Assignee = "llm" | "human";
export type AuthorRef = { id: string; name: string; color?: string; kind: "human" | "llm" };
export type Reply = { id: string; author: AuthorRef; body: string; at: number };
export type RegionRect = { x: number; y: number; w: number; h: number };

// Stored: comments: Y.Map<id, Y.Map> with keys
//   id, screen, variant, region (plain RegionRect), elementIds (plain string[]),
//   author (plain AuthorRef), body, status, assignee,
//   replies: Y.Array<Reply>, createdAt, updatedAt
export type CommentPlain = { id; screen; variant; region; elementIds; author; body; status; assignee; replies: Reply[]; createdAt; updatedAt };

// Stored: suggestions: Y.Map<id, Y.Map> with keys
//   id, author, screen, variant, summary, ops (plain EditOp-like array, see ops.ts),
//   before (plain Record<elementId, PlainElement> of every element the ops update/delete/reorder, at suggest time),
//   base (number), status, commentId (string | null), createdAt, decidedBy (AuthorRef | null), decidedAt (number | null)
export type SuggestionStatus = "pending" | "applied" | "dismissed" | "stale";
export type SuggestionPlain = { ... same keys ... };

export function readComments(doc: Y.Doc): CommentPlain[];
export function readSuggestions(doc: Y.Doc): SuggestionPlain[];
export function pinNumbers(comments: CommentPlain[]): Map<string, number>;          // per screen/variant
export function isOrphaned(c: CommentPlain, existingIds: Set<string>): boolean;
export function idsInRegion(elements: PlainElement[], canvas, region: RegionRect): string[]; // rect overlap, reuse the rect helper used for hit-tests
export function createComment(doc, input: {screen, variant, region, elementIds, author, body, assignee?}, origin): string;
export function addReply(doc, commentId, author: AuthorRef, body, origin): void;
//   a human reply on a resolved comment sets status "open" (D12 reopen), same transaction
export function setCommentStatus(doc, commentId, status, origin): void;
export function addSuggestion(doc, input: Omit<SuggestionPlain, "id"|"status"|"createdAt"|"decidedBy"|"decidedAt">, origin): string;
export function isSuggestionStale(doc, s: SuggestionPlain): boolean;   // any `before` element now differs (plain deep-equal) or is gone
export function applySuggestion(doc, id, by: AuthorRef, origin): "applied" | "stale";
//   one transaction: if stale → status "stale"; else applyOps(...) + status "applied", decidedBy/At
export function dismissSuggestion(doc, id, by: AuthorRef, origin): void;
```

Every write updates `updatedAt`. Ids via the existing short-id helper.

## Shared: `src/model/ops.ts` (step 1)

- Extract the op **application** core out of `src/mcp/tools/edit-elements.ts` into `applyOps(doc, screenId, variantId, ops: EditOp[], origin, opts?) → { addedIds, updatedIds, deletedIds }` with no MCP/ctx/base logic, importable by the web app (no Node imports). `editElements` keeps its validation and base checks and calls `applyOps`. Existing tests stay green unchanged.
- Move the plain op types (`EditOp`) next to it (zod schema can stay in the tool file, or move if it has no Node deps).
- `diffToOps(before: PlainElement[], after: PlainElement[]): EditOp[]` by id: new id → `add` (keep the id: `add` gains optional `id`, used only if free), changed keys → `update` with only the changed fields, missing → `delete`, order change → `reorder`.
- Unit tests: `tests/ops.test.ts`, `tests/comments.test.ts` (create, reply reopens resolved, pin numbers, orphaned, idsInRegion, apply/stale/dismiss).

## A. Server + MCP (step 2, coder A)

Files: `src/server/host.ts`, `src/mcp/server.ts`, `src/mcp/context.ts`, `src/mcp/tools/*` (new: `wait-for-comments.ts`, `comments.ts`, `suggest.ts`), `src/model/presence.ts`, tests `tests/mcp-tools.test.ts` (or new `tests/mcp-comments.test.ts`), `tests/server.test.ts`.

1. **Comment events on `HostedDoc`** (§6.1): an in-memory event log with its own counter `commentCursor`. Observe `comments` and `suggestions` (observeDeep). Origin is "LLM" when it starts with `llm:`; everything else (sockets, `human:*`, `system`) is non-LLM. Emit an event when a **non-LLM** transaction:
   - adds a comment with `assignee: "llm"` → `new`
   - appends a reply by a human to an `llm` comment → `reply`
   - sets an `llm` comment's status to `open` from `working`/`resolved` → `reopened`
   - changes `assignee` to `llm` → `new`
   - changes an LLM-authored suggestion's status to `applied` / `dismissed` / `stale` → `suggestion_<status>`
   Waiters (promises) wake on each event. Expose `waitForEvents(since, timeoutMs, signal) → {cursor, events}`.
2. **Proactive stale:** on `afterTransaction` that touched elements, for each `pending` suggestion of that screen/variant whose `before` ids were touched, if `isSuggestionStale` → set status `stale` in a new transaction with origin `system` (not inside the observer).
3. **Listening state (D18):** LLM awareness gains `listening: boolean` (add to `src/model/presence.ts`). True while ≥1 `wait_for_comments` call is pending; when the count drops to 0, stays true for a 10 s grace (covers the gap between loop calls), then false.
4. **MCP tools** (all on the active doc; ids exposed as `<screen>/<variant>/<id>` like other tools; LLM author = `{id: "llm", name: "Claude", kind: "llm"}`, origin `llm:<session>`):
   - `wait_for_comments({since?, timeout_s = 50, screen?})`: clamp 1–300 s. `since` default = this session's last returned cursor. **First call of a session without `since`:** returns immediately with synthetic `new` events for every `llm` comment that is `open`, or `working` with a human reply after the last LLM reply (if any). Result: `{cursor, events: [{kind, comment?: ThreadOut, suggestion?: SuggestionOut}], hint}` deduped per comment (latest kind wins). `ThreadOut` = comment plain + `n`, `orphaned`, exposed `elementIds`, `suggestions: [{id, status, summary}]`. On timeout `{cursor, events: [], hint: "No new comments. Call wait_for_comments again to keep listening."}`. Abort on client cancel (`extra.signal`).
   - `list_comments({status?, screen?})`: threads (`ThreadOut[]`), default all but resolved.
   - `reply_comment({comment_id, body, status?})`: appends an LLM reply; optional status in the same transaction (usually `resolved`, or `open` when asking a question).
   - `set_comment_status({comment_id, status})`.
   - `suggest({screen?, variant?, base, summary, comment_id?, ops? | text?})` (exactly one of ops/text): `checkBase`; ops validated with the same schema as `edit_elements`; `text` → validate like `write_wf` (same diagnostics rejection), apply with `applyWf` to a **clone** of the doc (`Y.encodeStateAsUpdate` → new `Y.Doc`), then `diffToOps(before, after)`. Stores `before` for every updated/deleted/reordered id. Returns `{suggestion_id, ops_count}`.
   - `list_suggestions({status?})`: own suggestions.
   - `read_canvas` gains `scope: {comment: id}` → that comment's screen/variant, elements overlapping the region ∪ existing `elementIds`, plus `comment: ThreadOut`.
   - `get_context.openComments` = count of non-resolved comments.
   - `edit_elements` / `write_wf` accept `comment_id?` (if missing) and just record it in the result.
5. **Notifications (D18):** declare `resources: {subscribe: true}`, register resource `cw://comments` (JSON of all non-resolved threads). On every event: `server.server.sendResourceUpdated({uri: "cw://comments"})` (ignore errors) and a logging message `notifications/message` (level `info`, data `"New comment N: <first 80 chars>"`). Declare `logging` capability.
6. **LLM guidance (D18, D69):** McpServer `instructions` + the `wait_for_comments` description say: after `open_canvas`, loop `wait_for_comments` while the chat is active. For each comment: `set_comment_status working` → `read_canvas` with `scope: {comment}` → work out what a vague request means, change it directly with `edit_elements`/`write_wf` (D28: changing human work not asked for → `suggest`) → `reply_comment` with a one-line summary and `status: "resolved"` → call `wait_for_comments` again. Ask a question only when truly blocked (reply + `status: "open"`).
   Register an MCP **prompt** `listen` ("Listen for canvas comments and work on them"), whose text is the loop above, so Claude Code users can type `/mcp__cw__listen` (check the server name used in tests/docs).
7. Tests: events per kind (and none for LLM-origin changes), first-call backlog, timeout result, wake on human reply from a y-websocket client, cancel, listening flag + grace (fake timers), suggest ops + suggest text (no doc change until applied), stale on human change, scope comment, notifications sent (InMemoryTransport client receives `notifications/resources/updated`).

## B. Web app (step 2, coder B, parallel with A)

Files: `web/src/**`, new `tests/web-*.test.ts` for pure logic. Use `src/model/comments.ts` + `ops.ts`; don't copy logic.

1. **Comment mode:** rail "Comment" (desktop) / toolbar "Comment" (phone) enabled; toggles comment mode. Top bar shows a blue chip "Drag to mark an area" (m3a) while in mode; Escape / tapping Comment again leaves it. In comment mode a drag on the canvas (mouse or touch, one pointer, same gesture rules as M2) draws a dashed blue rectangle; a click/tap without drag uses the rect of the element under the pointer, or a 40×40 box at the point if none. Snap to the grid like moves.
2. **New comment form:** desktop: small popover next to the rectangle; phone: bottom sheet (m3a). Title "New comment for Claude", textarea (autofocus, placeholder "What should change?"), "For Claude / For team" two-option toggle (default Claude), Cancel / Post. Post → `createComment` with `idsInRegion`, leave comment mode, open the threads panel on the new thread. Empty body → Post disabled.
3. **Pins + regions on the canvas** (overlay, canvas px × zoom): for each comment of the shown screen/variant: dashed box at `region` and a numbered round pin (≥ 44 px hit area, smaller visual ok) at its top-left outside corner (wireframe 02). Colours: open = slate grey, working = orange (#c2410c), resolved = green (only when "Show resolved" is on, dimmed). Orphaned: dashed grey pin outline. Click pin/box → select thread + open panel. Selected thread: box solid-ish + its existing anchored elements outlined (they may have moved).
4. **Threads panel** (desktop right panel, toggled by rail "Threads", wireframe 02; phone bottom sheet from toolbar "Threads", max 70 % height, m3b):
   - No thread selected: list of open/working threads ("N - first line", status dot, chevron), then "Show resolved (k)" checkbox showing resolved threads below, dimmed. Empty: "No comments yet. Use Comment to mark an area."
   - Thread selected: header pin + "Thread N" + close (back to list); segmented Open / Working / Resolved (human can set it); assignee text ("For Claude" / "For team"); first request bold + "author · 2 min ago"; replies as boxes "Name: text"; "Orphaned: the marked elements were deleted" note if orphaned; linked suggestions (below); reply field + Send (Enter sends). A human reply on a resolved thread reopens it (`addReply` does it). Below: "Also open" list of other open threads (desktop only) and "Show resolved (k)".
   - Relative times refresh every 30 s.
5. **Suggestions:** pending suggestions of the shown screen/variant appear as a floating card at the canvas bottom-right (desktop, wireframe 01) / above the phone toolbar: badge "Suggestion", summary, **Show change** (toggle), **Apply**, **Dismiss**; "‹ 1/3 ›" when several. Linked suggestions also show inside their thread with the same buttons (02 "Show change"). Status labels for non-pending: Applied / Dismissed / Stale (Stale: "The elements changed since. Ask Claude again."). Apply → `applySuggestion` (stale result shows the Stale label), Dismiss → `dismissSuggestion`, both with the human as author.
   - **Ghost preview** while Show change is on: clone the doc state into a temp `Y.Doc`, `applyOps`, generate `.wf`, render with IW (same render path as the canvas), draw it over the canvas at ~45 % opacity, plus orange dashed outlines on updated/added element rects and a red dashed outline for deleted ones. Off again on Apply/Dismiss/close.
6. **Not-listening banner (D18):** slim amber bar at the top of the canvas area: "Claude isn't listening. Say "check comments" in your chat." Shown when the LLM awareness `listening` is false AND it is not `working` AND there is ≥1 `llm` comment with status `open`. Hidden otherwise. No LLM awareness state at all → treat as not listening.
7. Unit tests for pure helpers (region from drag/tap, pin layout, banner condition, relative time).

## C. E2E (step 3, coder C, after A and B)

`tests/e2e/m3.spec.ts` (keep m1/m2 green), both Playwright projects, real MCP client over stdio + two browser contexts (Ana, Bob):
1. Ana: Comment → drag a region over an element → type → Post. Bob sees pin 1 + thread. `wait_for_comments` (started before the post) returns it with the element id in `elementIds`.
2. Not-listening banner: visible with an open llm comment and no wait pending; hidden while a `wait_for_comments` is pending.
3. LLM: `set_comment_status working` → both pages show Working (pin orange); `edit_elements` with `comment_id`; `reply_comment` with `status: resolved` → thread hidden from the main list, visible under Show resolved.
4. Ana replies on the resolved thread → status open; `wait_for_comments` returns `reopened`/`reply`.
5. Page reload keeps threads.
6. Area with no element → comment works, `elementIds` empty; delete the anchored element of another comment → "Orphaned" shown, thread still works.
7. `suggest` with ops → floating card; Show change draws the ghost; Apply changes the model (`read_canvas`); a second suggestion → Dismiss → `wait_for_comments` returns `suggestion_dismissed`; a third → Ana moves the target → card shows Stale and the LLM gets `suggestion_stale`. `suggest` with `.wf` text → Apply works.
8. Phone: comment sheet (m3a) and thread sheet (m3b) work by touch; tap targets ≥ 44 px. Screenshots to `/tmp/cw-shots/m3-*.png`.

## Work split

1. architect → coder: shared model (comments.ts, ops.ts + edit-elements refactor, unit tests).
2. architect → coder A: server + MCP (section A) ‖ architect → coder B: web (section B).
3. architect: review diffs + screenshots.
4. architect → coder C: e2e (section C), fix bugs found.
5. architect: full suite once (output to file), open questions, commit, PR.
