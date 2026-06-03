# obsidian-mcp

Headless Obsidian vault index over MCP. Works without Obsidian open — vault is just a folder of `.md` files.

Provides BM25 full-text search, link graph (backlinks, related, orphans, broken links), wikilink resolution, transactional CRUD with link-rewrite, and an `obsidian://{vault}/{path}` resource — all token-efficient (snippets, not file dumps).

Supports multiple vaults in one server, routed by vault id. LLM-agnostic: works with any MCP host (Claude Code, Cursor, Cline, Zed) or via HTTP for non-MCP runtimes.

> v1: lexical index (FTS5/BM25). v2 planned: semantic embeddings via sqlite-vec, hybrid RRF, broker daemon.

## Requirements

- Node ≥ 20
- `better-sqlite3` ships prebuilds — no C++ compiler needed on common platforms (macOS/Linux x64/arm64, Windows x64).

## Quick start

Create a config file at `~/.config/obsidian-mcp/vaults.config.json` (or set `OBSIDIAN_MCP_CONFIG` to a custom path):

```json
{
  "vaults": [
    {
      "id": "personal",
      "name": "Personal",
      "path": "/absolute/path/to/your/vault"
    }
  ]
}
```

See `vaults.config.example.json` for the full schema with all optional fields.

Run via npx once published (stdio, no install):

```bash
npx obsidian-mcp
```

> **Before publishing:** update the `name` field in `package.json` to your own scope/package name (e.g. `@your-org/obsidian-mcp`) and update the `repository`, `homepage`, and `bugs` URLs accordingly.

### Local build (from source, unpublished)

```bash
git clone <repo> && cd obsidian-mcp
npm install
npm run build          # compiles to dist/
node dist/bin/stdio.js # runs the stdio server (reads the config above)
```

The compiled entrypoint is `dist/bin/stdio.js`. Use this path in the host config below when running from source.

A full step-by-step guide with tool examples and troubleshooting is in [`docs/USAGE.md`](docs/USAGE.md).

## Host configuration

Add to your MCP host config. Two command forms:

- **Published:** `"command": "npx", "args": ["-y", "<package-name>"]`
- **Local build:** `"command": "node", "args": ["/abs/path/to/obsidian-mcp/dist/bin/stdio.js"]`

The examples below use the local-build form (swap for npx once published).

### Claude Code

Either run `claude mcp add` or edit `~/.claude.json` directly (key `mcpServers.obsidian`):

```json
{
  "mcpServers": {
    "obsidian": {
      "type": "stdio",
      "command": "node",
      "args": ["/abs/path/to/obsidian-mcp/dist/bin/stdio.js"],
      "env": {
        "OBSIDIAN_MCP_CONFIG": "/path/to/vaults.config.json"
      }
    }
  }
}
```

Restart Claude Code after editing — MCP servers load on startup.

### Cursor (`~/.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "obsidian": {
      "command": "node",
      "args": ["/abs/path/to/obsidian-mcp/dist/bin/stdio.js"],
      "env": {
        "OBSIDIAN_MCP_CONFIG": "/path/to/vaults.config.json"
      }
    }
  }
}
```

### Cline (VS Code extension MCP settings)

```json
{
  "mcpServers": {
    "obsidian": {
      "command": "node",
      "args": ["/abs/path/to/obsidian-mcp/dist/bin/stdio.js"],
      "env": {
        "OBSIDIAN_MCP_CONFIG": "/path/to/vaults.config.json"
      }
    }
  }
}
```

### Zed (`~/.config/zed/settings.json`)

```json
{
  "context_servers": {
    "obsidian": {
      "command": {
        "path": "node",
        "args": ["/abs/path/to/obsidian-mcp/dist/bin/stdio.js"],
        "env": {
          "OBSIDIAN_MCP_CONFIG": "/path/to/vaults.config.json"
        }
      }
    }
  }
}
```

## HTTP mode

HTTP transport is opt-in and intended for non-MCP runtimes (scripts, OpenAI API, LangChain) or local network use. It binds to `127.0.0.1` only and requires a Bearer token.

Enable in your config:

```json
{
  "vaults": [{ "id": "personal", "name": "Personal", "path": "/path/to/vault" }],
  "http": {
    "enabled": true,
    "port": 3000,
    "token": "env:OBSIDIAN_MCP_TOKEN"
  }
}
```

The `env:` prefix means the token is read from the named environment variable at startup (never hardcode tokens in config files).

Start the HTTP server:

```bash
OBSIDIAN_MCP_TOKEN=mysecret node dist/bin/http.js
```

Call it:

```bash
curl -X POST http://127.0.0.1:3000/mcp \
  -H "Authorization: Bearer mysecret" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

## Tools

| Tool | Description |
|------|-------------|
| `list_vaults` | List all configured vault ids, names, and paths |
| `index_status` | Note count and last full sync timestamp for a vault |
| `search` | BM25 full-text search — returns ranked `{path, title, score, snippet}`, not file contents |
| `search_by_tag` | Find notes by tag |
| `query` | AND-filter across frontmatter fields, tag, and/or full-text |
| `get_backlinks` | Notes that link to the given path |
| `get_outgoing_links` | Resolved outgoing link targets from a note |
| `get_related` | BFS over the link graph up to N hops |
| `get_orphans` | Notes with no incoming or outgoing links |
| `get_broken_links` | Links pointing to non-existent notes |
| `read_note` | Full note: content, frontmatter, body, resolved links |
| `create_note` | Create a new note (fails if path exists) |
| `update_note` | Update body and/or frontmatter (lossless — preserves YAML comments and key order) |
| `move_note` | Rename/move a note and rewrite all `[[wikilinks]]` pointing to it — transactional |
| `delete_note` | Delete a note and update the broken-links index |

## Resource

Notes are also exposed as MCP resources:

```
obsidian://{vault}/{path}
```

Encode `/` in path segments as `%2F` for nested paths, e.g.:
`obsidian://personal/Folder%2FNote.md`

## Configuration reference

```json
{
  "vaults": [
    {
      "id": "string (required, unique)",
      "name": "string (required)",
      "path": "/absolute/path (required)"
    }
  ],
  "watch": {
    "usePolling": false
  },
  "http": {
    "enabled": false,
    "port": 3000,
    "token": "literal-value or env:VAR_NAME"
  }
}
```

Config file location (in priority order):
1. `--configPath` option (programmatic)
2. `OBSIDIAN_MCP_CONFIG` environment variable
3. `~/.config/obsidian-mcp/vaults.config.json` (default)

## Security

- **Path traversal**: all paths are resolved and asserted to be within the vault root. `../../etc/passwd`-style inputs are rejected.
- **HTTP**: binds to `127.0.0.1` only — never `0.0.0.0`. Requires a Bearer token on every request. Token is compared in constant time.
- **Index files**: stored at `<vault>/.obsidian-mcp/index.db`. Add `.obsidian-mcp/` to your vault's `.gitignore` to avoid committing the index.

## Roadmap

**v2**: hybrid lexical + semantic search (sqlite-vec embeddings, RRF ranking), broker daemon for shared multi-process access, Obsidian plugin bridge.

## License

MIT
