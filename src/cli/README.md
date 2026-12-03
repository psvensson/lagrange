# Lagrange Admin CLI

A terminal-based administration tool for Lagrange, inspired by K9s for
Kubernetes. It provides real-time visibility into cluster state through the
CDC-synchronized local cache.

The command is `lagrange-admin`.

## System Requirements

- **Node.js**: v22.12.0 or higher
- **Terminal**: Any terminal emulator with ANSI color support
- **Operating System**: Linux, macOS, or Windows (with WSL recommended)
- **Network**: WebSocket connectivity to database nodes

## Installation

### From the main checkout

Use the same checkout as the node you are administering. If you already set
it up in the [first-hour guide](../../docs/tutorials/first-hour.md), run the
quick-start commands below from the root of that checkout. To start fresh:

```bash
git clone --branch main https://github.com/psvensson/lagrange.git lagrange
cd lagrange
npm ci
git rev-parse HEAD
```

### For a published release

Use the matching [release notes and tagged source](https://github.com/psvensson/lagrange/releases).
The released package installs the `lagrange-admin` executable.

## Quick Start

### Connect to a Node

From the checkout, connect to the node's admin WebSocket or start the address
prompt. The third command opens the CLI in read-only mode.

```bash
npm run cli -- localhost:8081
npm run cli
npm run cli -- --read-only localhost:8081
```

### Basic Navigation

Once connected, use these keys to navigate:

| Key | Action |
|-----|--------|
| `0-9` | Switch between views (Nodes, Replicas, Tables, Services, etc.) |
| `↑/↓` | Navigate rows |
| `Enter` | Drill down into selected item |
| `Escape` | Go back / Cancel |
| `/` | Enter filter mode |
| `:` | Enter command mode |
| `?` | Show help |
| `q` | Quit |

### Views

| Key | View | Description |
|-----|------|-------------|
| `1` | Nodes | Cluster nodes with resource usage |
| `2` | Replicas | Replica membership and role details |
| `3` | Tables | Database tables with metadata |
| `4` | Partitions | Table partitions and replicas |
| `5` | Message Groups | Communication infrastructure |
| `6` | SQL | Interactive SQL query interface |
| `7` | Logs | System logs with filtering |
| `8` | Config | System configuration |
| `9` | Contexts | Function execution contexts |
| `0` | Services | Running services across nodes |

Replica-operation workflow history is available as an Operations drill-down
from replica and partition details; it is not a numbered top-level view.

## Configuration

Configuration is loaded from `~/.lagrange-admin/config.json`:

```json
{
  "refresh_interval": 2000,
  "default_view": "nodes",
  "color_scheme": "default",
  "read_only_mode": false
}
```

### Environment Variables

| Variable | Description |
|----------|-------------|
| `LAGRANGE_NODE_ADDRESS` | Default node address to connect to |
| `LAGRANGE_REFRESH_INTERVAL` | Refresh interval in milliseconds |

### Command-Line Arguments

```bash
npm run cli -- [options] [node-address]

Options:
  -h, --help       Show help message
  -v, --version    Show version information
  --read-only      Enable read-only mode (SELECT queries only)
  --monochrome     Use monochrome color scheme
  --refresh <ms>   Set refresh interval
  --view <name>    Start with specific view
```

## Basic Usage Examples

### Filtering Data

Press `/` to enter filter mode, then type your filter pattern:

```
/node-1        # Filter to items containing "node-1"
/failed        # Show only failed items
```

### Using Commands

Press `:` to enter command mode:

```
:connect localhost:8081    # Connect to different node
:goto tables               # Switch to tables view
:filter error              # Apply filter
:sort status desc          # Sort by status descending
:refresh                   # Force cache refresh
:help                      # Show help
:quit                      # Exit application
```

### SQL Queries

In the SQL view (`6`), enter queries and press `Ctrl+Enter` to execute:

```sql
SELECT * FROM users WHERE status = 'active';
INSERT INTO logs (message) VALUES ('test');
```

### Live Queries

> **Note (`0.2.x` status):** External user-table live query / CDC event
> streaming (`LIVE SELECT` on user tables) is disabled and unsupported in
> `0.2.x` (`CDC_EVENT_STREAM_DISABLED`, scheduled for `0.3`). System-table cache
> synchronization and internal logs streaming remain active.

Use `LIVE SELECT` to stream real-time changes:

```sql
LIVE SELECT * FROM orders WHERE status = 'pending';
```

Live query controls:
- `p` - Pause/Resume streaming
- `Escape` - Cancel subscription

## Troubleshooting

### Connection Issues

1. Verify the node address is correct and accessible
2. Check that the node's admin API is running
3. Ensure WebSocket connections are not blocked by firewall

### Display Issues

- If colors don't display correctly, try `--monochrome` mode
- Ensure your terminal supports ANSI escape codes
- Resize terminal if layout appears broken

### Performance

- Use filters to reduce displayed data
- Pause CDC updates (`p`) when inspecting data
- Increase refresh interval for slower connections

## Documentation

- [User Guide](./USER_GUIDE.md) - Comprehensive feature documentation
- [Command Reference](./COMMAND_REFERENCE.md) - All commands and shortcuts

## License

AGPL v3
