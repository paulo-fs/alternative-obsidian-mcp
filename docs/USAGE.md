# Usage Guide

How to install, configure, and use **obsidian-mcp** — a headless MCP server that turns Obsidian vaults into a queryable knowledge base. **Obsidian does not need to be open**; a vault is just a folder of `.md` files on disk.

---

## 1. Prerequisites

- **Node ≥ 20**
- One or more Obsidian vaults (any folder containing `.md` files). They can be open or closed in Obsidian — it doesn't matter.

`better-sqlite3` ships prebuilt binaries, so a normal install does **not** require a C++ compiler on macOS/Linux (x64/arm64) or Windows x64.

---

## 2. Install & build

Published (once on npm):

```bash
npx obsidian-mcp
```

From source (local build):

```bash
git clone <repo> && cd obsidian-mcp
npm install
npm run build          # → dist/
```

The stdio entrypoint is `dist/bin/stdio.js`; the HTTP entrypoint is `dist/bin/http.js`.

---

## 3. Configure your vaults

Create the config file. Default location: `~/.config/obsidian-mcp/vaults.config.json` (override with the `OBSIDIAN_MCP_CONFIG` env var).

```json
{
  "vaults": [
    { "id": "personal",  "name": "Personal",   "path": "/Users/you/vaults/personal" },
    { "id": "work",      "name": "Work Wiki",   "path": "/Users/you/vaults/work" }
  ],
  "watch": { "usePolling": false },
  "http":  { "enabled": false, "port": 3000, "token": "env:OBSIDIAN_MCP_TOKEN" }
}
```

| Field | Meaning |
| --- | --- |
| `vaults[].id` | The name you use in every tool call (`search vault:"personal"`). Must be unique. |
| `vaults[].name` | Human-friendly label (shown by `list_vaults`). |
| `vaults[].path` | **Absolute** path to the vault root. |
| `watch.usePolling` | `false` by default. Set `true` for vaults synced via iCloud/Dropbox (native FS events are unreliable there). |
| `http.enabled` | `false` by default. See [HTTP mode](#7-http-mode). |
| `http.token` | `env:VAR_NAME` reads the token from that env var at startup. Never hardcode secrets. |

> Each vault gets its own index at `<vault>/.obsidian-mcp/index.db`. Add `.obsidian-mcp/` to that vault's `.gitignore` — the index is a regenerable local cache.

---

## 4. Register the server in your MCP host

Use the **local-build** command form (`node …/dist/bin/stdio.js`) or the published `npx` form.

### Claude Code

Edit `~/.claude.json` (top-level `mcpServers` key) or use `claude mcp add`:

```json
{
  "mcpServers": {
    "obsidian": {
      "type": "stdio",
      "command": "node",
      "args": ["/abs/path/to/obsidian-mcp/dist/bin/stdio.js"],
      "env": { "OBSIDIAN_MCP_CONFIG": "/Users/you/.config/obsidian-mcp/vaults.config.json" }
    }
  }
}
```

The same `mcpServers` block works for **Cursor** (`~/.cursor/mcp.json`) and **Cline** (VS Code MCP settings). **Zed** uses `context_servers` with a nested `command` object (see the README).

**Restart the host after editing** — MCP servers are loaded on startup only.

---

## 5. Verify it works

After restart, ask the host to run `list_vaults`. Or smoke-test directly with the SDK client:

```bash
node --input-type=module -e "
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const t = new StdioClientTransport({ command:'node', args:['dist/bin/stdio.js'],
  env:{...process.env, OBSIDIAN_MCP_CONFIG: process.env.HOME+'/.config/obsidian-mcp/vaults.config.json'} });
const c = new Client({name:'smoke',version:'1'}); await c.connect(t);
console.log((await c.callTool({name:'list_vaults',arguments:{}})).content[0].text);
console.log((await c.callTool({name:'index_status',arguments:{vault:'personal'}})).content[0].text);
await c.close();
"
```

`index_status` returns `{ notes, lastFullSync }`. The first access to a vault triggers a full index (lazy); subsequent runs are instant (persisted index + delta reconcile).

---

## 6. Tools — what to ask for

Every tool takes a `vault` argument (the id from your config). The host's model picks the tool from a natural-language request; raw argument shapes are shown for reference.

### Discovery
| Tool | Ask | Args |
| --- | --- | --- |
| `list_vaults` | "which vaults are available?" | `{}` |
| `index_status` | "how many notes in work?" | `{ vault }` |

### Search (returns ranked snippets, **not** full files — token-efficient)
| Tool | Ask | Args |
| --- | --- | --- |
| `search` | "search personal for retrieval augmented generation" | `{ vault, query, limit? }` |
| `search_by_tag` | "notes tagged #project in work" | `{ vault, tag }` |
| `query` | "done notes tagged #x mentioning auth" | `{ vault, frontmatter?, tag?, text?, limit? }` |

`query` ANDs the dimensions you provide (`frontmatter` is an object like `{ "status": "done" }`).

### Graph
| Tool | Ask | Args |
| --- | --- | --- |
| `get_backlinks` | "what links to MOC.md?" | `{ vault, path }` |
| `get_outgoing_links` | "what does Note.md link to?" | `{ vault, path }` |
| `get_related` | "notes related to RAG, 2 hops" | `{ vault, path, depth? }` |
| `get_orphans` | "orphan notes in personal" | `{ vault }` |
| `get_broken_links` | "broken links in work" | `{ vault }` |

### Notes (transactional CRUD)
| Tool | Ask | Args |
| --- | --- | --- |
| `read_note` | "open Projects/Plan.md" | `{ vault, path }` |
| `create_note` | "create a note at Inbox/Idea.md" | `{ vault, path, content, frontmatter? }` |
| `update_note` | "set status: done on Plan.md" | `{ vault, path, body?, frontmatter? }` |
| `move_note` | "move Plan.md to Archive/Plan.md and fix links" | `{ vault, from, to }` |
| `delete_note` | "delete Old.md" | `{ vault, path }` |

Notes on behaviour:
- `update_note` with `frontmatter` is **lossless** — it preserves YAML comments and key order of the fields you don't touch, and never rewrites the body.
- `move_note` rewrites **every** `[[wikilink]]` pointing at the moved note (preserving `|alias`, `#heading`, `#^block`, `![[embed]]`) in one transaction; it rolls back on failure.
- `delete_note` updates the broken-links index so notes that pointed to it report the break.
- `path` is always vault-relative with `/` separators; traversal (`../…`) is rejected.

---

## 7. Resource

Notes are also exposed as a read resource:

```
obsidian://{vault}/{path}
```

Encode `/` inside a nested path as `%2F`, e.g. `obsidian://personal/Folder%2FNote.md`.

---

## 8. HTTP mode (for non-MCP runtimes)

stdio covers any MCP host. For a script / OpenAI-API / LangChain consumer, enable HTTP. It binds **`127.0.0.1` only** and requires a Bearer token on every request.

```json
{ "http": { "enabled": true, "port": 3000, "token": "env:OBSIDIAN_MCP_TOKEN" } }
```

```bash
OBSIDIAN_MCP_TOKEN=mysecret node dist/bin/http.js

curl -X POST http://127.0.0.1:3000/mcp \
  -H "Authorization: Bearer mysecret" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

Requests without a valid Bearer token get `401`. Binding to `0.0.0.0`/`::` is refused.

---

## 9. How indexing works

- **Lazy:** a vault is indexed on first access, not at startup — boot stays instant.
- **Persisted:** the SQLite index at `<vault>/.obsidian-mcp/index.db` survives restarts; the next start does a fast mtime-delta reconcile instead of a full rebuild.
- **Incremental watcher:** while the server runs, file changes (`add`/`change`/`unlink`) trigger a debounced incremental reindex. Atomic temp+rename writes are handled.
- **Offline edits:** changes made while the server was down are picked up on the next boot via mtime reconciliation.
- **Ignored:** `.obsidian/`, `.obsidian-mcp/`, `.git/`, `node_modules/`, and dotfiles/dotfolders (e.g. `.claude/`) are never indexed. Only `.md` files are indexed.
- **Malformed frontmatter:** a note with invalid YAML frontmatter is still indexed (body searchable, links/inline-tags extracted); only the unparseable frontmatter fields are dropped. The note is never silently skipped.

To force a clean rebuild of a vault, delete its `.obsidian-mcp/` folder and access it again.

---

## 10. Troubleshooting

| Symptom | Fix |
| --- | --- |
| Tools don't appear | Restart the host — MCP loads on startup. Check the `args` path points at the built `dist/bin/stdio.js`. |
| "config not found" | Set `OBSIDIAN_MCP_CONFIG` in the server `env`, or place the file at `~/.config/obsidian-mcp/vaults.config.json`. |
| A vault shows fewer notes than expected | Files in dotfolders (`.claude/`, `.obsidian/`) and non-`.md` files are intentionally excluded. |
| Changes not detected on iCloud/Dropbox | Set `"watch": { "usePolling": true }`. |
| Stale results | Delete `<vault>/.obsidian-mcp/` to force a full reindex on next access. |
| HTTP returns 401 | Send `Authorization: Bearer <token>` matching the resolved `http.token`. |

---

## 11. Security

- All path arguments are resolved and asserted inside the vault root; `../` traversal and symlink escapes are rejected.
- HTTP binds to `127.0.0.1` only, never `0.0.0.0`/`::`, and requires a constant-time-compared Bearer token.
- No telemetry. The index is local to each vault.
