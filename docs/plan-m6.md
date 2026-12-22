# Plan: M6 (public share link, handover, touch)

Scope: spec §14 M6, §2.1 (steps 4–5), §2.2, §9a; D19, D30, D32, D33, D56, D59, D60, D61, D64, D65, D76, D80. Wireframes: desktop `05-menu`, `07-share`, `m4b-desktop-qr` (radios replaced by D56); phone `m4-menu`. Already done before M6: all-interfaces listener + token (D64), port 7357 + next-free (D60), `host.lock` pid mutex (M5, OQ-81). Plus an install/usage `README.md` for the npm package `collaborative-wireframe` (command `cw`, D62).

## Ground rules for every coder

- Never change Instant Wireframe (IW). Never touch `/home/ian/.t3/**`, `~/.cache/cw/**`, `/home/ian/cw-test`, port 7400 or the real `~/.cw`. Never run `tailscale` (no Funnel, no serve, no network/Tailscale config change). Tests use a fake `tailscale` (env `CW_TAILSCALE`).
- Create/edit files only with Read/Edit/Write, never via shell redirects, sed, heredocs or scripts.
- Every test uses a temp `CW_HOME`, never `~/.cw`.
- Typecheck: `pnpm exec tsc --noEmit -p tsconfig.json` and the web tsconfig. Build with `pnpm run build` before e2e. Run only the tests you touched.
- Don't edit `docs/decisions.md`. An undecided choice: report `QUESTION:` with a default, use the default, keep going.
- No new SQLite tables or columns. Plain UI (D32, D57). Touch targets ≥ 44×44 CSS px (D33). Desktop and phone.
- Don't commit; the architect commits.

## 1. Host handover (coder H) — D19, D65, spec §2.1

Files in `CW_HOME` (dir created `0700`):
- `host.lock` (exists): pid text, the mutex. Owner = **host** = owns the store, the HTTP/WS server and the Funnel.
- `host.json` (new, `0600`, written tmp + rename by the lock owner only, after `listen`): `{pid, port, token, rpcSecret, startedAt}`. `token` = the browser token; `rpcSecret` = a separate 32-byte secret for process-to-process calls.

Roles (new `src/server/role.ts`, used by `src/cli.ts`):
- Start: `takeLock` → host. The host starts the HTTP/WS server **at start** (not at the first `open_canvas`), reusing `token`/`rpcSecret`/`port` from an existing `host.json` when present (so tabs and followers survive a handover), then writes `host.json`.
- Otherwise → **follower**: read `host.json` (retry up to 5 s until its pid = the lock pid and is alive), open a control WebSocket `/ctl` and register `{pid, clientName}`. The follower's MCP server lists the same tools; every `tools/call` is forwarded as `POST /rpc {tool, args, client:{name, sessionId}}`. The host runs the tool in a per-follower session (author `llm:<client>` as in M5), so authorship, `wait_for_comments` and undo-own work unchanged. Server→client MCP notifications are pushed over `/ctl` and re-emitted by the follower.
- `/rpc` and `/ctl`: loopback remote address only **and** header `x-cw-secret` = `rpcSecret` (`timingSafeEqual`). The browser token never works there; `rpcSecret` never works for browser routes.
- Graceful host exit (stdin close, SIGINT, SIGTERM): stop the Funnel (D61), flush and close the store, pick the successor = oldest live registered follower, send `{type:"handover", to}` on `/ctl` to all, close the HTTP server (and all sockets), release the lock (unlink only if it holds our pid). No followers → stop as today.
- Successor: `takeLock` (retry every 100 ms, up to 5 s), open the store, listen on the same port (retry EADDRINUSE for 2 s, then next free), write `host.json` (same token/rpcSecret). Other followers: on `/ctl` close, re-resolve `host.json` and re-register. Host crash (no handover message): after 1.5 s + jitter each follower tries `takeLock` (stale pid takeover, atomic); one wins, the rest follow.
- In-flight `/rpc` during handover: retried once on the new host only if the request was never delivered (connect error); otherwise return the tool error "the cw host changed; retry".
- The M5 in-memory fallback + warning stays only for "lock held but no reachable host after 5 s".
- Unit tests `tests/handover.test.ts`: role pick, host.json perms + atomic write, rpc auth (loopback, secret, browser token refused), successor choice, crash takeover race (two contenders, exactly one host), port reuse. In-process with injectable pid/paths where needed.

## 2. Touch polish (coder T) — D30, D33, D76, D80, spec §9a

- `web/src/gesture.ts` + `Canvas.tsx`: a second touch pointer on the canvas cancels the current one-finger gesture **without writing** and starts a pinch: zoom = startZoom × dist/startDist, clamped to the existing zoom limits, anchored so the content point under the finger midpoint stays under it; moving both fingers pans. Lifting to one finger ends the pinch (no new gesture until all fingers lift).
- Pan state next to `zoomMode` in `App.tsx`; "Fit" resets zoom and pan; zoom buttons keep working (anchor = viewport centre). Pure maths in `web/src/geometry.ts` with unit tests (`tests/web-gesture.test.ts`, `tests/web-geometry.test.ts`).
- 44 px audit: every visible button/handle/input on the phone viewport (editor, elements sheet, edit sheet, comment sheet, menu, timeline, variants, share dialogs) has a box ≥ 44×44; fix what fails.

## 3. Share (coder S, after H) — D56, D59, D61, spec §2.2

Server `src/server/share.ts` + `src/server/tailscale.ts`:
- `tailscale` binary = env `CW_TAILSCALE` or `tailscale`. Preflight `tailscale status --json`: ENOENT → `not-installed`; `BackendState != "Running"` → `not-logged-in`; `Self.DNSName` gives the host name.
- **Public listener**: a second HTTP server on `127.0.0.1:0`, only for the Funnel. It serves the static app and `WS /sync/<doc>` for the **shared doc only**, with a fresh 24-byte **share token** (`token` query, `timingSafeEqual`). Viewer sockets are read-only: the server drops their sync updates and awareness. No `/api`, `/rpc`, `/ctl`; everything else 404. The main token is refused there. Headers on both listeners: `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store` for HTML.
- Funnel: spawn (no shell, argv array) `tailscale funnel --https=443 http://127.0.0.1:<publicPort>` in the foreground; ready when its output has `https://<name>.ts.net`; output mentioning that Funnel is not enabled → `not-allowed` with the enable link if printed; exit before ready or 20 s → `failed` with the last output line. Stop = SIGTERM the child (foreground Funnel removes its own config), close the public listener and all viewer sockets, drop the share token. Also on process exit.
- Public URL `https://<dnsname>/?doc=<doc>&token=<shareToken>&view=1`.
- Timer: 60 min (`CW_SHARE_TIMEOUT_MS`), reset by any request/WS message on the public listener or any update on the shared doc. Status `{state: off|starting|live|error, doc?, url?, expiresAt?, reason?, message?, stopped?: user|timeout|handover|error}`.
- Handover: the old host stops the Funnel; the new host starts with `{state:off, stopped:"handover"}` (D61).
- API (main token): `GET /api/share`, `POST /api/share/start {doc}`, `POST /api/share/stop`, `GET /api/net` → `[{kind: local|lan|tailscale, label, url}]` (Tailscale = 100.64.0.0/10 IPs and the MagicDNS name if known).

Web:
- Desktop menu: "Open on phone" (new) and "Share public link" (enabled). Phone menu: "Share public link" at the end.
- Open on phone: card per `m4b-desktop-qr` but the radios pick an address from `/api/net` (LAN / Tailscale), QR of that URL + token, "Link has a token. Keep private."
- Share public link: per `07-share`: "Anyone with the link can view. Nobody can edit.", URL + Copy, QR, badge "Link is live", "Expires in N min" (live countdown), "After that the link stops working.", "Stop sharing". Before start: a Start button. Errors with the hint: not installed ("Install Tailscale and log in"), not logged in ("Run `tailscale up`"), not allowed ("Funnel is off for your tailnet" + link), failed (message). After a stop by handover/timeout: "Public link stopped" + Start again.
- QR: `uqr` (render SVG in the browser).
- Viewer mode (`view=1`): canvas, screen switch, zoom/pan, read-only threads; no edit, picker, comment create, menu edit items, undo.

Unit tests `tests/share.test.ts` with a fake tailscale script (`tests/fixtures/fake-tailscale.mjs`, behaviour by env: ok, not-installed, logged-out, not-allowed, hang): states, timeout/reset, stop kills child + listener, main token refused on public listener, other doc refused, viewer updates dropped.

## 4. README (coder R)

`README.md`: what it is (one paragraph), requirements (Node 22+, optional Tailscale for public links), add to Claude Code (`claude mcp add cw -- npx -y collaborative-wireframe mcp`), Claude Desktop / Cursor / other MCP apps (JSON `mcpServers` snippet), first use (`open_canvas`), phone (Open on phone QR), public link (Funnel prerequisites: Tailscale logged in, Funnel enabled in the tailnet policy, HTTPS certs), several chat apps at once (handover), `--port`, env (`CW_HOME`, `CW_PORT`, `CW_NO_OPEN`), data location, security notes (token, Funnel view-only), from-source dev setup. Short, scannable.

## 5. E2E (coder E, after S)

`tests/e2e/m6.spec.ts`, desktop + phone projects:
- Pinch zoom in/out and two-finger pan via CDP touch events (phone; desktop with a touch-enabled context); a pinch never moves an element.
- 44 px audit on phone across the main sheets/menus.
- Share with fake tailscale: start → URL + QR + countdown; viewer page opens via the public listener (`view=1`), sees the canvas, cannot edit (an edit attempt does not reach the host); Stop; error hints (not-installed, not-allowed).
- Open on phone card shows a QR + URL with token.
- Handover: two `cw mcp` processes on one `CW_HOME`; the follower's tools work through the host; host exits → follower becomes host on the same port, the open tab reconnects, `read_canvas` still sees the data, the share shows "Public link stopped".

## Order

1. architect → coder H ‖ coder T ‖ coder R.
2. architect → coder S.
3. architect → coder E (e2e, fix bugs found).
4. architect + reviewer: security review (share token, what the Funnel exposes, handover races, lock takeover), full suites, commit, PR.

## Open questions (OQ-88+), with the default we build on

| OQ | Kind | Question | Default (built) |
| --- | --- | --- | --- |
| OQ-88 | user | Public link access level. | View only, as wireframe 07 ("Nobody can edit"): its own token, one doc, read-only sync. |
| OQ-89 | user | Where does the phone QR (LAN / Tailscale) live? | Desktop menu "Open on phone": address radios (LAN, Tailscale) + QR; full edit access. |
| OQ-90 | user | "Share public link" on the phone menu? | Yes, last item. |
| OQ-91 | user | What resets the 60 min timer (D59)? | Any edit on the shared doc, or any viewer request on the public link. |
| OQ-92 | user | What do viewers see? | Canvas, screen switch, zoom/pan, comment threads read-only; they don't show in presence. |
| OQ-93 | user | Expiry text (wireframe 07 says 23 h). | "Expires in N min" live countdown from 60 min (D59). |
| OQ-94 | tech | What the Funnel exposes. | A separate `127.0.0.1` public listener (share token only, view only), never the main port. |
| OQ-95 | tech | How Funnel runs. | Foreground child `tailscale funnel --https=443 http://127.0.0.1:<port>`, killed on Stop/timeout/handover/exit; `CW_TAILSCALE` for tests. |
| OQ-96 | tech | Port 443 already used by the user's own serve/funnel config. | Report the Tailscale error; never override or turn off their config. |
| OQ-97 | tech | How a second `cw mcp` joins (spec §2.1 says "as a Yjs client"). | Proxies MCP tool calls to the host over loopback `/rpc` with a separate `rpcSecret`; the host runs the tools. |
| OQ-98 | tech | Discovery file. | `host.json` (`0600`: pid, port, token, rpcSecret); `host.lock` stays the mutex. |
| OQ-99 | tech | When the host starts HTTP. | At start of the host process, not at the first `open_canvas` (followers and handover need it). |
| OQ-100 | tech | Successor choice and crash recovery. | Oldest follower on graceful exit; on a crash, followers race `takeLock` (atomic), losers follow. |
| OQ-101 | tech | Open tabs across a handover. | New host reuses port (2 s retry) and token, so tabs reconnect; if the port is taken, next free port and tabs must be reopened. |
| OQ-102 | tech | Follower call in flight during handover. | Retried once only if never delivered; else the tool error "the cw host changed; retry". |
| OQ-103 | tech | QR encoder. | `uqr` (MIT, no deps), SVG rendered in the browser. |
| OQ-104 | tech | Token leaks via Referer / caches. | `Referrer-Policy: no-referrer`, `Cache-Control: no-store` on HTML; token stays in the URL. |
| OQ-105 | tech | npm publishing. | Not in M6: README documents `npx collaborative-wireframe mcp`; package stays `private` until the publish bundles IW (D81). |
| OQ-106 | tech | Pinch details. | Anchored at the finger midpoint, clamped to the zoom-button limits; a second finger cancels a one-finger move/comment drag without writing. |
