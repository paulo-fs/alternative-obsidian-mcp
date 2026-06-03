/**
 * TDD tests for buildServer factory + MCP tools (T060).
 *
 * Uses the SDK's InMemoryTransport to drive a real McpServer through a real Client.
 * Vault is built on disk in a temp dir; VaultManager handles lazy indexing.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { VaultManager } from "../../src/core/vaultManager.js";
import { buildServer } from "../../src/mcp/server.js";
import type { AppConfig } from "../../src/core/config.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTempVault(notes: { name: string; content: string }[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-server-test-"));
  for (const note of notes) {
    const fullPath = path.join(root, note.name);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, note.content, "utf8");
  }
  return root;
}

function makeConfig(vaultPath: string, vaultId = "v1"): AppConfig {
  return {
    vaults: [{ id: vaultId, name: "Test Vault", path: vaultPath }],
    watch: { usePolling: false },
    http: { enabled: false, port: 0 },
  };
}

/** Connects a buildServer instance to a real Client via InMemoryTransport. */
async function setupClientServer(vaultManager: VaultManager) {
  const server = buildServer(vaultManager);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.1" });
  await client.connect(clientTransport);
  return { client, server };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const NOTES = [
  {
    name: "alpha.md",
    content: "---\ntags:\n  - science\nstatus: draft\n---\n# Alpha\nThe alpha note links to [[beta]] and [[gamma]].",
  },
  {
    name: "beta.md",
    content: "# Beta\nThis is the beta note. It mentions [[alpha]].",
  },
  {
    name: "gamma.md",
    content: "# Gamma\nGamma content with unique phrase xyzzy42.",
  },
];

let vaultDirs: string[] = [];
let managers: VaultManager[] = [];

afterEach(async () => {
  for (const mgr of managers) {
    mgr.close();
  }
  managers = [];

  for (const dir of vaultDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  vaultDirs = [];
});

function createSetup(notes = NOTES) {
  const vaultDir = makeTempVault(notes);
  vaultDirs.push(vaultDir);
  const mgr = new VaultManager(makeConfig(vaultDir));
  managers.push(mgr);
  return { vaultDir, mgr };
}

// ---------------------------------------------------------------------------
// Tool listing
// ---------------------------------------------------------------------------

describe("buildServer — tool listing", () => {
  it("registers exactly 15 tools with the correct names", async () => {
    const { mgr } = createSetup();
    const { client } = await setupClientServer(mgr);

    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();

    const expected = [
      "create_note",
      "delete_note",
      "get_backlinks",
      "get_broken_links",
      "get_orphans",
      "get_outgoing_links",
      "get_related",
      "index_status",
      "list_vaults",
      "move_note",
      "query",
      "read_note",
      "search",
      "search_by_tag",
      "update_note",
    ].sort();

    expect(names).toEqual(expected);
    expect(tools).toHaveLength(15);

    await client.close();
  });
});

// ---------------------------------------------------------------------------
// list_vaults
// ---------------------------------------------------------------------------

describe("list_vaults", () => {
  it("returns the configured vault list", async () => {
    const { mgr } = createSetup();
    const { client } = await setupClientServer(mgr);

    const result = await client.callTool({ name: "list_vaults", arguments: {} });
    expect(result.isError).toBeFalsy();

    const text = (result.content as { type: string; text: string }[])[0]!.text;
    const data = JSON.parse(text) as { id: string; name: string }[];
    expect(data).toHaveLength(1);
    expect(data[0]!.id).toBe("v1");

    await client.close();
  });
});

// ---------------------------------------------------------------------------
// index_status
// ---------------------------------------------------------------------------

describe("index_status", () => {
  it("returns notes count and lastFullSync after indexing", async () => {
    const { mgr } = createSetup();
    const { client } = await setupClientServer(mgr);

    const result = await client.callTool({ name: "index_status", arguments: { vault: "v1" } });
    expect(result.isError).toBeFalsy();

    const text = (result.content as { type: string; text: string }[])[0]!.text;
    const data = JSON.parse(text) as { notes: number; lastFullSync: number | null };
    expect(data.notes).toBe(3);
    expect(data.lastFullSync).toBeGreaterThan(0);

    await client.close();
  });

  it("returns isError for unknown vault", async () => {
    const { mgr } = createSetup();
    const { client } = await setupClientServer(mgr);

    const result = await client.callTool({ name: "index_status", arguments: { vault: "no-such-vault" } });
    expect(result.isError).toBe(true);

    await client.close();
  });
});

// ---------------------------------------------------------------------------
// search
// ---------------------------------------------------------------------------

describe("search", () => {
  it("returns ranked results with metadata + snippet (NFR-1)", async () => {
    const { mgr } = createSetup();
    const { client } = await setupClientServer(mgr);

    const result = await client.callTool({
      name: "search",
      arguments: { vault: "v1", query: "xyzzy42" },
    });
    expect(result.isError).toBeFalsy();

    const text = (result.content as { type: string; text: string }[])[0]!.text;
    const hits = JSON.parse(text) as { path: string; title: string; score: number; snippet: string }[];
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.path).toBe("gamma.md");
    expect(hits[0]).toHaveProperty("snippet");
    expect(hits[0]).toHaveProperty("score");

    await client.close();
  });

  it("returns isError for unknown vault", async () => {
    const { mgr } = createSetup();
    const { client } = await setupClientServer(mgr);

    const result = await client.callTool({
      name: "search",
      arguments: { vault: "missing", query: "alpha" },
    });
    expect(result.isError).toBe(true);

    await client.close();
  });
});

// ---------------------------------------------------------------------------
// search_by_tag
// ---------------------------------------------------------------------------

describe("search_by_tag", () => {
  it("returns notes tagged with the given tag", async () => {
    const { mgr } = createSetup();
    const { client } = await setupClientServer(mgr);

    const result = await client.callTool({
      name: "search_by_tag",
      arguments: { vault: "v1", tag: "science" },
    });
    expect(result.isError).toBeFalsy();

    const text = (result.content as { type: string; text: string }[])[0]!.text;
    const refs = JSON.parse(text) as { path: string }[];
    expect(refs.some((r) => r.path === "alpha.md")).toBe(true);

    await client.close();
  });
});

// ---------------------------------------------------------------------------
// query
// ---------------------------------------------------------------------------

describe("query", () => {
  it("filters by frontmatter field", async () => {
    const { mgr } = createSetup();
    const { client } = await setupClientServer(mgr);

    const result = await client.callTool({
      name: "query",
      arguments: { vault: "v1", frontmatter: { status: "draft" } },
    });
    expect(result.isError).toBeFalsy();

    const text = (result.content as { type: string; text: string }[])[0]!.text;
    const refs = JSON.parse(text) as { path: string }[];
    expect(refs.some((r) => r.path === "alpha.md")).toBe(true);

    await client.close();
  });
});

// ---------------------------------------------------------------------------
// read_note
// ---------------------------------------------------------------------------

describe("read_note", () => {
  it("returns note content and frontmatter for an existing note", async () => {
    const { mgr } = createSetup();
    const { client } = await setupClientServer(mgr);

    const result = await client.callTool({
      name: "read_note",
      arguments: { vault: "v1", path: "alpha.md" },
    });
    expect(result.isError).toBeFalsy();

    const text = (result.content as { type: string; text: string }[])[0]!.text;
    const data = JSON.parse(text) as { path: string; content: string; frontmatter: Record<string, unknown> };
    expect(data.path).toBe("alpha.md");
    expect(data.content).toContain("# Alpha");
    expect(data.frontmatter.status).toBe("draft");

    await client.close();
  });

  it("returns isError for a missing note (AC-7 variant)", async () => {
    const { mgr } = createSetup();
    const { client } = await setupClientServer(mgr);

    const result = await client.callTool({
      name: "read_note",
      arguments: { vault: "v1", path: "does-not-exist.md" },
    });
    expect(result.isError).toBe(true);

    await client.close();
  });

  it("returns isError for path traversal attempt (AC-7 / NFR-4)", async () => {
    const { mgr } = createSetup();
    const { client } = await setupClientServer(mgr);

    const result = await client.callTool({
      name: "read_note",
      arguments: { vault: "v1", path: "../escape" },
    });
    expect(result.isError).toBe(true);

    await client.close();
  });
});

// ---------------------------------------------------------------------------
// create_note + read_note round-trip
// ---------------------------------------------------------------------------

describe("create_note → read_note round-trip", () => {
  it("creates a note and reads it back with the expected content", async () => {
    const { mgr } = createSetup();
    const { client } = await setupClientServer(mgr);

    const createResult = await client.callTool({
      name: "create_note",
      arguments: {
        vault: "v1",
        path: "new-note.md",
        content: "Hello round-trip world",
        frontmatter: { tags: ["test"] },
      },
    });
    expect(createResult.isError).toBeFalsy();

    const readResult = await client.callTool({
      name: "read_note",
      arguments: { vault: "v1", path: "new-note.md" },
    });
    expect(readResult.isError).toBeFalsy();

    const text = (readResult.content as { type: string; text: string }[])[0]!.text;
    const data = JSON.parse(text) as { content: string };
    expect(data.content).toContain("Hello round-trip world");

    await client.close();
  });

  it("returns isError when creating a note with traversal path", async () => {
    const { mgr } = createSetup();
    const { client } = await setupClientServer(mgr);

    const result = await client.callTool({
      name: "create_note",
      arguments: { vault: "v1", path: "../escape.md", content: "bad" },
    });
    expect(result.isError).toBe(true);

    await client.close();
  });
});

// ---------------------------------------------------------------------------
// get_backlinks
// ---------------------------------------------------------------------------

describe("get_backlinks", () => {
  it("returns notes that link to the given path", async () => {
    const { mgr } = createSetup();
    const { client } = await setupClientServer(mgr);

    // alpha links to beta; beta links to alpha
    const result = await client.callTool({
      name: "get_backlinks",
      arguments: { vault: "v1", path: "beta.md" },
    });
    expect(result.isError).toBeFalsy();

    const text = (result.content as { type: string; text: string }[])[0]!.text;
    const backlinks = JSON.parse(text) as string[];
    expect(backlinks).toContain("alpha.md");

    await client.close();
  });
});

// ---------------------------------------------------------------------------
// get_outgoing_links
// ---------------------------------------------------------------------------

describe("get_outgoing_links", () => {
  it("returns resolved outgoing links for a note", async () => {
    const { mgr } = createSetup();
    const { client } = await setupClientServer(mgr);

    const result = await client.callTool({
      name: "get_outgoing_links",
      arguments: { vault: "v1", path: "alpha.md" },
    });
    expect(result.isError).toBeFalsy();

    const text = (result.content as { type: string; text: string }[])[0]!.text;
    const links = JSON.parse(text) as string[];
    // alpha links to [[beta]] and [[gamma]]
    expect(links).toContain("beta.md");
    expect(links).toContain("gamma.md");

    await client.close();
  });
});

// ---------------------------------------------------------------------------
// get_related
// ---------------------------------------------------------------------------

describe("get_related", () => {
  it("returns related notes at depth 1", async () => {
    const { mgr } = createSetup();
    const { client } = await setupClientServer(mgr);

    const result = await client.callTool({
      name: "get_related",
      arguments: { vault: "v1", path: "beta.md", depth: 1 },
    });
    expect(result.isError).toBeFalsy();

    const text = (result.content as { type: string; text: string }[])[0]!.text;
    const related = JSON.parse(text) as string[];
    // beta is linked to/from alpha; alpha links to gamma
    expect(related).toContain("alpha.md");

    await client.close();
  });
});

// ---------------------------------------------------------------------------
// get_orphans
// ---------------------------------------------------------------------------

describe("get_orphans", () => {
  it("returns notes with no links in or out", async () => {
    const { mgr } = createSetup([
      { name: "connected.md", content: "# Connected\nLinks to [[orphan-not]]" },
      { name: "orphan-note.md", content: "# Orphan\nNo links anywhere." },
      { name: "orphan-not.md", content: "# Not an orphan" },
    ]);

    const { client } = await setupClientServer(mgr);

    const result = await client.callTool({
      name: "get_orphans",
      arguments: { vault: "v1" },
    });
    expect(result.isError).toBeFalsy();

    const text = (result.content as { type: string; text: string }[])[0]!.text;
    const orphans = JSON.parse(text) as string[];
    expect(orphans).toContain("orphan-note.md");
    // connected.md has outgoing link; orphan-not.md has backlink
    expect(orphans).not.toContain("connected.md");
    expect(orphans).not.toContain("orphan-not.md");

    await client.close();
  });
});

// ---------------------------------------------------------------------------
// get_broken_links
// ---------------------------------------------------------------------------

describe("get_broken_links", () => {
  it("returns links pointing to non-existent notes", async () => {
    const { mgr } = createSetup([
      { name: "note.md", content: "# Note\n[[nonexistent-target]]" },
    ]);
    const { client } = await setupClientServer(mgr);

    const result = await client.callTool({
      name: "get_broken_links",
      arguments: { vault: "v1" },
    });
    expect(result.isError).toBeFalsy();

    const text = (result.content as { type: string; text: string }[])[0]!.text;
    const broken = JSON.parse(text) as { src: string; dstRaw: string }[];
    expect(broken.length).toBeGreaterThan(0);
    expect(broken[0]!.src).toBe("note.md");

    await client.close();
  });
});

// ---------------------------------------------------------------------------
// update_note
// ---------------------------------------------------------------------------

describe("update_note", () => {
  it("updates the body of an existing note", async () => {
    const { mgr } = createSetup();
    const { client } = await setupClientServer(mgr);

    const updateResult = await client.callTool({
      name: "update_note",
      arguments: { vault: "v1", path: "gamma.md", body: "Updated body content" },
    });
    expect(updateResult.isError).toBeFalsy();

    const readResult = await client.callTool({
      name: "read_note",
      arguments: { vault: "v1", path: "gamma.md" },
    });
    const text = (readResult.content as { type: string; text: string }[])[0]!.text;
    const data = JSON.parse(text) as { content: string };
    expect(data.content).toContain("Updated body content");

    await client.close();
  });
});

// ---------------------------------------------------------------------------
// move_note
// ---------------------------------------------------------------------------

describe("move_note", () => {
  it("moves a note and updates backlinks (AC-4)", async () => {
    const { mgr } = createSetup();
    const { client } = await setupClientServer(mgr);

    // alpha links to [[beta]]; after moving beta → renamed-beta.md, backlinks should update
    const moveResult = await client.callTool({
      name: "move_note",
      arguments: { vault: "v1", from: "beta.md", to: "renamed-beta.md" },
    });
    expect(moveResult.isError).toBeFalsy();

    // renamed-beta.md should now exist and be readable
    const readResult = await client.callTool({
      name: "read_note",
      arguments: { vault: "v1", path: "renamed-beta.md" },
    });
    expect(readResult.isError).toBeFalsy();

    // alpha should now backlink to renamed-beta.md
    const backlinksResult = await client.callTool({
      name: "get_backlinks",
      arguments: { vault: "v1", path: "renamed-beta.md" },
    });
    const text = (backlinksResult.content as { type: string; text: string }[])[0]!.text;
    const backlinks = JSON.parse(text) as string[];
    expect(backlinks).toContain("alpha.md");

    await client.close();
  });
});

// ---------------------------------------------------------------------------
// delete_note
// ---------------------------------------------------------------------------

describe("delete_note", () => {
  it("deletes a note so it is no longer readable", async () => {
    const { mgr } = createSetup();
    const { client } = await setupClientServer(mgr);

    const deleteResult = await client.callTool({
      name: "delete_note",
      arguments: { vault: "v1", path: "gamma.md" },
    });
    expect(deleteResult.isError).toBeFalsy();

    const readResult = await client.callTool({
      name: "read_note",
      arguments: { vault: "v1", path: "gamma.md" },
    });
    expect(readResult.isError).toBe(true);

    await client.close();
  });

  it("returns isError when deleting a non-existent note", async () => {
    const { mgr } = createSetup();
    const { client } = await setupClientServer(mgr);

    const result = await client.callTool({
      name: "delete_note",
      arguments: { vault: "v1", path: "no-such-note.md" },
    });
    expect(result.isError).toBe(true);

    await client.close();
  });
});

// ---------------------------------------------------------------------------
// Unknown vault — all vault-scoped tools return isError
// ---------------------------------------------------------------------------

describe("unknown vault id", () => {
  const vaultTools: Array<{ name: string; args: Record<string, unknown> }> = [
    { name: "search", args: { vault: "unknown", query: "x" } },
    { name: "read_note", args: { vault: "unknown", path: "a.md" } },
    { name: "get_backlinks", args: { vault: "unknown", path: "a.md" } },
    { name: "get_orphans", args: { vault: "unknown" } },
  ];

  for (const tc of vaultTools) {
    it(`${tc.name} with unknown vault returns isError`, async () => {
      const { mgr } = createSetup();
      const { client } = await setupClientServer(mgr);

      const result = await client.callTool({ name: tc.name, arguments: tc.args });
      expect(result.isError).toBe(true);

      await client.close();
    });
  }
});

// ---------------------------------------------------------------------------
// F4: Error classification — domain errors → isError, programming errors → rethrow
// ---------------------------------------------------------------------------

describe("F4: error classification in tool handlers", () => {
  it("read_note on a missing note returns isError:true (domain error, not programming error)", async () => {
    const { mgr } = createSetup();
    const { client } = await setupClientServer(mgr);

    // Domain error: note not found → must NOT throw to client, must be isError:true
    const result = await client.callTool({
      name: "read_note",
      arguments: { vault: "v1", path: "does-not-exist.md" },
    });
    expect(result.isError).toBe(true);

    await client.close();
  });

  it("handleToolError rethrows TypeError (programming bugs escape the domain-error path)", async () => {
    // Unit-test the classification logic directly by importing the internal helper.
    // The SDK's own tool dispatch catches all throws and converts to isError:true,
    // but the INTENT of F4 is that programming bugs are rethrown so they can be
    // caught at the protocol/transport layer (or at least not silently converted
    // to domain-error responses). We verify the rethrow by calling the helper via
    // a stub that lets us observe what is actually thrown.
    const { registerTools } = await import("../../src/mcp/tools.js");
    const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");

    const stubbedServer = new McpServer({ name: "f4-unit-test", version: "0.0.1" });

    // Capture what the tool handler does with a TypeError by using a test double
    // that intercepts the thrown error before the SDK swallows it.
    let caughtError: unknown = undefined;
    const stubbedManager = {
      listVaults: () => [],
      get: () => { throw new TypeError("simulated programming bug"); },
      indexStatus: async () => ({ notes: 0, lastFullSync: null }),
      close: () => undefined,
    } as unknown as VaultManager;

    // Wrap the tool handler to capture what it throws BEFORE the SDK catches it.
    const origRegister = stubbedServer.registerTool.bind(stubbedServer);
    const wrappedServer = new Proxy(stubbedServer, {
      get(target, prop) {
        if (prop !== "registerTool") return (target as Record<string | symbol, unknown>)[prop];
        return (name: string, meta: unknown, handler: (...args: unknown[]) => unknown) => {
          if (name !== "search") return origRegister(name, meta, handler);
          // Wrap only the search handler to capture the throw before SDK sees it.
          return origRegister(name, meta, async (...args: unknown[]) => {
            try {
              return await (handler as (...args: unknown[]) => Promise<unknown>)(...args);
            } catch (err) {
              caughtError = err;
              throw err; // re-throw so SDK still sees it
            }
          });
        };
      },
    }) as typeof stubbedServer;

    registerTools(wrappedServer, stubbedManager);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await stubbedServer.connect(serverTransport);
    const client = new Client({ name: "f4-unit-test-client", version: "0.0.1" });
    await client.connect(clientTransport);

    // The SDK converts rethrown TypeError to isError:true at the tool-dispatch layer,
    // so the client sees isError rather than a protocol throw. That's expected.
    // What matters: caughtError should be the TypeError (proving the tool rethrew it).
    await client.callTool({ name: "search", arguments: { vault: "v1", query: "x" } });

    // The tool handler rethrew the TypeError (not swallowed as expectedError).
    expect(caughtError).toBeInstanceOf(TypeError);
    expect((caughtError as TypeError).message).toBe("simulated programming bug");

    await client.close();
  });
});
