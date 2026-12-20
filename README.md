# Companion3 (C3)

Unofficial standalone companion daemon and stdio MCP server for T3 Code, not affiliated with or endorsed by T3 Tools, Inc. Requires Node.js >= 24 (uses built-in `node:sqlite`, `WebSocket`, and `fetch`, with zero npm dependencies).

## Quick start

```sh
node src/cli.ts init
node src/cli.ts daemon
```

## Modules

- **Multi-server pool**: Monitors one or more T3 Code servers simultaneously via `servers[]` (auto-discovers local `~/.t3/userdata/server-runtime.json`).
- **Bearer auth & Tailscale HTTPS**: `init` generates a 32-byte `apiToken` guarding `/api/*`. Non-loopback binds refuse to start without `apiToken`. Serve over Tailscale with `tailscale serve --bg --https=10443 http://127.0.0.1:47831`.
- **ntfy**: Subscribes to `orchestration.subscribeShell` via official Effect RPC JSON frames (`wsTicket` auth + `Ack` on `Chunk`), holds completions for 5 s, suppresses archived/snoozed/quiet/stopped runs, tags multi-server alerts with server label, and publishes `t3code://threads/...` deep links.
- **Memory**: SQLite + FTS5 store with revisions, Undo, `path:line` citation staleness checks, bounded brief builder (`6000` bytes), and optional settled-run auto-capture with verbatim user-quote verification.
- **Dream**: Scheduled (`3` runs, `30` min quiet, `24` h cooldown) or manual consolidation producing `add` / `update` / `archive` / `edit_file` proposals with Accept / Dismiss / Undo.
- **Routing pools**: Ranks connected providers using live `ServerProvider.usageLimits.windows[].usedPercent`, enforces pay-per-token gates, escalates after 2 failures, and preserves caller `runtimeMode` / `interactionMode`.
- **MCP (stdio)**: Reads `T3CODE_THREAD_ID` and exposes `c3_memory_*`, `c3_dream_start`, `c3_route_pick`, `c3_delegate_routed`, and `c3_ntfy_send`.
- **Optional Claude hook**: `bin/claude-memory-hook.mjs` queries `/api/memories/brief` on `UserPromptSubmit` with a 500 ms timeout and fails open silently.

## Tests

```sh
node --test test/*.test.ts
```
