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
| OQ-50 | `set_status({working, note?})`: show the `note`? | Accepted but not shown or stored | Show it in the Claude chip tooltip |
| OQ-51 | How long human-delete records are kept for `base` checks. | The last 1000 per doc | Until every connected LLM's base is past it |
| OQ-52 | Elements panel groups (catalog has no Basic/Form split). | Basic, Form (btn in search chk radio tog slider seg sel), Bars, Overlays, Text, Full-screen | Catalog `group` as is (box, bar, overlay, point, full) |

## To be confirmed

(none)
