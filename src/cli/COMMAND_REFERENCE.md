# Lagrange Admin CLI Command Reference

The command is `lagrange-admin`. This reference describes the terminal
entrypoint in `src/cli/index.js` and its connected action handlers. Reusable
CLI components can expose additional methods without those methods being wired
into the terminal application.

## Command-Line Arguments

```sh
lagrange-admin [--read-only] [node-address]
lagrange-admin --help
lagrange-admin --version
```

| Option | Meaning |
| --- | --- |
| `--help`, `-h` | Print usage and exit |
| `--version`, `-v` | Print the package-aligned CLI version and exit |
| `--read-only` | Restrict the client's SQL pane to statements beginning with `SELECT`; disable client configuration and node-management mutations |
| `node-address` | First non-flag argument, normally `host:port` |

Address precedence is the positional address, then `LAGRANGE_NODE_ADDRESS`,
then `localhost:8081`. The connection owner appends `/api/admin/stream` when
needed and converts HTTP/HTTPS schemes to WS/WSS.

```sh
lagrange-admin localhost:8081
lagrange-admin --read-only localhost:8081
LAGRANGE_NODE_ADDRESS=node1.example.com:8081 lagrange-admin
```

`--refresh`, `--view`, and `--monochrome` have no startup implementation. Do not
pass them: the current address scan may interpret their value as the address.

## Keyboard Shortcuts

### View Switching

| Key | View | View name |
| --- | --- | --- |
| `1` | Nodes | `nodes` |
| `2` | Replicas | `replicas` |
| `3` | Tables | `tables` |
| `4` | Partitions | `partitions` |
| `5` | Message Groups | `message_groups` |
| `6` | SQL | `sql` |
| `7` | Logs | `logs` |
| `8` | Config | `config` |
| `9` | Contexts | `contexts` |
| `0` | Services | `services` |

The initial cache load selects Nodes. Use a numbered shortcut or `:goto` to
change view after connection.

### Navigation and Actions

| Key | Action |
| --- | --- |
| Up / Down | Move selection |
| Page Up / Page Down | Move by a page |
| Home / End | Select first / last row |
| Enter | Follow the selected view's supported drill-down |
| Escape / Backspace | Return through navigation history in normal mode |
| `/` | Enter filter mode |
| `:` | Enter command mode |
| `d` | Toggle the entity detail panel |
| `r` | Request a full cache dump |
| `p` | Pause / resume application of system-cache CDC events |
| `e` | Edit the selected Config entry, when editable |
| `R` | Revert the selected Config entry to its default |
| `?` | Show help overlay |
| `q`, Ctrl+C | Quit |

The keyboard handler emits a sort action for `s`, but the terminal action
dispatcher does not handle it. There is also no implemented `j` detail shortcut.

In filter mode, Enter applies the text, Escape cancels, and Backspace deletes a
character. In command mode, Enter executes, Tab completes a unique command-name
match, and Up recalls the most recent command. General history traversal and
parameter completion are not wired into this terminal input path.

### SQL Query View

| Control | Action |
| --- | --- |
| Ctrl+X in SQL input | Execute the current query |
| Execute button | Execute the current query |
| Escape in SQL input | Clear the input |
| Result navigation keys | Select rows and display their values |

The terminal SQL action has a 30-second response wait. It displays returned rows
or the server error. SQL history, syntax highlighting, table-name completion,
and dangerous-query confirmation exist in separate reusable components but
are not connected to this terminal input/action path. Do not rely on a prompt
before issuing a mutation.

## Command Palette Commands

Open the command input with `:`. The parser recognizes these commands and the
terminal dispatcher implements their actions:

| Command | Aliases | Action |
| --- | --- | --- |
| `connect <address>` | `c` | Connect to another node |
| `refresh` | `r` | Request a full cache dump |
| `filter <pattern>` | `f`, `/` | Set the current view's filter |
| `goto <view>` | `g` | Switch to a view named in the table above |
| `sql` | | Open the SQL view |
| `since <value>` | | In Logs, set the live window start (`now`, ISO time, epoch, or a relative value such as `-5m`) |
| `history <replica_id>` | `hist` | Show a replica's state-transition history |
| `drain <node_id>` | | Ask the connected node's lifecycle owner to drain that node; a node can drain only itself |
| `remove-node <node_id> <boot_incarnation> <status>` | `rm-node` | Remove exactly the observed stopped/failed node incarnation through the node-management owner |
| `help [command]` | `h`, `?` | Show the general help overlay; the optional argument does not select command-specific help |
| `quit` | `q`, `exit` | Exit |

`sort <column> [direction]` / `s` is registered in the parser but has no terminal
execution branch. It is not an available sorting operation.

```text
:goto tables
:filter orders
:goto logs
:since -5m
:refresh
```

Node-management and configuration operations are mutations. Their server owner
validates the request; `--read-only` prevents the terminal from submitting them.

## Configuration Options

The terminal constructs a `ConfigManager` but does not call its load or CLI
application methods. Consequently, its `~/.lagrange-admin/config.json` schema
is not a working terminal configuration interface. In particular, a file value
for `read_only_mode` does not activate the terminal guard: use `--read-only`.

The Config view edits **cluster configuration** through the admin owner. It is
separate from the unused local-client configuration file.

## Environment Variables

| Variable | Current terminal behavior |
| --- | --- |
| `LAGRANGE_NODE_ADDRESS` | Default address when no positional address is supplied |
| `LAGRANGE_CLI_DEBUG=1` | Append client debug messages to `/tmp/lagrange-cli-debug.log` |

`LAGRANGE_REFRESH_INTERVAL` belongs to the currently unwired configuration
loader and does not change the live terminal's update behavior.

## Live Query Commands

The admin server has a separate live-query subscription message protocol, and
the terminal uses its live-query manager for the internal Logs view. The SQL
pane sends the ordinary query message and does not call that subscription
manager. General application-table streaming must not be inferred from the
presence of a reusable live-query component or from the cache's internal CDC
updates. See [Live Query Data Plane](../../architecture/live-query-data-plane.md)
and [Current Capabilities And Limitations](../../docs/current-capabilities-and-limitations.md).

The system-cache pause (`p`) simply ignores incoming cache changes while paused.
It does not request server buffering or replay them on resume. Use `r` to refresh
observations after a pause.
