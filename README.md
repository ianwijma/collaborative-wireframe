# collaborative-wireframe (`cw`)

A shared wireframe canvas for you and your AI chat. The chat draws and edits wireframes through MCP tools. You see them in the browser, move things, and leave area comments. The chat reads your comments and answers. Works on desktop and phone.

> npm publishing is pending: the package is private for now, so `npx collaborative-wireframe` works only after the first publish.

## Requirements

| Need | Why |
| --- | --- |
| Node 22+ | Runs `cw` |
| An MCP chat app | Claude Code, Claude Desktop, Cursor, or any MCP stdio client |
| Tailscale (optional) | Only for public links: installed, logged in, Funnel allowed in your tailnet policy, HTTPS certs enabled |

## Install

### Claude Code

```sh
claude mcp add cw -- npx -y collaborative-wireframe mcp
```

### Claude Desktop, Cursor, other MCP apps

Add this to the app's MCP config:

```json
{ "mcpServers": { "cw": { "command": "npx", "args": ["-y", "collaborative-wireframe", "mcp"] } } }
```

| App | Config file |
| --- | --- |
| Claude Desktop | `claude_desktop_config.json` (Settings, Developer, Edit Config) |
| Cursor | `~/.cursor/mcp.json` |
| Any MCP stdio client | Wherever it keeps its server list: command `npx`, args as above |

Restart the app after editing.

## First use

Ask the chat: "Open a canvas for the login screen." It calls `open_canvas`, starts the server (default port 7357, next free port if taken), opens your browser, and returns the link.

## MCP tools

| Tool | Purpose |
| --- | --- |
| `open_canvas` | Start or join the host, open the browser, return the URL |
| `list_docs`, `get_context` | Documents; who is online, selection, open comments |
| `list_element_types` | The supported element subset |
| `read_canvas` | Read a screen as `.wf`, SVG or PNG |
| `edit_elements` | Small changes (add, update, delete, reorder) |
| `write_wf` | Big changes: a full `.wf` for one screen |
| `suggest`, `list_suggestions` | Propose changes you can apply or dismiss |
| `manage_screens`, `manage_variants`, `manage_parts` | Structure |
| `wait_for_comments`, `list_comments`, `reply_comment`, `set_comment_status` | Your comments |
| `timeline`, `checkpoint`, `restore`, `undo` | History (undo is the chat's own changes only) |
| `export` | Write `.wf`, SVG or PNG files to disk |

Your edits win: the chat cannot overwrite an element you changed after it last read the canvas.

## On your phone

Menu, **Open on phone**. Pick an address (LAN or Tailscale) and scan the QR code. Phone and computer must be on the same network or the same tailnet. A phone gets full edit access, with touch gestures (pinch to zoom, two fingers to pan).

## Public link (view only)

Menu, **Share public link**, then Start. `cw` runs a temporary Tailscale Funnel and shows the URL, a QR code and a countdown.

- Anyone with the link can view. Nobody can edit.
- Stops after 60 min idle, when you press **Stop sharing**, or when the host changes.
- Needs Tailscale installed and logged in (`tailscale up`), Funnel enabled in the tailnet policy, and HTTPS certs enabled. The app shows a hint for each missing piece.

## Several chat apps at once

The first `cw mcp` becomes the **host** (it owns the storage and the server). Later ones join it, so all chats edit the same canvas, each with its own author name. If the host chat quits, another running `cw mcp` takes over on the same port and token, and open tabs reconnect. A public link stops on handover; start it again. With no other chat left, the server stops. Nothing is lost: data is saved.

## Options

```sh
cw mcp --port 8000
```

| Option | Meaning |
| --- | --- |
| `--port <n>` | Port (default 7357; next free port if taken) |
| `CW_PORT` | Same as `--port`; the flag wins |
| `CW_HOME` | Data directory (default `~/.cw`) |
| `CW_NO_OPEN=1` | Do not open the browser |
| `CW_TAILSCALE` | Path to the `tailscale` binary (testing, advanced) |
| `CW_SHARE_TIMEOUT_MS` | Public link idle timeout in ms (testing, advanced; default 60 min) |

## Where data lives

In `~/.cw` (or `CW_HOME`): the SQLite database `cw.db` (documents, history, comments), generated `.wf` mirror files per screen and variant (readable, git-friendly), and small `host.lock` / `host.json` files for the running host.

## Security

- The server listens on all interfaces. **Every link and QR code contains a token. Treat it like a password.** Requests without it are refused.
- The public link uses its own separate token, shows one document, and is view only. It never exposes the main port or your main token.
- The public link stops after 60 min idle, on Stop, or when the host changes.
- Do not paste links into public places. Stop sharing when done.

## Develop from source

```sh
pnpm install
pnpm run build
pnpm test
pnpm run test:e2e
```

Instant Wireframe (IW) is a private dev dependency, linked via a `file:` path in `package.json`. Point that path at your local IW checkout before `pnpm install`.
