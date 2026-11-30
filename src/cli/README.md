# Lagrange Admin CLI

`lagrange-admin` is the terminal administration client. It reads the connected
node's system-table cache through `/api/admin/stream` and displays CDC updates.
These observations are diagnostic projections, not an independent authority for
cluster readiness, committed membership, or operation completion.

## Installation

Use Node.js 22.12.0 or later and an ANSI-capable terminal. From this checkout:

```sh
npm ci
node src/cli/bin/lagrange-admin.js --help
node src/cli/bin/lagrange-admin.js localhost:8081
```

Installing the `lagrange-server` package exposes the same `lagrange-admin` bin.
The terminal client needs access to the node's admin WebSocket listener; its
default port is 8081. The daemon's `ADMIN_WS_PORT` setting can change that port.

## Quick Start

```sh
lagrange-admin localhost:8081
lagrange-admin --read-only localhost:8081
LAGRANGE_NODE_ADDRESS=localhost:8081 lagrange-admin
```

With no address or `LAGRANGE_NODE_ADDRESS`, the client connects to
`localhost:8081`. It does not prompt for an address. Supported startup options
are `--help`/`-h`, `--version`/`-v`, and `--read-only`.

## Views

| Key | View | Description |
| --- | --- | --- |
| `1` | Nodes | Observed nodes and resource information |
| `2` | Replicas | Replica membership, role, and readiness |
| `3` | Tables | Table metadata and partition counts |
| `4` | Partitions | Partition ranges and replicas |
| `5` | Message Groups | Message-group observations |
| `6` | SQL | Administrative SQL query input and results |
| `7` | Logs | System logs and the internal log subscription |
| `8` | Config | Cluster configuration values |
| `9` | Contexts | Function execution contexts |
| `0` | Services | Logical services and their observed replicas |

Replica-operation history is an Operations drill-down, not a numbered view.
Use arrows to move, `Enter` to follow a supported drill-down, `/` to filter,
`:` for commands, `d` for details, `r` to request a fresh cache dump, `?` for
help, and `q` to quit. In the SQL input, use **Ctrl+X** or the Execute button.

## Current Boundaries

The live terminal entrypoint does not load `~/.lagrange-admin/config.json` or
apply `ConfigManager` overrides. `--refresh`, `--view`, `--monochrome`, custom
keybindings, and `LAGRANGE_REFRESH_INTERVAL` are therefore not supported CLI
configuration. A flag's following value can instead be mistaken for the node
address. Start with the supported options above.

`--read-only` rejects SQL whose first word is not `SELECT` and disables the
client's configuration and node-management mutations. It is a client-side guard,
not a replacement for server authorization.

The terminal's SQL pane sends ordinary admin query messages. The separate
live-query manager is used by the Logs view; its existence does not establish
a general application-table CDC or `LIVE SELECT` workflow in this pane. See
[Live Query Data Plane](../../architecture/live-query-data-plane.md) for the
broader contract and proof boundary.

`p` pauses application of incoming system-cache CDC events in this client.
Those events are not buffered by this pause path; request a fresh cache dump
with `r` after resuming.

## Documentation

- [User Guide](USER_GUIDE.md)
- [Command Reference](COMMAND_REFERENCE.md)
- [Current Capabilities And Limitations](../../docs/current-capabilities-and-limitations.md)

## License

AGPL v3.
