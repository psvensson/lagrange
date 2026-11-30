# Lagrange Admin CLI User Guide

`lagrange-admin` inspects a node's system-table cache, runs administrative SQL,
and exposes selected cluster-owner operations. Its views show observations;
use the relevant readiness and operation owners for authoritative decisions.

## Connection Management

```sh
lagrange-admin localhost:8081
lagrange-admin --read-only localhost:8081
LAGRANGE_NODE_ADDRESS=localhost:8081 lagrange-admin
```

The admin WebSocket port defaults to REST port + 1 (8081 with the default REST port).
Use the actual admin listener address when `ADMIN_WS_PORT` is overridden on the
node. With no address or `LAGRANGE_NODE_ADDRESS`, the terminal connects to
`localhost:8081`; there is no address prompt.

Use `:connect <address>` to switch nodes. After an established connection drops
unexpectedly, the terminal schedules one automatic reconnect after one second.
If that connection attempt fails, the current error/close path leaves the
terminal disconnected without scheduling another attempt. Use
`:connect <address>` to retry manually, or restart the terminal. Cached
observations can be stale while disconnected. An initial connection failure is
reported and exits the terminal after a short display delay.

## View Navigation

| Key | View | Description |
| --- | --- | --- |
| `1` | Nodes | Observed node lifecycle and resources |
| `2` | Replicas | Replica identity, membership, role, and readiness |
| `3` | Tables | Table metadata and partition counts |
| `4` | Partitions | Partition ranges and replicas |
| `5` | Message Groups | Message-group observations |
| `6` | SQL | SQL input and returned rows |
| `7` | Logs | Internal system logs |
| `8` | Config | Cluster configuration |
| `9` | Contexts | Function execution contexts |
| `0` | Services | Logical services and observed replicas |

Use arrows, Page Up/Down, and Home/End to move. Enter follows the selected view's
supported drill-down; Escape or Backspace returns through navigation history.
Replica-operation history is available through Operations drill-downs and the
`:history <replica_id>` command, not a numbered top-level view.

## Filtering and Sorting

Press `/`, enter a filter, and press Enter. Escape cancels filter input. The
current view owns filter interpretation; most tables match text in displayed
rows, and Logs and Config have view-specific filtering.

The terminal currently has no connected sorting action. The `s` key and
`:sort` parser entry exist, but the terminal action handlers do not execute
them. Do not use them as a way to order observations.

## Detail Panels

Press `d` to toggle the detail panel for the selected entity. Use the view's
normal navigation to choose another row and update its details. There is no
connected `j` shortcut for jumping to related entities.

## Command Palette

Press `:` to type a command. Tab completes a unique command-name match; Up
recalls the most recent command. The terminal does not currently provide
parameter completion or general command-history traversal.

```text
:goto tables
:filter orders
:goto logs
:since -5m
:refresh
:help
```

The [Command Reference](COMMAND_REFERENCE.md) lists every connected command,
including node drain/removal and replica history. `:help` opens the general
overlay even when a command name is supplied.

## SQL Query View

Press `6` or use `:sql`, enter SQL, then press **Ctrl+X** in the input or use
the Execute button. Escape clears the input. Returned rows appear in a table
with selected-row details; an empty result is shown as "No rows returned".
The terminal waits up to 30 seconds for the response.

```sql
SELECT table_id, table_name FROM tables;
```

The live terminal input does not wire the repository's separate SQL-history,
syntax-highlighting, autocomplete, or dangerous-query confirmation components.
Do not expect a confirmation before a write. For a client-side observation
session, start with `--read-only`; it checks that SQL begins with `SELECT` and
also disables configuration and node-management mutations. Server-side access
control remains the authority.

Use the public PostgreSQL ingress and its credentials for application access
and service-lifecycle SQL. The admin stream is a diagnostic/compatibility
surface; it is not a fallback lifecycle authorization path.

## Configuration

In the Config view, `e` opens an editable entry and `R` requests its default
value. The server's configuration owner validates and applies these requests.
Read-only mode disables both operations.

This is distinct from local terminal settings. Although the repository has a
`ConfigManager`, the live entrypoint does not load or apply it. The following
are not working terminal settings: `~/.lagrange-admin/config.json`,
`LAGRANGE_REFRESH_INTERVAL`, `--refresh`, `--view`, `--monochrome`, and custom
keybindings. To change views, use the numbered keys or `:goto` after connecting.

## Live Query Subscriptions

The Logs view uses the internal admin live-query subscription path. `:since`
sets its start window while Logs is selected. The SQL pane sends ordinary query
messages and does not start a subscription through the terminal live-query
manager. General application-table CDC/live observation has its own contract
and qualification boundary in
[Live Query Data Plane](../../architecture/live-query-data-plane.md).

`p` pauses application of incoming system-cache CDC events locally. The pause
path drops those updates from the client view; it does not buffer them for
replay. Resume with `p` and use `r` for a fresh cache dump.

## Troubleshooting

For connection errors, check the node's actual admin WebSocket port, network
access, and the node's status. The daemon's PostgreSQL and node-router ports
are different listeners.

For stale observations, check connection and pause state, clear filters as
needed, and request a cache dump with `r` or `:refresh`. A cache refresh is an
observation request, not repair or proof of cluster convergence.

Use an ANSI-capable terminal, sufficient window size, and a font supporting
box-drawing characters. The terminal has no working monochrome flag.

For client traces, start with `LAGRANGE_CLI_DEBUG=1`; debug messages are appended
to `/tmp/lagrange-cli-debug.log`. Press `?` for the help overlay, or run
`lagrange-admin --help` for supported startup options.
