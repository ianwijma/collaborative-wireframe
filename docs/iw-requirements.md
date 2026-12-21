# Instant Wireframe: requirements from Collaborative Wireframe (retired)

**Retired by D39** (`docs/decisions.md`): no changes to Instant Wireframe (IW). CW keeps its own element model (D37), converts `.wf` itself (D38), and uses IW, linked locally at a pinned commit, only to render SVG/PNG. The only exceptions are the two approved requests below (D42, D45). See `docs/spec-v1.md` sections 2.3, 3 and 10.

Do not send any of the withdrawn items below to the IW project. Any future IW change must be validated with the user first (D39).

## Approved requests

Approved by the user, requested from IW. Nothing else.

| # | Change | Decision | Status |
| --- | --- | --- | --- |
| A-1 | `package.json` so IW can be linked as a local package (SVG/PNG WASM builds + fonts) | D42 | Done in v0.2.0 (PR #15) |
| A-2 | Rust-style diagnostics for invalid `.wf`: line, column, caret, what is wrong and why | D45 | Done in v0.2.0 (PR #15) |

## Withdrawn, needs user approval before any request

| # | Change | Old priority |
| --- | --- | --- |
| IW-1 | WASM `analyze`: parse + layout as structured data | Blocker |
| IW-2 | Source spans per statement and per token (byte + UTF-16) | Blocker |
| IW-3 | Structured warnings | Blocker |
| IW-4 | Keep half-typed statements in the result | Nice-to-have |
| IW-5 | Per-item ids in SVG | Nice-to-have |
| IW-6 | Versioned npm package with `.d.ts`, browser + Node | Blocker |
| IW-7 | PNG render path that works in Node | Blocker |
| IW-8 | LICENSE file in repo and package | Blocker |
| IW-9 | Statement edit helper (serializer) | Nice-to-have |
| IW-10 | Command catalog export | Nice-to-have |
| IW-11 | Clip / viewport option on render | Nice-to-have |
| IW-12 | `use` resolver for in-memory files | Blocker (D23, replaced) |
| IW-13 | Stable element ids in `.wf` syntax | Blocker (D20, replaced) |
| IW-14 | Numbered pin element | Nice-to-have |
| IW-15 | Selection handles element | Nice-to-have |
| IW-16 | Chevron / collapse icon | Nice-to-have |
| IW-17 | Popover / z-layer | Nice-to-have |
| IW-18 | Quieter warnings for no-op flags | Nice-to-have |
| IW-19 | `sheet` accepts coordinates/height | Nice-to-have |
| IW-20 | Multi-phone canvas: docked bars span full canvas width | Nice-to-have |

The full proposals (API shapes, reasons) were removed. `docs/` was not yet committed, so they are not in git history.
