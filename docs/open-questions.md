# Open questions

Choices not yet covered by `docs/decisions.md`. Answered items move to the decisions file.

## Open

| # | Question | Default used for now (recommended) | Other options |
| --- | --- | --- | --- |
| OQ-31 | npm package name (spec §2.1 says "picked when the package is created"). | `collaborative-wireframe`, binary `cw` | `@ianwijma/cw`; `cw-canvas` |
| OQ-32 | Persistence in M1: spec §12 SQLite schema is not in the M0/M1 scope. | Docs in memory only in M1; `base` = in-memory seq; SQLite comes with the timeline work | Implement §12 now |
| OQ-33 | Network binding in M1 (spec §2.2 says all interfaces; §14 puts the all-interfaces listener in M6). | `127.0.0.1` + token in M1; all interfaces in M6 | All interfaces from M1 |
| OQ-34 | Lock file + handover (D19) in M1. | Not in M1: one host per `cw mcp` process; lock file with M6 networking | Build it in M1 |
| OQ-35 | Matcher position tolerance (D50 "within tolerance"). | 4 px on each of x, y (and w, h for boxes) | 8 px; one grid step |
| OQ-36 | Content of a new doc. | One screen `Screen 1`, variant `main`, canvas `phone`, style `sketch`, no elements | `desktop` canvas; style `clean` |
| OQ-37 | M1 chrome before the M2 panels exist. | Top bar: inert menu icon, screen name, sync status chip; canvas fills the rest; no rail/tabs/drawer | Show the rail/tabs disabled |
| OQ-38 | Human identity in M1 (D22 asks name + colour once). | M1 creates a random stable user id in browser storage, no prompt; the prompt comes with presence in M2 | Prompt in M1 |
| OQ-40 | Grid for snapping moves/resizes (spec §4 "doc grid", no size given). | 8 px; duplicate offset is one step (+8, +8) | 4 px; no snap |
| OQ-41 | When the chip says "Claude working". | Any MCP tool call (incl. `open_canvas`, `read_canvas`) in the last 10 s; else "Claude idle"; hidden until the LLM has joined | Only edit tools; explicit start/stop from the LLM |
| OQ-42 | Selecting full-canvas types (`dim`, `blur`) on the canvas. | Not selectable in M2 (they would cover everything); edit via MCP | Select via a list; select when nothing else is hit |
| OQ-43 | Resizing lines and arrows (`l`, `a`; w/h can be negative). | Move only in M2 | Two end-point handles |
| OQ-44 | Numeric flags (`.rN`, `.nN`, `.pN`) and text `size` in the UI. | Not editable in M2; boolean flags + one colour only | Number steppers in the property bar / sheet |
| OQ-45 | Zoom on a phone. | Desktop only (−, %, +); phone is always fit-to-view until pinch zoom (M6) | Same zoom control on phone |
| OQ-46 | Elements panel content. | 12 common types (Button, Input, Text, Heading, Image, Checkbox, Toggle, List, Card, Table, Nav, Tabs); search finds all 38 | Show all, grouped |
| OQ-47 | Duplicate / layer on a phone (m2b shows only label, flags, delete). | Extra row Duplicate / Up / Down in the edit sheet | Behind a "more" button |
| OQ-48 | Flag names in the UI. | Follow IW `wf-language.md`: `.s` Secondary, `.f` Fill, `.o` Surface, `.d` Dashed, `.on` On, `.x` No chevron, `.n` Ink arrow, `.b` Bold, `.c` Centre, `.r` Right, `.m` Muted | Wireframe words ("Fill / Outline" segmented) |
| OQ-49 | Touch drag on an element that is not selected. | Mouse: press-drag any element selects + moves. Touch: drag moves only the already-selected element (else nothing; pan is M6) | Touch drag selects + moves |
| OQ-39 | How the published package gets IW. | The build copies IW v0.2.0 WASM + fonts into `dist/iw` (self-contained); the `file:` link is a dev dependency only | Publish IW privately |

## To be confirmed

(none)
