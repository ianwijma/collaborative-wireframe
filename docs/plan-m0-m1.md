# Plan: M0 + M1

Scope from `docs/spec-v1.md` §14 (M0, M1). Rules from `docs/decisions.md` (D4, D13, D14, D32, D35, D37-D47, D50, D53, D55, D57, D58, D60).
Choices the decisions do not cover are in `docs/open-questions.md` ("## Open"); this plan uses the recommended default of each (OQ-31..).

## Ground rules for every coder

- Never change Instant Wireframe (IW). Never touch `/home/ian/.t3/**` or `~/.cache/cw/**`. If IW seems to need a change: stop, report `QUESTION:`.
- Create/edit files only with Read/Edit/Write tools, never via shell redirects, sed, scripts.
- Run only the tests you touched (`pnpm vitest run <file>`). Do not run the full suite.
- Don't edit `docs/decisions.md`. A new undecided choice: report it as `QUESTION:` with a suggested default, use the default, keep going.
- Don't commit; the architect commits.

## IW link

- Clean checkout of tag `v0.2.0` (commit `58ee625`) built at `~/.cache/cw/instant-wireframe-v0.2.0` (`web/pkg/svg`, `web/pkg/png`, `web/fonts` present).
- `pnpm add file:/home/ian/.cache/cw/instant-wireframe-v0.2.0` → dependency `@ianwijma/instant-wireframe`.
- Exports used (spec §2.3): `./svg` (`check`, `render_svg`, `initSync`/default init), `./png` (`render_png`, `register_font`, `embedded_fonts`, `initSync`), `./loader`, `./fonts/*`. Nothing else.
- IW language reference: `~/.cache/cw/instant-wireframe-v0.2.0/docs/wf-language.md` (§4 canvas, §5 coordinates + docking 5.3, §6 labels/flags/aliases, §8 layering, §9 commands A-Z, §11 warnings). Read sections by grep, not whole.
- Render size = canvas `W + 2*pad` x `H + 2*pad` (pad 20, 38 in `spec` style).

## Layout

```
package.json            name "collaborative-wireframe", bin { cw: dist/cli.js }, type module
tsconfig.json
vite.config.ts          root web/, build -> dist/web
vitest.config.ts
playwright.config.ts
src/
  model/                types.ts, doc.ts (Y.Doc schema helpers), ids.ts, order.ts (fractional-indexing)
  catalog/              catalog.ts (supported subset, §3.2), docking.ts (5.3 default spots)
  wf/                   generate.ts, parse.ts, match.ts, apply.ts (diff -> Yjs ops), diagnostics.ts (our own, same shape as IW Diagnostic + rustc-style formatted)
  iw/                   node.ts (initSync svg+png, fonts, check, renderSvg, renderPng), types.ts (Diagnostic)
  server/               host.ts (doc host, Y.Doc per doc, seq), http.ts (static + token + WS sync), port.ts, open.ts
  mcp/                  server.ts (stdio), tools/*.ts
  cli.ts                `cw mcp`
web/                    index.html, src/ (React app)
tests/                  unit + drift (vitest), fixtures/, golden/, e2e/ (playwright)
```

## Model (spec §3, D37)

- Y.Doc layout exactly as spec §3: `meta`, `parts`, `screens → variants → {name,parent,createdAt,canvas,elements}`, `comments`, `suggestions`. `schemaVersion = 1`.
- Element map keys: `id, type, x, y, w?, h?, layer, order, props (Y.Map: label?, flags: string[], size?), createdBy, createdAt`.
- Plain TS mirror type `Element` + `toPlain(yElement)` / `fromPlain`. Paint order = (layer, order, id).
- Ids: 6 chars `[a-z0-9]`, unique per doc. `order`: `fractional-indexing`.
- Point types (`t n h`) store `x, y` and a computed `w, h` estimate (D44): w = chars × avg width for font size; h from font size. Constants per IW v0.2.0, checked by the drift test.

## M0 converter

- **Catalog**: every type of spec §3.2 table: canonical name, aliases (IW §6.2), kind (box | point | full), default size, allowed flags, default label, example line. `list_element_types()` returns it.
- **Generator**: model variant → `{ text, lines: [{line, elementId}] }`. Deterministic. First line = canvas (preset or `WxH`), then `style <name>` if set, then elements in paint order: `type x1 y1 x2 y2 label flags` (point: `type x y label flags`; full canvas `dim`/`blur`: no coords). Layer ≠ 0 → `.zN`. Labels needing quotes (IW §5.4, §6.3) are quoted. Never emits `g`, `z`, `use`.
- **Parser**: `.wf` → `{ canvas, elements: ParsedElement[] , diagnostics }`. Aliases → canonical. Docked commands with no coords → default spot from `docking.ts` (cursor rules of 5.3, in paint order). `use`, `g`, `z` statements, unknown commands → our diagnostics (kind `"unsupported"`, severity `"error"`, same fields as IW Diagnostic, rustc-style `formatted`).
- **Matcher** (D43, D50, spec §3.1): passes in order (1) same type + label + position (≤ tolerance), (2) same type + label (nearest), (3) same type + position (≤ tolerance). Each existing element matched once. Leftover parsed = new ids, leftover existing = delete. Tolerance: OQ-35 default 4 px.
- **Apply**: matched diff → one Yjs transaction with origin; returns `{applied, newIds, deleted}`.
- **Strict check (D53)**: `validateWf(text)` = our subset diagnostics + IW `check()`; any diagnostic → reject.
- **IW node** (`src/iw/node.ts`): load svg + png WASM via `initSync` from the package files, register fonts from `./fonts/*`; `checkWf`, `renderSvg(text, style, seed)`, `renderPng(text, style, scale, seed)`. Fallback `@resvg/resvg-js` only if `initSync` of png fails (log it).

### M0 tests

- Unit: generator, parser (aliases, quotes, flags, docking defaults, unsupported), matcher (each pass, ids kept, delete+add cases).
- Round trip: model → `.wf` → parse → match → model identical, ids kept (fixtures: one per supported type + 3 screens copied from `docs/wireframes/m1-editor.wf` style content, using only supported statements).
- Drift (spec §2.3 steps 1-4): no diagnostics, size = canvas + padding; per-type PNG bbox vs model rect within tolerance (text: x, y, h; wider for w); round trip; golden SVGs in `tests/golden/` (refresh with `UPDATE_GOLDEN=1`).
- PNG in Node: renders a non-empty PNG with correct dimensions.
- D53: `.wf` with any IW diagnostic is rejected; `use`/`g`/`z` rejected with our diagnostics in the same shape.

## M1 skeleton

- **CLI**: `cw mcp` → MCP stdio server (`@modelcontextprotocol/sdk`). Nothing on stdout but MCP; logs on stderr.
- **Host** (one process): `open_canvas({doc?})` lazily starts HTTP+WS on `127.0.0.1` (OQ-33), port 7357 or next free (D60), random token; creates doc if new (one screen `Screen 1`, variant `main`, canvas `phone`, style `sketch`, empty; OQ-36); opens the default browser (`open` pkg); returns `{url}`. Docs in memory only (OQ-32). No lock file / handover in M1 (OQ-34).
- **Sync**: Yjs sync + awareness over WS at `/sync/<docId>?token=…` (y-websocket protocol; server side via `@y/websocket-server` utils or y-websocket's server utils, setupWSConnection with our own doc getter so the MCP side shares the same Y.Doc). Requests without a valid token → 403.
- **LLM as peer**: MCP tools mutate the host's Y.Doc directly in a transaction with origin `llm:<session>`. `base` = host seq (in-memory counter, +1 per transaction). M1 accepts `base` but does not reject stale ops (that is M2).
- **Tools (M1)**: `open_canvas`, `read_canvas({format: "wf"|"elements", screen?, variant?})` (JSON per spec §10 incl. `diagnostics` with `elementId`, D55; scope `all` only), `edit_elements` (ops add/update/delete/reorder; returns applied/rejected, new ids, diagnostics), `write_wf` (D53 strict, all or nothing, returns diagnostics on reject), `list_element_types`. Exposed ids `<screen>/<variant>/<id>`.
- **Browser app** (Vite + React): connects with `y-websocket` provider using token+doc from the URL; on every model change: generate `.wf` → IW `render_svg` (browser SVG build via `./loader` or the svg pkg) → draw SVG. Fonts and WASM served from the built app.
- **Layout (D32, D35, D57, wireframes 01 + m1)**: slim top bar: menu icon (inert in M1), screen name, sync status chip. Canvas fills the rest, artboard fit to view and centred. Phone (< 768 px): same top bar, full-screen canvas. Tap targets ≥ 44×44 (D33). No rail, tabs, flyout, drawer in M1 (OQ-37).
- Server serves `dist/web` statically (token checked on `/`).

### M1 tests

- Vitest: host + tools (read_canvas, edit_elements, write_wf reject + accept, ids kept).
- Playwright (`tests/e2e/m1.spec.ts`), desktop 1280×800 and phone 390×844: spawn `node dist/cli.js mcp` with the MCP SDK client, call `open_canvas` (browser opening disabled via env `CW_NO_OPEN=1`), open the URL in 2 pages, `edit_elements` add → both pages show it; `write_wf` → both update; `read_canvas` reflects it.

## Work split

1. `architect -> coder: scaffold + IW node` — package, tsconfig, vitest, IW link, `src/iw/*`, PNG test, model types/doc helpers/ids/order.
2. `architect -> coder: converter` — catalog, docking, generate, parse, match, apply, diagnostics, unit + round trip + drift + D53 tests.
3. In parallel: `architect -> coder: server + MCP` (src/server, src/mcp, cli, vitest) and `architect -> coder: web app` (web/, vite config).
4. `architect -> coder: e2e` — Playwright tests, fix integration.
5. Architect: review, full suite once, PR.
