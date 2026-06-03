/**
 * MCP tool registrations for obsidian-mcp (T060).
 *
 * Each tool calls the appropriate service on VaultContext.
 * Expected failures (unknown vault, note not found, path traversal) → { isError: true }.
 * Programming bugs (TypeError, ReferenceError, RangeError, SyntaxError) → rethrow
 *   so the SDK surfaces them as protocol errors (design §5 / F4).
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { VaultManager } from "../core/vaultManager.js";

// Reusable schema fragments
const vault = z.string().describe("Vault id");
const notePath = z.string().describe("Relative path to the note within the vault");
const optLimit = z.number().int().positive().optional().describe("Max results (default varies)");
const optFrontmatter = z.record(z.string(), z.unknown()).optional().describe("Frontmatter key-value pairs");

/** Wraps a successful result as a text content block. */
function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

/** Returns an expected-error result (tool-level error, not protocol error). */
function expectedError(message: string) {
  return { isError: true as const, content: [{ type: "text" as const, text: message }] };
}

/**
 * F4: Classifies caught errors.
 * Programming bugs (TypeError, ReferenceError, RangeError, SyntaxError) are
 * re-thrown so the SDK surfaces them as protocol-level errors (the caller sees
 * an MCP error, not a tool-level isError response).
 * All other errors are domain errors → expectedError().
 */
function handleToolError(err: unknown): ReturnType<typeof expectedError> {
  if (
    err instanceof TypeError ||
    err instanceof ReferenceError ||
    err instanceof RangeError ||
    err instanceof SyntaxError
  ) {
    throw err;
  }
  return expectedError(String(err));
}

export function registerTools(server: McpServer, vaultManager: VaultManager): void {
  // ------------------------------------------------------------------
  // list_vaults — no vault arg; pure config read
  // ------------------------------------------------------------------
  server.registerTool(
    "list_vaults",
    {
      title: "List Vaults",
      description: "Returns all configured vault ids, names, and paths. No indexing triggered.",
      inputSchema: {},
    },
    async () => {
      try {
        return ok(vaultManager.listVaults());
      } catch (err) {
        return handleToolError(err);
      }
    },
  );

  // ------------------------------------------------------------------
  // index_status
  // ------------------------------------------------------------------
  server.registerTool(
    "index_status",
    {
      title: "Index Status",
      description: "Returns { notes: number, lastFullSync: number|null } for the vault. Triggers lazy indexing on first call.",
      inputSchema: { vault },
    },
    async ({ vault: vaultId }) => {
      try {
        return ok(await vaultManager.indexStatus(vaultId));
      } catch (err) {
        return handleToolError(err);
      }
    },
  );

  // ------------------------------------------------------------------
  // search — BM25 FTS, returns metadata+snippet only (NFR-1)
  // ------------------------------------------------------------------
  server.registerTool(
    "search",
    {
      title: "Search Notes",
      description:
        "BM25 full-text search. Returns ranked { path, title, score, snippet } objects — NOT full file contents. " +
        "Call read_note for the full body of a specific note.",
      inputSchema: { vault, query: z.string(), limit: optLimit },
    },
    async ({ vault: vaultId, query, limit }) => {
      try {
        const ctx = await vaultManager.get(vaultId);
        return ok(ctx.search.search(query, limit));
      } catch (err) {
        return handleToolError(err);
      }
    },
  );

  // ------------------------------------------------------------------
  // search_by_tag
  // ------------------------------------------------------------------
  server.registerTool(
    "search_by_tag",
    {
      title: "Search by Tag",
      description: "Returns { path, title }[] for all notes tagged with the given tag.",
      inputSchema: { vault, tag: z.string() },
    },
    async ({ vault: vaultId, tag }) => {
      try {
        const ctx = await vaultManager.get(vaultId);
        return ok(ctx.search.searchByTag(tag));
      } catch (err) {
        return handleToolError(err);
      }
    },
  );

  // ------------------------------------------------------------------
  // query — composite AND filter
  // ------------------------------------------------------------------
  server.registerTool(
    "query",
    {
      title: "Query Notes",
      description:
        "AND-filter across dimensions: frontmatter key-values, tag, or full-text. " +
        "At least one dimension required. Returns { path, title }[] capped at limit.",
      inputSchema: {
        vault,
        frontmatter: optFrontmatter,
        tag: z.string().optional(),
        text: z.string().optional(),
        limit: optLimit,
      },
    },
    async ({ vault: vaultId, frontmatter, tag, text, limit }) => {
      try {
        const ctx = await vaultManager.get(vaultId);
        return ok(ctx.search.query({ frontmatter, tag, text }, limit));
      } catch (err) {
        return handleToolError(err);
      }
    },
  );

  // ------------------------------------------------------------------
  // get_backlinks
  // ------------------------------------------------------------------
  server.registerTool(
    "get_backlinks",
    {
      title: "Get Backlinks",
      description: "Returns string[] of note paths that contain a link pointing to the given path.",
      inputSchema: { vault, path: notePath },
    },
    async ({ vault: vaultId, path }) => {
      try {
        const ctx = await vaultManager.get(vaultId);
        return ok(ctx.graph.backlinks(path));
      } catch (err) {
        return handleToolError(err);
      }
    },
  );

  // ------------------------------------------------------------------
  // get_outgoing_links
  // ------------------------------------------------------------------
  server.registerTool(
    "get_outgoing_links",
    {
      title: "Get Outgoing Links",
      description: "Returns string[] of resolved destination paths for links going out of the given note. Broken links (unresolved) excluded.",
      inputSchema: { vault, path: notePath },
    },
    async ({ vault: vaultId, path }) => {
      try {
        const ctx = await vaultManager.get(vaultId);
        return ok(ctx.graph.outgoing(path));
      } catch (err) {
        return handleToolError(err);
      }
    },
  );

  // ------------------------------------------------------------------
  // get_related
  // ------------------------------------------------------------------
  server.registerTool(
    "get_related",
    {
      title: "Get Related Notes",
      description:
        "BFS over the undirected link graph up to `depth` hops. Returns string[] of related note paths (excludes the start note). depth defaults to 1.",
      inputSchema: {
        vault,
        path: notePath,
        depth: z.number().int().positive().optional().describe("BFS depth (default 1)"),
      },
    },
    async ({ vault: vaultId, path, depth }) => {
      try {
        const ctx = await vaultManager.get(vaultId);
        return ok(ctx.graph.related(path, depth));
      } catch (err) {
        return handleToolError(err);
      }
    },
  );

  // ------------------------------------------------------------------
  // get_orphans
  // ------------------------------------------------------------------
  server.registerTool(
    "get_orphans",
    {
      title: "Get Orphan Notes",
      description: "Returns string[] of notes with no resolved incoming OR outgoing links.",
      inputSchema: { vault },
    },
    async ({ vault: vaultId }) => {
      try {
        const ctx = await vaultManager.get(vaultId);
        return ok(ctx.graph.orphans());
      } catch (err) {
        return handleToolError(err);
      }
    },
  );

  // ------------------------------------------------------------------
  // get_broken_links
  // ------------------------------------------------------------------
  server.registerTool(
    "get_broken_links",
    {
      title: "Get Broken Links",
      description: "Returns { src: string, dstRaw: string }[] for links that point to non-existent notes.",
      inputSchema: { vault },
    },
    async ({ vault: vaultId }) => {
      try {
        const ctx = await vaultManager.get(vaultId);
        return ok(ctx.graph.brokenLinks());
      } catch (err) {
        return handleToolError(err);
      }
    },
  );

  // ------------------------------------------------------------------
  // read_note
  // ------------------------------------------------------------------
  server.registerTool(
    "read_note",
    {
      title: "Read Note",
      description:
        "Returns full note content: { path, content, frontmatter, body, links }. " +
        "Use search/query first for discovery; call this only when the full body is needed.",
      inputSchema: { vault, path: notePath },
    },
    async ({ vault: vaultId, path }) => {
      try {
        const ctx = await vaultManager.get(vaultId);
        return ok(ctx.notes.read(path));
      } catch (err) {
        return handleToolError(err);
      }
    },
  );

  // ------------------------------------------------------------------
  // create_note
  // ------------------------------------------------------------------
  server.registerTool(
    "create_note",
    {
      title: "Create Note",
      description: "Creates a new note at the given path with optional frontmatter. Fails if the file already exists.",
      inputSchema: {
        vault,
        path: notePath,
        content: z.string().describe("Markdown body content"),
        frontmatter: optFrontmatter,
      },
    },
    async ({ vault: vaultId, path, content, frontmatter }) => {
      try {
        const ctx = await vaultManager.get(vaultId);
        await ctx.notes.create(path, content, frontmatter);
        return ok({ created: path });
      } catch (err) {
        return handleToolError(err);
      }
    },
  );

  // ------------------------------------------------------------------
  // update_note
  // ------------------------------------------------------------------
  server.registerTool(
    "update_note",
    {
      title: "Update Note",
      description:
        "Updates an existing note's body and/or frontmatter. " +
        "Frontmatter edits are lossless (preserves comments and key order). " +
        "Omit body to only change frontmatter, or vice versa.",
      inputSchema: {
        vault,
        path: notePath,
        body: z.string().optional().describe("New body content (replaces existing body)"),
        frontmatter: optFrontmatter,
      },
    },
    async ({ vault: vaultId, path, body, frontmatter }) => {
      try {
        const ctx = await vaultManager.get(vaultId);
        await ctx.notes.update(path, { body, frontmatter });
        return ok({ updated: path });
      } catch (err) {
        return handleToolError(err);
      }
    },
  );

  // ------------------------------------------------------------------
  // move_note
  // ------------------------------------------------------------------
  server.registerTool(
    "move_note",
    {
      title: "Move Note",
      description:
        "Atomically renames/moves a note and rewrites all [[wikilinks]] that pointed to the old path. " +
        "Operation is transactional — filesystem and index are rolled back on failure.",
      inputSchema: {
        vault,
        from: z.string().describe("Current relative path"),
        to: z.string().describe("New relative path"),
      },
    },
    async ({ vault: vaultId, from, to }) => {
      try {
        const ctx = await vaultManager.get(vaultId);
        await ctx.notes.move(from, to);
        return ok({ moved: { from, to } });
      } catch (err) {
        return handleToolError(err);
      }
    },
  );

  // ------------------------------------------------------------------
  // delete_note
  // ------------------------------------------------------------------
  server.registerTool(
    "delete_note",
    {
      title: "Delete Note",
      description:
        "Deletes a note from disk and removes it from the index. " +
        "Links that pointed to this note become broken (visible via get_broken_links).",
      inputSchema: { vault, path: notePath },
    },
    async ({ vault: vaultId, path }) => {
      try {
        const ctx = await vaultManager.get(vaultId);
        await ctx.notes.delete(path);
        return ok({ deleted: path });
      } catch (err) {
        return handleToolError(err);
      }
    },
  );
}
