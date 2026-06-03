/**
 * MCP Resource registration for obsidian-mcp (T061 — FR-25).
 *
 * Registers the resource template:
 *   obsidian://{vault}/{path}
 *
 * Nested paths containing "/" must be percent-encoded by the caller, e.g.:
 *   obsidian://pesquisa/Folder%2FNote.md  →  Folder/Note.md
 *
 * The SDK extracts {vault} and {path} from the URI template. Because the URI
 * template uses a single {path} segment (no "/" allowed unencoded in RFC 6570
 * level-1 variables), callers encode "/" as "%2F". This handler decodes the
 * extracted `path` variable with decodeURIComponent before reading the note.
 *
 * On error (unknown vault, missing note, path traversal) this handler throws,
 * which the SDK surfaces as a protocol-level resource-read error to the client.
 */
import { ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { VaultManager } from "../core/vaultManager.js";

export function registerResources(server: McpServer, vaultManager: VaultManager): void {
  server.registerResource(
    "note",
    new ResourceTemplate("obsidian://{vault}/{path}", { list: undefined }),
    {
      title: "Vault Note",
      description: "A note in an Obsidian vault. Address nested paths by percent-encoding '/' as '%2F'.",
    },
    async (uri, { vault, path }) => {
      // vault and path are extracted by the SDK from the URI template variables.
      // path may be percent-encoded (e.g. "Folder%2FNote.md" → "Folder/Note.md").
      const vaultId = Array.isArray(vault) ? vault[0]! : vault;
      const rawPath = Array.isArray(path) ? path[0]! : path;
      const decodedPath = decodeURIComponent(rawPath);

      const ctx = await vaultManager.get(vaultId);
      const note = ctx.notes.read(decodedPath);

      return {
        contents: [{ uri: uri.href, text: note.content }],
      };
    },
  );
}
